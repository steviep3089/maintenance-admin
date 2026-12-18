-- Apply explicitly after review; never use db push.
begin;

create table public.plant_import_mapping_profiles (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 200 and name = regexp_replace(btrim(name), '\s+', ' ', 'g')),
  created_at timestamptz not null default now(),
  created_by uuid not null
);
create unique index plant_import_mapping_profiles_name on public.plant_import_mapping_profiles (lower(name));
create table public.plant_import_mappings (
  profile_id uuid not null references public.plant_import_mapping_profiles(id),
  kind text not null check (kind in ('regions', 'suppliers', 'plant_types')),
  source_key text not null,
  source_name text not null,
  target_name text not null,
  updated_at timestamptz not null default now(),
  updated_by uuid not null,
  primary key (profile_id, kind, source_key)
);
create table public.plant_import_mapping_events (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  actor_id uuid not null,
  profile_id uuid not null references public.plant_import_mapping_profiles(id),
  kind text not null,
  source_name text not null,
  previous_target text,
  target_name text,
  import_reference uuid
);
create table public.plant_import_mapping_batches (
  reference uuid primary key references public.plant_import_history(reference),
  actor_id uuid not null,
  profile_id uuid not null references public.plant_import_mapping_profiles(id),
  mappings jsonb not null
);
alter table public.plant_import_mapping_profiles enable row level security;
alter table public.plant_import_mappings enable row level security;
alter table public.plant_import_mapping_events enable row level security;
alter table public.plant_import_mapping_batches enable row level security;
revoke all on public.plant_import_mapping_profiles, public.plant_import_mappings, public.plant_import_mapping_events, public.plant_import_mapping_batches from public, anon, authenticated, service_role;
grant select on public.plant_import_mapping_profiles, public.plant_import_mappings, public.plant_import_mapping_events to authenticated;
create policy plant_import_mapping_profiles_admin_read on public.plant_import_mapping_profiles for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy plant_import_mappings_admin_read on public.plant_import_mappings for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy plant_import_mapping_events_admin_read on public.plant_import_mapping_events for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));

create function public.plant_import_mapping_key(p_kind text, p_name text)
returns text language sql immutable set search_path = ''
as $$ select case when p_kind = 'plant_types'
  then lower(regexp_replace(p_name, '[_/[:space:]]+', '', 'g'))
  else lower(regexp_replace(btrim(p_name), '\s+', ' ', 'g')) end $$;
revoke all on function public.plant_import_mapping_key(text,text) from public, anon, authenticated, service_role;

create function public.create_plant_import_mapping_profile(p_name text)
returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  v_id uuid;
  v_name text := regexp_replace(btrim(p_name), '\s+', ' ', 'g');
begin
  if auth.uid() is null or not exists (select 1 from public.user_roles where user_id=auth.uid() and role='admin') then
    raise exception 'Not authorised' using errcode='42501';
  end if;
  if exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user) then
    raise exception 'Plant import is unavailable during maintenance' using errcode='42501';
  end if;
  if v_name is null or length(v_name) not between 1 and 200 then raise exception 'Invalid profile name'; end if;
  insert into public.plant_import_mapping_profiles(name,created_by) values (v_name,auth.uid()) returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.create_plant_import_mapping_profile(text) from public, anon, authenticated, service_role;
grant execute on function public.create_plant_import_mapping_profile(text) to authenticated;

create function public.manage_plant_import_mapping(p_profile uuid, p_kind text, p_source text, p_target text)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  key text;
  old_target text;
  matches integer;
