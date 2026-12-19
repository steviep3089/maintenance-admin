begin;

-- Apply only as part of the coordinated cutover described in README.md.
create table public.regional_notification_recipients (
  id uuid primary key default gen_random_uuid(),
  division_id uuid not null references public.divisions(id) on delete restrict,
  user_id uuid references auth.users(id) on delete cascade,
  email text,
  created_at timestamptz not null default now(),
  check ((user_id is not null) <> (email is not null)),
  check (email is null or (email = lower(btrim(email)) and email ~ '^[^[:space:]<>@]+@[^[:space:]<>@]+\.[^[:space:]<>@]+$'))
);
create unique index regional_notification_recipients_user_key
  on public.regional_notification_recipients (division_id, user_id) where user_id is not null;
create unique index regional_notification_recipients_email_key
  on public.regional_notification_recipients (division_id, email) where email is not null;

create table public.regional_drive_destinations (
  id uuid primary key default gen_random_uuid(),
  division_id uuid not null references public.divisions(id) on delete restrict,
  name text not null check (length(btrim(name)) between 1 and 100),
  folder_id text,
  uses_existing_global boolean not null default false,
  created_at timestamptz not null default now(),
  check ((uses_existing_global and folder_id is null) or
         (not uses_existing_global and folder_id is not null and folder_id ~ '^[A-Za-z0-9_-]+$'))
);
create unique index regional_drive_destinations_folder_key
  on public.regional_drive_destinations (division_id, folder_id) where folder_id is not null;
create unique index regional_drive_destinations_global_key
  on public.regional_drive_destinations (division_id) where uses_existing_global;

create table public.regional_drive_settings (
  division_id uuid primary key references public.divisions(id) on delete restrict,
  use_global_fallback boolean not null default false
);

create table public.user_all_divisions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.regional_routing_cutover (
  singleton boolean primary key default true check (singleton),
  finalized_at timestamptz
);
insert into public.regional_routing_cutover(singleton) values (true);

create table public.regional_routing_audit (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  actor_id uuid,
  table_name text not null,
  action text not null,
  old_value jsonb,
  new_value jsonb
);

create table public.regional_notification_deliveries (
  request_id text not null,
  email text not null,
  claim_token uuid not null default gen_random_uuid(),
  state text not null check (state in ('sending', 'sent', 'unknown')),
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  primary key (request_id, email)
);

create table public.regional_notification_events (
  request_id text primary key,
  defect_id text not null,
  division_id uuid not null references public.divisions(id) on delete restrict,
  subject text not null,
  html text not null,
  created_at timestamptz not null default now()
);

create table public.regional_notification_unrouted (
  request_id text primary key,
  division_id uuid references public.divisions(id) on delete set null,
  priority integer,
  reason text not null,
  recorded_at timestamptz not null default now()
);

alter table public.regional_notification_recipients enable row level security;
alter table public.regional_drive_destinations enable row level security;
alter table public.regional_drive_settings enable row level security;
alter table public.user_all_divisions enable row level security;
alter table public.regional_routing_audit enable row level security;
alter table public.regional_notification_deliveries enable row level security;
alter table public.regional_notification_events enable row level security;
alter table public.regional_notification_unrouted enable row level security;
alter table public.regional_routing_cutover enable row level security;

revoke all on public.regional_notification_recipients, public.regional_drive_destinations,
  public.regional_drive_settings, public.user_all_divisions, public.regional_routing_audit,
  public.regional_notification_deliveries, public.regional_notification_events,
  public.regional_notification_unrouted, public.regional_routing_cutover from public, anon, authenticated;

