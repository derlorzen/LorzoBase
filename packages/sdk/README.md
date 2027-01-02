# @lorzobase/sdk

ES modules and TypeScript declarations for the LorzoBase REST, tenant, storage and realtime APIs. Requires a running LorzoBase server. Never include a service key in a browser.

```ts
import { createClient } from "@lorzobase/sdk";
const client = createClient({ url: location.origin });
await client.auth.signIn({ email, password });
const teams = await client.tenants.list();
```

[Start with the complete React example](https://github.com/derlorzen/LorzoBase/tree/main/examples/clubs).
