# LorzoBase

**Run a multi-tenant backend on your own PostgreSQL server.** One application container provides authentication, team roles, a REST API, file storage, realtime updates, jobs and an admin dashboard.

[![CI](https://github.com/derlorzen/LorzoBase/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/derlorzen/LorzoBase/actions/workflows/ci.yml)
[Releases](https://github.com/derlorzen/LorzoBase/releases) · [Quickstart](docs/quickstart.md) · [React demo](examples/clubs/README.md) · [Migration check](docs/migration-check.md) · [Compatibility](docs/compatibility.md) · [Deutsch](README.de.md)

The searchable handbook is included in the CI preview artifact. Run `pnpm site:preview` after installing the workspace dependencies to preview it locally.

## Run locally

Requires Git, a POSIX shell and Docker with Compose v2. Use a fresh checkout for local evaluation.

```sh
git clone https://github.com/derlorzen/LorzoBase.git
cd LorzoBase
./scripts/init-env.sh
docker compose pull postgres
docker compose up -d --build --pull never
```

Open [the setup assistant](http://localhost:3000/admin/setup) and use the setup token generated in `.env`. Keep your master keys outside the backup store. For an internet-facing deployment configure HTTPS, SMTP, verification and off-host backups. See the [Coolify template](deploy/coolify/README.md).

## Try two clubs in one database

[Start the React example](examples/clubs/README.md) to sign in, add a match duty and change accounts. The database enforces row-level security. The example uses locally packed JavaScript clients and temporary test data.

<img src="docs/images/clubs.png" alt="LorzoBase React demo showing North club match duties" width="600">

## Choose a workflow

| Goal                 | Start here                                                                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build a SaaS app     | [Tenant roles](docs/modules/tenants.md), [Data API](docs/modules/data-api.md), [React hooks](docs/modules/react.md)                                                  |
| Move an existing app | [Check client coverage](docs/compatibility.md) and [analyze the source before importing](docs/modules/supabase-migrator.md). Some features require optional modules. |
| Check a backup       | [Schedule a restore test](docs/operations/backups.md). LorzoBase restores a temporary database on the same cluster, compares row counts and samples up to 20 files.  |
| Operate an instance  | [Monitoring](docs/operations/monitoring.md), [upgrades](docs/operations/upgrade.md), [benchmark methodology](benchmarks/README.md)                                   |
| Contribute           | [Developer setup](CONTRIBUTING.md), [security reporting](SECURITY.md), [roadmap](docs/roadmap.md)                                                                    |

Pre-1.0. Review the [changelog](CHANGELOG.md) before upgrading. The [full handbook](docs/README.md) is primarily in German. Distributed under [AGPL-3.0](LICENSE).
