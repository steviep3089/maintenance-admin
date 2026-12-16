begin;

drop function public.admit_contracts_asset_lookup(uuid);
drop table contracts_asset_lookup_private.admissions;
drop schema contracts_asset_lookup_private;

commit;
