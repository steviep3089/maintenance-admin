-- Remove the allocator without changing existing asset identifiers or history.
begin;

create temporary table plant_remove_allocator_privileges on commit drop as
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
  if not (select can_set and can_inherit from plant_remove_allocator_privileges) then
    grant plant_import_executor to current_user with inherit true, set true granted by current_user;
  end if;
end;
$$;

drop function if exists public.allocate_plant_asset_ids(integer);
drop sequence if exists public.plant_asset_id_reference_seq;

do $$
declare
  original record;
  current_memberships jsonb;
begin
  select * into original from plant_remove_allocator_privileges;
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
