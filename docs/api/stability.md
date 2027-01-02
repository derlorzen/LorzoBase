# API stability and deprecations

**Candidate policy for 1.0.** The version in this branch is a release candidate. The compatibility commitment starts with the stable tag. There are no scheduled removals.

## Public contract

- Versioned application routes for accounts, tenants, roles, keys, invitations, audit, secrets, storage and realtime are listed in the [v1 baseline](../../tests/fixtures/v1.json). GET /api/openapi.json supplies the installed server's documented operations. Enabled modules determine which routes exist.
- The [Data API](../modules/data-api.md) and RPC conventions, published SDK exports and React hooks follow the same major version. User-defined schemas, policies and functions remain under the application owner's control. Test them with your own clients.
- Administrative UI calls, setup, internal tables, CLI text, undocumented endpoints and experimental features can evolve. For Supabase routes use the [tested client matrix](../compatibility.md). Third-party providers have their own version schedules.

## Changes within v1

Patch releases fix defects. Minor releases may add opt-in capabilities, methods, optional request fields and response fields. Ignore unknown response fields. A removed field, stricter required input, changed type, changed success code or incompatible permission semantics requires a new major and a migration guide. A documented urgent security fix can restrict unsafe behavior immediately. Publish its impact and upgrade instructions with the fix.

## Deprecation procedure

1. Introduce a working alternative, cover both paths in CI and mark the old operation deprecated in OpenAPI and the SDK. Announce it in this document, the changelog and release notes. Include the affected method, replacement, migration example, first notice and earliest removal date.
2. Keep the old contract working for at least 180 days and two minor releases after notice. Remove it only in the next major version or later. If the deadline slips, publish a new date.
3. Before upgrading, pin both client and server versions, take a backup, test a restore and rehearse the replacement on a copy. For rollback use the previous client and image with a compatible schema, or redirect traffic to the verified pre-upgrade copy.

## Maintainers

The [contract test](../../tests/integration/api-contract.test.ts) checks each recorded method against a running instance. Even compatible schema edits require explicit review of the JSON diff. Add new public operations to the baseline when introduced. Never discard an old route to make CI pass. Dynamic Data API calls and SDK sign-in are exercised separately in the [React consumer](../../examples/clubs/README.md) and integration tests. Run pnpm check before tagging.
