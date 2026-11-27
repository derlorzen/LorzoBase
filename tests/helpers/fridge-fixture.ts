/** Minimal FridgeOS-like schema written in Supabase style (auth.uid(), grants to authenticated). */
export const fridgeSql = (prefix: string) => `
set role ${prefix}_owner;
create table public.households (id uuid primary key default gen_random_uuid(), name text not null);
create table public.household_members (
  household_id uuid references public.households on delete cascade,
  user_id uuid references auth.users on delete cascade,
  role text not null default 'MEMBER', primary key (household_id, user_id));
create table public.products (id uuid primary key default gen_random_uuid(), name text not null, brand text);
create table public.storage_locations (id uuid primary key default gen_random_uuid(), household_id uuid not null references public.households on delete cascade, name text not null, sort_order int not null default 0);
create table public.inventory_batches (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households on delete cascade,
  product_id uuid not null references public.products,
  storage_location_id uuid references public.storage_locations,
  quantity numeric(12,3) not null check (quantity >= 0),
  expiry_date date, version int not null default 1, secret_note text,
  created_at timestamptz not null default now());
create index on public.inventory_batches (household_id, expiry_date);

create or replace function public.is_household_member(h uuid) returns boolean language sql stable security definer set search_path = public
as $$ select exists(select 1 from public.household_members m where m.household_id = h and m.user_id = auth.uid()) $$;

alter table public.households enable row level security;
alter table public.inventory_batches enable row level security;
alter table public.storage_locations enable row level security;
alter table public.products enable row level security;
create policy h_sel on public.households for select to authenticated using (public.is_household_member(id));
create policy b_all on public.inventory_batches for all to authenticated using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy l_all on public.storage_locations for all to authenticated using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy p_sel on public.products for select to anon, authenticated using (true);

grant usage on schema public to anon, authenticated;
grant select on public.households, public.products to anon, authenticated;
grant select, insert, update, delete on public.inventory_batches, public.storage_locations to authenticated;

-- Atomic inventory mutation with optimistic locking (FridgeOS pattern).
create or replace function public.apply_inventory_delta(p_batch_id uuid, p_delta numeric, p_expected_version int)
returns table (id uuid, quantity numeric, version int)
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.inventory_batches b where b.id = p_batch_id and public.is_household_member(b.household_id)) then
    raise exception 'batch not found' using errcode = 'P0001';
  end if;
  return query update public.inventory_batches b set quantity = b.quantity + p_delta, version = b.version + 1
    where b.id = p_batch_id and b.version = p_expected_version returning b.id, b.quantity, b.version;
  if not found then raise exception 'version conflict' using errcode = 'P0001', hint = 'reload'; end if;
end $$;
create or replace function public.household_count() returns int language sql stable as $$ select count(*)::int from public.households $$;
create or replace function public.internal_reset() returns void language sql as $$ delete from public.inventory_batches $$;
grant execute on function public.apply_inventory_delta(uuid, numeric, int), public.household_count() to authenticated;
grant execute on function public.internal_reset() to authenticated;
grant execute on function public.is_household_member(uuid) to authenticated;
reset role;
`;

export const fridgeExposure = {
  tables: [
    { table: "households", operations: ["select" as const] },
    { table: "products", operations: ["select" as const], anonymous: true },
    {
      table: "storage_locations",
      operations: ["select" as const, "insert" as const, "update" as const, "delete" as const],
    },
    {
      table: "inventory_batches",
      operations: ["select" as const, "insert" as const, "update" as const, "delete" as const],
      columns: [
        "id",
        "household_id",
        "product_id",
        "storage_location_id",
        "quantity",
        "expiry_date",
        "version",
        "created_at",
      ],
      writableColumns: ["household_id", "product_id", "storage_location_id", "quantity", "expiry_date"],
    },
  ],
  rpc: [{ name: "apply_inventory_delta" }, { name: "household_count" }],
};
