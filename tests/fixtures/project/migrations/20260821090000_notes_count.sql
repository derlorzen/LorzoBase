create or replace function public.notes_count() returns int language sql stable as $$ select count(*)::int from public.notes $$;
grant execute on function public.notes_count() to authenticated;
