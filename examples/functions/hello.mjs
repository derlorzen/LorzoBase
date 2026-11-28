// Example function module for LORZ_FUNCTIONS_DIR (trusted, pre-built ESM; bundle your own
// dependencies with esbuild). The default export is a definition or an array of definitions.

/** @type {import("@lorzobase/functions").FunctionDefinition} */
const hello = {
  name: "hello",
  description: "Greets the caller",
  auth: "public",
  methods: ["GET", "POST"],
  rateLimit: { max: 60, windowSeconds: 60 },
  handler: ({ input }) => ({ greeting: `Hello ${String(input?.name ?? "world").slice(0, 40)}` }),
};

/** @type {import("@lorzobase/functions").FunctionDefinition} */
const nightlyReport = {
  name: "nightly-report",
  description: "Runs every night as background job",
  auth: "internal",
  cron: "11 2 * * *",
  privileged: true,
  handler: async ({ serviceDb, log }) => {
    const users = await serviceDb(
      async (db) => (await db.query("select count(*)::int as n from auth.users")).rows[0].n,
    );
    log.info({ users }, "nightly report");
  },
};

export default [hello, nightlyReport];
