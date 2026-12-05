-- Users delete their own finished Videos (spec #92, ticket #98): DELETE /api/videos/<id> acts as the
-- signed-in User (ADR 0001), as DELETE /api/images/<id> does, so row-level security and the Storage policy
-- decide what it may delete.
--
-- 1. A User may delete their own row once the Video is finished (completed, failed or cancelled). An
--    unfinished Video stays: Cancel is for those, and the Job follower still has to see it through.
-- 2. A User may delete files in their own folder of the videos bucket, unless the file belongs to an
--    unfinished Video of theirs. An unfinished Video's row has no file_path yet, so the file is matched by
--    its fixed path, <user id>/<video id>.mp4, which the Video Worker may already have uploaded to.
-- The record in counted_videos is kept apart from the row, so a deleted Video still counts against the
-- User and Site Video limits for its 24 hours.

-- 1. Rows.
grant delete on public.videos to authenticated;

create policy "Users delete their own finished Videos"
  on public.videos for delete to authenticated
  using (
    user_id = (select auth.uid())
    and status in ('completed', 'failed', 'cancelled')
  );

-- 2. Files, at <user id>/<video id>.mp4.
create policy "Users delete their own Video files"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'videos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and not exists (
      select 1 from public.videos v
      where v.user_id = (select auth.uid())
        and storage.objects.name = v.user_id::text || '/' || v.id::text || '.mp4'
        and v.status in ('pending', 'in_queue', 'in_progress')
    )
  );

comment on table public.videos is
  'One row per Video Job. Users store new pending rows only through create_pending_video(), record the Runpod '
  'Job id once, read their own rows and delete their own finished ones; everything else is the server''s '
  '(service key).';
