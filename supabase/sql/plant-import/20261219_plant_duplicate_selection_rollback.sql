-- Apply explicitly after review; never use db push.
begin;
create temporary table plant_duplicate_deployer_grants on commit drop as
select
  pg_has_role(current_user, 'plant_import_executor', 'SET') as can_set,
  pg_has_role(current_user, 'plant_import_executor', 'USAGE') as can_inherit,
  (select jsonb_agg(jsonb_build_array(a.grantor, a.admin_option, a.inherit_option, a.set_option) order by a.grantor)
   from pg_auth_members a where a.roleid = 'plant_import_executor'::regrole and a.member = current_user::regrole) as memberships,
  (select jsonb_build_array(a.admin_option, a.inherit_option, a.set_option)
   from pg_auth_members a where a.roleid = 'plant_import_executor'::regrole
     and a.member = current_user::regrole and a.grantor = current_user::regrole) as own_membership;
do $$
begin
  if not (select can_set and can_inherit from plant_duplicate_deployer_grants) then
    grant plant_import_executor to current_user with inherit true, set true granted by current_user;
  end if;
end;
$$;

create or replace function public.confirm_plant_import_legacy(p_reference uuid, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  previous public.plant_import_history%rowtype;
  checked jsonb;
  selected jsonb;
  changes jsonb := '[]'::jsonb;
  report jsonb := '[]'::jsonb;
  input_row jsonb;
  checked_row jsonb;
  result_row jsonb;
  reasons jsonb;
  existing jsonb;
  same boolean;
  recorded_at timestamptz;
  reconciliation jsonb := coalesce(
    nullif(current_setting('plant_import.reconciliation', true), '')::jsonb,
    '{"regions":[],"suppliers":[],"plant_types":[]}'::jsonb
  );
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Not authorised' using errcode = '42501'; end if;
  if p_reference is null or jsonb_typeof(p_rows) is distinct from 'array'
    or octet_length(p_rows::text) > 1000000 or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Import needs a reference and between 1 and 500 rows within the size limit';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_rows) r, lateral jsonb_object_keys(r) k
    where k not in ('row_number', 'asset_code', 'description', 'serial_number', 'machine_reg',
      'divisions', 'supplier', 'plant_type', 'original_asset_code', 'action', 'expected', 'fields', 'add_divisions', 'input_errors')
  ) or exists (
    select 1 from jsonb_array_elements(p_rows) r, lateral jsonb_object_keys(coalesce(r->'fields', '{}'::jsonb)) k
    where k not in ('description', 'serial_number', 'machine_reg', 'supplier', 'plant_type')
  ) or exists (
    select 1 from jsonb_array_elements(p_rows) r, lateral jsonb_each(coalesce(r->'fields', '{}'::jsonb)) f,
      lateral jsonb_object_keys(f.value) k where k not in ('action', 'value')
  ) or exists (
    select 1 from jsonb_array_elements(p_rows) r, lateral jsonb_object_keys(coalesce(r->'expected', '{}'::jsonb)) k
    where k not in ('id', 'asset_code', 'description', 'serial_number', 'machine_reg', 'supplier', 'plant_type',
      'is_active', 'division_ids', 'division_names')
  ) then raise exception 'Unexpected import data'; end if;
  perform set_config('lock_timeout', '2s', true);
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  select * into previous from public.plant_import_history where reference = p_reference;
  if found then
    if previous.actor_id <> auth.uid() or previous.request_rows is distinct from p_rows
      or previous.reconciliation is distinct from reconciliation then
      raise exception 'Import reference already used for a different request' using errcode = '23505';
    end if;
    return previous.report;
  end if;
  recorded_at := clock_timestamp();
  lock table public.divisions in share mode;
  lock table public.plant_assets in share row exclusive mode;
  lock table public.plant_asset_divisions in share row exclusive mode;
  checked := public.preview_plant_import(p_rows, false);
  select coalesce(jsonb_agg(value order by ordinality), '[]'::jsonb) into selected
  from jsonb_array_elements(p_rows) with ordinality
  where value->>'action' in ('create', 'update');
  if exists (select 1 from jsonb_array_elements(p_rows) r where coalesce(r->>'action', '') not in ('create', 'update', 'exclude')) then
    raise exception 'Invalid import action';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_rows) with ordinality i(value, pos)
    join jsonb_array_elements(checked) with ordinality c(value, pos) using (pos)
    where i.value->>'action' <> 'exclude'
      and (jsonb_array_length(c.value->'errors') > 0 or (c.value->>'duplicate')::boolean)
  ) then raise exception 'Import changed or contains invalid rows; preview it again'; end if;
  if jsonb_array_length(selected) > 0 then
    changes := public.reconcile_plant_import(selected, p_reference);
  end if;
  for input_row, checked_row in
    select i.value, c.value from jsonb_array_elements(p_rows) with ordinality i(value, pos)
    join jsonb_array_elements(checked) with ordinality c(value, pos) using (pos)
  loop
    if input_row->>'action' <> 'exclude' then
      select value into result_row from jsonb_array_elements(changes)
        where value->>'row_number' = input_row->>'row_number';
      if result_row is null then raise exception 'Missing reconciliation result'; end if;
    else
      existing := checked_row->'existing_asset';
      if coalesce((existing->>'is_active')::boolean, false)
        and input_row->'expected' is distinct from existing then
        raise exception 'Existing asset changed or is unavailable; preview it again';
      end if;
      same := coalesce((checked_row->>'existing')::boolean, false)
        and coalesce((existing->>'is_active')::boolean, false)
        and coalesce(nullif(checked_row->>'description', ''), checked_row->>'asset_code') = coalesce(existing->>'description', '')
        and nullif(checked_row->>'serial_number', '') is not distinct from nullif(existing->>'serial_number', '')
        and nullif(checked_row->>'machine_reg', '') is not distinct from nullif(existing->>'machine_reg', '')
        and nullif(checked_row->>'supplier', '') is not distinct from nullif(existing->>'supplier', '')
        and nullif(checked_row->>'plant_type', '') is not distinct from nullif(existing->>'plant_type', '')
        and (checked_row->'division_ids') <@ (existing->'division_ids')
        and (checked_row->'division_ids') @> (existing->'division_ids');
      reasons := checked_row->'errors';
      if (checked_row->>'duplicate')::boolean then reasons := reasons || '["Duplicate Asset ID in workbook"]'::jsonb; end if;
      if coalesce((checked_row->>'existing')::boolean, false) and not coalesce((existing->>'is_active')::boolean, false) then
        reasons := reasons || '["Existing inactive machinery"]'::jsonb;
      end if;
      if jsonb_array_length(reasons) = 0 then
        reasons := jsonb_build_array(case when same then 'Exact existing values; skipped' else 'Excluded by administrator' end);
      end if;
      result_row := jsonb_build_object(
        'row_number', checked_row->'row_number', 'asset_code', checked_row->'asset_code',
        'uploaded_asset_code', coalesce(input_row->>'original_asset_code', checked_row->>'asset_code'),
        'outcome', case when same and jsonb_array_length(checked_row->'errors') = 0
          and not (checked_row->>'duplicate')::boolean then 'exact_duplicate' else 'excluded' end,
        'reasons', reasons, 'before', existing,
        'uploaded', jsonb_build_object('description', checked_row->'description', 'serial_number', checked_row->'serial_number',
          'machine_reg', checked_row->'machine_reg', 'supplier', checked_row->'supplier', 'plant_type', checked_row->'plant_type', 'divisions', input_row->'divisions'),
        'decisions', input_row->'fields'
      );
    end if;
    report := report || jsonb_build_array(result_row || jsonb_build_object(
      'uploaded_asset_code', coalesce(input_row->>'original_asset_code', checked_row->>'asset_code'),
      'batch_id', p_reference, 'actor_id', auth.uid(), 'recorded_at', recorded_at,
      'uploaded', jsonb_build_object('description', checked_row->'description', 'serial_number', checked_row->'serial_number',
        'machine_reg', checked_row->'machine_reg', 'supplier', checked_row->'supplier', 'plant_type', checked_row->'plant_type', 'divisions', input_row->'divisions')
    ));
  end loop;
  insert into public.plant_import_history(reference, occurred_at, actor_id, request_rows, report, reconciliation)
    values (p_reference, recorded_at, auth.uid(), p_rows, report, reconciliation);
  return report;