begin
  if auth.uid() is null or not exists (select 1 from public.user_roles where user_id=auth.uid() and role='admin') then
    raise exception 'Not authorised' using errcode='42501';
  end if;
  if exists (select 1 from public.get_maintenance_status() where enabled and not is_super_user) then
    raise exception 'Plant import is unavailable during maintenance' using errcode='42501';
  end if;
  if not exists (select 1 from public.plant_import_mapping_profiles where id=p_profile) or
    p_kind not in ('regions','suppliers','plant_types') or p_kind is null or
    p_source is null or length(btrim(p_source)) not between 1 and 200 or
    (p_target is not null and length(btrim(p_target)) not between 1 and 200) then
    raise exception 'Invalid mapping';
  end if;
  key := public.plant_import_mapping_key(p_kind, p_source);
  if p_target is not null then
    if p_kind='regions' then
      select count(*) into matches from public.divisions where public.plant_import_mapping_key(p_kind,name)=public.plant_import_mapping_key(p_kind,p_target);
    elsif p_kind='suppliers' then
      select count(*) into matches from public.plant_suppliers where public.plant_import_mapping_key(p_kind,name)=public.plant_import_mapping_key(p_kind,p_target);
    else
      select count(*) into matches from public.plant_types where lower(regexp_replace(name,'[_/[:space:]]+','','g'))=lower(regexp_replace(p_target,'[_/[:space:]]+','','g'));
    end if;
    if matches <> 1 then raise exception 'Selected target is missing or ambiguous'; end if;
  end if;
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  select target_name into old_target from public.plant_import_mappings where profile_id=p_profile and kind=p_kind and source_key=key;
  if p_target is null then
    delete from public.plant_import_mappings where profile_id=p_profile and kind=p_kind and source_key=key;
    if not found then raise exception 'Mapping no longer exists'; end if;
  else
    insert into public.plant_import_mappings(profile_id,kind,source_key,source_name,target_name,updated_by)
      values (p_profile,p_kind,key,btrim(p_source),btrim(p_target),auth.uid())
      on conflict (profile_id,kind,source_key) do update set source_name=excluded.source_name,
        target_name=excluded.target_name,updated_by=excluded.updated_by,updated_at=now();
  end if;
  insert into public.plant_import_mapping_events(actor_id,profile_id,kind,source_name,previous_target,target_name)
    values (auth.uid(),p_profile,p_kind,btrim(p_source),old_target,case when p_target is null then null else btrim(p_target) end);
end;
$$;
revoke all on function public.manage_plant_import_mapping(uuid,text,text,text) from public, anon, authenticated, service_role;
grant execute on function public.manage_plant_import_mapping(uuid,text,text,text) to authenticated;

create function public.confirm_plant_import_with_mappings(p_reference uuid, p_rows jsonb, p_reconciliation jsonb,
  p_duplicate_audit jsonb, p_mappings jsonb, p_profile uuid)
returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  report jsonb;
begin
  if jsonb_typeof(p_mappings) is distinct from 'array' or jsonb_array_length(p_mappings)>500 or octet_length(p_mappings::text)>100000 then
    raise exception 'Invalid remembered mappings';
  end if;
  if not exists (select 1 from public.plant_import_history where reference=p_reference) then
    perform public.validate_plant_import_saved_mappings(p_profile,p_reconciliation);
  end if;
  report := public.confirm_plant_import_with_duplicates(p_reference,p_rows,p_reconciliation,p_duplicate_audit);
  perform public.save_confirmed_plant_import_mappings(p_reference,p_profile,p_mappings);
  return report;
end;
$$;

create function public.validate_plant_import_saved_mappings(p_profile uuid, p_reconciliation jsonb)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  category text;
  item jsonb;
  v_source_key text;
  exact_count integer;
  mapping_count integer;
