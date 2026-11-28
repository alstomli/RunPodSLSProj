-- A refused Job stops counting against the limits, so only the server (service key) may record a refusal.

revoke update (status, error, finished_at) on public.images from authenticated;

drop policy "Users record how their new Job was sent" on public.images;

create policy "Users record the Runpod Job id of their new Job"
  on public.images for update to authenticated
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

comment on table public.images is
  'One row per Job/Image. Users store new pending rows only through create_pending_job(), record the Runpod '
  'Job id once, read their own rows and delete their own finished ones; everything else, Runpod''s refusal '
  'included, is the server''s (service key).';
