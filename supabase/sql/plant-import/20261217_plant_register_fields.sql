-- Apply explicitly after review; never use db push.
begin;

create table public.plant_suppliers (
  name text primary key check (length(name) between 1 and 200 and name = regexp_replace(btrim(name), '\s+', ' ', 'g'))
);
create table public.plant_types (
  name text primary key check (length(name) between 1 and 200 and name = regexp_replace(btrim(name), '\s+', ' ', 'g'))
);
create unique index plant_suppliers_normalized_name on public.plant_suppliers (lower(name));
create unique index plant_types_normalized_name on public.plant_types (lower(name));
create unique index plant_types_catalog_name on public.plant_types
  (lower(regexp_replace(name, '[_/[:space:]]+', '', 'g')));
alter table public.plant_suppliers enable row level security;
alter table public.plant_types enable row level security;
revoke all on public.plant_suppliers, public.plant_types from public, anon, authenticated, service_role;
grant select, insert on public.plant_suppliers, public.plant_types to authenticated;
create policy plant_suppliers_admin_read on public.plant_suppliers for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy plant_types_admin_read on public.plant_types for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy plant_suppliers_admin_insert on public.plant_suppliers for insert to authenticated
  with check (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin')
    and not exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user));
create policy plant_types_admin_insert on public.plant_types for insert to authenticated
  with check (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin')
    and not exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user));
insert into public.plant_suppliers(name) values ('Internal');
insert into public.plant_types(name) values
  ('Paver'), ('Roller'), ('Saw'), ('Excavator'), ('Dumper'), ('Tractor'),
  ('Vibrating Plate'), ('Tanker / Bowser'), ('Other Plant');

alter table public.plant_assets
  add column supplier text references public.plant_suppliers(name),
  add column plant_type text references public.plant_types(name);
alter table public.plant_import_history
  add column reconciliation jsonb not null default '{"regions":[],"suppliers":[],"plant_types":[]}'::jsonb;

