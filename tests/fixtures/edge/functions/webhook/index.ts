// verify_jwt = false (config.toml): receives any Authorization header, e.g. a webhook signature.
Deno.serve((req) => Response.json({ authorization: req.headers.get("authorization") }));
