-- A Job counts against the User limit and the Site limit from the moment it is stored, not when Runpod
-- accepts it, so the record is named for what it does.

alter table public.accepted_jobs rename to counted_jobs;
alter index public.accepted_jobs_pkey rename to counted_jobs_pkey;
alter index public.accepted_jobs_user_created_at rename to counted_jobs_user_created_at;
alter index public.accepted_jobs_created_at rename to counted_jobs_created_at;
alter table public.counted_jobs rename constraint accepted_jobs_user_id_fkey to counted_jobs_user_id_fkey;

comment on table public.counted_jobs is
  'One record per Job, for the User and Site limits. Survives the Image row. Only the database writes it.';

alter function public.record_accepted_job() rename to record_counted_job;
alter trigger images_record_accepted_jobs on public.images rename to images_record_counted_jobs;

create or replace function public.record_counted_job() returns trigger
  language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.counted_jobs (image_id, user_id, created_at, refused)
  values (new.id, new.user_id, new.created_at, new.status = 'failed' and new.runpod_job_id is null)
  on conflict (image_id) do nothing;
  return null;
end;
$$;

create or replace function public.uncount_refused_job() returns trigger
  language plpgsql security definer set search_path = ''
as $$
begin
  update public.counted_jobs set refused = true where image_id = new.id;
  return null;
end;
$$;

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

  perform pg_advisory_xact_lock(hashtext('public.create_pending_job'));

  select count(*) into user_count
  from public.counted_jobs c
  where c.user_id = me and not c.refused and c.created_at > window_start;

  if user_count >= allowed_per_user then
    select c.created_at + interval '24 hours' into leaves_window
    from public.counted_jobs c
    where c.user_id = me and not c.refused and c.created_at > window_start
    order by c.created_at
    offset user_count - allowed_per_user
    limit 1;
    return jsonb_build_object('allowed', false, 'limit', 'user', 'retry_at', leaves_window);
  end if;

  select count(*) into site_count
  from public.counted_jobs c
  where not c.refused and c.created_at > window_start;

  if site_count >= allowed_for_site then
    select c.created_at + interval '24 hours' into leaves_window
    from public.counted_jobs c
    where not c.refused and c.created_at > window_start
    order by c.created_at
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
