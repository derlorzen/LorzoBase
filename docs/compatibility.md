# Supabase client compatibility

The CI baseline uses **@supabase/supabase-js 2.119.2** with PostgreSQL 17. This table describes covered scenarios, not a guarantee of API equivalence. Start with a read-only analysis and test on a copy before switching traffic.

| Surface                | Required modules                        | Covered behavior and limits                                                                         | Executable evidence                                                   |
| ---------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Auth                   | auth, supabase-compat                   | Password, refresh, account flows and redirects. Existing sessions and MFA factors are not imported. | [Auth](../tests/integration/supabase-auth-flows.test.ts)              |
| REST and RPC           | data-api, supabase-compat               | Filters, joins, writes and RPC. Explicit exposure required, no overloaded RPCs.                     | [Client](../tests/integration/supabase-js.test.ts)                    |
| Storage                | storage, supabase-compat                | Upload, download and signed links. Personal layout with supabase-db for imported storage policies.  | [Policies](../tests/integration/supabase-db-storage-policies.test.ts) |
| Broadcast and presence | realtime, supabase-compat               | WebSocket channels. Private channels follow LorzoBase naming rules.                                 | [Sockets](../tests/integration/realtime-ws.test.ts)                   |
| postgres_changes       | realtime, supabase-compat, supabase-db  | Published tables only. DELETE carries the key and cannot be filtered.                               | [Subscriptions](../tests/integration/supabase-db-changes.test.ts)     |
| Edge functions         | functions, supabase-compat, supabase-db | Deno runtime with local source directory and secrets provided by operator.                          | [Deno](../tests/integration/supabase-db-edge.test.ts)                 |
| JWT metadata           | supabase-db                             | SQL auth.jwt() includes application and user metadata. Verify custom policies.                      | [Claims](../tests/integration/supabase-db-jwt.test.ts)                |
| Migration              | migration for the admin wizard          | Source read-only. Check extensions, grants, providers and file ownership. No GraphQL endpoint.      | [Import](../tests/integration/supabase-migrator.test.ts)              |

With the [test prerequisites](../CONTRIBUTING.md) in place run `pnpm exec vitest run tests/integration/supabase-*.test.ts tests/integration/realtime-ws.test.ts`. Check for skipped Deno tests. Review the [migration guide](modules/supabase-migrator.md) before making any change.

## Second client check

A separate CI runner installs **2.121.0** in its disposable checkout. On 2 January 2027 the five selected suites passed locally (33 tests). They cover the core client, account flows, storage policies, database change events and realtime sockets. The other rows above remain scoped to the pinned baseline.

To reproduce in a fresh throwaway checkout after installing dependencies and starting the local test database, run the following. The first command rewrites the manifest and lockfile in that checkout.

```bash
pnpm add --workspace-root --save-dev --save-exact --ignore-scripts @supabase/supabase-js@2.121.0
pnpm exec vitest run tests/integration/{supabase-js,supabase-auth-flows,supabase-db-storage-policies,supabase-db-changes,realtime-ws}.test.ts
```
