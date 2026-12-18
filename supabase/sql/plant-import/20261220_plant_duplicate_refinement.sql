-- Apply explicitly after review; never use db push.
begin;
create function public.plant_import_duplicate_comparable(source jsonb)
returns jsonb language plpgsql immutable security invoker set search_path = ''
as $$
declare
  result jsonb := source - 'row_number';
  object_value jsonb;
  value text;
  field text;
  container text;
begin
  foreach container in array array['', 'original_cells'] loop
    object_value := case when container = '' then result else result->container end;
    if jsonb_typeof(object_value) = 'object' then
      foreach field in array array['asset_code', 'original_asset_code', 'description',
        'machine_identifier', 'machine_reg', 'serial_number', 'supplier', 'plant_type', 'divisions'] loop
        if jsonb_typeof(object_value->field) = 'string' then
          value := regexp_replace(object_value->>field, '^[[:space:]]+|[[:space:]]+$', '', 'g');
          if field in ('asset_code', 'original_asset_code') then
            value := lower(value);
          elsif field = 'description' then
            value := regexp_replace(value, ' {2,}', ' ', 'g');
            if char_length(value) > 1 then
              value := regexp_replace(value, '\.$', '');
            end if;
            value := regexp_replace(value, '^[[:space:]]+|[[:space:]]+$', '', 'g');
          end if;
          object_value := jsonb_set(object_value, array[field], to_jsonb(value));
        end if;
      end loop;
      if container = '' then result := object_value;
      else result := jsonb_set(result, array[container], object_value); end if;
    end if;
  end loop;
  return result;
