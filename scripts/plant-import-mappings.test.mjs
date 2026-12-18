import test from "node:test";
import assert from "node:assert/strict";
import { findSavedMapping, reconcileKey } from "../src/plantImportMappings.js";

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
