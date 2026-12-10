-- Scoped administrative writes require a separate authenticated admin approval.
alter table lorz.mcp_confirmations
  add column approval_id uuid not null default gen_random_uuid() unique,
  add column tool text,
  add column preview text,
  add column approval_required boolean not null default false,
  add column approved_by text,
  add column approved_at timestamptz;
