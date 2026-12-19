begin;

-- Apply after the regional-routing migration, using the coordinated cutover.
create table public.regional_drive_jobs (
  id uuid primary key default gen_random_uuid(),
  defect_id text not null,
  division_id uuid not null references public.divisions(id) on delete restrict,
  filename text not null,
  previous_file_id text,
  previous_file_url text,
  pdf_base64 text,
  sha256 text not null,
  created_by uuid references auth.users(id) on delete set null,
  state text not null default 'pending' check (state in ('pending', 'running', 'partial', 'complete')),
  claim_token uuid,
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create unique index regional_drive_one_open_job on public.regional_drive_jobs (defect_id)
  where state <> 'complete';
create table public.regional_drive_job_targets (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.regional_drive_jobs(id),
  name text not null,
  folder_id text not null,
  file_id text unique,
  state text not null default 'pending' check (state in ('pending', 'unknown', 'confirmed')),
  unique (job_id, folder_id)
);
alter table public.regional_drive_jobs enable row level security;
alter table public.regional_drive_job_targets enable row level security;
revoke all on public.regional_drive_jobs, public.regional_drive_job_targets from public, anon, authenticated;
grant select (id, defect_id, division_id, state, created_at, completed_at) on public.regional_drive_jobs to authenticated;
grant select (id, job_id, name, state) on public.regional_drive_job_targets to authenticated;
grant select on public.regional_drive_jobs, public.regional_drive_job_targets to service_role;

create function public.can_save_regional_drive_defect(p_actor uuid, p_defect_id text) returns boolean
language sql stable security definer set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.defects d
    where d.id::text = p_defect_id
      and exists (select 1 from public.user_roles where user_id = p_actor and role = 'admin')
      and (
        exists (select 1 from public.user_divisions ud where ud.user_id = p_actor and ud.division_id = d.division_id)
        or exists (select 1 from public.plant_assets pa
          join public.plant_asset_divisions pad on pad.asset_id = pa.id
          join public.user_divisions ud on ud.division_id = pad.division_id and ud.user_id = p_actor
          where pa.asset_code = d.asset)
      )
  );
$$;
revoke all on function public.can_save_regional_drive_defect(uuid,text) from public, anon, authenticated;
grant execute on function public.can_save_regional_drive_defect(uuid,text) to service_role;
create function public.can_view_regional_drive_defect(p_defect_id text) returns boolean
language sql stable security definer set search_path = pg_catalog, public
as $$ select public.can_save_regional_drive_defect(auth.uid(), p_defect_id); $$;
revoke all on function public.can_view_regional_drive_defect(text) from public, anon, authenticated;
grant execute on function public.can_view_regional_drive_defect(text) to authenticated;
create policy regional_drive_jobs_admin_read on public.regional_drive_jobs for select to authenticated
  using (public.can_view_regional_drive_defect(defect_id));
create policy regional_drive_targets_admin_read on public.regional_drive_job_targets for select to authenticated
  using (exists (select 1 from public.regional_drive_jobs j where j.id = job_id
    and public.can_view_regional_drive_defect(j.defect_id)));

create function public.start_regional_drive_job(
  p_actor uuid, p_defect_id text, p_filename text, p_pdf_base64 text, p_sha256 text,
  p_targets jsonb, p_new_report boolean, p_division uuid, p_expected_ids uuid[], p_expected_fallback boolean
) returns uuid language plpgsql security definer set search_path = pg_catalog, public
as $$
declare
  existing public.regional_drive_jobs%rowtype;
  job_id uuid;
  defect_region uuid;
  defect_status text;
  old_file_id text;
  old_file_url text;
  target jsonb;
begin
  if not public.can_save_regional_drive_defect(p_actor, p_defect_id) then raise exception 'Forbidden'; end if;
  if p_defect_id is null or p_defect_id = '' or p_new_report is null then raise exception 'Invalid request'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_defect_id, 1280199765));
  select * into existing from public.regional_drive_jobs where defect_id = p_defect_id and state <> 'complete'
    order by created_at desc limit 1;
  if found then return existing.id; end if;
  if not p_new_report and exists (select 1 from public.regional_drive_jobs where defect_id = p_defect_id) then
    raise exception 'Explicit new report confirmation required';
  end if;
  select division_id, status, drive_file_id, drive_file_url into defect_region, defect_status, old_file_id, old_file_url
    from public.defects where id::text = p_defect_id for update;
  if not found or defect_region is null or defect_region is distinct from p_division or defect_status is distinct from 'Completed' then
    raise exception 'Defect is not eligible or region changed';
  end if;
  perform pg_advisory_xact_lock(1280199765, 3);
  if p_expected_ids is null or p_expected_fallback is null or
     array(select id from public.regional_drive_destinations where division_id = defect_region order by id)
       <> array(select id from unnest(p_expected_ids) as id order by id) or
     coalesce((select use_global_fallback from public.regional_drive_settings where division_id = defect_region), false)
       <> p_expected_fallback then raise exception 'Drive configuration changed'; end if;
  if p_filename is null or length(p_filename) not between 1 and 255 or
     p_pdf_base64 is null or length(p_pdf_base64) not between 1 and 40000000 or
     p_sha256 !~ '^[0-9a-f]{64}$' or p_targets is null or jsonb_typeof(p_targets) <> 'array' or
     jsonb_array_length(p_targets) not between 1 and 100 then raise exception 'Invalid report'; end if;
  insert into public.regional_drive_jobs(defect_id, division_id, filename, previous_file_id, previous_file_url, pdf_base64, sha256, created_by)
    values (p_defect_id, defect_region, p_filename, old_file_id, old_file_url, p_pdf_base64, p_sha256, p_actor) returning id into job_id;
  for target in select value from jsonb_array_elements(p_targets) loop
    if length(btrim(target->>'name')) not between 1 and 100 or
       (target->>'folderId') !~ '^[A-Za-z0-9_-]+$' then raise exception 'Invalid destination'; end if;
    insert into public.regional_drive_job_targets(job_id, name, folder_id)
      values (job_id, btrim(target->>'name'), target->>'folderId');
  end loop;
  return job_id;
