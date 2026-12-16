import { signRequest } from "../_shared/signed_request.ts";
import { createLookupHandler } from "./handler.ts";

const current = "local-current-test-signing-key";
const previous = "local-previous-test-signing-key";
const id = "3b87180b-c10b-4359-8ee8-dca1738abb3a";
const asset = { asset_no: "000012", serial_no: "00003", machine_reg: "AB 12 CDE" };
const equal = (actual: unknown, expected: unknown) => {
  if (actual !== expected) throw new Error(`Expected ${expected}, got ${actual}`);
};

async function signedRequest(key = current, requestId = id, timestamp = Math.floor(Date.now() / 1000)) {
  const signed = await signRequest({
    signingKey: key,
    requestId,
    timestampSeconds: timestamp,
    method: "POST",
    pathAndQuery: "/functions/v1/contracts-asset-lookup",
    bodyText: "",
  });
  return new Request("https://example.test/contracts-asset-lookup", {
    method: "POST",
    headers: signed.headers,
    body: "",
  });
}

Deno.test("signed lookup admits once and preserves asset identifiers", async () => {
  const seen = new Set<string>();
  const handler = createLookupHandler({
    keys: [current, previous],
    admit: (requestId) => {
      if (seen.has(requestId)) return Promise.resolve("replay" as const);
      seen.add(requestId);
      return Promise.resolve("allowed" as const);
    },
    listAssets: () => Promise.resolve([asset]),
  });
  const first = await handler(await signedRequest());
  equal(first.status, 200);
  equal(JSON.stringify((await first.json()).assets), JSON.stringify([asset]));
  equal((await handler(await signedRequest())).status, 409);
  equal((await handler(await signedRequest(previous, crypto.randomUUID()))).status, 200);
});

Deno.test("rejects unsigned, expired, wrong-key, wrong-path and nonempty requests before admission", async () => {
  let admissions = 0;
  const handler = createLookupHandler({
    keys: [current],
    admit: () => {
      admissions++;
      return Promise.resolve("allowed" as const);
    },
    listAssets: () => Promise.resolve([]),
  });
  equal((await handler(new Request("https://example.test/contracts-asset-lookup", { method: "POST" }))).status, 401);
  equal((await handler(await signedRequest("wrong-key"))).status, 401);
  equal((await handler(await signedRequest(current, id, Math.floor(Date.now() / 1000) - 61))).status, 401);
  const signed = await signedRequest();
  equal((await handler(new Request("https://example.test/wrong", signed))).status, 401);
  equal((await handler(new Request("https://example.test/contracts-asset-lookup", {
    method: "POST", body: "unexpected",
  }))).status, 400);
  equal(admissions, 0);
});

Deno.test("fails closed for rate limiting, unavailable admission and unavailable data", async () => {
  for (const [admit, listAssets, expected] of [
    [() => Promise.resolve("rate_limited" as const), () => Promise.resolve([asset]), 429],
    [() => Promise.reject(new Error("db")), () => Promise.resolve([asset]), 503],
    [() => Promise.resolve("allowed" as const), () => Promise.reject(new Error("db")), 503],
  ] as const) {
    const handler = createLookupHandler({ keys: [current], admit, listAssets });
    equal((await handler(await signedRequest())).status, expected);
  }
  const handler = createLookupHandler({
    keys: [], admit: () => Promise.resolve("allowed"), listAssets: () => Promise.resolve([]),
  });
  equal((await handler(await signedRequest())).status, 503);
});
