-- Run only against an isolated test database with the admission SQL applied.
begin;

do $$
declare
  v_id uuid := gen_random_uuid();
  v_result text;
  i integer;
begin
  if has_function_privilege('anon', 'public.admit_contracts_asset_lookup(uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.admit_contracts_asset_lookup(uuid)', 'execute')
    or not has_function_privilege('service_role', 'public.admit_contracts_asset_lookup(uuid)', 'execute')
    or has_schema_privilege('service_role', 'contracts_asset_lookup_private', 'usage')
  then
    raise exception 'Unexpected admission privileges';
  end if;

  if public.admit_contracts_asset_lookup(v_id) <> 'allowed'
    or public.admit_contracts_asset_lookup(v_id) <> 'replay'
  then
    raise exception 'Admission replay protection failed';
  end if;

  for i in 1..119 loop
    v_result := public.admit_contracts_asset_lookup(gen_random_uuid());
    if v_result <> 'allowed' then
      raise exception 'Admission rejected before the rate limit';
    end if;
  end loop;
  if public.admit_contracts_asset_lookup(gen_random_uuid()) <> 'rate_limited'
    or public.admit_contracts_asset_lookup(v_id) <> 'replay'
  then
    raise exception 'Admission rate limit failed';
  end if;

  update contracts_asset_lookup_private.admissions
    set admitted_at = clock_timestamp() - interval '11 minutes';
  v_result := public.admit_contracts_asset_lookup(gen_random_uuid());
  if v_result <> 'allowed'
    or (select count(*) from contracts_asset_lookup_private.admissions) <> 1
  then
    raise exception 'Admission expiry cleanup failed';
  end if;
end;
$$;

rollback;
