-- Apply only after review and separate production approval.
begin;

-- Legacy callers cannot provide a reviewed snapshot, so only the checked
-- management endpoint may be called directly by authenticated clients.
revoke execute on function public.manage_plant_import_mapping(uuid,text,text,text) from authenticated;

create function public.manage_plant_import_mapping_checked(
  p_profile uuid, p_kind text, p_source text, p_target text, p_expected_target text, p_expected_updated_at timestamptz
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  old_target text;
  old_updated_at timestamptz;
begin
  if auth.uid() is null or not exists (select 1 from public.user_roles where user_id=auth.uid() and role='admin') then
    raise exception 'Not authorised' using errcode='42501';
  end if;
  if exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user) then
    raise exception 'Plant import is unavailable during maintenance' using errcode='42501';
  end if;
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  select target_name, updated_at into old_target, old_updated_at from public.plant_import_mappings
    where profile_id=p_profile and kind=p_kind and source_key=public.plant_import_mapping_key(p_kind,p_source);
  if old_target is distinct from p_expected_target or old_updated_at is distinct from p_expected_updated_at then
    raise exception 'Saved mapping changed; review it before saving';
  end if;
  perform public.manage_plant_import_mapping(p_profile,p_kind,p_source,p_target);
end;
$$;
revoke all on function public.manage_plant_import_mapping_checked(uuid,text,text,text,text,timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.manage_plant_import_mapping_checked(uuid,text,text,text,text,timestamptz) to authenticated;

create or replace function public.save_confirmed_plant_import_mappings(p_reference uuid, p_profile uuid, p_mappings jsonb)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  h public.plant_import_history%rowtype;
  previous public.plant_import_mapping_batches%rowtype;
  item jsonb;
  old_target text;
  old_updated_at timestamptz;
begin
  if auth.uid() is null or not exists (select 1 from public.user_roles where user_id=auth.uid() and role='admin') then
    raise exception 'Not authorised' using errcode='42501';
  end if;
  if exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user) then
    raise exception 'Plant import is unavailable during maintenance' using errcode='42501';
  end if;
  if not exists (select 1 from public.plant_import_mapping_profiles where id=p_profile) or
    jsonb_typeof(p_mappings) is distinct from 'array' or jsonb_array_length(p_mappings)>500 or octet_length(p_mappings::text)>100000 then
    raise exception 'Invalid remembered mappings';
  end if;
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  select * into h from public.plant_import_history where reference=p_reference and actor_id=auth.uid();
  if not found then raise exception 'Confirmed import unavailable'; end if;
  select * into previous from public.plant_import_mapping_batches where reference=p_reference;
  if found then
    if previous.actor_id<>auth.uid() or previous.profile_id is distinct from p_profile or previous.mappings is distinct from p_mappings then
      raise exception 'Import reference already used for different mappings' using errcode='23505';
    end if;
    return;
  end if;
  for item in select value from jsonb_array_elements(p_mappings) loop
    if jsonb_typeof(item) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(item) k where k not in ('kind','source','target','expected_target','expected_updated_at'))
      or jsonb_typeof(item->'kind') is distinct from 'string'
      or item->>'kind' not in ('regions','suppliers','plant_types')
      or jsonb_typeof(item->'source') is distinct from 'string'
      or jsonb_typeof(item->'target') is distinct from 'string'
      or (item ? 'expected_target' and jsonb_typeof(item->'expected_target') is distinct from 'string')
      or (item ? 'expected_updated_at' and jsonb_typeof(item->'expected_updated_at') is distinct from 'string')
      or ((item ? 'expected_target') <> (item ? 'expected_updated_at'))
      or (select count(*) from jsonb_array_elements(h.reconciliation->(item->>'kind')) e
        where e->>'action'='link' and e->>'source'=item->>'source' and e->>'target_name'=item->>'target') <> 1
      or (select count(*) from jsonb_array_elements(p_mappings) m
        where m->>'kind'=item->>'kind' and public.plant_import_mapping_key(m->>'kind',m->>'source')=
          public.plant_import_mapping_key(item->>'kind',item->>'source')) <> 1 then
      raise exception 'Mapping was not approved in this import';
    end if;
    select target_name, updated_at into old_target, old_updated_at from public.plant_import_mappings
      where profile_id=p_profile and kind=item->>'kind' and source_key=public.plant_import_mapping_key(item->>'kind',item->>'source');
    if (item ? 'expected_target' and (old_target is distinct from item->>'expected_target' or
        old_updated_at is distinct from (item->>'expected_updated_at')::timestamptz)) or
       (not (item ? 'expected_target') and old_target is not null) then
      raise exception 'Saved mapping changed; review it before importing';
    end if;
    perform public.manage_plant_import_mapping(p_profile,item->>'kind',item->>'source',item->>'target');
    update public.plant_import_mapping_events set import_reference=p_reference where id=currval('public.plant_import_mapping_events_id_seq');
  end loop;
  insert into public.plant_import_mapping_batches(reference,actor_id,profile_id,mappings) values(p_reference,auth.uid(),p_profile,p_mappings);
end;
$$;
commit;
