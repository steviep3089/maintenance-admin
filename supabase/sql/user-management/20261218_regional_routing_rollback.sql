begin;

-- Data-preserving rollback: retain routing delivery and all-region access.
-- Disable configuration writes only after the operators have reconciled saves.
do $$
begin
  if exists (select 1 from public.regional_drive_jobs where state <> 'complete') then
    raise exception 'Finish or reconcile all Drive saves before rollback';
  end if;
end;
$$;
revoke execute on function public.finalize_regional_routing_cutover() from service_role;
revoke execute on function public.save_regional_notification_recipients(uuid, jsonb, boolean, uuid[]) from authenticated;
revoke execute on function public.save_regional_drive_configuration(uuid, jsonb, boolean, uuid[], boolean) from authenticated;
revoke insert, update, delete on public.regional_notification_recipients,
  public.regional_drive_destinations, public.regional_drive_settings from authenticated;

commit;
