-- Restore the pre-register import RPCs. Retain supplier/type columns, catalogues and data.
begin;

drop function if exists public.confirm_plant_import_reconciled(uuid, jsonb, jsonb);
drop function if exists public.plant_import_names_similar(text, text);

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
    problems := array[]::text[];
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
      'serial_number', p.serial_number, 'machine_reg', p.machine_reg, 'is_active', p.is_active,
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
      'serial_number', v_serial_number, 'machine_reg', v_machine_reg,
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
        'machine_reg', checked_row->'machine_reg', 'divisions', checked_row->'division_names'
      ),
      'decisions', input_row->'fields', 'add_divisions', input_row->'add_divisions'
    )::text, true);
    current_asset := checked_row->'existing_asset';
    changed := false;
    if input_row->>'action' = 'create' then
      if (checked_row->>'existing')::boolean then
        raise exception 'Asset already exists; preview it again';
      end if;
      insert into public.plant_assets (asset_code, display_name, serial_number, machine_reg, division_id, is_active)
      values (
        checked_row->>'asset_code', coalesce(nullif(checked_row->>'description', ''), checked_row->>'asset_code'),
        nullif(checked_row->>'serial_number', ''), nullif(checked_row->>'machine_reg', ''),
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
          'machine_reg', nullif(checked_row->>'machine_reg', ''),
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
      foreach field_name in array array['description', 'serial_number', 'machine_reg'] loop
        choice := choices->field_name;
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
        if field_name = 'description' then
          description_value := coalesce(nullif(field_value, ''), current_asset->>'asset_code');
        elsif field_name = 'serial_number' then
          serial_value := nullif(field_value, '');
        else
          registration_value := nullif(field_value, '');
        end if;
      end loop;
      new_asset_id := (current_asset->>'id')::uuid;
      if description_value is distinct from current_asset->>'description'
        or serial_value is distinct from current_asset->>'serial_number'
        or registration_value is distinct from current_asset->>'machine_reg' then
        update public.plant_assets set display_name = description_value,
          serial_number = serial_value, machine_reg = registration_value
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
          'machine_reg', registration_value, 'added_division_ids', additions,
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
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Not authorised' using errcode = '42501'; end if;
  if p_reference is null or jsonb_typeof(p_rows) is distinct from 'array'
    or octet_length(p_rows::text) > 1000000 or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Import needs a reference and between 1 and 500 rows within the size limit';
  end if;
  perform set_config('lock_timeout', '2s', true);
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  select * into previous from public.plant_import_history where reference = p_reference;
  if found then
    if previous.actor_id <> auth.uid() or previous.request_rows is distinct from p_rows then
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
          'machine_reg', checked_row->'machine_reg', 'divisions', input_row->'divisions'),
        'decisions', input_row->'fields'
      );
    end if;
    report := report || jsonb_build_array(result_row || jsonb_build_object(
      'uploaded_asset_code', coalesce(input_row->>'original_asset_code', checked_row->>'asset_code'),
      'batch_id', p_reference, 'actor_id', auth.uid(), 'recorded_at', recorded_at,
      'uploaded', jsonb_build_object('description', checked_row->'description', 'serial_number', checked_row->'serial_number',
        'machine_reg', checked_row->'machine_reg', 'divisions', input_row->'divisions')
    ));
  end loop;
  insert into public.plant_import_history(reference, occurred_at, actor_id, request_rows, report)
    values (p_reference, recorded_at, auth.uid(), p_rows, report);
  return report;
end;
$$;
revoke plant_import_executor from current_user;
commit;
