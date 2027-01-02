# Two clubs, one backend

Run from the repository root with Node 22.12+, pnpm 10.28.0 and Docker. Use a free local port 5432 and an isolated PostgreSQL container. The password below is for this temporary localhost example only.

```sh
docker run --rm -d --name lorzo-clubs -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5432:5432 postgres:17-alpine
pnpm install --frozen-lockfile
pnpm demo
```

Open [the local app](http://127.0.0.1:4319). Sign in to North, add a duty and switch to South. After signing in, only the south gate should appear. Switch back to verify your entry. Then choose **Shared account**. Sign in once, view the new North duty and switch to South. That membership is read-only. Ctrl+C removes the temporary database. Finish with `docker stop lorzo-clubs`. If 5432 is occupied, pick another local port and set TEST_DATABASE_URL accordingly.

The [fixture](../../tests/helpers/clubs.ts) creates three verified test identities, teams, RLS policies and sample duties. The [runner](../../scripts/clubs.ts) is bound to loopback and serves temporary credentials for these synthetic accounts. Never expose it via a tunnel, proxy or production host. It uses test fixtures and resets on each launch. The main Compose deployment has separate persistent volumes.

The build packs both client packages and installs them in an isolated TypeScript consumer. Run `node --import tsx scripts/clubs.ts --check` after the build with CHROMIUM_PATH set to run desktop and mobile checks. Append --record with Playwright FFmpeg installed to save a screen recording in dist/recording.
