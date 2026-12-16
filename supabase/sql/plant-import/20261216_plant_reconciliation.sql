-- Apply after the plant import SQL, after checking for normalized ID collisions.
begin;

create role plant_import_executor nologin inherit nobypassrls;
grant authenticated to plant_import_executor;

create unique index plant_assets_normalized_asset_code_unique
  on public.plant_assets (lower(regexp_replace(asset_code, '^[[:space:]]+|[[:space:]]+$', '', 'g')));
revoke execute on function public.import_plant_batch(jsonb) from authenticated;

create table public.plant_change_audit (
  id uuid primary key default gen_random_uuid(),
  occurred_at timestamptz not null default clock_timestamp(),
  actor_id uuid,
  asset_id uuid not null,
  source_table text not null,
  operation text not null,
  context jsonb,
  before_data jsonb,
  after_data jsonb
);
alter table public.plant_change_audit enable row level security;
revoke all on public.plant_change_audit from public, anon, authenticated, service_role;
grant select on public.plant_change_audit to authenticated;
create policy plant_change_audit_admin_read on public.plant_change_audit
  for select to authenticated using (
    exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin')
    and exists (select 1 from public.plant_assets where id = plant_change_audit.asset_id)
  );

create function public.record_plant_change()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  before_row jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  after_row jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  target_id uuid;
begin
  if before_row is not distinct from after_row then return coalesce(new, old); end if;
  if tg_table_name = 'plant_assets' then
    target_id := coalesce((after_row->>'id')::uuid, (before_row->>'id')::uuid);
  else
    target_id := coalesce((after_row->>'asset_id')::uuid, (before_row->>'asset_id')::uuid);
  end if;
  insert into public.plant_change_audit(actor_id, asset_id, source_table, operation, context, before_data, after_data)
  values (auth.uid(), target_id, tg_table_name, tg_op,
    nullif(current_setting('plant_import.audit_context', true), '')::jsonb, before_row, after_row);
  return coalesce(new, old);
end;
$$;
revoke all on function public.record_plant_change() from public, anon, authenticated, service_role;
create trigger plant_assets_audit after insert or update or delete on public.plant_assets
  for each row execute function public.record_plant_change();
create trigger plant_asset_divisions_audit after insert or update or delete on public.plant_asset_divisions
  for each row execute function public.record_plant_change();

create table public.plant_import_history (
  reference uuid primary key,
  occurred_at timestamptz not null default clock_timestamp(),
  actor_id uuid not null,
  request_rows jsonb not null,
  report jsonb not null
);
alter table public.plant_import_history enable row level security;
revoke all on public.plant_import_history from public, anon, authenticated, service_role;
grant select on public.plant_import_history to authenticated;
grant insert on public.plant_import_history to plant_import_executor;
create policy plant_import_history_admin_read on public.plant_import_history for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy plant_import_history_executor_insert on public.plant_import_history for insert to plant_import_executor
  with check (actor_id = auth.uid() and exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ));

create function public.reconcile_plant_import(p_rows jsonb, p_batch_id uuid default gen_random_uuid())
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
revoke all on function public.reconcile_plant_import(jsonb, uuid) from public, anon, authenticated, service_role;
grant execute on function public.reconcile_plant_import(jsonb, uuid) to plant_import_executor;

create function public.confirm_plant_import(p_reference uuid, p_rows jsonb)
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
grant create on schema public to plant_import_executor;
grant plant_import_executor to current_user;
alter function public.confirm_plant_import(uuid, jsonb) owner to plant_import_executor;
revoke all on function public.confirm_plant_import(uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.confirm_plant_import(uuid, jsonb) to authenticated;
revoke plant_import_executor from current_user;
revoke create on schema public from plant_import_executor;
do $$
begin
  if has_function_privilege('anon', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
    or has_function_privilege('service_role', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
    or not has_function_privilege('authenticated', 'public.confirm_plant_import(uuid,jsonb)', 'execute')
    or has_function_privilege('authenticated', 'public.reconcile_plant_import(jsonb,uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.import_plant_batch(jsonb)', 'execute')
    or has_table_privilege('authenticated', 'public.plant_import_history', 'insert,update,delete,truncate')
    or pg_has_role('authenticated', 'plant_import_executor', 'member')
    or exists (select 1 from pg_roles where rolname = 'plant_import_executor' and (rolcanlogin or rolbypassrls or rolsuper))
    or exists (select 1 from pg_class where oid in ('public.plant_assets'::regclass, 'public.plant_asset_divisions'::regclass,
      'public.plant_import_history'::regclass) and relowner = 'plant_import_executor'::regrole)
    or has_function_privilege('authenticated', 'public.record_plant_change()', 'execute')
    or has_table_privilege('anon', 'public.plant_change_audit', 'select')
    or has_table_privilege('authenticated', 'public.plant_change_audit', 'insert,update,delete,truncate')
    or not has_table_privilege('authenticated', 'public.plant_change_audit', 'select')
    or exists (
      select 1 from pg_class t cross join lateral aclexplode(t.relacl) a
      where t.oid = 'public.plant_change_audit'::regclass
        and a.grantee not in (t.relowner, 'authenticated'::regrole)
    )
    or exists (
      select 1 from pg_proc p cross join lateral aclexplode(p.proacl) a
      where p.oid in ('public.reconcile_plant_import(jsonb,uuid)'::regprocedure, 'public.record_plant_change()'::regprocedure,
        'public.confirm_plant_import(uuid,jsonb)'::regprocedure)
        and a.grantee not in (p.proowner, 'authenticated'::regrole, 'plant_import_executor'::regrole)
    ) then raise exception 'Unexpected plant reconciliation privileges'; end if;
end;
$$;
commit;
