-- The User Video limit and the Site Video limit (spec #92, ticket #97): at most so many Videos counted in
-- any 24 hours, per User and for all Users together, apart from the Image User limit and Site limit.
--
-- 1. counted_videos: one record per Video Job, kept apart from the Video row so deleting a Video doesn't
--    give it back. Like counted_jobs: a trigger writes it whenever a Video row is stored, and Runpod's
--    refusal (pending to failed with no Runpod Job id, written only with the service key) stops it counting.
-- 2. video_limits: the Video limits the server read from its configuration when it started (ADR 0004),
--    next to job_limits. The server writes them at boot with the service key; Users can't read or change them.
-- 3. create_pending_video() now also takes the limits, uses the lower of each argument and the stored limit,
--    and refuses past either one, saying which limit was hit and when the next Video becomes possible.
-- 4. video_allowance(): how many Videos the signed-in User has left, and which limit (if any) stops them now.
-- 5. prune_counted_jobs() prunes counted Videos too.

-- 1. The record of counted Videos.
create table public.counted_videos (
  -- The Video row's id. No foreign key: the record outlives a deleted Video.
  video_id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null,
  -- Runpod refused the Job (or it never reached Runpod), so it doesn't count.
  refused boolean not null default false
);

comment on table public.counted_videos is
  'One record per Video Job, for the User Video limit and the Site Video limit. Survives the Video row. '
  'Only the database writes it.';

create index counted_videos_user_created_at on public.counted_videos (user_id, created_at) where not refused;
create index counted_videos_created_at on public.counted_videos (created_at) where not refused;

alter table public.counted_videos enable row level security;
revoke all on public.counted_videos from anon, authenticated;

create function public.record_counted_video() returns trigger
  language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.counted_videos (video_id, user_id, created_at, refused)
  values (new.id, new.user_id, new.created_at, new.status = 'failed' and new.runpod_job_id is null)
  on conflict (video_id) do nothing;
  return null;
end;
$$;

create trigger videos_record_counted_videos
  after insert on public.videos
  for each row execute function public.record_counted_video();

create function public.uncount_refused_video() returns trigger
  language plpgsql security definer set search_path = ''
as $$
begin
  update public.counted_videos set refused = true where video_id = new.id;
  return null;
end;
$$;

-- Runpod refused it (or it never reached Runpod): pending with no Runpod Job id, now failed. Users can't
-- write a Video's status, so only the server records this.
create trigger videos_refused_jobs_stop_counting
  after update of status on public.videos
  for each row
  when (old.status = 'pending' and new.status = 'failed' and new.runpod_job_id is null)
  execute function public.uncount_refused_video();

revoke execute on function public.record_counted_video() from public, anon, authenticated;
revoke execute on function public.uncount_refused_video() from public, anon, authenticated;

-- Videos already stored in the last 24 hours count from now on.
insert into public.counted_videos (video_id, user_id, created_at, refused)
select id, user_id, created_at, status = 'failed' and runpod_job_id is null
from public.videos
where created_at > now() - interval '24 hours';

-- 2. The Video limits the server started with.
create table public.video_limits (
  singleton boolean primary key default true check (singleton),
  user_limit integer not null check (user_limit > 0),
  site_limit integer not null check (site_limit > 0),
  updated_at timestamptz not null default now()
);

comment on table public.video_limits is
  'The User Video limit and the Site Video limit from the server''s configuration, written by the server when '
  'it starts (service key). create_pending_video() never allows more than these, whatever its caller passes.';

alter table public.video_limits enable row level security;
revoke all on public.video_limits from anon, authenticated;

-- 3. Which Video limit stops a User now. Internal: called by the two functions below.
-- Returns null when both allow another Video, otherwise {limit: 'user'|'site', retry_at}, where retry_at is
-- when enough counted Videos have left the window for one more. The window is on the database's clock.
create function public.video_limit_reached(me uuid, allowed_per_user integer, allowed_for_site integer)
  returns jsonb
  language plpgsql security definer set search_path = ''
as $$
declare
  window_start timestamptz := now() - interval '24 hours';
  user_count integer;
  site_count integer;
  leaves_window timestamptz;
begin
  select count(*) into user_count
  from public.counted_videos c
  where c.user_id = me and not c.refused and c.created_at > window_start;

  if user_count >= allowed_per_user then
    select c.created_at + interval '24 hours' into leaves_window
    from public.counted_videos c
    where c.user_id = me and not c.refused and c.created_at > window_start
    order by c.created_at
    offset user_count - allowed_per_user
    limit 1;
    return jsonb_build_object('limit', 'user', 'retry_at', leaves_window);
  end if;

  select count(*) into site_count
  from public.counted_videos c
  where not c.refused and c.created_at > window_start;

  if site_count >= allowed_for_site then
    select c.created_at + interval '24 hours' into leaves_window
    from public.counted_videos c
    where not c.refused and c.created_at > window_start
    order by c.created_at
    offset site_count - allowed_for_site
    limit 1;
    return jsonb_build_object('limit', 'site', 'retry_at', leaves_window);
  end if;

  return null;
end;
$$;

revoke execute on function public.video_limit_reached from public, anon, authenticated;

create function public.configured_video_limits() returns public.video_limits
  language plpgsql stable security definer set search_path = ''
as $$
declare
  configured public.video_limits;
begin
  select * into configured from public.video_limits where singleton;
  if not found then
    raise exception 'The Video limits aren''t set. The server sets them when it starts.';
  end if;
  return configured;
end;
$$;

revoke execute on function public.configured_video_limits from public, anon, authenticated;

-- 4. Store a new Video within the Video limits. The signature changes, so the old function goes.
drop function public.create_pending_video(uuid, uuid, text, bigint);

-- Returns {allowed: true, video}, {allowed: false, reason: 'source_image' | 'unfinished'}, or
-- {allowed: false, reason: 'limit', limit: 'user' | 'site', retry_at}. The limits are arguments so the
-- server's configuration (and tests) decide them, but a caller can only lower them.
create function public.create_pending_video(
  id uuid,
  source_image_id uuid,
  prompt text,
  seed bigint,
  user_limit integer,
  site_limit integer
) returns jsonb
  language plpgsql security definer set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  configured public.video_limits;
  reached jsonb;
  stored public.videos;
begin
  if me is null then
    raise exception 'Not signed in.' using errcode = '42501';
  end if;
  configured := public.configured_video_limits();

  if not exists (
    select 1 from public.images i
    where i.id = create_pending_video.source_image_id and i.user_id = me and i.status = 'completed'
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'source_image');
  end if;

  -- One new Video at a time for the whole site, until this transaction ends, so parallel requests can't
  -- both pass the checks below or overshoot a limit.
  perform pg_advisory_xact_lock(hashtext('public.create_pending_video'));

  if exists (
    select 1 from public.videos v
    where v.user_id = me and v.status in ('pending', 'in_queue', 'in_progress')
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'unfinished');
  end if;

  reached := public.video_limit_reached(
    me,
    least(create_pending_video.user_limit, configured.user_limit),
    least(create_pending_video.site_limit, configured.site_limit)
  );
  if reached is not null then
    return jsonb_build_object('allowed', false, 'reason', 'limit') || reached;
  end if;

  insert into public.videos (id, user_id, source_image_id, status, prompt, seed)
  values (create_pending_video.id, me, create_pending_video.source_image_id, 'pending', create_pending_video.prompt,
          create_pending_video.seed)
  returning * into stored;
  return jsonb_build_object('allowed', true, 'video', to_jsonb(stored));
exception
  when unique_violation then
    return jsonb_build_object('allowed', false, 'reason', 'unfinished');
end;
$$;

comment on function public.create_pending_video is
  'Stores a new pending Video for the signed-in User from their own completed Image, unless they already have '
  'an unfinished Video or a Video limit is reached; then it says which limit and when to try again. Returns '
  'only the caller''s own row, and times.';

revoke execute on function public.create_pending_video from public, anon;
grant execute on function public.create_pending_video to authenticated;

-- 5. What the signed-in User has left: {user_limit, left, limit: null | 'user' | 'site', retry_at}.
-- Only the caller's own count comes back; of the site, only whether it is full and until when.
create function public.video_allowance(user_limit integer, site_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  configured public.video_limits;
  allowed_per_user integer;
  used integer;
  reached jsonb;
begin
  if me is null then
    raise exception 'Not signed in.' using errcode = '42501';
  end if;
  configured := public.configured_video_limits();
  allowed_per_user := least(video_allowance.user_limit, configured.user_limit);

  select count(*) into used
  from public.counted_videos c
  where c.user_id = me and not c.refused and c.created_at > now() - interval '24 hours';

  reached := public.video_limit_reached(
    me, allowed_per_user, least(video_allowance.site_limit, configured.site_limit)
  );
  return jsonb_build_object(
    'user_limit', allowed_per_user,
    'left', greatest(allowed_per_user - used, 0),
    'limit', reached -> 'limit',
    'retry_at', reached -> 'retry_at'
  );
end;
$$;

comment on function public.video_allowance is
  'How many Videos the signed-in User has left in the 24-hour window, and which Video limit (if any) stops them '
  'now and until when.';

revoke execute on function public.video_allowance from public, anon;
grant execute on function public.video_allowance to authenticated;

-- 6. Counted Videos leave with counted Jobs, on the same clock.
create or replace function public.prune_counted_jobs(only_user uuid default null) returns void
  language sql security definer set search_path = ''
as $$
  delete from public.counted_jobs
  where created_at <= now() - interval '24 hours'
    and (only_user is null or user_id = only_user);
  delete from public.counted_videos
  where created_at <= now() - interval '24 hours'
    and (only_user is null or user_id = only_user);
$$;

comment on function public.prune_counted_jobs is
  'Deletes the records of counted Jobs and counted Videos that have left the 24-hour window.';
