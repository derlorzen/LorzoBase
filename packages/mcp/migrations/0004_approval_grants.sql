-- Allow the service role to record human approvals, not alter confirmation bindings.
grant update (approved_by, approved_at) on lorz.mcp_confirmations to service_role;
