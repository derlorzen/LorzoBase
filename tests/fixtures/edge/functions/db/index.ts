// Typical service function: supabase-js from npm with the service key, bypassing RLS.
import { createClient } from "npm:@supabase/supabase-js@2.119.2";

Deno.serve(async () => {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const { data, error } = await admin.from("edge_items").select("id,name").order("id");
  return Response.json({ data, error: error?.message ?? null });
});
