# Contributing to LorzoBase

Start from main and open a small pull request. Include an example, a regression test and an entry in CHANGELOG.md. For a suspected security issue use [private disclosure](SECURITY.md). Remove credentials, tokens, database URLs, personal data and production dumps from examples.

## Local check

Use Node 22.12+ and pnpm 10.28.0. Use a disposable PostgreSQL 17 server with database and role creation privileges. Never run these tests against production. The suite creates and drops databases.

```sh
pnpm install --frozen-lockfile
export TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
pnpm check
pnpm demo:build
node --import tsx scripts/clubs.ts --check
```

Set PG_DUMP_PATH and PG_RESTORE_PATH to the PostgreSQL 17 binaries, CHROMIUM_PATH to Chrome/Chromium and DENO_PATH to Deno 2.9.0. For the storage driver tests install the Python services in the [CI workflow](.github/workflows/ci.yml). CI also builds both container architectures. A passing local unit suite alone does not qualify a release.

## Client distribution

Run `pnpm clients:pack` and install the two generated archives together in an external project. The npm names require maintainer access to the lorzobase scope. Only publish verified release artifacts from a trusted checkout. Inspect the tarballs, run `npm publish --dry-run <archive>` and verify the tag. Publish the SDK before React. Never publish from workspace source directories. The two packages use matching exact versions.
