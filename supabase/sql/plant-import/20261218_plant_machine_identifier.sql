-- Apply explicitly after review; never use db push.
begin;

do $$
begin
  if to_regclass('public.plant_assets_normalized_asset_code_unique') is null then
    raise exception 'Plant import requires the normalized Asset ID unique index';
  end if;
end;
$$;

alter table public.plant_assets add column machine_identifier text;

create function public.plant_assets_reject_na_identifiers()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  field_name text;
  new_value text;
  old_values jsonb;
  new_values jsonb := to_jsonb(new);
begin
  if tg_op = 'UPDATE' then
    old_values := to_jsonb(old);
  end if;
  foreach field_name in array array['asset_code', 'machine_identifier', 'serial_number', 'machine_reg'] loop
    new_value := new_values->>field_name;
    if upper(regexp_replace(coalesce(new_value, ''), '\s+', '', 'g')) = 'N/A'
      and (tg_op = 'INSERT' or (old_values->>field_name) is distinct from new_value) then
      raise exception 'N/A is not a valid % identifier', field_name;
    end if;
  end loop;
  return new;
end;
$$;
revoke all on function public.plant_assets_reject_na_identifiers() from public, anon, authenticated, service_role;
create trigger plant_assets_reject_na_identifiers
  before insert or update of asset_code, machine_identifier, serial_number, machine_reg
  on public.plant_assets
  for each row execute function public.plant_assets_reject_na_identifiers();

create sequence public.plant_asset_id_reference_seq as bigint minvalue 1 start with 1;
revoke all on sequence public.plant_asset_id_reference_seq from public, anon, authenticated, service_role;
grant usage, select on sequence public.plant_asset_id_reference_seq to plant_import_executor;

create temporary table plant_identifier_apply_privileges on commit drop as
select
  pg_has_role(current_user, 'plant_import_executor', 'SET') as can_set,
  pg_has_role(current_user, 'plant_import_executor', 'USAGE') as can_inherit,
  has_schema_privilege('plant_import_executor', 'public', 'CREATE') as can_create,
  (select jsonb_agg(jsonb_build_array(a.grantor, a.admin_option, a.inherit_option, a.set_option) order by a.grantor)
   from pg_auth_members a where a.roleid = 'plant_import_executor'::regrole and a.member = current_user::regrole) as memberships,
  (select jsonb_build_array(a.admin_option, a.inherit_option, a.set_option)
   from pg_auth_members a where a.roleid = 'plant_import_executor'::regrole
     and a.member = current_user::regrole and a.grantor = current_user::regrole) as own_membership,
  (select jsonb_agg(jsonb_build_array(x.grantor, x.grantee, x.privilege_type, x.is_grantable)
                    order by x.grantor, x.grantee, x.privilege_type, x.is_grantable)
   from pg_namespace n, lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) x
   where n.nspname = 'public') as schema_grants;

do $$
begin
  if not (select can_set and can_inherit from plant_identifier_apply_privileges) then
    grant plant_import_executor to current_user with inherit true, set true granted by current_user;
  end if;
  if not (select can_create from plant_identifier_apply_privileges) then
    grant create on schema public to plant_import_executor;
  end if;
end;
$$;

do $$
declare
  highest numeric;
begin
  select max(substring(btrim(asset_code) from '^[Aa][Uu][Tt][Oo]-([0-9]+)$')::numeric)
    into highest
  from public.plant_assets
  where btrim(asset_code) ~* '^AUTO-[0-9]+$';
  if highest > 9223372036854775807 then
    raise exception 'Existing AUTO Asset ID is outside the supported sequence range';
  elsif highest is null then
    perform setval('public.plant_asset_id_reference_seq', 1, false);
  else
    perform setval('public.plant_asset_id_reference_seq', highest::bigint, true);
  end if;
end;
$$;

