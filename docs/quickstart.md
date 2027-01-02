# Start with PostgreSQL

Use [the React demo](../examples/clubs/README.md) to create a first row without bringing your own project. For a persistent installation, clone the repository and run the following in a fresh checkout with Docker Compose v2.

```sh
./scripts/init-env.sh
docker compose pull postgres
docker compose up -d --build --pull never
docker compose ps
```

Open [setup](http://localhost:3000/admin/setup), use the local setup token stored in .env and create the administrator. Save the master keys separately. Configure SMTP and verification before opening registration to others. Check /health/ready and create a table with the tenant template under Database. Review the SQL and grant API access only to the fields your client needs.

## Install the SDK from this checkout

Use Node 22.12+ and pnpm 10.28.0. Run in the LorzoBase checkout, then install from the generated archive in your frontend.

```sh
pnpm install --frozen-lockfile
pnpm clients:pack
CLIENTS="$PWD/dist/clients"
cd /path/to/your/frontend
npm install "$CLIENTS"/lorzobase-sdk-*.tgz "$CLIENTS"/lorzobase-react-*.tgz
```

The hooks require React 18.2+. For a non-React app install just the SDK. With a verified, non-admin test user and a same-origin frontend you can now list teams.

```ts
import { createClient } from "@lorzobase/sdk";
const client = createClient({ url: location.origin });
await client.auth.signIn({ email, password });
const teams = await client.tenants.list();
```

The demo shows creating and reading tenant-specific duties. For your own application use explicit API exposure, RLS and the [schema example](getting-started.md). For updates use a pinned release image and test your [backups](operations/backups.md).
