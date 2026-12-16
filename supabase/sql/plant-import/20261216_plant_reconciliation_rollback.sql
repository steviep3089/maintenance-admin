begin;
grant plant_import_executor to current_user;
drop function public.confirm_plant_import(uuid, jsonb);
revoke plant_import_executor from current_user;
drop function public.reconcile_plant_import(jsonb, uuid);
-- Keep uniqueness enforcement and audit triggers, table and historical records.
commit;