create function public.plant_import_normalize_identifier(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select lower(regexp_replace(btrim(coalesce(p_value, '')), '\s+', '', 'g'))
$$;
revoke all on function public.plant_import_normalize_identifier(text) from public, anon, authenticated, service_role;
grant execute on function public.plant_import_normalize_identifier(text) to plant_import_executor, current_user;

alter function public.preview_plant_import(jsonb, boolean) rename to preview_plant_import_legacy;
revoke all on function public.preview_plant_import_legacy(jsonb, boolean) from public, anon, authenticated, service_role;

create function public.plant_import_enrich_preview(p_rows jsonb, p_preview jsonb, p_include_candidates boolean)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  source_rows jsonb;
  item jsonb;
  source_item jsonb;
  preview_item jsonb;
  existing_asset jsonb;
  candidates jsonb;
  warnings jsonb;
  errors jsonb;
  input_error jsonb;
  result jsonb := '[]'::jsonb;
  v_row_number text;
  v_asset_code text;
  v_serial text;
  v_registration text;
  v_machine text;
  v_existing_id uuid;
  v_internal_confirm boolean := coalesce(current_setting('plant_import.confirm_call', true), '') = 'on';
begin
  source_rows := coalesce(
    nullif(current_setting('plant_import.original_rows', true), '')::jsonb,
    p_rows
  );
  for item, preview_item in
    select i.value, p.value
    from jsonb_array_elements(p_rows) with ordinality i(value, pos)
    join jsonb_array_elements(p_preview) with ordinality p(value, pos) using (pos)
  loop
    v_row_number := item->>'row_number';
    select value into source_item
    from jsonb_array_elements(source_rows)
    where value->>'row_number' = v_row_number
    limit 1;
    source_item := coalesce(source_item, item);
    if source_item ? 'machine_identifier'
      and jsonb_typeof(source_item->'machine_identifier') is distinct from 'string' then
      raise exception 'Invalid machine_identifier; identifiers must be text';
    end if;
    v_asset_code := regexp_replace(coalesce(source_item->>'asset_code', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_serial := regexp_replace(coalesce(source_item->>'serial_number', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_registration := regexp_replace(coalesce(source_item->>'machine_reg', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_machine := regexp_replace(coalesce(source_item->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
    errors := coalesce(preview_item->'errors', '[]'::jsonb);
    warnings := coalesce(preview_item->'warnings', '[]'::jsonb);
    if p_include_candidates then
      select coalesce(jsonb_agg(w.value order by w.ordinality), '[]'::jsonb)
        into warnings
      from jsonb_array_elements(warnings) with ordinality w(value, ordinality)
      where w.value not in (
        '"Potential duplicate serial number"'::jsonb,
        '"Potential duplicate registration"'::jsonb
      );
    end if;
    for input_error in
      select value
      from jsonb_array_elements(coalesce(source_item->'input_errors', '[]'::jsonb))
      where value->>'field' = 'machine_identifier'
    loop
      errors := errors || jsonb_build_array(input_error->>'message');
    end loop;
    if upper(v_asset_code) = 'N/A' then errors := errors || '["N/A is not a valid Asset ID"]'::jsonb; end if;
    if upper(v_serial) = 'N/A' then errors := errors || '["N/A is not a valid serial_number identifier"]'::jsonb; end if;
    if upper(v_registration) = 'N/A' then errors := errors || '["N/A is not a valid machine_reg identifier"]'::jsonb; end if;
    if upper(v_machine) = 'N/A' then errors := errors || '["N/A is not a valid machine_identifier"]'::jsonb; end if;
    if length(v_machine) > 200 then errors := errors || '["machine_identifier exceeds its maximum length"]'::jsonb; end if;

    existing_asset := preview_item->'existing_asset';
    v_existing_id := nullif(existing_asset->>'id', '')::uuid;
    if jsonb_typeof(existing_asset) = 'object' then
      select existing_asset || jsonb_build_object('machine_identifier', p.machine_identifier)
        into existing_asset
      from public.plant_assets p
      where p.id = (existing_asset->>'id')::uuid;
    end if;

    candidates := coalesce(preview_item->'potential_matches', '[]'::jsonb);
    if p_include_candidates and not coalesce((preview_item->>'existing')::boolean, false)
      and v_asset_code <> '' then
      select coalesce(jsonb_agg(to_jsonb(candidate) order by candidate.asset_code), '[]'::jsonb)
        into candidates
      from (
        select distinct p.id, p.asset_code, p.display_name
        from public.plant_assets p
        where p.is_active and (
          (
            public.plant_import_similar_id(v_asset_code, p.asset_code)
            and not (
              btrim(v_asset_code) ~* '^AUTO-[0-9]{6,}$'
              and btrim(p.asset_code) ~* '^AUTO-[0-9]{6,}$'
            )
          )
          or (
            public.plant_import_normalize_identifier(v_serial) <> ''
            and public.plant_import_normalize_identifier(v_serial) in (
              public.plant_import_normalize_identifier(p.serial_number),
              public.plant_import_normalize_identifier(p.machine_reg),
              public.plant_import_normalize_identifier(p.machine_identifier)
            )
          )
          or (
            public.plant_import_normalize_identifier(v_registration) <> ''
            and public.plant_import_normalize_identifier(v_registration) in (
              public.plant_import_normalize_identifier(p.serial_number),
              public.plant_import_normalize_identifier(p.machine_reg),
              public.plant_import_normalize_identifier(p.machine_identifier)
            )
          )
          or (
            public.plant_import_normalize_identifier(v_machine) <> ''
            and public.plant_import_normalize_identifier(v_machine) in (
              public.plant_import_normalize_identifier(p.serial_number),
              public.plant_import_normalize_identifier(p.machine_reg),
              public.plant_import_normalize_identifier(p.machine_identifier)
            )
          )
        )
        order by p.asset_code
        limit 3
      ) candidate;
    end if;
    if p_include_candidates then
      if v_serial <> '' and (
        exists (
          select 1 from public.plant_assets p
          where (v_existing_id is null or p.id <> v_existing_id)
            and public.plant_import_normalize_identifier(v_serial) in (
            public.plant_import_normalize_identifier(p.serial_number),
            public.plant_import_normalize_identifier(p.machine_reg),
            public.plant_import_normalize_identifier(p.machine_identifier)
          )
        )
        or exists (
          select 1 from jsonb_array_elements(source_rows) r
          where r->>'row_number' <> v_row_number and public.plant_import_normalize_identifier(v_serial) in (
            public.plant_import_normalize_identifier(r->>'serial_number'),
            public.plant_import_normalize_identifier(r->>'machine_reg'),
            public.plant_import_normalize_identifier(r->>'machine_identifier')
          )
        )
      ) and not warnings @> '["Potential duplicate serial number"]'::jsonb then
        warnings := warnings || '["Potential duplicate serial number"]'::jsonb;
      end if;
      if v_registration <> '' and (
        exists (
          select 1 from public.plant_assets p
          where (v_existing_id is null or p.id <> v_existing_id)
            and public.plant_import_normalize_identifier(v_registration) in (
            public.plant_import_normalize_identifier(p.serial_number),
            public.plant_import_normalize_identifier(p.machine_reg),
            public.plant_import_normalize_identifier(p.machine_identifier)
          )
        )
        or exists (
          select 1 from jsonb_array_elements(source_rows) r
          where r->>'row_number' <> v_row_number and public.plant_import_normalize_identifier(v_registration) in (
            public.plant_import_normalize_identifier(r->>'serial_number'),
            public.plant_import_normalize_identifier(r->>'machine_reg'),
            public.plant_import_normalize_identifier(r->>'machine_identifier')
          )
        )
      ) and not warnings @> '["Potential duplicate registration"]'::jsonb then
        warnings := warnings || '["Potential duplicate registration"]'::jsonb;
      end if;
      if v_machine <> '' and (
        exists (
          select 1 from public.plant_assets p
          where (v_existing_id is null or p.id <> v_existing_id)
            and public.plant_import_normalize_identifier(v_machine) in (
            public.plant_import_normalize_identifier(p.serial_number),
            public.plant_import_normalize_identifier(p.machine_reg),
            public.plant_import_normalize_identifier(p.machine_identifier)
          )
        )
        or exists (
          select 1 from jsonb_array_elements(source_rows) r
          where r->>'row_number' <> v_row_number and public.plant_import_normalize_identifier(v_machine) in (
            public.plant_import_normalize_identifier(r->>'serial_number'),
            public.plant_import_normalize_identifier(r->>'machine_reg'),
            public.plant_import_normalize_identifier(r->>'machine_identifier')
          )
        )
      ) and not warnings @> '["Potential duplicate machine identifier"]'::jsonb then
        warnings := warnings || '["Potential duplicate machine identifier"]'::jsonb;
      end if;
    end if;

    preview_item := preview_item || jsonb_build_object(
      'machine_identifier', nullif(v_machine, ''),
      'existing_asset', existing_asset,
      'potential_matches', candidates,
      'errors', errors,
      'warnings', warnings
    );
    if v_internal_confirm then
      preview_item := preview_item - 'machine_identifier';
      if jsonb_typeof(existing_asset) = 'object' then
        preview_item := jsonb_set(preview_item, '{existing_asset}', existing_asset - 'machine_identifier');
      end if;
    end if;
    result := result || jsonb_build_array(preview_item);
  end loop;
  return result;
end;
$$;
revoke all on function public.plant_import_enrich_preview(jsonb, jsonb, boolean) from public, anon, authenticated, service_role;

create function public.preview_plant_import(p_rows jsonb, p_include_candidates boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_result jsonb;
  base_rows jsonb := '[]'::jsonb;
  item jsonb;
  clean_item jsonb;
  input_error jsonb;
  legacy_errors jsonb;
begin
  if jsonb_typeof(p_rows) = 'array' then
    for item in select value from jsonb_array_elements(p_rows) loop
      clean_item := item;
      if jsonb_typeof(item) = 'object'
        and jsonb_typeof(item->'input_errors') = 'array' then
        if jsonb_array_length(item->'input_errors') > 8 then
          raise exception 'Invalid input review errors';
        end if;
        legacy_errors := '[]'::jsonb;
        for input_error in select value from jsonb_array_elements(item->'input_errors') loop
          if jsonb_typeof(input_error) = 'object' and input_error->>'field' = 'machine_identifier' then
            if jsonb_typeof(input_error->'message') is distinct from 'string'
              or length(input_error->>'message') > 500
              or exists (
                select 1 from jsonb_object_keys(input_error) key_name
                where key_name not in ('field', 'message')
              ) then
              raise exception 'Invalid input review errors';
            end if;
          else
            legacy_errors := legacy_errors || jsonb_build_array(input_error);
          end if;
        end loop;
        clean_item := clean_item || jsonb_build_object('input_errors', legacy_errors);
      end if;
      base_rows := base_rows || jsonb_build_array(clean_item);
    end loop;
  else
    base_rows := p_rows;
  end if;
  base_result := public.preview_plant_import_legacy(base_rows, p_include_candidates);
  return public.plant_import_enrich_preview(p_rows, base_result, p_include_candidates);
end;
$$;
do $$
declare
  original_owner name;
begin
  select r.rolname into original_owner
  from pg_proc p join pg_roles r on r.oid = p.proowner
  where p.oid = 'public.preview_plant_import_legacy(jsonb,boolean)'::regprocedure;
  if original_owner is distinct from current_user then
    execute format('alter function public.preview_plant_import(jsonb,boolean) owner to %I', original_owner);
  end if;
  execute format('grant execute on function public.plant_import_enrich_preview(jsonb,jsonb,boolean) to %I', original_owner);
  execute format('grant execute on function public.plant_import_normalize_identifier(text) to %I', original_owner);
end;
$$;
revoke all on function public.preview_plant_import(jsonb, boolean) from public, anon, authenticated, service_role;
grant execute on function public.preview_plant_import(jsonb, boolean) to authenticated;

alter function public.reconcile_plant_import(jsonb, uuid) rename to reconcile_plant_import_legacy;
revoke all on function public.reconcile_plant_import_legacy(jsonb, uuid) from public, anon, authenticated, service_role;
grant execute on function public.reconcile_plant_import_legacy(jsonb, uuid) to plant_import_executor;

create function public.plant_import_prepare_rows(p_rows jsonb, p_confirm_call boolean)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  row_item jsonb;
  checked_item jsonb;
  expected_item jsonb;
  result jsonb := '[]'::jsonb;
  current_machine text;
begin
  for row_item, checked_item in
    select i.value, c.value
    from jsonb_array_elements(p_rows) with ordinality i(value, pos)
    join jsonb_array_elements(public.preview_plant_import(p_rows, false)) with ordinality c(value, pos) using (pos)
  loop
    if row_item->>'action' = 'update' and not p_confirm_call
      and jsonb_typeof(row_item->'expected') = 'object'
      and not (row_item->'expected' ? 'machine_identifier') then
      current_machine := checked_item->'existing_asset'->>'machine_identifier';
      expected_item := row_item->'expected' || jsonb_build_object('machine_identifier', current_machine);
      row_item := jsonb_set(row_item, '{expected}', expected_item, false);
    end if;
    result := result || jsonb_build_array(row_item);
  end loop;
  return result;
end;
$$;
revoke all on function public.plant_import_prepare_rows(jsonb, boolean) from public, anon, authenticated, service_role;
grant execute on function public.plant_import_prepare_rows(jsonb, boolean) to plant_import_executor;

create function public.reconcile_plant_import(p_rows jsonb, p_batch_id uuid default gen_random_uuid())
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  original_rows jsonb;
  rows_to_apply jsonb;
  source_rows jsonb;
  input_row jsonb;
  source_row jsonb;
  checked_row jsonb;
  result_row jsonb;
  report jsonb;
  before_data jsonb;
  after_data jsonb;
  field_choice jsonb;
  v_action text;
  v_machine text;
  v_previous_context text := current_setting('plant_import.original_rows', true);
  v_confirm_call boolean := coalesce(current_setting('plant_import.confirm_call', true), '') = 'on';
  v_asset_id uuid;
  v_row_number text;
  v_current_machine text;
  v_before_machine text;
  v_before_machines jsonb := '{}'::jsonb;
  v_machine_changed boolean;
  v_decision text;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Not authorised' using errcode = '42501'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Import must contain between 1 and 500 rows';
  end if;
  original_rows := coalesce(
    nullif(current_setting('plant_import.original_rows', true), '')::jsonb,
    p_rows
  );
  select coalesce(jsonb_object_agg(r.value->>'row_number', p.machine_identifier), '{}'::jsonb)
    into v_before_machines
  from jsonb_array_elements(p_rows) r(value)
  join public.plant_assets p on p.id = nullif(r.value->'expected'->>'id', '')::uuid
  where r.value->>'action' = 'update';
  source_rows := public.plant_import_prepare_rows(p_rows, v_confirm_call);
  for input_row in select value from jsonb_array_elements(original_rows) loop
    if input_row ? 'machine_identifier'
      and jsonb_typeof(input_row->'machine_identifier') is distinct from 'string' then
      raise exception 'Invalid machine_identifier; identifiers must be text';
    end if;
    field_choice := input_row->'fields'->'machine_identifier';
    if field_choice is not null then
      if jsonb_typeof(field_choice) is distinct from 'object'
        or coalesce(field_choice->>'action', '') not in ('accept', 'edit', 'retain', 'disregard')
        or exists (select 1 from jsonb_object_keys(field_choice) k where k not in ('action', 'value'))
        or (field_choice->>'action' = 'edit' and jsonb_typeof(field_choice->'value') is distinct from 'string') then
        raise exception 'Invalid machine_identifier decision';
      end if;
      if field_choice->>'action' = 'edit'
        and upper(btrim(field_choice->>'value')) = 'N/A' then
        raise exception 'N/A is not a valid machine_identifier';
      end if;
      if field_choice->>'action' = 'edit' and length(btrim(field_choice->>'value')) > 200 then
        raise exception 'Edited machine_identifier exceeds its maximum length';
      end if;
    end if;
    foreach v_action in array array['serial_number', 'machine_reg'] loop
      field_choice := input_row->'fields'->v_action;
      if jsonb_typeof(field_choice) = 'object'
        and field_choice->>'action' = 'edit'
        and upper(btrim(coalesce(field_choice->>'value', ''))) = 'N/A' then
        raise exception 'N/A is not a valid % identifier', v_action;
      end if;
    end loop;
    if upper(btrim(coalesce(input_row->>'machine_identifier', ''))) = 'N/A'
      or upper(btrim(coalesce(input_row->>'serial_number', ''))) = 'N/A'
      or upper(btrim(coalesce(input_row->>'machine_reg', ''))) = 'N/A'
      or upper(btrim(coalesce(input_row->>'asset_code', ''))) = 'N/A' then
      if coalesce(input_row->>'action', '') in ('create', 'update') then
        raise exception 'N/A is not a valid Asset ID or machine identifier';
      end if;
    end if;
  end loop;
  rows_to_apply := source_rows;
  perform set_config('plant_import.original_rows', original_rows::text, true);
  report := public.reconcile_plant_import_legacy(rows_to_apply, p_batch_id);
  for input_row in select value from jsonb_array_elements(rows_to_apply) loop
    v_row_number := input_row->>'row_number';
    select value into source_row from jsonb_array_elements(original_rows)
      where value->>'row_number' = v_row_number limit 1;
    if input_row->>'action' not in ('create', 'update') then continue; end if;
    select value into result_row from jsonb_array_elements(report)
      where value->>'row_number' = v_row_number limit 1;
    if result_row is null then raise exception 'Missing reconciliation result'; end if;
    if input_row->>'action' = 'create' then
      v_asset_id := (result_row->>'asset_id')::uuid;
      v_machine := nullif(regexp_replace(coalesce(source_row->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
      before_data := null;
    else
      v_asset_id := (input_row->'expected'->>'id')::uuid;
      select p.machine_identifier into v_current_machine
      from public.plant_assets p where p.id = v_asset_id;
      field_choice := source_row->'fields'->'machine_identifier';
      v_decision := field_choice->>'action';
      if v_decision = 'accept' then
        v_machine := nullif(regexp_replace(coalesce(source_row->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
      elsif v_decision = 'edit' then
        v_machine := nullif(regexp_replace(field_choice->>'value', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
      else
        v_machine := v_before_machines->>v_row_number;
        if v_before_machines ? v_row_number and v_before_machines->v_row_number = 'null'::jsonb then
          v_machine := null;
        end if;
      end if;
      v_before_machine := v_before_machines->>v_row_number;
      if v_before_machines ? v_row_number and v_before_machines->v_row_number = 'null'::jsonb then
        v_before_machine := null;
      end if;
      if v_machine is null and v_decision in ('accept', 'edit') and v_before_machine is not null then
        raise exception 'A populated field cannot be replaced with a blank value';
      end if;
      v_machine_changed := v_before_machine is distinct from v_machine;
      before_data := result_row->'before';
      if jsonb_typeof(before_data) = 'object' then
        before_data := before_data || jsonb_build_object('machine_identifier', v_before_machine);
      end if;
    end if;
    if v_machine is not null and upper(btrim(v_machine)) = 'N/A' then
      raise exception 'N/A is not a valid machine_identifier';
    end if;
    if length(v_machine) > 200 then raise exception 'machine_identifier exceeds its maximum length'; end if;

    select p.machine_identifier into v_current_machine from public.plant_assets p where p.id = v_asset_id;
    if input_row->>'action' = 'create' then v_machine_changed := false; end if;
    if v_current_machine is distinct from v_machine then
      perform set_config('plant_import.audit_context', jsonb_build_object(
        'batch_id', p_batch_id, 'row_number', input_row->'row_number',
        'uploaded_asset_code', coalesce(source_row->>'original_asset_code', input_row->>'asset_code'),
        'matched_asset_code', input_row->'asset_code', 'action', input_row->'action',
        'uploaded', jsonb_build_object(
          'description', input_row->'description', 'serial_number', input_row->'serial_number',
          'machine_reg', input_row->'machine_reg', 'machine_identifier', source_row->'machine_identifier',
          'divisions', input_row->'division_names'
        ),
        'decisions', source_row->'fields', 'add_divisions', input_row->'add_divisions',
        'asset_id_generated', coalesce((source_row->>'asset_id_generated')::boolean, false)
      )::text, true);
      update public.plant_assets set machine_identifier = v_machine where id = v_asset_id and is_active;
      perform set_config('plant_import.audit_context', '', true);
    end if;
    select p.machine_identifier into v_machine from public.plant_assets p where p.id = v_asset_id;
    select value into result_row from jsonb_array_elements(report)
      where value->>'row_number' = v_row_number limit 1;
    after_data := coalesce(result_row->'after', '{}'::jsonb) || jsonb_build_object('machine_identifier', v_machine);
    result_row := result_row || jsonb_build_object(
      'outcome', case when v_machine_changed and input_row->>'action' = 'update'
        then 'reconciled' else result_row->>'outcome' end,
      'before', before_data,
      'after', after_data,
      'uploaded', coalesce(result_row->'uploaded', '{}'::jsonb) ||
        jsonb_build_object('machine_identifier', nullif(regexp_replace(coalesce(source_row->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''))
    );
    select coalesce(jsonb_agg(case when value->>'row_number' = v_row_number then result_row else value end order by ordinality), '[]'::jsonb)
      into report
    from jsonb_array_elements(report) with ordinality;
  end loop;
  if coalesce(v_previous_context, '') = '' then
    perform set_config('plant_import.original_rows', '', true);
  else
    perform set_config('plant_import.original_rows', v_previous_context, true);
  end if;
  return report;
end;
$$;
do $$
declare
  original_owner name;
begin
  select r.rolname into original_owner
  from pg_proc p join pg_roles r on r.oid = p.proowner
  where p.oid = 'public.reconcile_plant_import_legacy(jsonb,uuid)'::regprocedure;
  if original_owner is distinct from current_user then
    execute format('alter function public.reconcile_plant_import(jsonb,uuid) owner to %I', original_owner);
  end if;
  execute format('grant execute on function public.plant_import_prepare_rows(jsonb,boolean) to %I', original_owner);
end;
$$;
revoke all on function public.reconcile_plant_import(jsonb, uuid) from public, anon, authenticated, service_role;
grant execute on function public.reconcile_plant_import(jsonb, uuid) to plant_import_executor;

create function public.plant_import_apply_audit_context()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  context jsonb;
  source_rows jsonb;
  source_row jsonb;
  field_choice jsonb;
begin
  context := nullif(current_setting('plant_import.audit_context', true), '')::jsonb;
  source_rows := nullif(current_setting('plant_import.original_rows', true), '')::jsonb;
  if context is null or source_rows is null then return new; end if;
  select value into source_row
  from jsonb_array_elements(source_rows)
  where value->>'row_number' = context->>'row_number'
  limit 1;
  if source_row is null then return new; end if;
  field_choice := source_row->'fields'->'machine_identifier';
  if tg_op = 'INSERT' then
    new.machine_identifier := nullif(regexp_replace(coalesce(source_row->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
  elsif field_choice->>'action' = 'accept' then
    new.machine_identifier := nullif(regexp_replace(coalesce(source_row->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
  elsif field_choice->>'action' = 'edit' then
    new.machine_identifier := nullif(regexp_replace(field_choice->>'value', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
  end if;
  context := context || jsonb_build_object(
    'asset_id_generated', coalesce((source_row->>'asset_id_generated')::boolean, false),
    'machine_identifier', nullif(regexp_replace(coalesce(source_row->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''),
    'uploaded', coalesce(context->'uploaded', '{}'::jsonb) || jsonb_build_object(
      'machine_identifier', nullif(regexp_replace(coalesce(source_row->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')
    ),
    'decisions', coalesce(context->'decisions', '{}'::jsonb) || jsonb_build_object('machine_identifier', field_choice)
  );
  perform set_config('plant_import.audit_context', context::text, true);
  return new;
end;
$$;
revoke all on function public.plant_import_apply_audit_context() from public, anon, authenticated, service_role;
grant execute on function public.plant_import_apply_audit_context() to plant_import_executor;
create trigger plant_assets_import_identifier_context
  before insert or update on public.plant_assets
  for each row execute function public.plant_import_apply_audit_context();

alter function public.confirm_plant_import(uuid, jsonb) rename to confirm_plant_import_legacy;
revoke all on function public.confirm_plant_import_legacy(uuid, jsonb) from public, anon, authenticated, service_role;

create function public.plant_import_enrich_confirmation_report(p_report jsonb, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  report_item jsonb;
  source_row jsonb;
  before_data jsonb;
  after_data jsonb;
  uploaded_data jsonb;
  reasons jsonb;
  asset_id uuid;
  actual_machine text;
  exclusion_reason text;
  result jsonb := '[]'::jsonb;
begin
  for report_item in select value from jsonb_array_elements(p_report) loop
    select value into source_row from jsonb_array_elements(p_rows)
      where value->>'row_number' = report_item->>'row_number' limit 1;
    uploaded_data := coalesce(report_item->'uploaded', '{}'::jsonb) ||
      jsonb_build_object(
        'machine_identifier',
        nullif(regexp_replace(coalesce(source_row->>'machine_identifier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')
      );
    before_data := report_item->'before';
    if jsonb_typeof(before_data) = 'object' and not (before_data ? 'machine_identifier') then
      if before_data ? 'id' then
        select p.machine_identifier into actual_machine from public.plant_assets p where p.id = (before_data->>'id')::uuid;
      else
        actual_machine := null;
      end if;
      before_data := before_data || jsonb_build_object('machine_identifier', actual_machine);
    end if;
    after_data := report_item->'after';
    if jsonb_typeof(after_data) = 'object' and not (after_data ? 'machine_identifier') then
      asset_id := nullif(report_item->>'asset_id', '')::uuid;
      if asset_id is null and jsonb_typeof(before_data) = 'object' then
        asset_id := nullif(before_data->>'id', '')::uuid;
      end if;
      if asset_id is not null then
        select p.machine_identifier into actual_machine from public.plant_assets p where p.id = asset_id;
      else
        actual_machine := null;
      end if;
      after_data := after_data || jsonb_build_object('machine_identifier', actual_machine);
    end if;
    report_item := report_item || jsonb_build_object(
      'asset_id_generated', coalesce((source_row->>'asset_id_generated')::boolean, false),
      'uploaded', uploaded_data,
      'before', before_data
    );
    if source_row ? 'exclusion_reason' then
      exclusion_reason := source_row->>'exclusion_reason';
      select coalesce(jsonb_agg(value), '[]'::jsonb) into reasons
      from jsonb_array_elements(coalesce(report_item->'reasons', '[]'::jsonb))
      where value <> '"Exact existing values; skipped"'::jsonb;
      if not reasons @> jsonb_build_array(exclusion_reason) then
        reasons := reasons || jsonb_build_array(exclusion_reason);
      end if;
      report_item := report_item || jsonb_build_object(
        'outcome', 'excluded',
        'exclusion_reason', exclusion_reason,
        'reasons', reasons
      );
    end if;
    if jsonb_typeof(after_data) = 'object' then
      report_item := report_item || jsonb_build_object('after', after_data);
    end if;
    result := result || jsonb_build_array(report_item);
  end loop;
  return result;
end;
$$;
revoke all on function public.plant_import_enrich_confirmation_report(jsonb, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.plant_import_enrich_confirmation_report(jsonb, jsonb) to plant_import_executor;

create function public.plant_import_enrich_history_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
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
revoke all on function public.plant_import_enrich_history_insert() from public, anon, authenticated, service_role;
grant execute on function public.plant_import_enrich_history_insert() to plant_import_executor;
create trigger plant_import_history_identifier_context
  before insert on public.plant_import_history
  for each row execute function public.plant_import_enrich_history_insert();

create function public.confirm_plant_import(p_reference uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  previous public.plant_import_history%rowtype;
  item jsonb;
  clean_item jsonb;
  clean_rows jsonb := '[]'::jsonb;
  field_choices jsonb;
  v_action text;
  base_report jsonb;
  stored_report jsonb;
  checked_rows jsonb;
  checked_row jsonb;
  original_request jsonb;
  reconciliation jsonb := coalesce(
    nullif(current_setting('plant_import.reconciliation', true), '')::jsonb,
    '{"regions":[],"suppliers":[],"plant_types":[]}'::jsonb
  );
  previous_rows text := current_setting('plant_import.original_rows', true);
  previous_confirm text := current_setting('plant_import.confirm_call', true);
  collision_constraint text;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Not authorised' using errcode = '42501'; end if;
  if p_reference is null or jsonb_typeof(p_rows) is distinct from 'array'
    or octet_length(p_rows::text) > 1000000 or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Import needs a reference and between 1 and 500 rows within the size limit';
  end if;
  original_request := coalesce(nullif(previous_rows, '')::jsonb, p_rows);
  if jsonb_typeof(original_request) is distinct from 'array'
    or octet_length(original_request::text) > 1000000
    or jsonb_array_length(original_request) not between 1 and 500 then
    raise exception 'Import needs a reference and between 1 and 500 rows within the size limit';
  end if;
  for item in select value from jsonb_array_elements(original_request) loop
    if jsonb_typeof(item) is distinct from 'object' then raise exception 'Invalid import row'; end if;
    if item ? 'machine_identifier' and jsonb_typeof(item->'machine_identifier') is distinct from 'string' then
      raise exception 'Invalid machine_identifier; identifiers must be text';
    end if;
    if item ? 'asset_id_generated' and jsonb_typeof(item->'asset_id_generated') is distinct from 'boolean' then
      raise exception 'asset_id_generated must be a boolean';
    end if;
    if item ? 'exclusion_reason' then
      if item->>'action' <> 'exclude'
        or jsonb_typeof(item->'exclusion_reason') is distinct from 'string'
        or length(item->>'exclusion_reason') > 500
        or item->>'exclusion_reason' <> 'Excluded by administrator' then
        raise exception 'Invalid exclusion_reason';
      end if;
    end if;
    if jsonb_typeof(item->'fields') = 'object' and item->'fields' ? 'machine_identifier' then
      field_choices := item->'fields'->'machine_identifier';
      if jsonb_typeof(field_choices) is distinct from 'object'
        or coalesce(field_choices->>'action', '') not in ('accept', 'edit', 'retain', 'disregard')
        or exists (select 1 from jsonb_object_keys(field_choices) k where k not in ('action', 'value'))
        or (field_choices->>'action' = 'edit' and jsonb_typeof(field_choices->'value') is distinct from 'string') then
        raise exception 'Invalid machine_identifier decision';
      end if;
    end if;
    if jsonb_typeof(item->'expected') = 'object' and item->'expected' ? 'machine_identifier'
      and jsonb_typeof(item->'expected'->'machine_identifier') not in ('string', 'null') then
      raise exception 'Invalid expected machine_identifier';
    end if;
    if item->>'action' <> 'exclude' then
      if upper(btrim(coalesce(item->>'asset_code', ''))) = 'N/A'
        or upper(btrim(coalesce(item->>'serial_number', ''))) = 'N/A'
        or upper(btrim(coalesce(item->>'machine_reg', ''))) = 'N/A'
        or upper(btrim(coalesce(item->>'machine_identifier', ''))) = 'N/A' then
        raise exception 'N/A is not a valid Asset ID or machine identifier';
      end if;
      foreach v_action in array array['serial_number', 'machine_reg', 'machine_identifier'] loop
        field_choices := item->'fields'->v_action;
        if jsonb_typeof(field_choices) = 'object'
          and field_choices->>'action' = 'edit'
          and upper(btrim(coalesce(field_choices->>'value', ''))) = 'N/A' then
          raise exception 'N/A is not a valid % identifier', v_action;
        end if;
      end loop;
    end if;
    clean_item := item - 'machine_identifier' - 'asset_id_generated' - 'exclusion_reason';
    if jsonb_typeof(item->'fields') = 'object' then
      clean_item := clean_item || jsonb_build_object('fields', (item->'fields') - 'machine_identifier');
    end if;
    if jsonb_typeof(item->'expected') = 'object' then
      clean_item := clean_item || jsonb_build_object('expected', (item->'expected') - 'machine_identifier');
    end if;
    clean_rows := clean_rows || jsonb_build_array(clean_item);
  end loop;

  perform set_config('lock_timeout', '2s', true);
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  select * into previous from public.plant_import_history where reference = p_reference;
  if found then
    if previous.actor_id <> auth.uid() or previous.request_rows is distinct from original_request
      or previous.reconciliation is distinct from reconciliation then
      raise exception 'Import reference already used for a different request' using errcode = '23505';
    end if;
    return previous.report;
  end if;

  checked_rows := public.preview_plant_import(original_request, false);
  for item, checked_row in
    select i.value, c.value
    from jsonb_array_elements(original_request) with ordinality i(value, pos)
    join jsonb_array_elements(checked_rows) with ordinality c(value, pos) using (pos)
  loop
    if item->>'action' = 'update' and jsonb_typeof(item->'expected') = 'object'
      and item->'expected' ? 'machine_identifier'
      and item->'expected'->'machine_identifier' is distinct from checked_row->'existing_asset'->'machine_identifier' then
      raise exception 'Existing asset changed or is unavailable; preview it again';
    end if;
  end loop;
  for item in select value from jsonb_array_elements(original_request) loop
    if item->>'action' <> 'exclude'
      and coalesce((item->>'asset_id_generated')::boolean, false) then
      if item->>'action' <> 'create' or item->>'asset_code' is null
        or btrim(item->>'asset_code') !~* '^AUTO-[0-9]{6,}$' then
        raise exception 'Generated Asset ID must be an AUTO reference and a create row';
      end if;
      if exists (
        select 1 from public.plant_assets p
        where lower(regexp_replace(p.asset_code, '^[[:space:]]+|[[:space:]]+$', '', 'g')) =
          lower(regexp_replace(item->>'asset_code', '^[[:space:]]+|[[:space:]]+$', '', 'g'))
      ) then raise exception 'Proposed Asset ID is no longer available; allocate and review another ID'; end if;
    end if;
  end loop;

  perform set_config('plant_import.original_rows', original_request::text, true);
  perform set_config('plant_import.confirm_call', 'on', true);
  base_report := public.confirm_plant_import_legacy(p_reference, clean_rows);
  select report into stored_report from public.plant_import_history where reference = p_reference;
  if stored_report is null then
    stored_report := public.plant_import_enrich_confirmation_report(base_report, original_request);
  end if;
  if coalesce(previous_rows, '') = '' then
    perform set_config('plant_import.original_rows', '', true);
  else
    perform set_config('plant_import.original_rows', previous_rows, true);
  end if;
  if coalesce(previous_confirm, '') = '' then
    perform set_config('plant_import.confirm_call', '', true);
  else
    perform set_config('plant_import.confirm_call', previous_confirm, true);
  end if;
  return stored_report;
exception
  when unique_violation then
    get stacked diagnostics collision_constraint = constraint_name;
    if collision_constraint in ('plant_assets_normalized_asset_code_unique', 'plant_assets_asset_code_key') then
      raise exception 'Proposed Asset ID is no longer available; allocate and review another ID' using errcode = '23505';
    end if;
    raise;
end;
$$;
alter function public.confirm_plant_import(uuid, jsonb) owner to plant_import_executor;
revoke all on function public.confirm_plant_import(uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.confirm_plant_import(uuid, jsonb) to authenticated;

alter function public.confirm_plant_import_reconciled(uuid, jsonb, jsonb) rename to confirm_plant_import_reconciled_legacy;
revoke all on function public.confirm_plant_import_reconciled_legacy(uuid, jsonb, jsonb) from public, anon, authenticated, service_role;

create function public.confirm_plant_import_reconciled(p_reference uuid, p_rows jsonb, p_reconciliation jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  previous public.plant_import_history%rowtype;
  item jsonb;
  clean_item jsonb;
  clean_rows jsonb := '[]'::jsonb;
  field_choice jsonb;
  field_name text;
  category text;
  source_name text;
  proposed_name text;
  target_name text;
  source_key text;
  target_key text;
  action_name text;
  applied boolean;
  match_count integer;
  canonical_name text;
  similar_name text;
  similar_names text[];
  requested_names text[];
  created_keys text[];
  used_by_import boolean;
  prior_rows text := current_setting('plant_import.original_rows', true);
  prior_reconciliation text := current_setting('plant_import.reconciliation', true);
  report jsonb;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Not authorised' using errcode = '42501'; end if;
  if exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user) then
    raise exception 'Plant import is unavailable during maintenance' using errcode = '42501';
  end if;
  if p_reference is null or jsonb_typeof(p_rows) is distinct from 'array'
    or jsonb_array_length(p_rows) not between 1 and 500 or octet_length(p_rows::text) > 1000000
    or jsonb_typeof(p_reconciliation) is distinct from 'object' or octet_length(p_reconciliation::text) > 1000000
    or exists (select 1 from jsonb_object_keys(p_reconciliation) k where k not in ('regions', 'suppliers', 'plant_types'))
    or (select count(*) from jsonb_object_keys(p_reconciliation)) <> 3
    or jsonb_typeof(p_reconciliation->'regions') is distinct from 'array'
    or jsonb_typeof(p_reconciliation->'suppliers') is distinct from 'array'
    or jsonb_typeof(p_reconciliation->'plant_types') is distinct from 'array'
    or jsonb_array_length(p_reconciliation->'regions') > 500
    or jsonb_array_length(p_reconciliation->'suppliers') > 500
    or jsonb_array_length(p_reconciliation->'plant_types') > 500 then
    raise exception 'Invalid reconciliation request';
  end if;
  perform set_config('lock_timeout', '2s', true);
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  select * into previous from public.plant_import_history where reference = p_reference;
  if found then
    if previous.actor_id <> auth.uid() or previous.request_rows is distinct from p_rows
      or previous.reconciliation is distinct from p_reconciliation then
      raise exception 'Import reference already used for a different request' using errcode = '23505';
    end if;
    return previous.report;
  end if;

  for item in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(item) is distinct from 'object' then raise exception 'Invalid import row'; end if;
    if item ? 'machine_identifier' and jsonb_typeof(item->'machine_identifier') is distinct from 'string' then
      raise exception 'Invalid machine_identifier; identifiers must be text';
    end if;
    if item ? 'asset_id_generated' and jsonb_typeof(item->'asset_id_generated') is distinct from 'boolean' then
      raise exception 'asset_id_generated must be a boolean';
    end if;
    if item ? 'exclusion_reason' and (
      item->>'action' <> 'exclude'
      or jsonb_typeof(item->'exclusion_reason') is distinct from 'string'
      or length(item->>'exclusion_reason') > 500
      or item->>'exclusion_reason' <> 'Excluded by administrator'
    ) then raise exception 'Invalid exclusion_reason'; end if;
    if jsonb_typeof(item->'fields') = 'object' and item->'fields' ? 'machine_identifier' then
      field_choice := item->'fields'->'machine_identifier';
      if jsonb_typeof(field_choice) is distinct from 'object'
        or coalesce(field_choice->>'action', '') not in ('accept', 'edit', 'retain', 'disregard')
        or exists (select 1 from jsonb_object_keys(field_choice) k where k not in ('action', 'value'))
        or (field_choice->>'action' = 'edit' and jsonb_typeof(field_choice->'value') is distinct from 'string') then
        raise exception 'Invalid machine_identifier decision';
      end if;
    end if;
    if jsonb_typeof(item->'expected') = 'object' and item->'expected' ? 'machine_identifier'
      and jsonb_typeof(item->'expected'->'machine_identifier') not in ('string', 'null') then
      raise exception 'Invalid expected machine_identifier';
    end if;
    clean_item := item - 'machine_identifier' - 'asset_id_generated' - 'exclusion_reason';
    if jsonb_typeof(item->'fields') = 'object' then
      clean_item := clean_item || jsonb_build_object('fields', (item->'fields') - 'machine_identifier');
    end if;
    if jsonb_typeof(item->'expected') = 'object' then
      clean_item := clean_item || jsonb_build_object('expected', (item->'expected') - 'machine_identifier');
    end if;
    clean_rows := clean_rows || jsonb_build_array(clean_item);
  end loop;

  lock table public.divisions in share row exclusive mode;
  for category in select unnest(array['regions', 'suppliers', 'plant_types']::text[]) loop
    created_keys := array[]::text[];
    for item in select value from jsonb_array_elements(p_reconciliation->category) loop
      if jsonb_typeof(item) is distinct from 'object'
        or jsonb_typeof(item->'source') is distinct from 'string'
        or jsonb_typeof(item->'affected_rows') is distinct from 'number'
        or item->>'affected_rows' !~ '^[0-9]{1,3}$'
        or (item->>'affected_rows')::integer not between 1 and 500
        or jsonb_typeof(item->'action') is distinct from 'string'
        or item->>'action' not in ('link', 'create', 'disregard', 'defer')
        or jsonb_typeof(item->'suggestion_reason') is distinct from 'string'
        or length(item->>'suggestion_reason') > 500
        or jsonb_typeof(item->'similar_matches') is distinct from 'array'
        or jsonb_typeof(item->'similar_matches_reviewed') is distinct from 'boolean'
        or jsonb_typeof(item->'applied') is distinct from 'boolean'
        or exists (select 1 from jsonb_object_keys(item) k where k not in (
          'source', 'affected_rows', 'action', 'target_name', 'new_name',
          'suggested_name', 'suggestion_reason', 'similar_matches', 'similar_matches_reviewed', 'applied'
        ))
        or exists (select 1 from jsonb_array_elements(item->'similar_matches') n where jsonb_typeof(n) is distinct from 'string')
      then raise exception 'Invalid entity reconciliation decision'; end if;

      source_name := regexp_replace(regexp_replace(item->>'source', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '\s+', ' ', 'g');
      if source_name = '' or length(source_name) > 200 then raise exception 'Invalid incoming entity name'; end if;
      if category = 'plant_types' then
        source_key := lower(regexp_replace(source_name, '[_/[:space:]]+', '', 'g'));
      else
        source_key := lower(regexp_replace(btrim(source_name), '\s+', ' ', 'g'));
      end if;
      if (select count(*) from jsonb_array_elements(p_reconciliation->category) e
        where case when category = 'plant_types'
          then lower(regexp_replace(e->>'source', '[_/[:space:]]+', '', 'g'))
          else lower(regexp_replace(btrim(e->>'source'), '\s+', ' ', 'g')) end = source_key) > 1 then
        raise exception 'Duplicate incoming names in reconciliation decisions';
      end if;

      action_name := item->>'action';
      applied := (item->>'applied')::boolean;
      if action_name = 'link' then
        if jsonb_typeof(item->'target_name') is distinct from 'string'
          or btrim(item->>'target_name') = '' then raise exception 'Select an existing target name'; end if;
        target_name := regexp_replace(regexp_replace(item->>'target_name', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '\s+', ' ', 'g');
        if category = 'regions' then
          select count(*), min(name) into match_count, canonical_name from public.divisions
            where lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = lower(target_name);
        elsif category = 'suppliers' then
          select count(*), min(name) into match_count, canonical_name from public.plant_suppliers
            where lower(name) = lower(target_name);
        else
          select count(*), min(name) into match_count, canonical_name from public.plant_types
            where lower(regexp_replace(name, '[_/[:space:]]+', '', 'g')) =
              lower(regexp_replace(target_name, '[_/[:space:]]+', '', 'g'));
        end if;
        if match_count <> 1 then raise exception 'Selected existing name is missing or ambiguous; refresh reconciliation'; end if;
      elsif action_name = 'create' then
        if jsonb_typeof(item->'new_name') is distinct from 'string' then raise exception 'New entity name is required'; end if;
        proposed_name := regexp_replace(regexp_replace(item->>'new_name', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '\s+', ' ', 'g');
        if proposed_name = '' or length(proposed_name) > 200 or (category = 'regions' and position(',' in proposed_name) > 0) then
          raise exception 'Invalid proposed entity name';
        end if;
        if category = 'plant_types' then
          target_key := lower(regexp_replace(proposed_name, '[_/[:space:]]+', '', 'g'));
        else
          target_key := lower(regexp_replace(btrim(proposed_name), '\s+', ' ', 'g'));
        end if;

        if applied then
          if category = 'regions' then
            select count(*) into match_count from public.divisions
              where lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) = target_key;
          elsif category = 'suppliers' then
            select count(*) into match_count from public.plant_suppliers where lower(name) = target_key;
          else
            select count(*) into match_count from public.plant_types
              where lower(regexp_replace(name, '[_/[:space:]]+', '', 'g')) = target_key;
          end if;
          if match_count > 0 and not (target_key = any(created_keys)) then
            raise exception 'Proposed name now matches an existing entry; refresh and link or rename it';
          end if;

          similar_names := array[]::text[];
          requested_names := array[]::text[];
          select coalesce(array_agg(value order by value), array[]::text[]) into requested_names
            from jsonb_array_elements_text(item->'similar_matches') names(value);
          if category = 'regions' then
            for similar_name in select name from public.divisions
              where lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) <> target_key
                and public.plant_import_names_similar(lower(regexp_replace(btrim(name), '\s+', ' ', 'g')), target_key)
              order by name loop similar_names := array_append(similar_names, similar_name); end loop;
          elsif category = 'suppliers' then
            for similar_name in select name from public.plant_suppliers
              where lower(name) <> target_key and public.plant_import_names_similar(lower(name), target_key)
              order by name loop similar_names := array_append(similar_names, similar_name); end loop;
          else
            for similar_name in select name from public.plant_types
              where lower(regexp_replace(name, '[_/[:space:]]+', '', 'g')) <> target_key
                and public.plant_import_names_similar(lower(regexp_replace(name, '[_/[:space:]]+', '', 'g')), target_key)
              order by name loop similar_names := array_append(similar_names, similar_name); end loop;
          end if;
          if cardinality(similar_names) <> cardinality(requested_names)
            or exists (select 1 from unnest(similar_names) n where not n = any(requested_names))
            or exists (select 1 from unnest(requested_names) n where not n = any(similar_names)) then
            raise exception 'Possible name conflicts changed; refresh reconciliation before creating';
          end if;
          if cardinality(similar_names) > 0 and not (item->>'similar_matches_reviewed')::boolean then
            raise exception 'Review possible spelling or naming conflicts before creating';
          end if;

          if category = 'regions' then
            used_by_import := exists (
              select 1 from jsonb_array_elements(p_rows) r,
                lateral unnest(string_to_array(coalesce(r->>'divisions', ''), ',')) d(name)
              where r->>'action' in ('create', 'update')
                and (r->>'action' = 'create' or coalesce((r->>'add_divisions')::boolean, false))
                and lower(regexp_replace(btrim(d.name), '\s+', ' ', 'g')) = target_key
            );
          elsif category = 'suppliers' then
            used_by_import := exists (
              select 1 from jsonb_array_elements(p_rows) r
              where (r->>'action' = 'create' and lower(regexp_replace(btrim(r->>'supplier'), '\s+', ' ', 'g')) = target_key)
                or (r->>'action' = 'update' and r->'fields'->'supplier'->>'action' in ('accept', 'edit')
                  and lower(regexp_replace(btrim(case when r->'fields'->'supplier'->>'action' = 'edit'
                    then r->'fields'->'supplier'->>'value' else r->>'supplier' end), '\s+', ' ', 'g')) = target_key)
            );
          else
            used_by_import := exists (
              select 1 from jsonb_array_elements(p_rows) r
              where (r->>'action' = 'create' and lower(regexp_replace(r->>'plant_type', '[_/[:space:]]+', '', 'g')) = target_key)
                or (r->>'action' = 'update' and r->'fields'->'plant_type'->>'action' in ('accept', 'edit')
                  and lower(regexp_replace(case when r->'fields'->'plant_type'->>'action' = 'edit'
                    then r->'fields'->'plant_type'->>'value' else r->>'plant_type' end, '[_/[:space:]]+', '', 'g')) = target_key)
            );
          end if;
          if not used_by_import then raise exception 'Proposed name is not used by a selected machinery row'; end if;

          if not target_key = any(created_keys) then
            if category = 'regions' then insert into public.divisions(name) values (proposed_name);
            elsif category = 'suppliers' then insert into public.plant_suppliers(name) values (proposed_name);
            else insert into public.plant_types(name) values (proposed_name);
            end if;
            created_keys := array_append(created_keys, target_key);
          end if;
        end if;
      end if;
    end loop;
  end loop;

  perform set_config('plant_import.original_rows', p_rows::text, true);
  perform set_config('plant_import.reconciliation', p_reconciliation::text, true);
  report := public.confirm_plant_import(p_reference, clean_rows);
  if coalesce(prior_rows, '') = '' then
    perform set_config('plant_import.original_rows', '', true);
  else
    perform set_config('plant_import.original_rows', prior_rows, true);
  end if;
  if coalesce(prior_reconciliation, '') = '' then
    perform set_config('plant_import.reconciliation', '', true);
  else
    perform set_config('plant_import.reconciliation', prior_reconciliation, true);
  end if;
  return report;
end;
$$;
do $$
declare
  original_owner name;
begin
  select r.rolname into original_owner
  from pg_proc p join pg_roles r on r.oid = p.proowner
  where p.oid = 'public.confirm_plant_import_reconciled_legacy(uuid,jsonb,jsonb)'::regprocedure;
  if original_owner is distinct from current_user then
    execute format('alter function public.confirm_plant_import_reconciled(uuid,jsonb,jsonb) owner to %I', original_owner);
  end if;
end;
$$;
revoke all on function public.confirm_plant_import_reconciled(uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.confirm_plant_import_reconciled(uuid, jsonb, jsonb) to authenticated;

create function public.allocate_plant_asset_ids(p_count integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  ids jsonb := '[]'::jsonb;
  next_number bigint;
  candidate text;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Not authorised' using errcode = '42501'; end if;
  if exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user) then
    raise exception 'Plant ID allocation is unavailable during maintenance' using errcode = '42501';
  end if;
  if p_count is null or p_count not between 1 and 500 then
    raise exception 'p_count must be between 1 and 500';
  end if;
  perform set_config('lock_timeout', '2s', true);
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  lock table public.plant_assets in share mode;
  while jsonb_array_length(ids) < p_count loop
    next_number := nextval('public.plant_asset_id_reference_seq');
    candidate := 'AUTO-' || case when next_number < 1000000
      then lpad(next_number::text, 6, '0') else next_number::text end;
    if not exists (
      select 1 from public.plant_assets p
      where lower(regexp_replace(p.asset_code, '^[[:space:]]+|[[:space:]]+$', '', 'g')) = lower(candidate)
    ) and not ids @> jsonb_build_array(candidate) then
      ids := ids || jsonb_build_array(candidate);
    end if;
  end loop;
  return ids;
end;
$$;
alter function public.allocate_plant_asset_ids(integer) owner to plant_import_executor;
revoke all on function public.allocate_plant_asset_ids(integer) from public, anon, authenticated, service_role;
grant execute on function public.allocate_plant_asset_ids(integer) to authenticated;

do $$
declare
  original record;
  current_memberships jsonb;
  current_schema_grants jsonb;
begin
  select * into original from plant_identifier_apply_privileges;
  if not (original.can_set and original.can_inherit) then
    if original.own_membership is null then
      revoke plant_import_executor from current_user granted by current_user;
    else
      execute format('grant plant_import_executor to %I with admin %s, inherit %s, set %s granted by current_user',
        current_user, original.own_membership->>0, original.own_membership->>1, original.own_membership->>2);
    end if;
  end if;
  if not original.can_create then
    revoke create on schema public from plant_import_executor;
  end if;
  select jsonb_agg(jsonb_build_array(a.grantor, a.admin_option, a.inherit_option, a.set_option) order by a.grantor)
    into current_memberships from pg_auth_members a
    where a.roleid = 'plant_import_executor'::regrole and a.member = current_user::regrole;
  select jsonb_agg(jsonb_build_array(x.grantor, x.grantee, x.privilege_type, x.is_grantable)
                   order by x.grantor, x.grantee, x.privilege_type, x.is_grantable)
    into current_schema_grants from pg_namespace n,
      lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) x where n.nspname = 'public';
  if current_memberships is distinct from original.memberships or current_schema_grants is distinct from original.schema_grants then
    raise exception 'Existing deployment role or schema grants changed';
  end if;
end;
$$;

do $$
begin
  if has_function_privilege('anon', 'public.allocate_plant_asset_ids(integer)', 'execute')
    or has_function_privilege('service_role', 'public.allocate_plant_asset_ids(integer)', 'execute')
    or not has_function_privilege('authenticated', 'public.allocate_plant_asset_ids(integer)', 'execute')
    or has_function_privilege('authenticated', 'public.reconcile_plant_import(jsonb,uuid)', 'execute')
    or has_function_privilege('anon', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
    or has_function_privilege('service_role', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
    or not has_function_privilege('authenticated', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
    or has_function_privilege('anon', 'public.confirm_plant_import_reconciled(uuid,jsonb,jsonb)', 'execute')
    or has_function_privilege('service_role', 'public.confirm_plant_import_reconciled(uuid,jsonb,jsonb)', 'execute')
    or not has_function_privilege('authenticated', 'public.confirm_plant_import_reconciled(uuid,jsonb,jsonb)', 'execute')
    or has_function_privilege('anon', 'public.confirm_plant_import_reconciled_legacy(uuid,jsonb,jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.confirm_plant_import_reconciled_legacy(uuid,jsonb,jsonb)', 'execute')
    or has_function_privilege('service_role', 'public.confirm_plant_import_reconciled_legacy(uuid,jsonb,jsonb)', 'execute')
    or has_function_privilege('anon', 'public.plant_assets_reject_na_identifiers()', 'execute')
    or has_function_privilege('authenticated', 'public.plant_assets_reject_na_identifiers()', 'execute')
    or has_function_privilege('service_role', 'public.plant_assets_reject_na_identifiers()', 'execute')
    or not exists (
      select 1 from pg_trigger where tgrelid = 'public.plant_assets'::regclass
        and tgname = 'plant_assets_reject_na_identifiers' and not tgisinternal
    )
    or not has_function_privilege('authenticated', 'public.preview_plant_import(jsonb,boolean)', 'execute')
    or has_function_privilege('anon', 'public.preview_plant_import(jsonb,boolean)', 'execute')
    or has_function_privilege('service_role', 'public.preview_plant_import(jsonb,boolean)', 'execute')
    or not exists (
      select 1 from pg_trigger where tgrelid = 'public.plant_assets'::regclass
        and tgname = 'plant_assets_import_identifier_context' and not tgisinternal
    )
    or not exists (
      select 1 from pg_trigger where tgrelid = 'public.plant_import_history'::regclass
        and tgname = 'plant_import_history_identifier_context' and not tgisinternal
    ) then
    raise exception 'Unexpected Plant identifier function permissions or audit triggers';
  end if;
end;
$$;

commit;