end;
$$;
drop function public.confirm_plant_import_with_duplicates(uuid, jsonb, jsonb, jsonb);
create or replace function public.plant_import_enrich_history_insert()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  source_rows jsonb := nullif(current_setting('plant_import.original_rows', true), '')::jsonb;
begin
  if source_rows is not null then
    new.request_rows := source_rows;
    new.report := public.plant_import_enrich_confirmation_report(new.report, source_rows);
  end if;
  return new;
end;
$$;
do $$
declare
  original record;
  current_memberships jsonb;
begin
  select * into original from plant_duplicate_deployer_grants;
  if not (original.can_set and original.can_inherit) then
    if original.own_membership is null then
      revoke plant_import_executor from current_user granted by current_user;
    else
      execute format('grant plant_import_executor to %I with admin %s, inherit %s, set %s granted by current_user',
        current_user, original.own_membership->>0, original.own_membership->>1, original.own_membership->>2);
    end if;
  end if;
  select jsonb_agg(jsonb_build_array(a.grantor, a.admin_option, a.inherit_option, a.set_option) order by a.grantor)
    into current_memberships from pg_auth_members a
    where a.roleid = 'plant_import_executor'::regrole and a.member = current_user::regrole;
  if current_memberships is distinct from original.memberships then
    raise exception 'Existing deployment role grants changed';
  end if;
end;
$$;
commit;
