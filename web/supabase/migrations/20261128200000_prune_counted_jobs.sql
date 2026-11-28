-- Prunes counted Jobs that have left the 24-hour window, measured on the database's clock like
-- create_pending_job(). The Job follower calls it with the service key.

create function public.prune_counted_jobs(only_user uuid default null) returns void
  language sql security definer set search_path = ''
as $$
  delete from public.counted_jobs
  where created_at <= now() - interval '24 hours'
    and (only_user is null or user_id = only_user);
$$;

revoke execute on function public.prune_counted_jobs from public, anon, authenticated;
grant execute on function public.prune_counted_jobs to service_role;
