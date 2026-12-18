import test from "node:test";
import assert from "node:assert/strict";
import { canAutomaticallyConsolidate, duplicateGroups, resolveDuplicateGroup } from "../src/plantDuplicateGroups.js";

const row = (number, asset, machine, overrides = {}) => ({
  row_number: number, asset_code: asset, description: "Machine", machine_identifier: machine,
  machine_reg: "", serial_number: "", supplier: "Supplier", plant_type: "Type", divisions: "North", ...overrides,
});
const previews = (rows) => rows.map(({ row_number }) => ({ row_number, warnings: [], potential_matches: [], duplicate: false }));
const rawRows = (rows) => new Map(rows.map((item) => [item.row_number, item]));

test("groups transitive cross-identifier matches without merging distinct IDs", () => {
  const rows = [
    row(2, "A", "A1"), row(3, "a", "B1"), row(4, "B", "", { serial_number: "b 1" }),
    row(5, "UNIQUE", "OTHER"),
  ];
  const groups = duplicateGroups(rows, previews(rows));
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].spreadsheet.map((item) => item.row.row_number), [2, 3, 4]);
  assert.equal(groups[0].differentAssetIds, true);
  assert.equal(groups[0].identical, false);
});

test("consolidates only safe formatting differences and distinguishes divisions", () => {
  const rows = [row(2, "A", "ONE"), row(3, "A", "ONE")];
  assert.equal(duplicateGroups(rows, previews(rows))[0].identical, false);
  assert.equal(duplicateGroups(rows, previews(rows), [], rawRows(rows))[0].identical, true);
  const spaced = rawRows(rows);
  spaced.set(3, { ...rows[1], asset_code: " A " });
  assert.equal(duplicateGroups(rows, previews(rows), [], spaced)[0].identical, true);
  spaced.set(3, { ...rows[1], description: " Machine. " });
  assert.equal(duplicateGroups(rows, previews(rows), [], spaced)[0].identical, true);
  spaced.set(3, { ...rows[1], description: "Machine / Model" });
  assert.equal(duplicateGroups(rows, previews(rows), [], spaced)[0].identical, false);
  spaced.set(3, { ...rows[1], machine_identifier: "O NE" });
  assert.equal(duplicateGroups(rows, previews(rows), [], spaced)[0].identical, false);
  const formatted = [row(2, "000A", "REG-1", { description: "Model  410." }), row(3, "000a", "REG-1", { description: "Model 410" })];
  assert.equal(duplicateGroups(formatted, previews(formatted), [], rawRows(formatted))[0].identical, true);
  const leadingZero = [row(2, "001", "REG"), row(3, "01", "REG")];
  assert.equal(duplicateGroups(leadingZero, previews(leadingZero), [], rawRows(leadingZero))[0].identical, false);
  const punctuation = [row(2, "A", "REG", { description: "." }), row(3, "A", "REG", { description: "" })];
  assert.equal(duplicateGroups(punctuation, previews(punctuation), [], rawRows(punctuation))[0].identical, false);
  const region = [rows[0], row(3, "A", "ONE", { divisions: "South" })];
  assert.equal(duplicateGroups(region, previews(region), [], rawRows(region))[0].divisionsOnly, true);
  const uncertain = [rows[0], row(3, "A", "ONE", { input_errors: [{ field: "asset_code" }] })];
  assert.equal(duplicateGroups(uncertain, previews(uncertain), [], rawRows(uncertain))[0].identical, false);
});

test("distinguishes supplier-only conflicts from materially different machinery", () => {
  const rows = [row(2, "A", "REG"), row(3, "A", "REG", { supplier: "Other" })];
  const group = duplicateGroups(rows, previews(rows), [], rawRows(rows))[0];
  assert.equal(group.suppliersOnly, true);
  assert.equal(group.materialConflict, false);
  rows[1].plant_type = "Tanker";
  const conflict = duplicateGroups(rows, previews(rows), [], rawRows(rows))[0];
  assert.equal(conflict.suppliersOnly, false);
  assert.equal(conflict.materialConflict, true);
});

test("includes visible existing matches and keeps opaque warnings reviewable", () => {
  const rows = [row(2, "A", "REG"), row(3, "OTHER", "X")];
  const matches = previews(rows);
  matches[0].potential_matches = [{ id: "asset-1" }];
  matches[1].warnings = ["Potential duplicate machine identifier"];
  const groups = duplicateGroups(rows, matches, [
    { id: "asset-1", asset_code: "OLD", serial_number: "REG", is_active: true, division_names: ["North"] },
    { id: "hidden", asset_code: "OTHER", is_active: false },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].existing[0].asset.id, "asset-1");
  assert.equal(groups[1].existing.length, 0);
  assert.equal(groups[1].hasWarning, true);
});

test("identical source rows still require review when existing machinery may match", () => {
  const rows = [row(2, "A", "REG"), row(3, "A", "REG")];
  const checks = previews(rows);
  checks[0].duplicate = checks[1].duplicate = true;
  const individual = previews([rows[0]]);
  assert.equal(canAutomaticallyConsolidate(duplicateGroups(rows, checks, [], rawRows(rows))[0], individual), true);
  assert.equal(canAutomaticallyConsolidate(duplicateGroups(rows, checks, [], rawRows(rows))[0], []), false);
  const assets = [{ id: "asset-1", asset_code: "OLD", serial_number: "REG", is_active: true }];
  assert.equal(canAutomaticallyConsolidate(duplicateGroups(rows, checks, assets, rawRows(rows))[0], individual), false);
  individual[0].warnings = ["Potential duplicate machine identifier"];
  assert.equal(canAutomaticallyConsolidate(duplicateGroups(rows, checks, [], rawRows(rows))[0], individual), false);
});

test("resolution keeps selected rows unique and never combines different Asset IDs", () => {
  const rows = [row(2, "A", "SAME"), row(3, "a", "SAME"), row(4, "B", "SAME")];
  const group = duplicateGroups(rows, previews(rows))[0];
  assert.throws(() => resolveDuplicateGroup(group, "combine", [2]), /same Asset ID/);
  assert.throws(() => resolveDuplicateGroup(group, "distinct", [2, 3]), /different Asset ID/);
  assert.throws(() => resolveDuplicateGroup(group, "distinct", [2, 99]), /from this group/);
  assert.deepEqual(resolveDuplicateGroup(group, "distinct", [2, 4]).selected, [2, 4]);
  assert.deepEqual(resolveDuplicateGroup(group, "exclude", []).sourceRows, [2, 3, 4]);
});
