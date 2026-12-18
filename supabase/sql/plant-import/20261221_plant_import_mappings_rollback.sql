-- Return to the previous portal first. Mapping records and audit events are retained.
begin;
drop function public.confirm_plant_import_with_mappings(uuid,jsonb,jsonb,jsonb,jsonb,uuid);
drop function public.save_confirmed_plant_import_mappings(uuid,uuid,jsonb);
drop function public.validate_plant_import_saved_mappings(uuid,jsonb);
drop function public.manage_plant_import_mapping(uuid,text,text,text);
drop function public.create_plant_import_mapping_profile(text);
commit;
