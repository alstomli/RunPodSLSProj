-- The Site limit (spec #31, ticket #36): create_pending_job() also counts the Jobs from all Users together
-- in the same 24-hour window, and refuses the next Job from any User once there are as many as the Site
-- limit. Only the count and a time come back, never another User's data.
--
-- Replaces the function from 20261128120500_job_limits.sql with the same signature, so its grants stay.

create or replace function public.create_pending_job(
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
  allowed_for_site integer;
  user_count integer;
  site_count integer;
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
  allowed_for_site := least(site_limit, configured.site_limit);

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

  select count(*) into site_count
  from public.accepted_jobs a
  where not a.refused and a.created_at > window_start;

  if site_count >= allowed_for_site then
    select a.created_at + interval '24 hours' into leaves_window
    from public.accepted_jobs a
    where not a.refused and a.created_at > window_start
    order by a.created_at
    offset site_count - allowed_for_site
    limit 1;
    return jsonb_build_object('allowed', false, 'limit', 'site', 'retry_at', leaves_window);
  end if;

  insert into public.images (id, user_id, status, prompt, width, height, steps, guidance, seed, created_at)
  values (id, me, 'pending', prompt, width, height, steps, guidance, seed, started)
  returning * into stored;
  return jsonb_build_object('allowed', true, 'image', to_jsonb(stored));
end;
$$;

comment on function public.create_pending_job is
  'Stores a new pending Job for the signed-in User if it is within the User limit and the Site limit; otherwise '
  'says which limit was hit and when to try again. Returns only the caller''s own row, counts and times.';
