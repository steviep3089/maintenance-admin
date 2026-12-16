import { createClient } from "npm:@supabase/supabase-js@2";
import { getDefaultSecretKey } from "../_shared/notification_secret_key.ts";
import { createLookupHandler } from "./handler.ts";

const keys = [
  Deno.env.get("CONTRACTS_ASSET_SIGNING_KEY"),
  Deno.env.get("CONTRACTS_ASSET_SIGNING_KEY_PREVIOUS"),
].filter((value): value is string => Boolean(value));

const url = Deno.env.get("SUPABASE_URL");
if (!url) throw new Error("Supabase URL is not configured");
const client = createClient(url, getDefaultSecretKey(Deno.env.get("SUPABASE_SECRET_KEYS")), {
  auth: { autoRefreshToken: false, persistSession: false },
});

Deno.serve(createLookupHandler({
  keys,
  async admit(requestId) {
    const { data, error } = await client.rpc("admit_contracts_asset_lookup", {
      p_request_id: requestId,
    });
    if (error || !["allowed", "replay", "rate_limited"].includes(data)) {
      throw new Error("Admission unavailable");
    }
    return data;
  },
  async listAssets() {
    const assets: { asset_no: string; serial_no: string; machine_reg: string }[] = [];
    let lastId: string | null = null;
    for (;;) {
      let query = client.from("plant_assets")
        .select("id, asset_code, serial_number, machine_reg")
        .eq("is_active", true)
        .order("id", { ascending: true })
        .limit(1000);
      if (lastId) query = query.gt("id", lastId);
      const { data, error } = await query;
      if (error || !data) throw new Error("Asset query unavailable");
      for (const row of data) {
        assets.push({
          asset_no: String(row.asset_code ?? "").trim(),
          serial_no: String(row.serial_number ?? "").trim(),
          machine_reg: String(row.machine_reg ?? "").trim(),
        });
      }
      if (data.length < 1000) return assets;
      if (assets.length >= 50000) throw new Error("Asset directory exceeds limit");
      lastId = String(data[data.length - 1].id);
    }
  },
}));
