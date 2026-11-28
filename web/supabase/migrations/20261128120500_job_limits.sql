-- The User limit and the Site limit (spec #31): at most so many Jobs counted in any 24 hours, per User
-- and for all Users together.
--
-- 1. accepted_jobs: one record per Job, kept apart from the Image row so deleting an Image doesn't give
--    the Job back. A trigger writes it whenever an Image row is stored, and marks it refused when Runpod
--    refuses the Job (failed with no Runpod Job id), which is the one way a Job stops counting.
-- 2. job_limits: the limits the server read from its configuration when it started (ADR 0004). The
--    server writes them at boot with the service key; Users can't read or change them.
-- 3. create_pending_job(): the only way a User stores a new Job. In one transaction, serialised for
--    every Job on the site, it counts the Jobs in the window and either stores the pending Image row or
--    says which limit was hit and when the oldest counted Job leaves the window. The Jobs route calls it
--    as the signed-in User (ADR 0001), before anything reaches Runpod (ADR 0003).
--    Users can no longer insert Image rows themselves, so their own session can't go around the limit.

-- 1. The record of accepted Jobs.
create table public.accepted_jobs (
  -- The Image row's id. No foreign key: the record outlives a deleted Image.
  image_id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null,
  -- Runpod refused the Job, so it doesn't count.
  refused boolean not null default false
);

comment on table public.accepted_jobs is
  'One record per Job, for the User and Site limits. Survives the Image row. Only the database writes it.';

create index accepted_jobs_user_created_at on public.accepted_jobs (user_id, created_at) where not refused;
create index accepted_jobs_created_at on public.accepted_jobs (created_at) where not refused;

alter table public.accepted_jobs enable row level security;
revoke all on public.accepted_jobs from anon, authenticated;

create function public.record_accepted_job() returns trigger
  language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.accepted_jobs (image_id, user_id, created_at, refused)
  values (new.id, new.user_id, new.created_at, new.status = 'failed' and new.runpod_job_id is null)
  on conflict (image_id) do nothing;
  return null;
end;
$$;

create trigger images_record_accepted_jobs
  after insert on public.images
  for each row execute function public.record_accepted_job();

create function public.uncount_refused_job() returns trigger
  language plpgsql security definer set search_path = ''
as $$
begin
  update public.accepted_jobs set refused = true where image_id = new.id;
  return null;
end;
$$;

-- Runpod refused it (or it never reached Runpod): pending with no Runpod Job id, now failed.
create trigger images_refused_jobs_stop_counting
  after update of status on public.images
  for each row
  when (old.status = 'pending' and new.status = 'failed' and new.runpod_job_id is null)
  execute function public.uncount_refused_job();

revoke execute on function public.record_accepted_job() from public, anon, authenticated;
revoke execute on function public.uncount_refused_job() from public, anon, authenticated;

-- Jobs already stored in the last 24 hours count from now on.
insert into public.accepted_jobs (image_id, user_id, created_at, refused)
select id, user_id, created_at, status = 'failed' and runpod_job_id is null
from public.images
where created_at > now() - interval '24 hours';

-- 2. The limits the server started with.
create table public.job_limits (
  singleton boolean primary key default true check (singleton),
  user_limit integer not null check (user_limit > 0),
  site_limit integer not null check (site_limit > 0),
  updated_at timestamptz not null default now()
);

comment on table public.job_limits is
  'The User and Site limits from the server''s configuration, written by the server when it starts (service key). '
  'create_pending_job() never allows more than these, whatever its caller passes.';

alter table public.job_limits enable row level security;
revoke all on public.job_limits from anon, authenticated;

-- 3. Store a new Job within the limits.
-- The limits are arguments so the server's configuration (and tests) decide them, but a caller can only
-- lower them: a User calling this with their own session can't raise their limit. The window is measured
-- on the database's clock for the same reason.
create function public.create_pending_job(
  id uuid,
  prompt text,
  width integer,
  height integer,
  steps integer,
  guidance double precision,
  seed bigint,
  user_limit integer,
  site_limit integer
) returns jsonb
  language plpgsql security definer set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  started timestamptz := now();
  window_start timestamptz := started - interval '24 hours';
  configured public.job_limits;
  allowed_per_user integer;
  user_count integer;
  leaves_window timestamptz;
  stored public.images;
begin
  if me is null then
    raise exception 'Not signed in.' using errcode = '42501';
  end if;
  select * into configured from public.job_limits where singleton;
  if not found then
    raise exception 'The Job limits aren''t set. The server sets them when it starts.';
  end if;
  allowed_per_user := least(user_limit, configured.user_limit);
  -- The Site limit (site_limit, configured.site_limit) is enforced in a later ticket (#36) by this same step.

  -- One Job at a time for the whole site, until this transaction ends, so parallel requests can't overshoot.
  perform pg_advisory_xact_lock(hashtext('public.create_pending_job'));

  select count(*) into user_count
  from public.accepted_jobs a
  where a.user_id = me and not a.refused and a.created_at > window_start;

  if user_count >= allowed_per_user then
    -- When enough Jobs have left the window for one more: the oldest one, unless the limit was lowered.
    select a.created_at + interval '24 hours' into leaves_window
    from public.accepted_jobs a
    where a.user_id = me and not a.refused and a.created_at > window_start
    order by a.created_at
    offset user_count - allowed_per_user
    limit 1;
    return jsonb_build_object('allowed', false, 'limit', 'user', 'retry_at', leaves_window);
  end if;

  insert into public.images (id, user_id, status, prompt, width, height, steps, guidance, seed, created_at)
  values (id, me, 'pending', prompt, width, height, steps, guidance, seed, started)
  returning * into stored;
  return jsonb_build_object('allowed', true, 'image', to_jsonb(stored));
end;
$$;

comment on function public.create_pending_job is
  'Stores a new pending Job for the signed-in User if it is within the User limit; otherwise says which limit '
  'was hit and when to try again. Returns only the caller''s own row, counts and times.';

revoke execute on function public.create_pending_job from public, anon;
grant execute on function public.create_pending_job to authenticated;

-- Users store new Jobs only through create_pending_job().
drop policy "Users add their own Images" on public.images;
revoke insert on public.images from authenticated;

comment on table public.images is
  'One row per Job/Image. Users store new pending rows only through create_pending_job(), record the Runpod '
  'Job id (or the refusal) once, and read their own rows; everything after that is the Job follower''s (service key).';
