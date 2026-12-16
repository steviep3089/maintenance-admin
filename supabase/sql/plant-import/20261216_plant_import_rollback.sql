begin;
drop function public.import_plant_batch(jsonb);
drop function public.preview_plant_import(jsonb, boolean);
drop function public.plant_import_similar_id(text,text);
commit;
