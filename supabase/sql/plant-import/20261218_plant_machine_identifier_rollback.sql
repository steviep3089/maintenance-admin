-- Refuse rollback if any combined machine identifiers would be discarded.
begin;

do $$
begin
  if exists (select 1 from public.plant_assets where machine_identifier is not null) then
    raise exception 'Rollback refused: plant_assets.machine_identifier contains data';
  end if;
end;
$$;

create temporary table plant_identifier_rollback_privileges on commit drop as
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
  if not (select can_set and can_inherit from plant_identifier_rollback_privileges) then
    grant plant_import_executor to current_user with inherit true, set true granted by current_user;
  end if;
end;
$$;

drop trigger if exists plant_assets_import_identifier_context on public.plant_assets;
drop trigger if exists plant_assets_reject_na_identifiers on public.plant_assets;
drop trigger if exists plant_import_history_identifier_context on public.plant_import_history;

drop function if exists public.plant_assets_reject_na_identifiers();
drop function if exists public.plant_import_apply_audit_context();
drop function if exists public.plant_import_enrich_history_insert();
drop function if exists public.plant_import_enrich_confirmation_report(jsonb, jsonb);

drop function if exists public.confirm_plant_import_reconciled(uuid, jsonb, jsonb);
alter function public.confirm_plant_import_reconciled_legacy(uuid, jsonb, jsonb) rename to confirm_plant_import_reconciled;
revoke all on function public.confirm_plant_import_reconciled(uuid, jsonb, jsonb) from public, anon, service_role;
grant execute on function public.confirm_plant_import_reconciled(uuid, jsonb, jsonb) to authenticated;

drop function if exists public.confirm_plant_import(uuid, jsonb);
alter function public.confirm_plant_import_legacy(uuid, jsonb) rename to confirm_plant_import;

drop function if exists public.reconcile_plant_import(jsonb, uuid);
alter function public.reconcile_plant_import_legacy(jsonb, uuid) rename to reconcile_plant_import;
drop function if exists public.plant_import_prepare_rows(jsonb, boolean);

drop function if exists public.preview_plant_import(jsonb, boolean);
alter function public.preview_plant_import_legacy(jsonb, boolean) rename to preview_plant_import;
revoke all on function public.preview_plant_import(jsonb, boolean) from public, anon, service_role;
grant execute on function public.preview_plant_import(jsonb, boolean) to authenticated;
drop function if exists public.plant_import_enrich_preview(jsonb, jsonb, boolean);
revoke all on function public.reconcile_plant_import(jsonb, uuid) from public, anon, authenticated, service_role;
grant execute on function public.reconcile_plant_import(jsonb, uuid) to plant_import_executor;
revoke all on function public.confirm_plant_import(uuid, jsonb) from public, anon, service_role;
grant execute on function public.confirm_plant_import(uuid, jsonb) to authenticated;

drop function if exists public.plant_import_normalize_identifier(text);
drop function if exists public.allocate_plant_asset_ids(integer);
drop sequence if exists public.plant_asset_id_reference_seq;
alter table public.plant_assets drop column machine_identifier;

do $$
declare
  original record;
  current_memberships jsonb;
begin
  select * into original from plant_identifier_rollback_privileges;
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
