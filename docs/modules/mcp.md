# MCP-Server (KI-Zugang)

Mit dem Modul `mcp` (`LORZ_MODULES=…,mcp`, standardmäßig aus) können KI-Assistenten wie Claude über das [Model Context Protocol](https://modelcontextprotocol.io) mit einer LorzoBase-Instanz arbeiten: Schema ansehen, lesend abfragen, Fehler und Logs untersuchen, Functions prüfen. Umsetzung mit dem offiziellen `@modelcontextprotocol/sdk` (Streamable HTTP, zustandslos, JSON-Antworten).

## Einrichten

1. Modul aktivieren, neu starten.
2. **Admin → Betrieb → KI-Zugang (MCP)** → _Token anlegen_: Name, Rechte (_Lesen_ oder _Lesen und Aktionen_), Gültigkeit (Standard 90 Tage).
3. Den angezeigten Befehl übernehmen – das Token erscheint nur einmal:

```sh
claude mcp add --transport http lorzobase https://api.example.com/mcp \
  --header "Authorization: Bearer lorz_mcp_…"
```

Andere Clients: Endpunkt `https://<host>/mcp`, Header `Authorization: Bearer lorz_mcp_…`.

## Werkzeuge

| Werkzeug                                        | Rechte   | Inhalt                                                                               |
| ----------------------------------------------- | -------- | ------------------------------------------------------------------------------------ |
| `overview`                                      | Lesen    | Version, Module, Anzahl Benutzer/Mandanten/Dateien, Datenbankgröße, Anfragestatistik |
| `list_schemas`, `list_tables`, `describe_table` | Lesen    | Struktur, RLS-Policies, Grants (wie [Datenbank-Ansicht](database-browser.md))        |
| `query`                                         | Lesen    | eine lesende SQL-Abfrage, max. 500 Zeilen, 10 s; nur Anwendungsschemas               |
| `list_users`, `list_tenants`                    | Lesen    | ohne Zugangsdaten                                                                    |
| `list_buckets`, `list_objects`                  | Lesen    | nur Metadaten, keine Dateiinhalte                                                    |
| `list_functions`, `function_invocations`        | Lesen    | inkl. Fehlermeldungen und `ctx.log`-Zeilen                                           |
| `recent_errors`, `audit_log`, `list_backups`    | Lesen    | Betrieb und Nachvollziehbarkeit                                                      |
| `invoke_function`, `create_backup`              | Aktionen | nur mit Freigabe im Admin                                                            |

## Sicherheit

- **Tokens** (`lorz_mcp_…`, 256 Bit) werden nur als SHA-256-Hash gespeichert, sind widerrufbar und laufen ab. Ein Token handelt mit den Rechten des Admins, der es angelegt hat; bei jeder Anfrage wird geprüft, dass dieser noch Plattform-Admin und nicht gesperrt ist.
- **Keine Geheimnisse**: Interne Schemas (Sitzungen, Passwort-Hashes, Schlüsselmaterial, Jobs) sind über `query` nicht lesbar – dieselbe Rolle `<prefix>_inspect` wie die Datenbank-Ansicht. Secrets-Werte gibt es über MCP gar nicht.
- **Aktionen in zwei Schritten**: Der erste Aufruf führt nichts aus, sondern beschreibt die Aktion und liefert einen Bestätigungscode, gebunden an Token, Werkzeug und exakt diese Argumente (5 Minuten gültig). Ein Admin gibt genau diese Aktion unter **Admin → KI-Zugang (MCP)** in einer Browsersitzung mit 2FA frei; dort stehen auch die Werte. Erst danach führt der zweite Aufruf mit Code aus. Der Code allein genügt nicht, weil der Assistent ihn selbst erhält.
- **Audit**: Abfragen (`database.query`, `via: mcp:<token-id>`), Aktionen (`mcp.action_executed`) sowie Anlegen und Widerrufen von Tokens stehen im Audit-Log.
- 120 Anfragen pro Minute; der Endpunkt nutzt keine Cookies (kein CSRF).

## Administrative extension (0.7)

The legacy read/write tokens retain their original tool set. The token creation API accepts an optional `permissions` array; scoped write tokens require an MFA-enabled admin account and a finite expiry. Only explicitly selected permissions grant access. The admin UI supports optional granular permission selection; selecting none grants the basic set of the chosen mode. Since 0.7.2 every token with actions needs an MFA-enabled admin and an expiry.

New permissions include `api:read` and `api:manage`. Registry snapshots are persisted in PostgreSQL and use optimistic revision checks. Use `export_api_registry`, `preview_api_registry`, then `apply_api_registry` with the returned confirmation. Catalog validation runs before the transaction commits; no SQL GRANT or RLS changes are performed. New requests on every replica observe the committed revision. Changes to the deployed baseline config require operator reconciliation; the platform refuses to silently overwrite persistent changes. Requests already in flight may finish using the previous catalog. Overloaded RPCs are still unsupported. A service-only RPC must include exact PostgreSQL argument types, `allowGet: false`, and `serviceRoleOnly: true`, with EXECUTE granted to service_role but not anon/authenticated/PUBLIC.

Confirmation codes are random, hashed in the database, expire after five minutes and are consumed atomically before execution. An independent MFA-enabled admin browser approval is additionally required. If execution fails after consumption, request a fresh confirmation. No production migration is authorized by this extension.

Scoped SQL-file migrations, restricted function deployment, secret writes, OAuth 2.1, tenant-scoped tokens and the administrative UI are described below. Bearer authentication remains supported. External client interoperability still needs testing against the actual deployed HTTPS endpoint; never disable authentication. See https://developers.openai.com/plugins/build/auth and https://modelcontextprotocol.io/specification/latest/basic/authorization.

### Browser approval and structured migrations

New scoped write actions require an independent approval from the token owner's MFA-enabled admin browser session. The action returns a request ID and a short-lived confirmation code; open **Admin → AI access (MCP)**, refresh pending approvals, review the action and approve it, then repeat the exact MCP call. Since 0.7.2 this applies to every token with actions, also to those without granular permissions. The approval shows the values that will be written or passed (fields that look like credentials are masked, long content is cut and described by its SHA-256). The preview is stored until the request is used or expires (five minutes).

`preview_migration` generates SQL from a typed studio operation. `apply_migration` requires the exact preview checksum, a successful backup less than one hour old (reverified), and browser approval. It reuses the studio migration engine, with a named immutable migration, advisory locking and transaction timeouts. `export_migrations` exports studio history, and `get_schema_diff` uses the existing shadow-database comparison. Arbitrary SQL migration files are intentionally not executed by MCP yet: the existing owner connection is not a suitable sandbox for untrusted SQL. Preview does not validate the proposed operation against a shadow database.

Backup status and verification, limited security/performance advisors, module/config summaries and request/pool monitoring are available with explicit scopes. Recovery restore, restricted function deployment, secret writes and OAuth are described below. Live database overwrite and automated production cutover are deliberately excluded.

### Additional administrative tools

Scoped database read/inspect access includes non-executing EXPLAIN plans and TypeScript generation from explicitly chosen application schemas. Scoped secret-write tokens can list global secret names and versions, set/rotate encrypted values and delete secrets. The value is not included in the approval preview or tool response. Supply secrets only over TLS and consider provisioning them directly in the admin UI: MCP clients may retain their own tool-call histories. Confirmation arguments are now bound using HMAC; no plaintext secret is persisted in the confirmation table.

The persisted registry remains authoritative after a baseline-file change, so a deployment cannot silently re-expose an endpoint removed by the administrator. The exported snapshot reports `baselineChanged`. Explicitly reconcile individual registry entries; there is no automatic baseline rebase.

### Isolated validation and restore tests

`validate_migration` accepts the same structured operation as the preview. It restores an existing verified backup into a disposable database, executes generated SQL as the database owner role in a rollback transaction, and removes the database. Validation is against the backup snapshot, not against subsequent live changes. `verify_migration` compares the recorded checksum with an expected value. `test_restore_backup` exercises the existing restore-test workflow with a separate scoped admin approval; it cannot overwrite the live instance. The database inspection role no longer receives access to Vault, pg_net or pg_cron internal schemas; MCP query audit entries record length and outcome rather than raw SQL, to avoid accidentally persisting sensitive literals.

### Registry batches

Use `preview_api_registry_batch` to validate up to 50 table/RPC exposure changes and obtain a checksum. `apply_api_registry_batch` requires that exact checksum, the expected revision and the scoped browser approval. An invalid entry leaves the previous revision active; all successful changes become visible together. Individual `register_api_table`, `update_api_table`, `unregister_api_table`, `register_rpc`, `update_rpc` and `unregister_rpc` tools reuse the same validated registry service.

Structured migrations can also record a caller-supplied GitHub-style `source.repository` and full Git commit in addition to the creating user, MCP token and backup ID. The provenance is persisted atomically with the Studio SQL and exposed through `get_migration`. This is attribution, not proof that the submitted operation matches that Git commit. Named migration retries with the same checksum are idempotent; different SQL for an existing name is rejected.

### Opt-in SQL file migrations

Configure `MCP_SQL_MIGRATION_URL` with a dedicated PostgreSQL login that owns only the relevant application objects. Never reuse DATABASE_URL or the service role. The login must have no role memberships, superuser/CREATEROLE/CREATEDB/REPLICATION/BYPASSRLS attributes or database CREATE privilege. Provision application schemas and object ownership explicitly. Grant it USAGE on `lorz_mcp_migration` and EXECUTE on its `check_ticket(text)` and `finish(text)` functions, but no access to the platform ledger. Existing applications may need a deliberate ownership migration by an operator; no automatic ownership transfer is performed. Inspect and restrict callable application SECURITY DEFINER functions as part of provisioning. Use only a dedicated cluster/database account with no access to other databases.

`preview_sql_migration` checks statement boundaries and returns the SHA-256 of the original file. `apply_sql_migration` requires the checksum, a recent verified backup and an independent admin approval displaying the submitted SQL. Optional outer BEGIN/COMMIT are stripped; other transaction controls and unsupported statement types are rejected, and statements use the extended PostgreSQL protocol. The dedicated role executes the SQL inside a transaction with the shared migration lock. A random server-issued ticket ensures the correct database and atomically records the immutable migration history in the same transaction. The original SQL is retained for export. Do not include credentials or secret values in migration SQL. This mode is disabled unless explicitly configured. It is not a general sandbox for hostile SQL: the operator must review the application role's effective rights and any callable privileged application functions.

The test-only fixtures include the two original Handball Planer V2 receipt migration files, on synthetic data. No production connection is used. SQL-file previews currently validate lexical boundaries, not complete SQL grammar; live application role restrictions and PostgreSQL parsing provide the execution boundary. `validate_sql_migration` restores a verified backup into a disposable database and executes the submitted SQL as the restricted application login. It checks SQL against that snapshot and rolls back before dropping the copy. A same-cluster shadow is not a network sandbox; review callable functions and use an isolated cluster for untrusted code.

### OAuth 2.1 for predefined clients

Set `MCP_OAUTH_ENABLED=true` with HTTPS PUBLIC_URL. The MCP server publishes RFC 9728 resource metadata and RFC 8414 authorization-server metadata, and challenges unauthenticated callers with the metadata URL. Register a client in the authenticated admin API at `POST /api/v1/admin/mcp/oauth/clients` with `name`, exact `redirectUri`, explicit `permissions`, and `confidential` (default true). Copy the client ID and one-time secret into the client's predefined OAuth configuration. Public clients must use PKCE; confidential clients must authenticate as well. The flow requires an MFA-enabled admin browser session and consent. Access tokens expire in 15 minutes; refresh tokens rotate, are limited to 30 days and replay revokes the grant. Tokens are bound to the exact resource URL `PUBLIC_URL/mcp` and do not authenticate normal APIs. Client and individual grant revocation are supported. No dynamic registration or arbitrary client metadata URL fetching is enabled. The current ChatGPT documentation supports predefined OAuth clients; actual end-to-end testing against ChatGPT is still required: https://developers.openai.com/plugins/build/auth.

### Resumable releases

Use `prepare_release` with an exact `PUBLIC_URL/mcp` target, version, current registry revision, migration files and checksums, and proposed registry changes. Review and approve `apply_release` with its manifest ID and a recent verified backup. Individual migrations are transactional; a release can partially commit before registry activation. Re-submit the identical manifest to resume; `verify_release` checks the migration ledger and the active registry revision. It does not execute application RPCs. Validate SQL against a disposable backup restore using `validate_sql_migration` before applying. This executes with the configured restricted application login, not the owner role. Releases require a service pool of at least two connections.

### Project and tenant scopes

New bearer tokens are bound to the exact instance MCP URL. Existing tokens retain their original scope. An optional tenant ID requires an active membership and explicit read permissions. Tenant tokens can only read their own metadata and tenant-filtered RLS table exposures; global SQL, RPCs, logs and privileged functions are not exposed. Membership is checked again on requests. A project is one deployed LorzoBase instance; this is not a shared multi-project control plane.

### Staged configuration

Enable MCP_CONFIG_MANAGEMENT_ENABLED in the operator environment. The config:manage scope allows independently approved, versioned updates to a strict allowlist of non-secret numeric settings and locale; optional functions, realtime, notify and migration modules can be staged. Core/security modules, credentials, CORS, SMTP destinations, auth, network and filesystem settings remain operator-managed. Changes persist in PostgreSQL and activate on process restart; no automated restart is performed. Disable the opt-in flag to recover the environment-only configuration. Restart all replicas consistently. Disabling a module does not drop its data; existing scheduled jobs may need operator reconciliation.

### Managed function deployments

Set MCP_FUNCTION_DEPLOYMENT_ENABLED=true explicitly. Stage a self-contained JavaScript source with stage_function, review the exact version using get_function_source and independently approve deploy_function. Versions are immutable; rollback_function selects an earlier reviewed version. Native sources are function expressions receiving input, tenantId, trigger and principalType. Native auth, method, cron, event and HMAC webhook metadata use the existing function runtime; restart all replicas after changing active native versions. Edge sources use Deno.serve(handler) and return a Response; edge versions activate immediately. Managed functions run in a separate short-lived Deno process with no network, filesystem, environment, subprocess, FFI or import grants; no service key or secret value is supplied. Input/output sizes, execution time and concurrency are bounded. Source is compiled only at staging and supplied over stdin at runtime, not as the initial module graph. This is a conservative reviewed-code execution mode, not an OS sandbox for hostile code. Bundle JS beforehand; arbitrary TypeScript projects, imports, network access and existing unrestricted file-based function deployments remain operator-managed. Never include secrets in source. Trusted native/edge function names are reserved. Native queued jobs are blocked when a version changes; reconcile obsolete schedules on restart. Execution logs record status and duration only.

### Row administration and recovery

The database:write permission exposes parameterized insert_row, update_row and delete_row tools. Updates and deletes require complete primary keys, never unfiltered bulk SQL; a recent verified backup and independent approval are mandatory. Schema and policy/grant changes belong in versioned migrations. restore_backup requires backup:restore, exact instance target, verification and independent approval; it creates a new, disconnected recovery database with a server-generated name. It never switches production or restores into the live database. Storage blobs and production cutover require the existing operator recovery procedure. Delete unused recovery databases through the database operator; these databases are not automatically pruned.

### Administration dashboard

The MCP admin page lists the instance's available global tools, connection URL, installed migrations, schema diff and recent MCP audit metadata. Registry edits use a validated JSON change batch and an exact revision/checksum; activation requires the browser's MFA-enabled admin session and an active scoped instance-bound management token. The UI never exposes stored token hashes. `MCP_SQL_STATEMENT_TIMEOUT_MS` and `MCP_SQL_LOCK_TIMEOUT_MS` set per-statement and lock deadlines for reviewed SQL-file migrations.
