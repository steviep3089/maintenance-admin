begin;

create schema contracts_asset_lookup_private;

create table contracts_asset_lookup_private.admissions (
  request_id uuid primary key,
  admitted_at timestamptz not null default clock_timestamp()
);

create index asset_lookup_admissions_time_idx
  on contracts_asset_lookup_private.admissions (admitted_at);

create function public.admit_contracts_asset_lookup(p_request_id uuid)
returns text
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_now timestamptz;
begin
  if p_request_id is null then
    raise exception 'request id is required';
  end if;

  perform pg_advisory_xact_lock(1835361132, 1634956404);
  v_now := clock_timestamp();
  delete from contracts_asset_lookup_private.admissions
    where admitted_at < v_now - interval '10 minutes';

  if exists (
    select 1 from contracts_asset_lookup_private.admissions
    where request_id = p_request_id
  ) then
    return 'replay';
  end if;

  if (
    select count(*) from contracts_asset_lookup_private.admissions
    where admitted_at > v_now - interval '1 minute'
  ) >= 120 then
    return 'rate_limited';
  end if;

  insert into contracts_asset_lookup_private.admissions (request_id, admitted_at)
    values (p_request_id, v_now);
  return 'allowed';
end;
$$;

alter function public.admit_contracts_asset_lookup(uuid) owner to postgres;
revoke all on function public.admit_contracts_asset_lookup(uuid) from public, anon, authenticated;
grant execute on function public.admit_contracts_asset_lookup(uuid) to service_role;

do $$
begin
  if has_function_privilege('anon', 'public.admit_contracts_asset_lookup(uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.admit_contracts_asset_lookup(uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.admit_contracts_asset_lookup(uuid)', 'execute')
    or exists (
      select 1
      from pg_proc p
      cross join lateral aclexplode(p.proacl) a
      where p.oid = 'public.admit_contracts_asset_lookup(uuid)'::regprocedure
        and a.grantee not in (p.proowner, 'service_role'::regrole)
    )
  then
    raise exception 'Unexpected asset lookup admission function privileges';
  end if;
end;
$$;

commit;
