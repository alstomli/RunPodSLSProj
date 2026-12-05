-- Videos (spec #92, ticket #95): one row per Video Job, the private Storage bucket that holds the MP4s,
-- and the one way a User stores a new Video.
--
-- 1. videos: like images. A User has at most one unfinished Video (ADR 0010). The Source Image link is
--    cleared, not followed, when the Image is deleted: the Video outlives it.
-- 2. Row-level security mirrors images: Users read their own rows and record the Runpod Job id once on
--    their own new pending row. Everything else is the server's (service key, ADR 0001).
-- 3. create_pending_video(): the only way a User stores a new Video, as create_pending_job() is for Images.
--    It checks the Source Image is the User's own finished Image and refuses while the User already has an
--    unfinished Video, serialised so two creates at once can't both succeed.
-- 4. The videos bucket: private, video/mp4 only, 50 MB a file, files at <user id>/<video id>.mp4. Users
--    read their own folder and can't put files there: the Video Worker uploads through a signed upload URL
--    the server creates with the service key (ADR 0012).

-- 1. The table.
create table public.videos (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  -- The Image the Video was made from. Null once that Image is deleted.
  source_image_id uuid references public.images (id) on delete set null,
  -- Null while the Job is being submitted, and for good when Runpod refused it or it never reached Runpod.
  runpod_job_id text unique,
  -- The same statuses as images. pending: stored, not yet seen running. completed, failed and cancelled are final.
  status text not null check (status in ('pending', 'in_queue', 'in_progress', 'completed', 'failed', 'cancelled')),
  prompt text not null check (length(btrim(prompt)) > 0),
  seed bigint not null check (seed between 0 and 4294967295),
  -- What the Video Worker reports once the Video is made.
  width integer check (width > 0),
  height integer check (height > 0),
  frames integer check (frames > 0),
  fps integer check (fps > 0),
  size_bytes bigint check (size_bytes >= 0),
  error text,
  -- <user id>/<video id>.mp4 in the videos bucket, set when the Video is completed.
  file_path text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint videos_running_jobs_have_a_runpod_id check (runpod_job_id is not null or status in ('pending', 'failed')),
  constraint videos_completed_have_a_file check (status <> 'completed' or file_path is not null)
);

-- At most one unfinished Video per User (ADR 0010).
create unique index videos_one_unfinished_per_user on public.videos (user_id)
  where status in ('pending', 'in_queue', 'in_progress');
-- A User's Videos, newest first.
create index videos_user_created_at on public.videos (user_id, created_at desc);
-- The Job follower: unfinished Videos.
create index videos_unfinished on public.videos (created_at)
  where status in ('pending', 'in_queue', 'in_progress');
-- Deleting an Image clears the link on its Videos.
create index videos_source_image_id on public.videos (source_image_id) where source_image_id is not null;

comment on table public.videos is
  'One row per Video Job. Users store new pending rows only through create_pending_video(), record the Runpod '
  'Job id once, and read their own rows; everything else is the server''s (service key).';

-- 2. Row-level security.
alter table public.videos enable row level security;

revoke all on public.videos from anon, authenticated;
grant select on public.videos to authenticated;
grant update (runpod_job_id) on public.videos to authenticated;

create policy "Users read their own Videos"
  on public.videos for select to authenticated
  using (user_id = (select auth.uid()));

create policy "Users record the Runpod Job id of their new Video"
  on public.videos for update to authenticated
  using (
    user_id = (select auth.uid())
    and status = 'pending'
    and runpod_job_id is null
  )
  with check (
    user_id = (select auth.uid())
    and status = 'pending'
    and runpod_job_id is not null
  );

-- 3. Store a new Video.
-- Returns {allowed: true, video} or {allowed: false, reason}, where reason is 'source_image' (not the
-- caller's own completed Image) or 'unfinished' (the caller already has an unfinished Video).
create function public.create_pending_video(
  id uuid,
  source_image_id uuid,
  prompt text,
  seed bigint
) returns jsonb
  language plpgsql security definer set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  stored public.videos;
begin
  if me is null then
    raise exception 'Not signed in.' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.images i
    where i.id = create_pending_video.source_image_id and i.user_id = me and i.status = 'completed'
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'source_image');
  end if;

  -- One new Video at a time for the whole site, until this transaction ends, so parallel requests can't
  -- both pass the checks below.
  perform pg_advisory_xact_lock(hashtext('public.create_pending_video'));

  if exists (
    select 1 from public.videos v
    where v.user_id = me and v.status in ('pending', 'in_queue', 'in_progress')
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'unfinished');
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
  'an unfinished Video. Returns only the caller''s own row.';

revoke execute on function public.create_pending_video from public, anon;
grant execute on function public.create_pending_video to authenticated;

-- 4. The bucket.
insert into storage.buckets (id, name, public, allowed_mime_types, file_size_limit)
values ('videos', 'videos', false, array['video/mp4'], 52428800)
on conflict (id) do nothing;

create policy "Users read their own Video files"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'videos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