create or replace function public.preview_plant_import(p_rows jsonb, p_include_candidates boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  result jsonb := '[]'::jsonb;
  problems text[];
  warnings text[];
  division_ids uuid[];
  division_names text[];
  division_name text;
  division_id uuid;
  matches integer;
  v_asset_code text;
  v_serial_number text;
  v_machine_reg text;
  v_description text;
  v_supplier text;
  v_plant_type text;
  row_number integer;
  existing boolean;
  existing_asset jsonb;
  potential_matches jsonb;
  duplicate boolean;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  if exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user) then
    raise exception 'Plant import is unavailable during maintenance' using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or octet_length(p_rows::text) > 1000000
    or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Import must contain between 1 and 500 rows';
  end if;

  for item in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(item) is distinct from 'object'
      or jsonb_typeof(item->'row_number') is distinct from 'number'
      or jsonb_typeof(item->'asset_code') is distinct from 'string'
      or jsonb_typeof(item->'description') is distinct from 'string'
      or jsonb_typeof(item->'serial_number') is distinct from 'string'
      or jsonb_typeof(item->'machine_reg') is distinct from 'string'
      or jsonb_typeof(item->'divisions') is distinct from 'string'
      or (item ? 'supplier' and jsonb_typeof(item->'supplier') is distinct from 'string')
      or (item ? 'plant_type' and jsonb_typeof(item->'plant_type') is distinct from 'string')
      or (item ? 'input_errors' and jsonb_typeof(item->'input_errors') is distinct from 'array')
    then
      raise exception 'Invalid import row';
    end if;
    if item->>'row_number' !~ '^[0-9]{1,6}$' then
      raise exception 'Invalid spreadsheet row number';
    end if;
    row_number := (item->>'row_number')::integer;
    if row_number < 2 then raise exception 'Invalid spreadsheet row number'; end if;
    if (select count(*) from jsonb_array_elements(p_rows) r where r->>'row_number' = item->>'row_number') > 1 then
      raise exception 'Duplicate spreadsheet row number';
    end if;
    v_asset_code := regexp_replace(item->>'asset_code', '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_description := regexp_replace(item->>'description', '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_serial_number := regexp_replace(item->>'serial_number', '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_machine_reg := regexp_replace(item->>'machine_reg', '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_supplier := regexp_replace(regexp_replace(coalesce(item->>'supplier', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '\s+', ' ', 'g');
    v_plant_type := regexp_replace(regexp_replace(coalesce(item->>'plant_type', ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '\s+', ' ', 'g');
    problems := array[]::text[];
    if item ? 'input_errors' then
      if jsonb_array_length(item->'input_errors') > 7 or exists (
        select 1 from jsonb_array_elements(item->'input_errors') e
        where jsonb_typeof(e) is distinct from 'object'
          or coalesce(e->>'field', '') not in ('asset_code', 'description', 'serial_number', 'machine_reg', 'divisions', 'supplier', 'plant_type')
          or jsonb_typeof(e->'message') is distinct from 'string' or length(e->>'message') > 500
          or exists (select 1 from jsonb_object_keys(e) k where k not in ('field', 'message'))
      ) then raise exception 'Invalid input review errors'; end if;
      select coalesce(array_agg(e->>'message'), array[]::text[]) into problems
        from jsonb_array_elements(item->'input_errors') e;
    end if;
    if length(v_supplier) > 200 or length(v_plant_type) > 200 then
      problems := array_append(problems, 'Supplier or plant type exceeds its maximum length');
    end if;
    if v_supplier <> '' then
      select name into division_name from public.plant_suppliers where lower(name) = lower(v_supplier);
      if not found then problems := array_append(problems, 'Unknown supplier: ' || v_supplier);
      else v_supplier := division_name; end if;
    end if;
    if v_plant_type <> '' then
      select name into division_name from public.plant_types
        where lower(regexp_replace(name, '[_/[:space:]]+', '', 'g')) =
          lower(regexp_replace(v_plant_type, '[_/[:space:]]+', '', 'g'));
      if not found then problems := array_append(problems, 'Unknown plant type: ' || v_plant_type);
      else v_plant_type := division_name; end if;
    end if;
    warnings := array[]::text[];
    division_ids := array[]::uuid[];
    division_names := array[]::text[];

    if v_asset_code = '' then problems := array_append(problems, 'Asset ID is required'); end if;
    if length(v_asset_code) > 200 or length(v_description) > 500 or length(v_serial_number) > 200
      or length(v_machine_reg) > 200 or length(item->>'divisions') > 2000 then
      problems := array_append(problems, 'A field exceeds its maximum length');
    end if;
    if regexp_replace(item->>'divisions', '^[[:space:]]+|[[:space:]]+$', '', 'g') = '' then
      problems := array_append(problems, 'At least one division is required');
    elsif length(item->>'divisions') <= 2000 and cardinality(string_to_array(item->>'divisions', ',')) <= 100 then
      foreach division_name in array string_to_array(item->>'divisions', ',') loop
        division_name := regexp_replace(division_name, '^[[:space:]]+|[[:space:]]+$', '', 'g');
        select count(*), min(id::text)::uuid into matches, division_id
        from public.divisions where lower(btrim(name)) = lower(division_name);
        if division_name = '' or matches <> 1 then
          problems := array_append(problems, 'Unknown or ambiguous division: ' || division_name);
        elsif not division_id = any(division_ids) then
          division_ids := array_append(division_ids, division_id);
          division_names := array_append(division_names, (select name from public.divisions where id = division_id));
        else
          warnings := array_append(warnings, 'Repeated division removed: ' || division_name);
        end if;
      end loop;
    else
      problems := array_append(problems, 'Too many divisions or division names are too long');
    end if;

    existing := v_asset_code <> '' and exists (
      select 1 from public.plant_assets p
      where lower(regexp_replace(p.asset_code, '^[[:space:]]+|[[:space:]]+$', '', 'g')) = lower(v_asset_code)
    );
    select case when not p.is_active then jsonb_build_object('is_active', false) else jsonb_build_object(
      'id', p.id, 'asset_code', p.asset_code, 'description', p.display_name,
      'serial_number', p.serial_number, 'machine_reg', p.machine_reg, 'supplier', p.supplier, 'plant_type', p.plant_type, 'is_active', p.is_active,
      'division_ids', coalesce((
        select jsonb_agg(d.id order by d.id)
        from public.divisions d where d.id = p.division_id or exists (
          select 1 from public.plant_asset_divisions m where m.asset_id = p.id and m.division_id = d.id
        )
      ), '[]'::jsonb),
      'division_names', coalesce((
        select jsonb_agg(d.name order by d.name)
        from public.divisions d where d.id = p.division_id or exists (
          select 1 from public.plant_asset_divisions m where m.asset_id = p.id and m.division_id = d.id
        )
      ), '[]'::jsonb)
    ) end into existing_asset
    from public.plant_assets p
    where lower(regexp_replace(p.asset_code, '^[[:space:]]+|[[:space:]]+$', '', 'g')) = lower(v_asset_code)
    limit 1;
    potential_matches := '[]'::jsonb;
    if p_include_candidates and not existing and v_asset_code <> '' then
      select coalesce(jsonb_agg(to_jsonb(candidate) order by candidate.asset_code), '[]'::jsonb)
      into potential_matches
      from (
        select p.id, p.asset_code, p.display_name
        from public.plant_assets p
        where p.is_active and (
          public.plant_import_similar_id(v_asset_code, p.asset_code)
          or (v_serial_number <> '' and lower(btrim(p.serial_number)) = lower(v_serial_number))
          or (v_machine_reg <> '' and regexp_replace(lower(p.machine_reg), '\s', '', 'g') = regexp_replace(lower(v_machine_reg), '\s', '', 'g'))
        )
        order by p.asset_code
        limit 3
      ) candidate;
    end if;
    duplicate := v_asset_code <> '' and (
      select count(*) from jsonb_array_elements(p_rows) r
      where lower(regexp_replace(r->>'asset_code', '^[[:space:]]+|[[:space:]]+$', '', 'g')) = lower(v_asset_code)
    ) > 1;
    if p_include_candidates and v_serial_number <> '' and (
      exists (select 1 from public.plant_assets p where lower(btrim(p.serial_number)) = lower(v_serial_number))
      or (select count(*) from jsonb_array_elements(p_rows) r where lower(btrim(r->>'serial_number')) = lower(v_serial_number)) > 1
    ) then warnings := array_append(warnings, 'Potential duplicate serial number'); end if;
    if p_include_candidates and v_machine_reg <> '' and (
      exists (select 1 from public.plant_assets p where regexp_replace(lower(p.machine_reg), '\s', '', 'g') = regexp_replace(lower(v_machine_reg), '\s', '', 'g'))
      or (select count(*) from jsonb_array_elements(p_rows) r where regexp_replace(lower(r->>'machine_reg'), '\s', '', 'g') = regexp_replace(lower(v_machine_reg), '\s', '', 'g')) > 1
    ) then warnings := array_append(warnings, 'Potential duplicate registration'); end if;

    result := result || jsonb_build_array(jsonb_build_object(
      'row_number', row_number, 'asset_code', v_asset_code, 'description', v_description,
      'serial_number', v_serial_number, 'machine_reg', v_machine_reg, 'supplier', v_supplier, 'plant_type', v_plant_type,
      'division_ids', to_jsonb(division_ids), 'division_names', to_jsonb(division_names),
      'errors', to_jsonb(problems), 'warnings', to_jsonb(warnings),
      'existing', existing, 'existing_asset', existing_asset, 'potential_matches', potential_matches, 'duplicate', duplicate
    ));
  end loop;
  return result;
end;
$$;

create or replace function public.reconcile_plant_import(p_rows jsonb, p_batch_id uuid default gen_random_uuid())
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  checked jsonb;
  input_row jsonb;
  checked_row jsonb;
  current_asset jsonb;
  choices jsonb;
  choice jsonb;
  field_name text;
  field_value text;
  description_value text;
  serial_value text;
  registration_value text;
  supplier_value text;
  plant_type_value text;
  new_asset_id uuid;
  division_id jsonb;
  additions jsonb;
  addition_names jsonb;
  batch_id uuid := p_batch_id;
  changed boolean;
  report jsonb := '[]'::jsonb;
  row_count integer;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Not authorised' using errcode = '42501'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or octet_length(p_rows::text) > 1000000
    or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Import must contain between 1 and 500 rows';
  end if;
  perform set_config('lock_timeout', '2s', true);
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  lock table public.divisions in share mode;
  lock table public.plant_assets in share row exclusive mode;
  lock table public.plant_asset_divisions in share row exclusive mode;
  checked := public.preview_plant_import(p_rows, false);
  for input_row, checked_row in
    select i.value, c.value
    from jsonb_array_elements(p_rows) with ordinality i(value, pos)
    join jsonb_array_elements(checked) with ordinality c(value, pos) using (pos)
  loop
    if jsonb_array_length(checked_row->'errors') > 0 or (checked_row->>'duplicate')::boolean then
      raise exception 'Import changed or contains invalid rows; preview it again';
    end if;
    if input_row ? 'original_asset_code' and
      (jsonb_typeof(input_row->'original_asset_code') is distinct from 'string'
        or length(input_row->>'original_asset_code') > 200) then
      raise exception 'Invalid uploaded Asset ID';
    end if;
    perform set_config('plant_import.audit_context', jsonb_build_object(
      'batch_id', batch_id, 'row_number', checked_row->'row_number',
      'uploaded_asset_code', coalesce(input_row->>'original_asset_code', checked_row->>'asset_code'),
      'matched_asset_code', checked_row->'asset_code', 'action', input_row->'action',
      'uploaded', jsonb_build_object(
        'description', checked_row->'description', 'serial_number', checked_row->'serial_number',
        'machine_reg', checked_row->'machine_reg', 'supplier', checked_row->'supplier', 'plant_type', checked_row->'plant_type', 'divisions', checked_row->'division_names'
      ),
      'decisions', input_row->'fields', 'add_divisions', input_row->'add_divisions'
    )::text, true);
    current_asset := checked_row->'existing_asset';
    changed := false;
    if input_row->>'action' = 'create' then
      if (checked_row->>'existing')::boolean then
        raise exception 'Asset already exists; preview it again';
      end if;
      insert into public.plant_assets (asset_code, display_name, serial_number, machine_reg, supplier, plant_type, division_id, is_active)
      values (
        checked_row->>'asset_code', coalesce(nullif(checked_row->>'description', ''), checked_row->>'asset_code'),
        nullif(checked_row->>'serial_number', ''), nullif(checked_row->>'machine_reg', ''),
        nullif(checked_row->>'supplier', ''), nullif(checked_row->>'plant_type', ''),
        (checked_row->'division_ids'->>0)::uuid, true
      ) returning id into new_asset_id;
      for division_id in select value from jsonb_array_elements(checked_row->'division_ids') loop
        insert into public.plant_asset_divisions(asset_id, division_id)
        values (new_asset_id, (division_id #>> '{}')::uuid);
      end loop;
      report := report || jsonb_build_array(jsonb_build_object(
        'row_number', checked_row->'row_number', 'asset_code', checked_row->'asset_code',
        'outcome', 'created', 'batch_id', batch_id, 'recorded_at', transaction_timestamp(),
        'actor_id', auth.uid(), 'asset_id', new_asset_id, 'before', null,
        'after', jsonb_build_object(
          'description', coalesce(nullif(checked_row->>'description', ''), checked_row->>'asset_code'),
          'serial_number', nullif(checked_row->>'serial_number', ''),
          'machine_reg', nullif(checked_row->>'machine_reg', ''), 'supplier', nullif(checked_row->>'supplier', ''), 'plant_type', nullif(checked_row->>'plant_type', ''),
          'division_names', checked_row->'division_names'
        ), 'decisions', null
      ));
    elsif input_row->>'action' = 'update' then
      if not (checked_row->>'existing')::boolean or current_asset is null
        or current_asset = 'null'::jsonb or not coalesce((current_asset->>'is_active')::boolean, false)
        or input_row->'expected' is distinct from current_asset then
        raise exception 'Existing asset changed or is unavailable; preview it again';
      end if;
      if jsonb_typeof(input_row->'fields') is distinct from 'object'
        or jsonb_typeof(input_row->'add_divisions') is distinct from 'boolean' then
        raise exception 'Invalid reconciliation decisions';
      end if;
      choices := input_row->'fields';
      description_value := current_asset->>'description';
      serial_value := current_asset->>'serial_number';
      registration_value := current_asset->>'machine_reg';
      supplier_value := current_asset->>'supplier';
      plant_type_value := current_asset->>'plant_type';
      foreach field_name in array array['description', 'serial_number', 'machine_reg', 'supplier', 'plant_type'] loop
        choice := coalesce(choices->field_name, case when field_name in ('supplier', 'plant_type') then '{"action":"retain"}'::jsonb end);
        if jsonb_typeof(choice) is distinct from 'object'
          or coalesce(choice->>'action', '') not in ('accept', 'edit', 'retain', 'disregard') then
          raise exception 'Invalid field decision';
        end if;
        if choice->>'action' = 'edit' then
          if jsonb_typeof(choice->'value') is distinct from 'string' then
            raise exception 'Edited field must be text';
          end if;
          field_value := regexp_replace(choice->>'value', '^[[:space:]]+|[[:space:]]+$', '', 'g');
        elsif choice->>'action' = 'accept' then
          field_value := checked_row->>field_name;
        else
          continue;
        end if;
        if length(field_value) > (case when field_name = 'description' then 500 else 200 end) then
          raise exception 'Edited field exceeds its maximum length';
        end if;
        if field_value = '' and coalesce(current_asset->>field_name, '') <> '' then
          raise exception 'A populated field cannot be replaced with a blank value';
        end if;
        if field_name = 'supplier' and field_value <> '' then
          select name into field_value from public.plant_suppliers
            where lower(name) = lower(regexp_replace(btrim(field_value), '\s+', ' ', 'g'));
          if not found then raise exception 'Unknown supplier'; end if;
        elsif field_name = 'plant_type' and field_value <> '' then
          select name into field_value from public.plant_types
            where lower(regexp_replace(name, '[_/[:space:]]+', '', 'g')) =
              lower(regexp_replace(regexp_replace(btrim(field_value), '\s+', ' ', 'g'), '[_/[:space:]]+', '', 'g'));
          if not found then raise exception 'Unknown plant type'; end if;
        end if;
        if field_name = 'description' then
          description_value := coalesce(nullif(field_value, ''), current_asset->>'asset_code');
        elsif field_name = 'serial_number' then
          serial_value := nullif(field_value, '');
        elsif field_name = 'machine_reg' then
          registration_value := nullif(field_value, '');
        elsif field_name = 'supplier' then
          supplier_value := nullif(field_value, '');
        else
          plant_type_value := nullif(field_value, '');
        end if;
      end loop;
      new_asset_id := (current_asset->>'id')::uuid;
      if description_value is distinct from current_asset->>'description'
        or serial_value is distinct from current_asset->>'serial_number'
        or registration_value is distinct from current_asset->>'machine_reg'
        or supplier_value is distinct from current_asset->>'supplier'
        or plant_type_value is distinct from current_asset->>'plant_type' then
        update public.plant_assets set display_name = description_value,
          serial_number = serial_value, machine_reg = registration_value, supplier = supplier_value, plant_type = plant_type_value
        where id = new_asset_id and is_active;
        get diagnostics row_count = row_count;
        if row_count <> 1 then raise exception 'Asset update was not authorised'; end if;
        changed := true;
      end if;
      additions := '[]'::jsonb;
      addition_names := '[]'::jsonb;
      if (input_row->>'add_divisions')::boolean then
        for division_id in select value from jsonb_array_elements(checked_row->'division_ids') loop
          if not (current_asset->'division_ids' @> jsonb_build_array(division_id)) then
            insert into public.plant_asset_divisions(asset_id, division_id)
            values (new_asset_id, (division_id #>> '{}')::uuid);
            additions := additions || jsonb_build_array(division_id);
            addition_names := addition_names || jsonb_build_array((
              select name from public.divisions where id = (division_id #>> '{}')::uuid
            ));
            changed := true;
          end if;
        end loop;
      end if;
      report := report || jsonb_build_array(jsonb_build_object(
        'row_number', checked_row->'row_number', 'asset_code', current_asset->'asset_code',
        'outcome', case when changed then 'reconciled' else 'unchanged' end,
        'batch_id', batch_id, 'recorded_at', transaction_timestamp(),
        'actor_id', auth.uid(), 'asset_id', new_asset_id, 'before', current_asset,
        'after', jsonb_build_object('description', description_value, 'serial_number', serial_value,
          'machine_reg', registration_value, 'supplier', supplier_value, 'plant_type', plant_type_value, 'added_division_ids', additions,
          'added_division_names', addition_names, 'proposed_division_names', checked_row->'division_names'),
        'decisions', choices, 'add_divisions', input_row->'add_divisions'
      ));
    else
      raise exception 'Invalid reconciliation action';
    end if;
    perform set_config('plant_import.audit_context', '', true);
  end loop;
  return report;
end;
$$;

grant plant_import_executor to current_user;
create or replace function public.confirm_plant_import(p_reference uuid, p_rows jsonb)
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
revoke plant_import_executor from current_user;

create or replace function public.plant_import_names_similar(p_left text, p_right text)
returns boolean
language plpgsql
immutable
security invoker
set search_path = ''
as $$
declare
  a text := lower(regexp_replace(btrim(coalesce(p_left, '')), '\s+', ' ', 'g'));
  b text := lower(regexp_replace(btrim(coalesce(p_right, '')), '\s+', ' ', 'g'));
  i integer := 1;
  j integer := 1;
  differences integer := 0;
  a_length integer;
  b_length integer;
begin
  a_length := length(a);
  b_length := length(b);
  if a = '' or b = '' or abs(a_length - b_length) > 1 then return false; end if;
  while i <= a_length and j <= b_length loop
    if substr(a, i, 1) = substr(b, j, 1) then
      i := i + 1;
      j := j + 1;
    else
      differences := differences + 1;
      if differences > 1 then return false; end if;
      if a_length > b_length then i := i + 1;
      elsif b_length > a_length then j := j + 1;
      else i := i + 1; j := j + 1;
      end if;
    end if;
  end loop;
  return differences + case when i <= a_length or j <= b_length then 1 else 0 end <= 1;
end;
$$;
revoke all on function public.plant_import_names_similar(text, text) from public, anon, service_role;
grant execute on function public.plant_import_names_similar(text, text) to authenticated;

create function public.confirm_plant_import_reconciled(p_reference uuid, p_rows jsonb, p_reconciliation jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  previous public.plant_import_history%rowtype;
  category text;
  item jsonb;
  source_name text;
  proposed_name text;
  target_name text;
  source_key text;
  target_key text;
  field_name text;
  action_name text;
  applied boolean;
  match_count integer;
  canonical_name text;
  similar_name text;
  similar_names text[];
  requested_names text[];
  created_keys text[];
  used_by_import boolean;
  recorded_report jsonb;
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

  perform set_config('plant_import.reconciliation', p_reconciliation::text, true);
  recorded_report := public.confirm_plant_import(p_reference, p_rows);
  return recorded_report;
end;
$$;
revoke all on function public.confirm_plant_import_reconciled(uuid, jsonb, jsonb) from public, anon, service_role;
grant execute on function public.confirm_plant_import_reconciled(uuid, jsonb, jsonb) to authenticated;

do $$
begin
  if has_table_privilege('anon', 'public.plant_suppliers', 'select,insert,update,delete')
    or has_table_privilege('anon', 'public.plant_types', 'select,insert,update,delete')
    or has_table_privilege('service_role', 'public.plant_suppliers', 'select,insert,update,delete')
    or has_table_privilege('service_role', 'public.plant_types', 'select,insert,update,delete')
    or has_table_privilege('authenticated', 'public.plant_suppliers', 'update,delete,truncate')
    or has_table_privilege('authenticated', 'public.plant_types', 'update,delete,truncate')
    or not has_table_privilege('authenticated', 'public.plant_suppliers', 'select')
    or not has_table_privilege('authenticated', 'public.plant_suppliers', 'insert')
    or not has_table_privilege('authenticated', 'public.plant_types', 'select')
    or not has_table_privilege('authenticated', 'public.plant_types', 'insert')
    or exists (select 1 from pg_class where oid in ('public.plant_suppliers'::regclass, 'public.plant_types'::regclass) and not relrowsecurity)
    or has_function_privilege('anon', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
    or has_function_privilege('service_role', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.reconcile_plant_import(jsonb,uuid)', 'execute')
    or has_function_privilege('anon', 'public.confirm_plant_import_reconciled(uuid,jsonb,jsonb)', 'execute')
    or has_function_privilege('service_role', 'public.confirm_plant_import_reconciled(uuid,jsonb,jsonb)', 'execute')
    or not has_function_privilege('authenticated', 'public.confirm_plant_import_reconciled(uuid,jsonb,jsonb)', 'execute')
    or not has_function_privilege('authenticated', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
  then raise exception 'Unexpected plant catalogue or reconciliation privileges'; end if;
end;
$$;

commit;
