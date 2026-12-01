// Supabase Edge Function as written for Supabase – runs unchanged on LorzoBase.
import { corsHeaders } from "../_shared/cors.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const body = req.method === "POST" ? await req.json() : null;
  return new Response(
    JSON.stringify({
      path: new URL(req.url).pathname + new URL(req.url).search,
      method: req.method,
      body,
      supabaseUrl: Deno.env.get("SUPABASE_URL"),
      hasServiceKey: Boolean(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")),
      secret: Deno.env.get("MY_SECRET"),
    }),
    { headers: { ...corsHeaders, "content-type": "application/json" } },
  );
});
