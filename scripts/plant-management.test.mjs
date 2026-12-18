import test from "node:test";
import assert from "node:assert/strict";
import { distinctPlantIdentifiers, filterPlantAssets, loadPlantPages, plantClassification } from "../src/plantManagementHelpers.js";

test("supplier classifications leave missing values unclassified", () => {
  assert.equal(plantClassification("  INTERNAL "), "internal");
  assert.equal(plantClassification("Hire company"), "external");
  assert.equal(plantClassification(null), "unclassified");
  assert.equal(plantClassification("   "), "unclassified");
});

test("details show each distinct stored identifier once without rewriting values", () => {
  assert.deepEqual(distinctPlantIdentifiers({ machine_reg: "AB 12", machine_identifier: " ab 12 ", serial_number: "SER-09" }), [
    { label: "Machine registration", value: "AB 12" }, { label: "Serial number", value: "SER-09" },
  ]);
  assert.deepEqual(distinctPlantIdentifiers({ machine_reg: "AB12", machine_identifier: "AB 12", serial_number: null }), [
    { label: "Machine registration", value: "AB12" }, { label: "Combined identifier", value: "AB 12" },
  ]);
  assert.deepEqual(distinctPlantIdentifiers({}), []);
});

test("all visible rows are loaded across server page limits and errors are surfaced", async () => {
  const data = Array.from({ length: 1001 }, (_, index) => ({ index }));
  const calls = [];
  const query = () => ({ range: async (start, end) => { calls.push([start, end]); return { data: data.slice(start, end + 1), error: null }; } });
  assert.deepEqual(await loadPlantPages((fn) => fn(), query), data);
  assert.deepEqual(calls, [[0, 499], [500, 999], [1000, 1499]]);
  await assert.rejects(loadPlantPages((fn) => fn(), () => ({ range: async () => ({ error: new Error("Unavailable") }) })), /Unavailable/);
});

test("search and combined filters preserve identifiers and multi-region assignments", () => {
  const assets = [
    { asset_code: "00017", machine_identifier: "AB 123", serial_number: "SER-09", supplier: "Internal", plant_type: "Roller", division_ids: ["n", "s"] },
    { asset_code: "17", machine_reg: "AB123", supplier: "Hire", plant_type: "Tanker", division_ids: ["s"] },
    { asset_code: "003", supplier: null, division_ids: ["n"] },
  ];
  const filters = { search: "", region: "", supplier: "", plantType: "", ownership: "" };
  assert.deepEqual(filterPlantAssets(assets, { ...filters, search: "00017", region: "s", ownership: "internal" }), [assets[0]]);
  assert.deepEqual(filterPlantAssets(assets, { ...filters, search: "ser-09", supplier: "Internal", plantType: "Roller" }), [assets[0]]);
  assert.deepEqual(filterPlantAssets(assets, { ...filters, search: "ab123" }), [assets[1]]);
  assert.deepEqual(filterPlantAssets(assets, { ...filters, ownership: "unclassified" }), [assets[2]]);
});
