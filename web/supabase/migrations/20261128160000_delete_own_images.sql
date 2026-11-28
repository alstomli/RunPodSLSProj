-- Users delete their own finished Images (spec #31, ticket #34): DELETE /api/images/<id> acts as the
-- signed-in User (ADR 0001), so row-level security and the Storage policy decide what it may delete.
--
-- 1. A User may delete their own row once the Job is finished (completed, failed or cancelled). An
--    unfinished Job (pending, in queue, in progress) stays: Cancel is for those, and the Job follower
--    still has to see it through.
-- 2. A User may delete files in their own folder of the images bucket, unless the file still belongs to
--    an unfinished Job of theirs.
-- The record in accepted_jobs is kept apart from the row, so deleting an Image still counts against the
-- User and Site limits for its 24 hours.

-- 1. Rows.
grant delete on public.images to authenticated;

create policy "Users delete their own finished Images"
  on public.images for delete to authenticated
  using (
    user_id = (select auth.uid())
    and status in ('completed', 'failed', 'cancelled')
  );

-- 2. Files, at <user id>/<image id>.png.
create policy "Users delete their own Image files"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and not exists (
      select 1 from public.images i
      where i.file_path = storage.objects.name
        and i.status in ('pending', 'in_queue', 'in_progress')
    )
  );

comment on table public.images is
  'One row per Job/Image. Users store new pending rows only through create_pending_job(), record the Runpod '
  'Job id (or the refusal) once, read their own rows and delete their own finished ones; everything else is the '
  'Job follower''s (service key).';