end;
$$;
revoke all on function public.plant_import_duplicate_comparable(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.plant_import_duplicate_comparable(jsonb) to authenticated;

create or replace function public.confirm_plant_import_with_duplicates(
  p_reference uuid, p_rows jsonb, p_reconciliation jsonb, p_duplicate_audit jsonb
)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  item jsonb;
  report jsonb;
  recorded_audit jsonb;
  expected_audit jsonb;
  previous_audit text := current_setting('plant_import.duplicate_audit', true);
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Not authorised' using errcode = '42501'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array'
    or jsonb_array_length(p_rows) not between 1 and 500 or octet_length(p_rows::text) > 1000000
    or jsonb_typeof(p_duplicate_audit) is distinct from 'array'
    or octet_length(p_duplicate_audit::text) > 1000000
    or jsonb_array_length(p_duplicate_audit) > 500 then
    raise exception 'Invalid duplicate resolution audit';
  end if;
  for item in select value from jsonb_array_elements(p_duplicate_audit) loop
    if jsonb_typeof(item) is distinct from 'object'
      or exists (select 1 from jsonb_object_keys(item) k
        where k not in ('row_number', 'source', 'group_rows', 'selected_rows', 'existing', 'action', 'fields', 'automatic'))
      or jsonb_typeof(item->'row_number') is distinct from 'number'
      or jsonb_typeof(item->'source') is distinct from 'object'
      or jsonb_typeof(item->'group_rows') is distinct from 'array'
      or jsonb_typeof(item->'selected_rows') is distinct from 'array'
      or jsonb_typeof(item->'existing') is distinct from 'array'
      or jsonb_array_length(item->'existing') > 500
      or jsonb_typeof(item->'fields') is distinct from 'object'
      or jsonb_typeof(item->'automatic') is distinct from 'boolean'
      or coalesce(item->>'action', '') not in ('keep', 'combine', 'distinct', 'exclude')
      or item->'source'->'row_number' is distinct from item->'row_number'
      or not (item->'group_rows' @> jsonb_build_array(item->'row_number'))
      or jsonb_array_length(item->'group_rows') < 1
      or jsonb_array_length(item->'group_rows') <> (select count(distinct n) from jsonb_array_elements(item->'group_rows') n)
      or jsonb_array_length(item->'selected_rows') <> (select count(distinct n) from jsonb_array_elements(item->'selected_rows') n)
      or not exists (select 1 from jsonb_array_elements(p_rows) r where r->'row_number' = item->'row_number')
      or (select count(*) from jsonb_array_elements(p_duplicate_audit) a where a->'row_number' = item->'row_number') <> 1
      or exists (select 1 from jsonb_array_elements(item->'group_rows') n
        where jsonb_typeof(n) is distinct from 'number'
          or not exists (select 1 from jsonb_array_elements(p_rows) r where r->'row_number' = n))
      or exists (select 1 from jsonb_array_elements(item->'selected_rows') n
        where not (item->'group_rows' @> jsonb_build_array(n)))
      or exists (
        select 1 from jsonb_array_elements(item->'group_rows') n
        where (select count(*) from jsonb_array_elements(p_duplicate_audit) a
          where a->'row_number' = n and a->'group_rows' = item->'group_rows'
            and a->'selected_rows' = item->'selected_rows' and a->'action' = item->'action'
            and a->'fields' = item->'fields' and a->'automatic' = item->'automatic'
            and a->'existing' = item->'existing') <> 1
      )
      or (item->>'action' in ('keep', 'combine') and jsonb_array_length(item->'selected_rows') <> 1)
      or ((item->>'automatic')::boolean and (item->>'action' <> 'keep'
        or jsonb_array_length(item->'group_rows') < 2
        or exists (select 1 from jsonb_array_elements(p_duplicate_audit) a
          where item->'group_rows' @> jsonb_build_array(a->'row_number')
            and public.plant_import_duplicate_comparable(a->'source') is distinct from public.plant_import_duplicate_comparable(item->'source'))))
      or (item->>'action' = 'combine' and (
        nullif(btrim(item->'source'->>'asset_code'), '') is null
        or exists (select 1 from jsonb_array_elements(p_duplicate_audit) a
          where item->'group_rows' @> jsonb_build_array(a->'row_number')
            and lower(btrim(a->'source'->>'asset_code')) is distinct from lower(btrim(item->'source'->>'asset_code')))
      ))
    then raise exception 'Invalid duplicate resolution audit'; end if;
  end loop;
  select coalesce(jsonb_agg(value order by (value->>'row_number')::integer), '[]'::jsonb)
    into expected_audit from jsonb_array_elements(p_duplicate_audit);
  perform set_config('plant_import.duplicate_audit', p_duplicate_audit::text, true);
  report := public.confirm_plant_import_reconciled(p_reference, p_rows, p_reconciliation);
  select coalesce(jsonb_agg(value->'duplicate_resolution' order by (value->>'row_number')::integer), '[]'::jsonb)
    into recorded_audit from jsonb_array_elements(report) where value ? 'duplicate_resolution';
  if recorded_audit is distinct from expected_audit then
    raise exception 'Import reference already used for a different duplicate resolution' using errcode = '23505';
  end if;
  perform set_config('plant_import.duplicate_audit', coalesce(previous_audit, ''), true);
  return report;
end;
$$;
create or replace function public.plant_import_enrich_history_insert()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  source_rows jsonb := nullif(current_setting('plant_import.original_rows', true), '')::jsonb;
  duplicate_audit jsonb := nullif(current_setting('plant_import.duplicate_audit', true), '')::jsonb;
  item jsonb;
  audit_item jsonb;
  enriched jsonb := '[]'::jsonb;
begin
  if source_rows is not null then
    new.request_rows := source_rows;
    new.report := public.plant_import_enrich_confirmation_report(new.report, source_rows);
  end if;
  if duplicate_audit is not null then
    for item in select value from jsonb_array_elements(new.report) loop
      select value into audit_item from jsonb_array_elements(duplicate_audit)
        where value->>'row_number' = item->>'row_number';
      if audit_item is not null then
        if item->>'outcome' = 'excluded'
          and not (audit_item->'selected_rows' @> jsonb_build_array(item->'row_number')) then
          if (audit_item->>'automatic')::boolean then
            item := (item - 'exclusion_reason') || jsonb_build_object('outcome', 'exact_duplicate',
              'reasons', jsonb_build_array('Automatically consolidated matching source row'));
          elsif audit_item->>'action' = 'combine' then
            item := (item - 'exclusion_reason') || jsonb_build_object('outcome', 'consolidated',
              'reasons', jsonb_build_array('Consolidated with the selected source row'));
          end if;
        end if;
        item := item || jsonb_build_object('duplicate_resolution', audit_item);
      end if;
      enriched := enriched || jsonb_build_array(item);
    end loop;
    new.report := enriched;
  end if;
  return new;
end;
$$;
commit;
