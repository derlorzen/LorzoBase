create table public.notes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references lorz.tenants (id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now()
);
alter table public.notes enable row level security;
create policy notes_member on public.notes for all to authenticated
  using (tenant_id = any (coalesce((select lorz.my_tenant_ids()), '{}'::uuid[])))
  with check (lorz.has_permission(tenant_id, 'notes.write'));
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.notes to authenticated;
