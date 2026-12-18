import test from "node:test";
import assert from "node:assert/strict";
import { contractingProfile, findSavedMapping, mappingsForConfirmation, reconcileKey } from "../src/plantImportMappings.js";

test("only explicitly approved mappings are saved, unless restricted to this upload", () => {
  const entry = { source: "North East", action: "suggested", targetName: "North", reviewed: true, automaticMatch: false };
  const plan = { regions: [
    entry,
    { ...entry, source: "North West", uploadOnly: true },
    { ...entry, source: "South East", reviewed: false },
    { ...entry, source: "South West", action: "defer" },
    { ...entry, source: "North", automaticMatch: true },
  ], suppliers: [], plant_types: [] };
  assert.deepEqual(mappingsForConfirmation(plan, []), [{ kind: "regions", source: "North East", target: "North" }]);
  const saved = [{ kind: "regions", source_key: "north east", target_name: "South", updated_at: "2026-01-01T00:00:00Z" }];
  assert.deepEqual(mappingsForConfirmation(plan, saved), [{ kind: "regions", source: "North East", target: "North",
    expected_target: "South", expected_updated_at: "2026-01-01T00:00:00Z" }]);
  assert.deepEqual(mappingsForConfirmation(plan, [{ ...saved[0], target_name: "North" }]), []);
});

test("Contracting profile is reused or created through the authorised RPC", async () => {
  const calls = [];
  const client = { rpc: async (name, args) => { calls.push({ name, args }); return { data: "created-id", error: null }; } };
  assert.equal(await contractingProfile(client, [{ id: "existing-id", name: "CONTRACTING" }]), "existing-id");
  assert.equal(calls.length, 0);
  assert.equal(await contractingProfile(client, []), "created-id");
  assert.deepEqual(calls, [{ name: "create_plant_import_mapping_profile", args: { p_name: "Contracting" } }]);
});

test("concurrent Contracting profile creation is resolved by reading the existing profile", async () => {
  const conflict = { code: "23505" };
  const client = {
    rpc: async () => ({ error: conflict }),
    from: () => ({ select: () => ({ order: async () => ({ data: [{ id: "concurrent-id", name: "Contracting" }], error: null }) }) }),
  };
  assert.equal(await contractingProfile(client, []), "concurrent-id");
  client.from = () => ({ select: () => ({ order: async () => ({ data: [], error: null }) }) });
  await assert.rejects(contractingProfile(client, []), (error) => error === conflict);
  client.rpc = async () => ({ error: { code: "42501" } });
  await assert.rejects(contractingProfile(client, []), (error) => error.code === "42501");
  await assert.rejects(contractingProfile(client, [{ id: "one", name: "Contracting" }, { id: "two", name: "contracting" }]), /Invalid Contracting/);
});

test("saved mappings require exactly one active, unambiguous catalogue target", () => {
  const saved = [{ kind: "regions", source_key: "north east", target_name: "North" }];
  const options = [{ name: "North" }, { name: "South" }];
  assert.deepEqual(findSavedMapping("regions", " North  East ", options, saved), { status: "valid", target: "North" });
  assert.equal(findSavedMapping("regions", "South East", options, saved).status, "none");
  assert.equal(findSavedMapping("regions", "North East", [], saved).status, "invalid");
  assert.equal(findSavedMapping("regions", "North East", [{ name: "North", is_active: false }], saved).status, "invalid");
  assert.equal(findSavedMapping("regions", "North East", [{ name: "North" }, { name: " north " }], saved).status, "invalid");
  assert.equal(findSavedMapping("regions", "North East", options, [...saved, ...saved]).status, "invalid");
  assert.equal(reconcileKey("plant_types", "Tanker_Bowser"), reconcileKey("plant_types", "Tanker / Bowser"));
  assert.equal(reconcileKey("plant_types", "TankerBowser"), reconcileKey("plant_types", "Tanker / Bowser"));
});
