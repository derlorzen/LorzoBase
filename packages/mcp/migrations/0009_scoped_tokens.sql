-- NULL retains existing token semantics. Tenant tokens never receive global tools.
alter table lorz.mcp_tokens add column tenant_id uuid;
alter table lorz.mcp_tokens add column project_scope text;
