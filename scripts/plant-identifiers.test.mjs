import test from "node:test";
import assert from "node:assert/strict";
import { assetIdSuggestions, hasDistinctIdentifiers, primaryIdentifier } from "../src/plantIdentifiers.js";

test("suggestions preserve identifier types and omit uncertain or unavailable values", () => {
  const row = { machine_reg: "FX68 EAW", serial_number: "123", machine_identifier: "H2X-3" };
  assert.deepEqual(assetIdSuggestions(row).map(({ field, value }) => [field, value]), [
    ["machine_reg", "FX68 EAW"], ["serial_number", "123"], ["machine_identifier", "H2X-3"],
  ]);
  assert.deepEqual(assetIdSuggestions({ ...row, machine_reg: "N/A", input_errors: [{ field: "serial_number" }] })
    .map(({ field }) => field), ["machine_identifier"]);
});

test("primary presentation retains the original identifier classification", () => {
  assert.deepEqual(primaryIdentifier({ machine_reg: "REG", serial_number: "" }), { field: "machine_reg", value: "REG" });
  assert.deepEqual(primaryIdentifier({ serial_number: "SERIAL" }), { field: "serial_number", value: "SERIAL" });
  assert.deepEqual(primaryIdentifier({ machine_identifier: "BOTH", machine_reg: "REG" }), { field: "machine_identifier", value: "BOTH" });
  assert.equal(hasDistinctIdentifiers({ machine_identifier: "REG", machine_reg: "reg" }), false);
  assert.equal(hasDistinctIdentifiers({ machine_reg: "REG", serial_number: "SERIAL" }), true);
});