begin
  if auth.uid() is null or not exists (select 1 from public.user_roles where user_id=auth.uid() and role='admin') then
    raise exception 'Not authorised' using errcode='42501';
  end if;
  if not exists (select 1 from public.plant_import_mapping_profiles where id=p_profile) or
    jsonb_typeof(p_reconciliation) is distinct from 'object' then raise exception 'Invalid reconciliation request'; end if;
  perform pg_advisory_xact_lock(1886151028, 1768779888);
  lock table public.divisions, public.plant_suppliers, public.plant_types in share mode;
  foreach category in array array['regions','suppliers','plant_types'] loop
    if jsonb_typeof(p_reconciliation->category) is distinct from 'array' then raise exception 'Invalid reconciliation request'; end if;
    for item in select value from jsonb_array_elements(p_reconciliation->category)
      where value->>'suggestion_reason'='Automatically linked: saved mapping.' loop
      v_source_key := public.plant_import_mapping_key(category,item->>'source');
      select count(*) into mapping_count from public.plant_import_mappings
        where profile_id=p_profile and kind=category and plant_import_mappings.source_key=v_source_key and target_name=item->>'target_name';
      if category='regions' then
        select count(*) into exact_count from public.divisions where public.plant_import_mapping_key(category,name)=v_source_key;
      elsif category='suppliers' then
        select count(*) into exact_count from public.plant_suppliers where public.plant_import_mapping_key(category,name)=v_source_key;
      else
        select count(*) into exact_count from public.plant_types where public.plant_import_mapping_key(category,name)=v_source_key;
      end if;
      if item->>'action'<>'link' or mapping_count<>1 or exact_count<>0 then
        raise exception 'Saved mapping or catalogue changed; refresh reconciliation';
      end if;
    end loop;
  end loop;
end;
$$;
revoke all on function public.validate_plant_import_saved_mappings(uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.validate_plant_import_saved_mappings(uuid,jsonb) to authenticated;

create function public.save_confirmed_plant_import_mappings(p_reference uuid, p_profile uuid, p_mappings jsonb)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  h public.plant_import_history%rowtype;
  previous public.plant_import_mapping_batches%rowtype;
  item jsonb;
  old_target text;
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
      or exists(select 1 from jsonb_object_keys(item) k where k not in ('kind','source','target'))
      or jsonb_typeof(item->'kind') is distinct from 'string'
      or item->>'kind' not in ('regions','suppliers','plant_types')
      or jsonb_typeof(item->'source') is distinct from 'string'
      or jsonb_typeof(item->'target') is distinct from 'string'
      or (select count(*) from jsonb_array_elements(h.reconciliation->(item->>'kind')) e
        where e->>'action'='link' and e->>'source'=item->>'source' and e->>'target_name'=item->>'target') <> 1
      or (select count(*) from jsonb_array_elements(p_mappings) m
        where m->>'kind'=item->>'kind' and public.plant_import_mapping_key(m->>'kind',m->>'source')=
          public.plant_import_mapping_key(item->>'kind',item->>'source')) <> 1 then
      raise exception 'Mapping was not approved in this import';
    end if;
    select target_name into old_target from public.plant_import_mappings
      where profile_id=p_profile and kind=item->>'kind' and source_key=public.plant_import_mapping_key(item->>'kind',item->>'source');
    if old_target is not null and old_target<>item->>'target' then
      raise exception 'Saved mapping changed; review it before importing';
    end if;
    perform public.manage_plant_import_mapping(p_profile,item->>'kind',item->>'source',item->>'target');
    update public.plant_import_mapping_events set import_reference=p_reference where id=currval('public.plant_import_mapping_events_id_seq');
  end loop;
  insert into public.plant_import_mapping_batches(reference,actor_id,profile_id,mappings) values(p_reference,auth.uid(),p_profile,p_mappings);
end;
$$;
revoke all on function public.save_confirmed_plant_import_mappings(uuid,uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.save_confirmed_plant_import_mappings(uuid,uuid,jsonb) to authenticated;
revoke all on function public.confirm_plant_import_with_mappings(uuid,jsonb,jsonb,jsonb,jsonb,uuid) from public, anon, authenticated, service_role;
grant execute on function public.confirm_plant_import_with_mappings(uuid,jsonb,jsonb,jsonb,jsonb,uuid) to authenticated;
commit;