end;
$$;

create function public.claim_regional_drive_job(p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public
as $$
declare job public.regional_drive_jobs%rowtype; new_token uuid := gen_random_uuid();
begin
  select * into job from public.regional_drive_jobs where id = p_job_id for update;
  if not found then raise exception 'Job not found'; end if;
  if job.state = 'complete' then return jsonb_build_object('state', 'complete'); end if;
  if job.state = 'running' and job.claimed_at >= now() - interval '15 minutes' then
    return jsonb_build_object('state', 'busy');
  end if;
  update public.regional_drive_jobs set state = 'running', claim_token = new_token, claimed_at = now() where id = job.id;
  return jsonb_build_object('state', 'claimed', 'id', job.id, 'token', new_token,
    'filename', job.filename, 'pdf_base64', job.pdf_base64, 'sha256', job.sha256,
    'targets', (select jsonb_agg(jsonb_build_object('id', id, 'folder_id', folder_id, 'file_id', file_id, 'state', state) order by id)
      from public.regional_drive_job_targets where job_id = job.id));
end;
$$;

create function public.reserve_regional_drive_file(p_job_id uuid, p_token uuid, p_target_id uuid, p_file_id text)
returns boolean language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  if p_file_id is null or p_file_id !~ '^[A-Za-z0-9_-]+$' then raise exception 'Invalid file ID'; end if;
  perform 1 from public.regional_drive_jobs where id = p_job_id and state = 'running' and claim_token = p_token for update;
  if not found then return false; end if;
  update public.regional_drive_job_targets set file_id = p_file_id
    where id = p_target_id and job_id = p_job_id and file_id is null and state <> 'confirmed';
  return found;
end;
$$;

create function public.finish_regional_drive_target(p_job_id uuid, p_token uuid, p_target_id uuid, p_state text)
returns boolean language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  if p_state not in ('confirmed', 'unknown') then raise exception 'Invalid state'; end if;
  perform 1 from public.regional_drive_jobs where id = p_job_id and state = 'running' and claim_token = p_token for update;
  if not found then return false; end if;
  update public.regional_drive_job_targets set state = p_state
    where id = p_target_id and job_id = p_job_id and file_id is not null and state <> 'confirmed';
  return found;
end;
$$;

create function public.finish_regional_drive_job(p_job_id uuid, p_token uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public
as $$
declare job public.regional_drive_jobs%rowtype; total integer; confirmed integer; first_file text; actor_email text;
begin
  select * into job from public.regional_drive_jobs
    where id = p_job_id and state = 'running' and claim_token = p_token for update;
  if not found then raise exception 'Drive job claim lost'; end if;
  select count(*), count(*) filter (where state = 'confirmed'),
    (array_agg(file_id order by id) filter (where state = 'confirmed'))[1]
    into total, confirmed, first_file from public.regional_drive_job_targets where job_id = job.id;
  if total > 0 and confirmed = total then
    update public.defects set drive_file_id = first_file, drive_file_url = 'https://drive.google.com/file/d/' || first_file || '/view'
      where id::text = job.defect_id and division_id = job.division_id and status = 'Completed';
    if not found then raise exception 'Defect missing or changed during Drive save'; end if;
    select email into actor_email from auth.users where id = job.created_by;
    insert into public.defect_activity(defect_id, message, performed_by)
      select id, 'PDF report saved to Google Drive: ' || job.filename, coalesce(actor_email, 'Admin Portal')
      from public.defects where id::text = job.defect_id;
    update public.regional_drive_jobs set state = 'complete', completed_at = now(), pdf_base64 = null,
      claim_token = null where id = job.id;
  else
    update public.regional_drive_jobs set state = 'partial', claim_token = null where id = job.id;
  end if;
  return jsonb_build_object('complete', total > 0 and confirmed = total, 'confirmed', confirmed, 'total', total,
    'destinations', (select jsonb_agg(jsonb_build_object('name', name, 'state', state) order by name)
      from public.regional_drive_job_targets where job_id = job.id));
end;
$$;

create function public.release_regional_drive_job(p_job_id uuid, p_token uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  update public.regional_drive_jobs set state = 'partial', claim_token = null
    where id = p_job_id and state = 'running' and claim_token = p_token;
  return found;
end;
$$;
revoke all on function public.start_regional_drive_job(uuid,text,text,text,text,jsonb,boolean,uuid,uuid[],boolean) from public, anon, authenticated;
revoke all on function public.claim_regional_drive_job(uuid) from public, anon, authenticated;
revoke all on function public.reserve_regional_drive_file(uuid,uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.finish_regional_drive_target(uuid,uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.finish_regional_drive_job(uuid,uuid) from public, anon, authenticated;
revoke all on function public.release_regional_drive_job(uuid,uuid) from public, anon, authenticated;
grant execute on function public.start_regional_drive_job(uuid,text,text,text,text,jsonb,boolean,uuid,uuid[],boolean) to service_role;
grant execute on function public.claim_regional_drive_job(uuid) to service_role;
grant execute on function public.reserve_regional_drive_file(uuid,uuid,uuid,text) to service_role;
grant execute on function public.finish_regional_drive_target(uuid,uuid,uuid,text) to service_role;
grant execute on function public.finish_regional_drive_job(uuid,uuid) to service_role;
grant execute on function public.release_regional_drive_job(uuid,uuid) to service_role;

commit;