create policy regional_recipients_admin on public.regional_notification_recipients
  for all to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'))
  with check (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy regional_drive_admin on public.regional_drive_destinations
  for all to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'))
  with check (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy regional_drive_settings_admin on public.regional_drive_settings
  for all to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'))
  with check (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy user_all_divisions_admin on public.user_all_divisions
  for all to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'))
  with check (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy regional_routing_audit_admin_read on public.regional_routing_audit
  for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy regional_notification_deliveries_admin_read on public.regional_notification_deliveries
  for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy regional_notification_events_admin_read on public.regional_notification_events
  for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));
create policy regional_notification_unrouted_admin_read on public.regional_notification_unrouted
  for select to authenticated
  using (exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'));

grant select on public.regional_notification_recipients to authenticated;
grant select on public.regional_notification_recipients to service_role;
grant select on public.regional_drive_destinations, public.regional_drive_settings to service_role;
grant select, insert, delete on public.user_all_divisions to service_role;
grant select on public.regional_drive_destinations, public.regional_drive_settings to authenticated;
grant select, insert, update, delete on public.user_all_divisions to authenticated;
grant select on public.regional_routing_audit to authenticated;
grant select on public.regional_notification_deliveries to authenticated;
grant select (request_id, defect_id, division_id, created_at) on public.regional_notification_events to authenticated;
grant select on public.regional_notification_unrouted to authenticated;

create function public.save_regional_drive_configuration(
  p_division_id uuid, p_destinations jsonb, p_fallback boolean, p_expected_ids uuid[], p_expected_fallback boolean
) returns void language plpgsql security definer set search_path = pg_catalog, public
as $$
declare item jsonb; current_fallback boolean;
begin
  if auth.uid() is null or not exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin') then raise exception 'Forbidden'; end if;
  if p_division_id is null or p_destinations is null or jsonb_typeof(p_destinations) <> 'array' or
     jsonb_array_length(p_destinations) > 100 or p_fallback is null or p_expected_ids is null or p_expected_fallback is null then
    raise exception 'Invalid Drive configuration';
  end if;
  perform pg_advisory_xact_lock(1280199765, 3);
  if not exists (select 1 from public.divisions where id = p_division_id) then raise exception 'Region not found'; end if;
  select coalesce((select use_global_fallback from public.regional_drive_settings where division_id = p_division_id), false) into current_fallback;
  if current_fallback <> p_expected_fallback or
     array(select id from public.regional_drive_destinations where division_id = p_division_id order by id)
     <> array(select id from unnest(p_expected_ids) as id order by id) then
    raise exception 'Drive configuration changed; refresh before saving';
  end if;
  delete from public.regional_drive_destinations where division_id = p_division_id;
  for item in select value from jsonb_array_elements(p_destinations) loop
    if jsonb_typeof(item) <> 'object' or length(btrim(item->>'name')) not between 1 and 100 or
       jsonb_typeof(item->'global') <> 'boolean' or
       ((item->>'global')::boolean = false and (item->>'folder_id') !~ '^[A-Za-z0-9_-]+$') then
      raise exception 'Invalid destination';
    end if;
    insert into public.regional_drive_destinations(division_id, name, folder_id, uses_existing_global)
    values (p_division_id, btrim(item->>'name'), case when (item->>'global')::boolean then null else item->>'folder_id' end,
      (item->>'global')::boolean);
  end loop;
  insert into public.regional_drive_settings(division_id, use_global_fallback) values (p_division_id, p_fallback)
    on conflict (division_id) do update set use_global_fallback = excluded.use_global_fallback;
end;
$$;
revoke all on function public.save_regional_drive_configuration(uuid,jsonb,boolean,uuid[],boolean) from public, anon, authenticated;
grant execute on function public.save_regional_drive_configuration(uuid,jsonb,boolean,uuid[],boolean) to authenticated;

create function public.save_regional_notification_recipients(
  p_division_id uuid, p_recipients jsonb, p_confirm_empty boolean, p_expected_ids uuid[]
)
returns void language plpgsql security definer set search_path = pg_catalog, public
as $$
declare
  item jsonb;
  recipient_user uuid;
  recipient_email text;
  seen_emails text[] := array[]::text[];
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then raise exception 'Forbidden'; end if;
  if not exists (select 1 from public.regional_routing_cutover where singleton and finalized_at is not null) then
    raise exception 'Recipient cutover is not finalized';
  end if;
  if p_division_id is null or p_recipients is null or jsonb_typeof(p_recipients) <> 'array'
     or jsonb_array_length(p_recipients) > 200 or p_confirm_empty is null or p_expected_ids is null then
    raise exception 'Invalid recipient configuration';
  end if;
  perform pg_advisory_xact_lock(1280199765, 2);
  if not exists (select 1 from public.divisions where id = p_division_id) then
    raise exception 'Region not found';
  end if;
  if array(select id from public.regional_notification_recipients where division_id = p_division_id order by id)
     <> array(select id from unnest(p_expected_ids) as id order by id) then
    raise exception 'Recipient configuration changed; refresh before saving';
  end if;
  if jsonb_array_length(p_recipients) = 0 and not p_confirm_empty and exists (
    select 1 from public.regional_notification_recipients where division_id = p_division_id
  ) then raise exception 'Confirmation required'; end if;
  for item in select value from jsonb_array_elements(p_recipients) loop
    if jsonb_typeof(item) <> 'object' or
       ((item->>'user_id' is not null) = (item->>'email' is not null)) then
      raise exception 'Invalid recipient';
    end if;
    recipient_user := null;
    recipient_email := null;
    if item->>'user_id' is not null then
      recipient_user := (item->>'user_id')::uuid;
      select lower(btrim(email)) into recipient_email from auth.users where id = recipient_user;
    else
      recipient_email := lower(btrim(item->>'email'));
    end if;
    if recipient_email is null or recipient_email !~ '^[^[:space:]<>@]+@[^[:space:]<>@]+\.[^[:space:]<>@]+$'
       or translate(recipient_email, chr(34) || chr(39) || ',;:' || chr(92), '') <> recipient_email
       or recipient_email = any(seen_emails) then
      raise exception 'Invalid or duplicate recipient';
    end if;
    seen_emails := array_append(seen_emails, recipient_email);
  end loop;
  delete from public.regional_notification_recipients where division_id = p_division_id;
  for item in select value from jsonb_array_elements(p_recipients) loop
    insert into public.regional_notification_recipients (division_id, user_id, email)
    values (p_division_id, (item->>'user_id')::uuid,
      case when item->>'email' is null then null else lower(btrim(item->>'email')) end);
  end loop;
end;
$$;
revoke all on function public.save_regional_notification_recipients(uuid, jsonb, boolean, uuid[]) from public, anon, authenticated;
grant execute on function public.save_regional_notification_recipients(uuid, jsonb, boolean, uuid[]) to authenticated;

create function public.record_regional_notification_event(
  p_request_id text, p_defect_id text, p_division_id uuid, p_subject text, p_html text
)
returns void language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  if p_request_id is null or p_request_id = '' or p_defect_id is null or p_defect_id = '' or
     p_division_id is null or p_subject is null or p_html is null then
    raise exception 'Invalid notification event';
  end if;
  insert into public.regional_notification_events (request_id, defect_id, division_id, subject, html)
    values (p_request_id, p_defect_id, p_division_id, p_subject, p_html)
    on conflict (request_id) do nothing;
  if not exists (select 1 from public.regional_notification_events
    where request_id = p_request_id and defect_id = p_defect_id
      and division_id = p_division_id and subject = p_subject and html = p_html) then
    raise exception 'Notification event mismatch';
  end if;
end;
$$;
revoke all on function public.record_regional_notification_event(text, text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.record_regional_notification_event(text, text, uuid, text, text) to service_role;

create function public.record_unrouted_notification(
  p_request_id text, p_division_id uuid, p_priority integer, p_reason text
)
returns void language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  if p_request_id is null or length(p_request_id) = 0 or
     p_reason not in ('no_valid_region', 'no_recipients', 'invalid_recipients') then
    raise exception 'Invalid unrouted notification';
  end if;
  insert into public.regional_notification_unrouted (request_id, division_id, priority, reason)
    values (p_request_id, p_division_id, p_priority, p_reason)
    on conflict (request_id) do update
      set division_id = excluded.division_id, priority = excluded.priority,
          reason = excluded.reason, recorded_at = now();
end;
$$;
revoke all on function public.record_unrouted_notification(text, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.record_unrouted_notification(text, uuid, integer, text) to service_role;

create function public.claim_regional_notification_delivery(p_request_id text, p_email text)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public
as $$
declare
  delivery public.regional_notification_deliveries%rowtype;
begin
  if p_request_id is null or length(p_request_id) = 0 or
     p_email is null or p_email <> lower(btrim(p_email)) or
     p_email !~ '^[^[:space:]<>@]+@[^[:space:]<>@]+\.[^[:space:]<>@]+$' then
    raise exception 'Invalid notification delivery claim';
  end if;
  insert into public.regional_notification_deliveries (request_id, email, state)
    values (p_request_id, p_email, 'sending')
    on conflict (request_id, email) do nothing
    returning * into delivery;
  if found then
    return jsonb_build_object('state', 'claimed', 'token', delivery.claim_token);
  end if;
  select * into delivery from public.regional_notification_deliveries
    where request_id = p_request_id and email = p_email;
  return jsonb_build_object('state', delivery.state);
end;
$$;

create function public.finish_regional_notification_delivery(
  p_request_id text, p_email text, p_token uuid, p_state text
)
returns boolean language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  if p_state not in ('sent', 'unknown') then
    raise exception 'Invalid notification delivery state';
  end if;
  update public.regional_notification_deliveries set state = p_state, completed_at = now()
    where request_id = p_request_id and email = p_email
      and claim_token = p_token and state = 'sending';
  return found;
end;
$$;
revoke all on function public.claim_regional_notification_delivery(text, text) from public, anon, authenticated;
revoke all on function public.finish_regional_notification_delivery(text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.claim_regional_notification_delivery(text, text) to service_role;
grant execute on function public.finish_regional_notification_delivery(text, text, uuid, text) to service_role;

create function public.review_regional_notification_delivery(
  p_actor_id uuid, p_request_id text, p_email text, p_action text, p_verified boolean, p_note text
)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public
as $$
declare
  delivery public.regional_notification_deliveries%rowtype;
  event public.regional_notification_events%rowtype;
  new_token uuid;
begin
  if p_actor_id is null or not exists (
    select 1 from public.user_roles where user_id = p_actor_id and role = 'admin'
  ) then raise exception 'Forbidden'; end if;
  if p_action is null or p_action not in ('mark_sent', 'retry') or p_verified is distinct from true or
     p_note is null or length(btrim(p_note)) < 3 or length(p_note) > 500 then
    raise exception 'Verification required';
  end if;
  select * into delivery from public.regional_notification_deliveries
    where request_id = p_request_id and email = p_email for update;
  if not found or (delivery.state <> 'unknown' and not
    (delivery.state = 'sending' and delivery.claimed_at < now() - interval '15 minutes')) then
    raise exception 'Delivery is not awaiting review';
  end if;
  select * into event from public.regional_notification_events where request_id = p_request_id;
  if not found then raise exception 'Original notification is unavailable'; end if;
  insert into public.regional_routing_audit (actor_id, table_name, action, old_value, new_value)
    values (p_actor_id, 'regional_notification_deliveries', 'REVIEW',
      jsonb_build_object('request_id', p_request_id, 'email', p_email, 'state', delivery.state),
      jsonb_build_object('action', p_action, 'note', btrim(p_note)));
  if p_action = 'mark_sent' then
    update public.regional_notification_deliveries set state = 'sent', completed_at = now()
      where request_id = p_request_id and email = p_email;
    return jsonb_build_object('state', 'sent');
  end if;
  new_token := gen_random_uuid();
  update public.regional_notification_deliveries
    set state = 'sending', claim_token = new_token, claimed_at = now(), completed_at = null
    where request_id = p_request_id and email = p_email;
  return jsonb_build_object('state', 'claimed', 'token', new_token,
    'subject', event.subject, 'html', event.html);
end;
$$;
revoke all on function public.review_regional_notification_delivery(uuid, text, text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.review_regional_notification_delivery(uuid, text, text, text, boolean, text) to service_role;

create function public.audit_regional_routing()
returns trigger language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  insert into public.regional_routing_audit (actor_id, table_name, action, old_value, new_value)
  values (auth.uid(), tg_table_name, tg_op,
    case when tg_op <> 'INSERT' then to_jsonb(old) end,
    case when tg_op <> 'DELETE' then to_jsonb(new) end);
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.audit_regional_routing() from public, anon, authenticated;

create trigger audit_regional_recipients after insert or update or delete
  on public.regional_notification_recipients for each row execute function public.audit_regional_routing();
create trigger audit_regional_drive after insert or update or delete
  on public.regional_drive_destinations for each row execute function public.audit_regional_routing();
create trigger audit_regional_drive_settings after insert or update or delete
  on public.regional_drive_settings for each row execute function public.audit_regional_routing();
create trigger audit_user_all_divisions after insert or update or delete
  on public.user_all_divisions for each row execute function public.audit_regional_routing();

create function public.lock_all_division_access()
returns trigger language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  perform pg_advisory_xact_lock(1280199765, 1);
  return null;
end;
$$;
revoke all on function public.lock_all_division_access() from public, anon, authenticated;
create trigger lock_new_division_access before insert on public.divisions
  for each statement execute function public.lock_all_division_access();
create trigger lock_all_user_division_access before insert or delete on public.user_all_divisions
  for each statement execute function public.lock_all_division_access();

create function public.set_user_regional_access(
  p_user_id uuid, p_division_ids uuid[], p_all_divisions boolean
)
returns void language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null or not exists (
    select 1 from public.user_roles where user_id = auth.uid() and role = 'admin'
  ) then
    raise exception 'Forbidden';
  end if;
  if p_user_id is null or p_all_divisions is null or p_division_ids is null or
     (not p_all_divisions and cardinality(p_division_ids) = 0) then
    raise exception 'Invalid regional access';
  end if;
  perform pg_advisory_xact_lock(1280199765, 1);
  if p_all_divisions then
    insert into public.user_all_divisions (user_id) values (p_user_id)
    on conflict (user_id) do nothing;
    insert into public.user_divisions (user_id, division_id)
    select p_user_id, d.id from public.divisions d
    on conflict (user_id, division_id) do nothing;
  else
    delete from public.user_all_divisions where user_id = p_user_id;
    delete from public.user_divisions where user_id = p_user_id;
    insert into public.user_divisions (user_id, division_id)
    select p_user_id, division_id from unnest(p_division_ids) as division_id
    on conflict (user_id, division_id) do nothing;
  end if;
end;
$$;
revoke all on function public.set_user_regional_access(uuid, uuid[], boolean) from public, anon, authenticated;
grant execute on function public.set_user_regional_access(uuid, uuid[], boolean) to authenticated;

create function public.refresh_legacy_regional_recipients() returns void
language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  perform pg_advisory_xact_lock(1280199765, 2);
  if exists (select 1 from public.regional_routing_cutover where singleton and finalized_at is null) then
    delete from public.regional_notification_recipients r
    where r.user_id is not null and not exists (
      select 1 from public.user_roles ur
      where ur.user_id = r.user_id and ur.role = 'admin'
        and (
          exists (select 1 from public.user_all_divisions ua where ua.user_id = r.user_id)
          or exists (select 1 from public.user_divisions ud
            where ud.user_id = r.user_id and ud.division_id = r.division_id)
        )
    );
    insert into public.regional_notification_recipients (division_id, user_id)
      select distinct ud.division_id, ud.user_id from public.user_divisions ud
      join public.user_roles ur on ur.user_id = ud.user_id and ur.role = 'admin'
      where not exists (select 1 from public.user_all_divisions ua where ua.user_id = ud.user_id)
        and not exists (select 1 from public.regional_notification_recipients r
          where r.division_id = ud.division_id and r.user_id = ud.user_id);
  end if;
end;
$$;
create function public.sync_legacy_regional_recipients() returns trigger
language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  perform public.refresh_legacy_regional_recipients();
  return null;
end;
$$;
revoke all on function public.refresh_legacy_regional_recipients() from public, anon, authenticated;
revoke all on function public.sync_legacy_regional_recipients() from public, anon, authenticated;
lock table public.user_roles, public.user_divisions in share row exclusive mode;
create trigger sync_legacy_recipients_assignments after insert or update or delete on public.user_divisions
  for each statement execute function public.sync_legacy_regional_recipients();
create trigger sync_legacy_recipients_roles after insert or update or delete on public.user_roles
  for each statement execute function public.sync_legacy_regional_recipients();
select public.refresh_legacy_regional_recipients();

create function public.finalize_regional_routing_cutover() returns void
language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  lock table public.user_roles, public.user_divisions in share row exclusive mode;
  perform public.refresh_legacy_regional_recipients();
  update public.regional_routing_cutover set finalized_at = now() where singleton and finalized_at is null;
  if not found then raise exception 'Cutover already finalized'; end if;
end;
$$;
revoke all on function public.finalize_regional_routing_cutover() from public, anon, authenticated;
grant execute on function public.finalize_regional_routing_cutover() to service_role;

-- The existing global folder is a server-side secret. It is not copied into
-- the database; the marker is resolved by the Drive function at upload time.
insert into public.regional_drive_destinations (division_id, name, uses_existing_global)
select id, 'Existing Drive folder', true from public.divisions;

create function public.add_all_division_user_assignments()
returns trigger language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  insert into public.user_divisions (user_id, division_id)
  select new.user_id, d.id from public.divisions d
  on conflict (user_id, division_id) do nothing;
  return new;
end;
$$;
revoke all on function public.add_all_division_user_assignments() from public, anon, authenticated;
create trigger add_all_division_user_assignments after insert on public.user_all_divisions
  for each row execute function public.add_all_division_user_assignments();

create function public.add_new_division_to_all_users()
returns trigger language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
  insert into public.user_divisions (user_id, division_id)
  select u.user_id, new.id from public.user_all_divisions u
  on conflict (user_id, division_id) do nothing;
  return new;
end;
$$;
revoke all on function public.add_new_division_to_all_users() from public, anon, authenticated;
create trigger add_new_division_to_all_users after insert on public.divisions
  for each row execute function public.add_new_division_to_all_users();

commit;
