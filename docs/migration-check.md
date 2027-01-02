# Check a migration before moving any data

See a [synthetic report](migration-sample.md) without a database. The example is illustrative. The CLI does not open a source connection when given --sample.

```sh
pnpm install --frozen-lockfile
pnpm migration:check --sample
pnpm migration:check --sample --counts-only
```

For a real analysis, set SUPABASE_DB_URL locally using your secret manager. Point the source and function flags at local directories. The connection is set to read-only by the existing migrator. No import is started.

```sh
pnpm migration:check --src ../app/src --functions ../app/supabase/functions --counts-only --out counts.json
```

The shareable JSON contains only the four category counts. In the admin migration wizard use **Counts only**. The full Markdown or JSON report can contain private names, paths and implementation details. Keep it local, review it and remove it when finished.

| Category    | Next action                                                                      |
| ----------- | -------------------------------------------------------------------------------- |
| Automatic   | Verify the result in a disposable copy.                                          |
| Adapter     | Inspect required modules and configuration in [compatibility](compatibility.md). |
| Manual      | Assign an owner to each change. Plan user communication for MFA enrollment.      |
| Unsupported | Resolve the dependency or stop the cutover.                                      |

Compare file contents, roles and user journeys before changing the endpoint. Keep a verified backup and rollback target. See [detailed guidance](modules/supabase-migrator.md).
