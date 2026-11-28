import { defineFunction } from "@lorzobase/functions";
import { createClient, type RealtimeMessage } from "@lorzobase/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createAdmin, createTestApp, ORIGIN, signUpVerified, type TestContext } from "../helpers/harness";

let t: TestContext;
let base: string;

beforeAll(async () => {
  t = await createTestApp({
    start: true,
    functions: [
      defineFunction({
        name: "notify-me",
        auth: "tenant",
        input: z.object({ text: z.string() }),
        handler: async ({ input, tenantId, publish }) => {
          await publish?.(`tenant:${tenantId}:notes`, "note", { text: input.text });
          return { ok: true };
        },
      }),
    ],
  });
  await t.lorz.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(t.lorz.app.server.address() as { port: number }).port}`;
  const admin = await createAdmin(t);
  await t.lorz.app.inject({
    method: "POST",
    url: "/api/v1/admin/storage/buckets",
    headers: { cookie: admin, ...ORIGIN },
    payload: { name: "docs" },
  });
  await signUpVerified(t, "sdk@example.com");
});
afterAll(async () => {
  await t?.close();
});

describe("sdk end-to-end", () => {
  it("signs in, uses storage, functions and realtime", async () => {
    const client = createClient({ url: base, authMode: "token" });
    await client.auth.signIn({ email: "sdk@example.com", password: "Sup3r-Secret-Pw!" });
    const tenant = await client.tenants.create({ name: "SDK", slug: "sdk-tenant" });
    client.tenants.switch(tenant.id);

    const messages: RealtimeMessage[] = [];
    const sub = client.realtime.subscribe([client.realtime.tenantChannel(tenant.id, "notes")], (m) =>
      messages.push(m),
    );
    await new Promise((r) => setTimeout(r, 200));

    const obj = await client.storage.upload("docs", "hello/world.txt", "Hallo Welt", {
      contentType: "text/plain",
    });
    expect(obj).toMatchObject({ path: "hello/world.txt", size: 10, mimeType: "text/plain" });
    expect(await (await client.storage.download("docs", "hello/world.txt")).text()).toBe("Hallo Welt");
    expect(await (await client.storage.download("docs", "hello/world.txt", { range: [6, 9] })).text()).toBe(
      "Welt",
    );
    const signed = await client.storage.createSignedUrl("docs", "hello/world.txt", 60);
    expect(await (await fetch(signed)).text()).toBe("Hallo Welt");
    expect((await client.storage.list("docs")).items.map((i) => i.path)).toEqual(["hello/world.txt"]);

    expect(await client.functions.invoke("notify-me", { text: "hi" })).toEqual({ ok: true });
    for (let i = 0; i < 60 && !messages.length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(messages[0]).toMatchObject({ event: "note", payload: { text: "hi" } });
    sub.close();

    await client.storage.remove("docs", "hello/world.txt");
    await expect(client.storage.download("docs", "hello/world.txt")).rejects.toMatchObject({ status: 404 });
  });
});
