import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createMaintenanceAdminClient } from '../_shared/maintenance_admin_client.ts'
import { enforceMaintenance } from '../_shared/maintenance_guard.ts'
import { getAuthenticatedUser } from '../_shared/user_auth.ts'
import { resolveRegionalDriveDestinations } from '../_shared/regional_drive.ts'
import { processRegionalDriveJob, type DriveJob } from '../_shared/regional_drive_upload.ts'
import { googleDriveTransport } from '../_shared/google_drive_transport.ts'

const GOOGLE_SERVICE_ACCOUNT_JSON = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_JSON") || "";
const GOOGLE_DRIVE_FOLDER_ID = Deno.env.get("GOOGLE_DRIVE_FOLDER_ID") || "";
const MAX_PDF_BASE64_CHARS = 40_000_000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Validates the caller's access token and requires the admin role (fail closed).
async function authorizeAdmin(req: Request, supabase: any) {
  const deny = (status: number) =>
    new Response(
      JSON.stringify({ success: false, error: status === 401 ? "Unauthorized" : "Forbidden" }),
      { status, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );

  const user = await getAuthenticatedUser(req, supabase);
  if (!user) return { userId: null, denied: deny(401) };

  const { data: roleRow, error: roleError } = await supabase
    .from("user_roles")
    .select("role")
    .eq("user_id", user.id)
    .maybeSingle();
  if (roleError) {
    console.error("Caller role lookup failed:", roleError.message);
    return { userId: null, denied: deny(403) };
  }
  if (roleRow?.role !== "admin") return { userId: null, denied: deny(403) };

  const blocked = await enforceMaintenance(supabase, user.id as string, corsHeaders);
  if (blocked) return { userId: null, denied: blocked };

  return { userId: user.id as string, denied: null };
}

function base64UrlEncode(data: Uint8Array | string) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function pemToArrayBuffer(pem: string) {
  const cleaned = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\n/g, "")
    .replace(/\r/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function decodeBase64(data: string) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getAccessToken() {
  if (!GOOGLE_SERVICE_ACCOUNT_JSON) {
    throw new Error("Missing GOOGLE_SERVICE_ACCOUNT_JSON");
  }
  const serviceAccount = JSON.parse(GOOGLE_SERVICE_ACCOUNT_JSON);
  const clientEmail = serviceAccount.client_email;
  const privateKey = serviceAccount.private_key;

  if (!clientEmail || !privateKey) {
    throw new Error("Invalid service account JSON");
  }

  const now = Math.floor(Date.now() / 1000);
  const header = {
    alg: "RS256",
    typ: "JWT",
  };
  const payload = {
    iss: clientEmail,
    scope: "https://www.googleapis.com/auth/drive",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const unsignedToken = `${encodedHeader}.${encodedPayload}`;

  const keyData = pemToArrayBuffer(privateKey);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    keyData,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(unsignedToken),
  );

  const assertion = `${unsignedToken}.${base64UrlEncode(new Uint8Array(signature))}`;
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });

  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok) {
    throw new Error(tokenData.error_description || "Failed to obtain access token");
  }

  return tokenData.access_token as string;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ success: false, error: "Method not allowed" }),
      { status: 405, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  try {
    const supabase = createMaintenanceAdminClient();

    const auth = await authorizeAdmin(req, supabase);
    if (auth.denied) return auth.denied;

    const body = await req.json();
    const json = (status: number, value: Record<string, unknown>) => new Response(JSON.stringify(value),
      { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    if (body.action === "validate") {
      const folderId = body.global === true ? GOOGLE_DRIVE_FOLDER_ID : body.folderId;
      if (typeof folderId !== "string" || !/^[A-Za-z0-9_-]+$/.test(folderId)) return json(400, { success: false, error: "Invalid folder" });
      const token = await getAccessToken();
      const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?supportsAllDrives=true&fields=id,mimeType,trashed,capabilities(canAddChildren)`,
        { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) return json(400, { success: false, error: "Folder is inaccessible" });
      const folder = await response.json();
      if (folder.id !== folderId || folder.trashed || folder.mimeType !== "application/vnd.google-apps.folder" || folder.capabilities?.canAddChildren !== true) {
        return json(400, { success: false, error: "Folder is inaccessible or not writable" });
      }
      return json(200, { success: true, folderId });
    }
    if (body.action !== "save" || typeof body.defectId !== "string" || !body.defectId ||
        typeof body.newReport !== "boolean") return json(400, { success: false, error: "Invalid request" });

    const access = await supabase.rpc("can_save_regional_drive_defect", { p_actor: auth.userId, p_defect_id: body.defectId });
    if (access.error || access.data !== true) return json(403, { success: false, error: "Forbidden" });
    const { data: defect, error: defectError } = await supabase.from("defects")
      .select("id,division_id,status").eq("id", body.defectId).maybeSingle();
    if (defectError || !defect || defect.status !== "Completed" || !defect.division_id) {
      return json(400, { success: false, error: "Completed defect and recorded region are required" });
    }
    const { data: openJob, error: openError } = await supabase.from("regional_drive_jobs")
      .select("id,division_id").eq("defect_id", body.defectId).neq("state", "complete").maybeSingle();
    if (openError) throw openError;
    if (openJob && openJob.division_id !== defect.division_id) {
      return json(409, { success: false, error: "The defect region changed during a Drive save; administrator review is required" });
    }
    let jobId = openJob?.id;
    if (!jobId) {
      if (typeof body.filename !== "string" || typeof body.pdfBase64 !== "string" ||
          !body.pdfBase64 || body.pdfBase64.length > MAX_PDF_BASE64_CHARS) return json(400, { success: false, error: "Invalid report" });
      const bytes = decodeBase64(body.pdfBase64);
      if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") return json(400, { success: false, error: "Invalid PDF" });
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map((value) => value.toString(16).padStart(2, "0")).join("");
      const { data: destinations, error: destinationsError } = await supabase.from("regional_drive_destinations")
        .select("id,division_id,name,folder_id,uses_existing_global").eq("division_id", defect.division_id);
      const { data: settings, error: settingsError } = await supabase.from("regional_drive_settings")
        .select("use_global_fallback").eq("division_id", defect.division_id).maybeSingle();
      if (destinationsError || settingsError || !destinations) throw new Error("Drive configuration unavailable");
      const targets = resolveRegionalDriveDestinations(defect.division_id, destinations, GOOGLE_DRIVE_FOLDER_ID, settings?.use_global_fallback === true);
      if (!targets.length) return json(400, { success: false, error: "No Drive destinations are configured for this region" });
      const started = await supabase.rpc("start_regional_drive_job", {
        p_actor: auth.userId, p_defect_id: body.defectId, p_filename: body.filename, p_pdf_base64: body.pdfBase64,
        p_sha256: hash, p_targets: targets, p_new_report: body.newReport, p_division: defect.division_id,
        p_expected_ids: destinations.map((destination) => destination.id),
        p_expected_fallback: settings?.use_global_fallback === true,
      });
      if (started.error || typeof started.data !== "string") throw new Error("Could not start Drive save");
      jobId = started.data;
    }
    const token = await getAccessToken();
    const { data: claim, error: claimError } = await supabase.rpc("claim_regional_drive_job", { p_job_id: jobId });
    if (claimError || !claim || typeof claim !== "object") throw new Error("Could not claim Drive save");
    if (claim.state === "busy") return json(409, { success: false, error: "A Drive save is already running" });
    if (claim.state === "complete") return json(200, { success: true, complete: true });
    if (claim.state !== "claimed" || !Array.isArray(claim.targets) || !claim.targets.length ||
        typeof claim.id !== "string" || typeof claim.token !== "string" || typeof claim.pdf_base64 !== "string" ||
        typeof claim.filename !== "string" || typeof claim.sha256 !== "string") throw new Error("Invalid Drive claim");
    try {
      const result = await processRegionalDriveJob(supabase, claim as DriveJob, googleDriveTransport(token));
      return json(200, { success: result.complete, ...result });
    } catch (error) {
      const released = await supabase.rpc("release_regional_drive_job", { p_job_id: jobId, p_token: claim.token });
      if (released.error || released.data !== true) console.error("Could not release Drive job claim");
      throw error;
    }
  } catch (error) {
    console.error("Drive upload error:", error);
    return new Response(
      JSON.stringify({ success: false, error: "Drive save could not be confirmed. Refresh before retrying." }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
