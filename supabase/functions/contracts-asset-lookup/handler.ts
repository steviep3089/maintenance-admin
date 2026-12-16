import { verifySignedRequest } from "../_shared/signed_request.ts";

type Asset = { asset_no: string; serial_no: string; machine_reg: string };
type Dependencies = {
  keys: string[];
  admit: (requestId: string) => Promise<"allowed" | "replay" | "rate_limited">;
  listAssets: () => Promise<Asset[]>;
};

const response = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export function createLookupHandler(deps: Dependencies) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return response(405, { error: "Method not allowed" });
    if (!deps.keys.length) return response(503, { error: "Service unavailable" });
    if (req.body) {
      const reader = req.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.length) {
          await reader.cancel();
          return response(400, { error: "Invalid request" });
        }
      }
    }

    const emptyRequest = new Request(req.url, {
      method: "POST",
      headers: req.headers,
      body: "",
    });
    let requestId = "";
    for (const signingKey of deps.keys) {
      const verified = await verifySignedRequest(emptyRequest.clone(), {
        signingKey,
        expectedPathAndQuery: "/functions/v1/contracts-asset-lookup",
        expectedRuntimePathAndQuery: "/contracts-asset-lookup",
        maxAgeSeconds: 60,
        maxFutureSkewSeconds: 10,
      });
      if (verified.ok) {
        requestId = verified.verified.requestId;
        break;
      }
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      return response(401, { error: "Unauthorized" });
    }

    try {
      const admission = await deps.admit(requestId);
      if (admission === "replay") return response(409, { error: "Request already used" });
      if (admission === "rate_limited") return response(429, { error: "Rate limit exceeded" });
      if (admission !== "allowed") throw new Error("Invalid admission response");
      return response(200, { success: true, assets: await deps.listAssets() });
    } catch (error) {
      console.error("Contracts asset lookup unavailable", {
        name: error instanceof Error ? error.name : "Unknown",
      });
      return response(503, { error: "Service unavailable" });
    }
  };
}
