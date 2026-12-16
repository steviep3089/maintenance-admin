-- Apply explicitly after review; never use db push. The import itself runs as the caller.
begin;

create function public.plant_import_similar_id(p_left text, p_right text)
returns boolean language plpgsql immutable strict security invoker set search_path = ''
as $$
declare
  l text := lower(regexp_replace(p_left, '^[[:space:]]+|[[:space:]]+$', '', 'g'));
  r text := lower(regexp_replace(p_right, '^[[:space:]]+|[[:space:]]+$', '', 'g'));
  i integer := 1;
  j integer := 1;
  differences integer := 0;
begin
  if l = r or length(l) = 0 or length(r) = 0 or length(l) > 64 or length(r) > 64
    or abs(length(l) - length(r)) > 1 then return false; end if;
  while i <= length(l) and j <= length(r) loop
    if substr(l, i, 1) = substr(r, j, 1) then
      i := i + 1; j := j + 1;
    else
      differences := differences + 1;
      if differences > 1 then return false; end if;
      if length(l) >= length(r) then i := i + 1; end if;
      if length(r) >= length(l) then j := j + 1; end if;
    end if;
  end loop;
  return differences + case when i <= length(l) or j <= length(r) then 1 else 0 end <= 1;
end;
$$;
revoke all on function public.plant_import_similar_id(text, text) from public, anon, authenticated, service_role;

create function public.preview_plant_import(p_rows jsonb, p_include_candidates boolean default true)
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

create function public.import_plant_batch(p_rows jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  checked jsonb;
  item jsonb;
  asset_id uuid;
  division_id jsonb;
  imported integer := 0;
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or octet_length(p_rows::text) > 1000000
    or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Import must contain between 1 and 500 rows';
  end if;
  -- Prevent a manual insert from racing the case-insensitive duplicate check.
  perform set_config('lock_timeout', '2s', true);
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  lock table public.divisions in share mode;
  lock table public.plant_assets in share row exclusive mode;
  checked := public.preview_plant_import(p_rows, false);
  for item in select value from jsonb_array_elements(checked) loop
    if jsonb_array_length(item->'errors') > 0 or (item->>'existing')::boolean or (item->>'duplicate')::boolean then
      raise exception 'Import changed or contains invalid rows; preview it again';
    end if;
  end loop;
  for item in select value from jsonb_array_elements(checked) loop
    insert into public.plant_assets (asset_code, display_name, serial_number, machine_reg, division_id, is_active)
    values (
      item->>'asset_code', coalesce(nullif(item->>'description', ''), item->>'asset_code'),
      nullif(item->>'serial_number', ''), nullif(item->>'machine_reg', ''),
      (item->'division_ids'->>0)::uuid, true
    ) returning id into asset_id;
    for division_id in select value from jsonb_array_elements(item->'division_ids') loop
      insert into public.plant_asset_divisions (asset_id, division_id)
      values (asset_id, (division_id #>> '{}')::uuid);
    end loop;
    imported := imported + 1;
  end loop;
  return imported;
end;
$$;

revoke all on function public.preview_plant_import(jsonb, boolean) from public, anon, authenticated, service_role;
revoke all on function public.import_plant_batch(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.preview_plant_import(jsonb, boolean) to authenticated;
grant execute on function public.import_plant_batch(jsonb) to authenticated;

do $$
begin
  if has_function_privilege('anon', 'public.preview_plant_import(jsonb,boolean)', 'execute')
    or has_function_privilege('anon', 'public.import_plant_batch(jsonb)', 'execute')
    or has_function_privilege('service_role', 'public.preview_plant_import(jsonb,boolean)', 'execute')
    or has_function_privilege('service_role', 'public.import_plant_batch(jsonb)', 'execute')
    or has_function_privilege('anon', 'public.plant_import_similar_id(text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.plant_import_similar_id(text,text)', 'execute')
    or has_function_privilege('service_role', 'public.plant_import_similar_id(text,text)', 'execute')
    or not has_function_privilege('authenticated', 'public.preview_plant_import(jsonb,boolean)', 'execute')
    or not has_function_privilege('authenticated', 'public.import_plant_batch(jsonb)', 'execute') then
    raise exception 'Unexpected plant import privileges';
  end if;
  if exists (
    select 1 from pg_proc p
    cross join lateral aclexplode(p.proacl) a
    where p.oid in ('public.preview_plant_import(jsonb,boolean)'::regprocedure, 'public.import_plant_batch(jsonb)'::regprocedure,
      'public.plant_import_similar_id(text,text)'::regprocedure)
      and a.grantee not in (p.proowner, 'authenticated'::regrole)
  ) then
    raise exception 'Unexpected explicit plant import function grant';
  end if;
end;
$$;

commit;
