import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs-hardened";
import { PGlite } from "@electric-sql/pglite";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { columnSamples, convertedNumericIdentifiers, mappedValueGroups, normalizePlantTypeName, makePlantTemplate, readPlantWorkbook, readPlantRegister, mapPlantRegister, regionValues, makeErrorReport, makeReconciliationReport, makeReconciliationWorkbook, summarizeReconciliation } from "../src/plantImportWorkbook.js";
import { confirmationSummary, exclusionReasons, machineryIssues, machineryStatus } from "../src/plantImportReview.js";
import { confirmationErrorMessage, PlantImportValidationError, plantImportErrorMessage } from "../src/plantImportErrors.js";

const divisions = [{ name: "Midlands" }, { name: "North" }, { name: "South" }];
const asFile = (bytes, name = "plant.xlsx") => new File([bytes], name);

test("import errors distinguish actionable validation from private technical details", async () => {
  const invalidFile = asFile(new Uint8Array(), "register.csv");
  await assert.rejects(readPlantRegister(invalidFile), (error) =>
    error instanceof PlantImportValidationError && plantImportErrorMessage(error, "read the workbook") === "Choose an .xlsx workbook.");
  const technical = new Error("SQL SELECT secret; stack trace; private workbook contents");
  const message = plantImportErrorMessage(technical, "prepare the preview");
  assert.match(message, /try again.*system administrator/i);
  assert.doesNotMatch(message, /SQL|secret|stack|workbook contents/i);
  assert.doesNotMatch(plantImportErrorMessage(new Error("Choose an .xlsx workbook."), "read the workbook"), /Choose an .xlsx/);
});

test("confirmation guidance distinguishes unsubmitted and uncertain writes", () => {
  const reference = "1b56c77d-42b3-4f2d-8aa9-438322da4344";
  const technical = new Error("database credentials and SQL");
  const before = confirmationErrorMessage(technical, reference, false);
  assert.match(before, /could not be started/i);
  assert.doesNotMatch(before, new RegExp(reference));
  const uncertain = confirmationErrorMessage(technical, reference, true);
  assert.match(uncertain, /may or may not have completed.*import history/i);
  assert.match(uncertain, new RegExp(reference));
  assert.doesNotMatch(uncertain, /credentials|SQL/);
  const stale = confirmationErrorMessage({ message: "Existing asset changed or is unavailable; preview it again" }, reference, true);
  assert.match(stale, /changed.*history.*fresh preview/i);
});

test("machinery review separates issue items from affected records and counts selected changes", () => {
  const fieldChoices = () => Object.fromEntries(["description", "serial_number", "machine_reg", "supplier", "plant_type"].map((field) => [field, { action: "retain", value: "" }]));
  const existing = { is_active: true, asset_code: "OLD", description: "Roller", serial_number: null, machine_reg: null, supplier: "Internal", plant_type: null, division_names: ["North"] };
  const row = (number, overrides = {}) => ({ row_number: number, asset_code: `A${number}`, errors: [], warnings: [], duplicate: false, existing: false, existing_asset: null, potential_matches: [], division_names: ["North"], ...overrides });
  const preview = [
    row(2), row(3, { existing: true, existing_asset: existing, supplier: "Internal", division_names: ["North", "South"] }),
    row(4, { existing: true, existing_asset: existing, description: "Roller" }),
    row(5, { errors: ["Asset ID is required"], asset_code: "" }),
    row(6, { duplicate: true }), row(7, { potential_matches: [{ asset_code: "OLD" }] }),
    row(8, { existing: true, existing_asset: existing, supplier: "INTERNAL" }),
  ];
  const choices = Object.fromEntries(preview.map((item) => [item.row_number, { enabled: true, add_divisions: false, fields: fieldChoices() }]));
  choices[3].add_divisions = true;
  choices[7].enabled = false;
  choices[8].fields.supplier = { action: "edit", value: " internal " };
  const rows = preview.map((item) => ({ row_number: item.row_number, asset_code: item.asset_code }));
  const issues = machineryIssues(preview, rows, [], choices);
  assert.equal(issues.missing.length, 1);
  assert.equal(issues.duplicates.length, 2);
  assert.equal(issues.other.length, 0);
  assert.equal(new Set(Object.values(issues).flat().map((item) => item.row_number)).size, 3);
  assert.deepEqual(confirmationSummary(preview, choices, { suppliers: [{ name: "Internal" }], plantTypes: [] }),
    { created: 1, updated: 1, unchanged: 2, excluded: 3, consolidated: 0, divisions: 1 });
  assert.equal(machineryStatus(preview[5], choices[7]), "Requires review");
  assert.match(exclusionReasons(preview[4], choices[6]).join(" "), /Duplicate/);
  assert.match(exclusionReasons(preview[5], choices[7]).join(" "), /Possible matching/);
  const warning = row(9, { warnings: ["Potential duplicate serial number"] });
  const warningDecision = { 9: { enabled: true, add_divisions: false, fields: fieldChoices() } };
  assert.equal(machineryIssues([warning], [{ row_number: 9, asset_code: "A9" }], [], warningDecision).duplicates.length, 1);
  assert.equal(machineryStatus(warning, warningDecision[9]), "Requires review");
  assert.equal(machineryIssues([warning], [{ row_number: 9, asset_code: "A9" }], [], warningDecision, { 9: true }).duplicates.length, 0);
  assert.equal(machineryStatus(warning, warningDecision[9], true), "Ready");
});

test("excluded missing IDs do not count as outstanding and combined updates stay distinct", () => {
  const missing = { row_number: 2, asset_code: "", errors: ["Asset ID is required"], warnings: [], duplicate: false,
    existing: false, potential_matches: [], division_names: ["North"] };
  const existing = { is_active: true, asset_code: "OLD", description: "Roller", serial_number: "SERIAL",
    machine_reg: "REG", machine_identifier: "OLD-OTHER", division_names: ["North"] };
  const update = { row_number: 3, asset_code: "OLD", errors: [], warnings: [], duplicate: false,
    existing: true, existing_asset: existing, potential_matches: [], division_names: ["North"], machine_identifier: "NEW-OTHER" };
  const decisions = {
    2: { enabled: false, excluded: true },
    3: { enabled: true, add_divisions: false, fields: { machine_identifier: { action: "accept" } } },
  };
  assert.equal(machineryStatus(missing, decisions[2]), "Skipped");
  assert.equal(machineryIssues([missing], [{ row_number: 2, asset_code: "" }], [], decisions).missing.length, 0);
  assert.match(exclusionReasons(missing, decisions[2]).join(" "), /Excluded by administrator/);
  assert.equal(confirmationSummary([update], decisions, { suppliers: [], plantTypes: [] }).updated, 1);
  const same = { ...update, description: "Roller", serial_number: "SERIAL", machine_reg: "REG", machine_identifier: "OLD-OTHER" };
  assert.deepEqual(confirmationSummary([same], { 3: { enabled: false } }, { suppliers: [], plantTypes: [] }),
    { created: 0, updated: 0, unchanged: 1, excluded: 0, consolidated: 0, divisions: 0 });
});

test("workbook archive globbing works with the patched minimatch override", async () => {
  const require = createRequire(import.meta.resolve("exceljs-hardened"));
  const { ZipArchive } = require("archiver");
  const chunks = [];
  const sink = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
  const archive = new ZipArchive();
  const finished = new Promise((resolve, reject) => {
    sink.on("finish", resolve);
    sink.on("error", reject);
    archive.on("error", reject);
  });
  archive.pipe(sink);
  archive.glob("plant-import.test.mjs", { cwd: fileURLToPath(new URL(".", import.meta.url)) });
  await archive.finalize();
  await finished;
  assert.ok(unzipSync(Buffer.concat(chunks))["plant-import.test.mjs"]);
});

test("template round-trips text identifiers and never imports guide examples", async () => {
  const bytes = await makePlantTemplate(divisions);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), ["Plant Import", "Guide"]);
  const sheet = workbook.getWorksheet("Plant Import");
  assert.equal(sheet.getRow(1).getCell(1).numFmt, "@");
  for (let column = 1; column <= 8; column++) {
    assert.match(sheet.getRow(1).getCell(column).note, /Mandatory|Optional/);
    assert.equal(sheet.getColumn(column).numFmt, "@");
  }
  const guideText = workbook.getWorksheet("Guide").getSheetValues().flat().filter(Boolean).join(" ");
  for (const division of divisions) assert.match(guideText, new RegExp(division.name));
  assert.match(guideText, /ONE row/);
  assert.match(guideText, /Single division example/);
  assert.match(guideText, /Multiple division example/);
  sheet.addRow(["000724", "Tandem roller", "0005729", "", "Midlands, North, South"]);
  sheet.addRow(["", "", "", "", ""]);
  const rows = await readPlantWorkbook(asFile(await workbook.xlsx.writeBuffer()));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].asset_code, "000724");
  assert.equal(rows[0].serial_number, "0005729");
  assert.equal(rows[0].divisions, "Midlands, North, South");
});

test("register mapping ignores gang data and treats Machine as an unclassified identifier", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Register");
  sheet.addRow(["Asset ID", "Supplier", "Plant", "Plant Description", "Machine", "Region", "Gang", "", "Business", "Order Type"]);
  sheet.addRow(["CSS1003", "Internal", "Roller", "Roller", "0005729", "North West", "PRIVATE-GANG", "PRIVATE-UNNAMED", "PRIVATE-BUSINESS", "PRIVATE-ORDER"]);
  const register = await readPlantRegister(asFile(await workbook.xlsx.writeBuffer()));
  assert.equal(register.mapping.machine_reg, "");
  assert.equal(register.mapping.machine_identifier, "5");
  assert.deepEqual(regionValues(register, register.mapping), ["North West"]);
  assert.deepEqual(columnSamples(register, "5"), ["0005729"]);
  assert.deepEqual(columnSamples(register, "7"), []);
  const unassigned = mapPlantRegister(register, register.mapping);
  assert.match(unassigned[0].input_errors[0].message, /Unmapped region/);
  const mapping = { ...register.mapping, machine_identifier: "", serial_number: "5" };
  const rows = mapPlantRegister(register, mapping, { "North West": "North" });
  assert.deepEqual(mappedValueGroups(register, register.mapping, "divisions"), [{ name: "North West", count: 1 }]);
  assert.equal(rows[0].asset_code, "CSS1003");
  assert.equal(rows[0].supplier, "Internal");
  assert.equal(rows[0].plant_type, "Roller");
  assert.equal(rows[0].serial_number, "0005729");
  assert.equal(rows[0].divisions, "North");
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
  assert.throws(() => mapPlantRegister(register, { ...mapping, description: "7" }), /Ignored or unknown/);
  assert.throws(() => mapPlantRegister(register, { ...mapping, description: "8" }), /Ignored or unknown/);
  assert.throws(() => mapPlantRegister(register, { ...mapping, description: "5", serial_number: "" }), /machinery identifier/);
  sheet.getCell("G2").value = { formula: "1+1", result: 2 };
  await assert.rejects(readPlantRegister(asFile(await workbook.xlsx.writeBuffer())), /formulas/);
});

test("plant type aliases normalize only formatting variants", () => {
  for (const [incoming, catalog] of [
    ["Vibrating_Plate", "Vibrating Plate"],
    ["Tanker_Bowser", "Tanker / Bowser"],
    ["Other_Plant", "Other Plant"],
  ]) assert.equal(normalizePlantTypeName(incoming), normalizePlantTypeName(catalog));
  assert.notEqual(normalizePlantTypeName("Surveying_Equipment"), normalizePlantTypeName("Other Plant"));
});

test("plant type reconciliation groups names using the database catalogue key", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Register");
  sheet.addRow(["Asset ID", "Divisions", "Plant Type"]);
  sheet.addRow(["ASSET-1", "North", "Tanker_Bowser"]);
  sheet.addRow(["ASSET-2", "North", "TankerBowser"]);
  const register = await readPlantRegister(asFile(await workbook.xlsx.writeBuffer()));
  assert.deepEqual(mappedValueGroups(register, register.mapping, "plant_type"), [{ name: "Tanker_Bowser", count: 2 }]);
});

test("unclassified machine values do not require registration-versus-serial review", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Register");
  sheet.addRow(["Asset ID", "Machine Reg", "Divisions"]);
  sheet.addRow(["ASSET-1", "12345678", "North"]);
  const register = await readPlantRegister(asFile(await workbook.xlsx.writeBuffer()));
  const rows = mapPlantRegister(register, register.mapping);
  assert.equal(rows[0].machine_identifier, "12345678");
  assert.equal(rows[0].machine_reg, "");
  assert.equal(rows[0].input_errors, undefined);
});

test("separately supplied registration and serial number remain distinct", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Register");
  sheet.addRow(["Asset ID", "Machine Reg", "Serial Number", "Divisions"]);
  sheet.addRow([217076, "12345678", "", "North"]);
  sheet.addRow(["ASSET-2", "SERIAL12345", "", "North"]);
  sheet.addRow(["ASSET-3", "12345679", "EXISTING", "North"]);
  const register = await readPlantRegister(asFile(await workbook.xlsx.writeBuffer()));
  const rows = mapPlantRegister(register, register.mapping);
  assert.equal(rows[0].machine_reg, "12345678");
  assert.equal(rows[0].serial_number, "");
  assert.equal(rows[2].machine_reg, "12345679");
  assert.equal(rows[2].serial_number, "EXISTING");
  assert.equal(rows[2].machine_identifier, "");
});

test("N/A identifiers require correction rather than being stored", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Register");
  sheet.addRow(["Asset ID", "Region", "Machine"]);
  sheet.addRow(["A1", "North", "N/A"]);
  sheet.addRow(["N/A", "North", "VALID"]);
  const register = await readPlantRegister(asFile(await workbook.xlsx.writeBuffer()));
  const rows = mapPlantRegister(register, register.mapping, { North: "North" });
  assert.equal(rows[0].input_errors[0].field, "machine_identifier");
  assert.equal(rows[1].input_errors[0].field, "asset_code");
});

test("blank and ignored-only rows do not count as machinery records", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Register");
  sheet.addRow(["Asset ID", "Region", "Gang"]);
  sheet.addRow(["ONLY-RECORD", "North West", "Private"]);
  sheet.getCell("C900").value = "Ignored only";
  const register = await readPlantRegister(asFile(await workbook.xlsx.writeBuffer()));
  const rows = mapPlantRegister(register, register.mapping, { "North West": "North" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].asset_code, "ONLY-RECORD");
});

test("previously distributed five-column templates remain importable", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Plant Import");
  sheet.addRow(["Asset ID", "Plant Description", "Serial Number", "Machine Reg", "Divisions"]);
  sheet.addRow(["000724", "Tandem roller", "0005729", "", "North, South"]);
  const rows = await readPlantWorkbook(asFile(await workbook.xlsx.writeBuffer()));
  assert.equal(rows[0].asset_code, "000724");
  assert.equal(rows[0].serial_number, "0005729");
  assert.equal(rows[0].divisions, "North, South");
  assert.equal(rows[0].supplier, "");
  assert.equal(rows[0].plant_type, "");
});

test("duplicate recognised headings are flagged while absent optional fields remain unambiguous", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Register");
  sheet.addRow(["Asset ID", "Region", "Plant", "Plant Type"]);
  sheet.addRow(["A1", "North", "Roller", "Paver"]);
  const register = await readPlantRegister(asFile(await workbook.xlsx.writeBuffer()));
  assert.deepEqual(register.ambiguousFields, ["plant_type"]);
  assert.equal(register.mapping.plant_type, "");
  assert.equal(register.mapping.serial_number, "");
  assert.equal(register.mapping.asset_code, "1");
  assert.equal(register.mapping.divisions, "2");
});

test("multiple worksheets can be selected without importing the Guide", async () => {
  const workbook = new ExcelJS.Workbook();
  for (const [name, id] of [["North register", "NORTH-1"], ["South register", "SOUTH-1"], ["Guide", "EXAMPLE"]]) {
    const sheet = workbook.addWorksheet(name);
    sheet.addRow(["Asset ID", "Divisions"]);
    sheet.addRow([id, "North"]);
  }
  const file = asFile(await workbook.xlsx.writeBuffer());
  const selected = await readPlantRegister(file, "South register");
  assert.deepEqual(selected.sheetNames, ["North register", "South register"]);
  assert.equal(mapPlantRegister(selected, selected.mapping)[0].asset_code, "SOUTH-1");
  await assert.rejects(readPlantRegister(file, "Guide"), /no available import worksheet/);
});

test("crafted conditional formatting and defined names do not pollute Object.prototype", async () => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await makePlantTemplate(divisions));
  const sheet = workbook.getWorksheet("Plant Import");
  sheet.addRow(["000724", "Tandem roller", "0005729", "", "North"]);
  sheet.addConditionalFormatting({
    ref: "A2",
    rules: [{ type: "dataBar", cfvo: [{ type: "min" }, { type: "max" }], color: { argb: "FF00FF00" } }],
  });
  const archive = unzipSync(new Uint8Array(await workbook.xlsx.writeBuffer()));
  const sheetXml = strFromU8(archive["xl/worksheets/sheet1.xml"]);
  assert.match(sheetXml, /<x14:cfRule[^>]*id="/);
  archive["xl/worksheets/sheet1.xml"] = strToU8(
    sheetXml.replace(/(<x14:cfRule[^>]*id=")[^"]+/, "$1__proto__")
  );
  const workbookXml = strFromU8(archive["xl/workbook.xml"]);
  archive["xl/workbook.xml"] = strToU8(workbookXml.replace(
    "</workbook>",
    '<definedNames><definedName name="attack">__proto__!$A$1:$A$3</definedName></definedNames></workbook>'
  ));
  const before = Object.getOwnPropertyDescriptors(Object.prototype);
  const rows = await readPlantWorkbook(asFile(zipSync(archive)));
  assert.equal(rows[0].asset_code, "000724");
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), before);
});

test("rejects formulas, bad headers and wrong file types", async () => {
  for (const [value, expected] of [[{ formula: "1+1", result: 2 }, /formulas/]]) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await makePlantTemplate(divisions));
    workbook.getWorksheet("Plant Import").addRow([value, "", "", "", "North"]);
    await assert.rejects(readPlantWorkbook(asFile(await workbook.xlsx.writeBuffer())), expected);
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await makePlantTemplate(divisions));
  workbook.getWorksheet("Plant Import").getCell("A1").value = "Wrong";
  await assert.rejects(readPlantWorkbook(asFile(await workbook.xlsx.writeBuffer())), /Invalid heading/);
  await assert.rejects(readPlantWorkbook(asFile(new Uint8Array([0]), "plant.csv")), /\.xlsx/);
  await assert.rejects(readPlantWorkbook(asFile(new Uint8Array([0]), "plant.xlsx")), /not a valid/);
  await assert.rejects(readPlantWorkbook(asFile(new Uint8Array(2 * 1024 * 1024 + 1))), /2 MB/);
  const oversizedReference = zipSync({ "xl/worksheets/sheet1.xml": strToU8('<worksheet><row r="9999999"/></worksheet>') });
  await assert.rejects(readPlantWorkbook(asFile(oversizedReference)), PlantImportValidationError);
  const encodedReference = zipSync({ "xl/worksheets/sheet1.xml": strToU8('<worksheet><row label=">" r="&#57;&#57;&#57;&#57;"/></worksheet>') });
  await assert.rejects(readPlantWorkbook(asFile(encodedReference)), PlantImportValidationError);
  const traversal = zipSync({ "xl/worksheets/../worksheets/sheet1.xml": strToU8("test") });
  await assert.rejects(readPlantWorkbook(asFile(traversal)), PlantImportValidationError);
  const bomb = zipSync({ "xl/worksheets/sheet1.xml": new Uint8Array(17 * 1024 * 1024) });
  await assert.rejects(readPlantWorkbook(asFile(bomb)), PlantImportValidationError);
});

test("numeric identifiers retain supported formatting and uncertain cells are flagged per row", async () => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await makePlantTemplate(divisions));
  const sheet = workbook.getWorksheet("Plant Import");
  sheet.addRow([217076, "Roller", 5729, "ABC 123", "North"]);
  sheet.getCell("C2").numFmt = "0000000";
  sheet.addRow([1083.0912, "Paver", null, 123, "South"]);
  sheet.getCell("A3").numFmt = "0.0000";
  sheet.addRow([1234567890123456, "Saw", null, null, "North"]);
  sheet.addRow(["800089 - 213940", "Excavator", "00001", "62782 / 17543", "North"]);
  sheet.addRow(["CSS1003", "Dumper", null, null, "South"]);
  sheet.getCell("A6").numFmt = "0E+00";
  sheet.getCell("C6").value = { text: "unsupported", hyperlink: "https://example.invalid" };
  sheet.addRow([123456, "Tractor", 1083.0912, null, "North"]);
  sheet.getCell("A7").numFmt = "0.00E+00";
  sheet.getCell("C7").numFmt = "General";
  const rows = await readPlantWorkbook(asFile(await workbook.xlsx.writeBuffer()));
  assert.equal(rows[0].asset_code, "217076");
  assert.equal(rows[0].input_errors, undefined);
  assert.equal(rows[0].serial_number, "0005729");
  assert.equal(rows[1].asset_code, "1083.0912");
  assert.equal(rows[1].machine_reg, "123");
  assert.equal(rows[1].input_errors, undefined);
  assert.equal(rows[2].asset_code, "1234567890123456");
  assert.equal(rows[2].input_errors[0].field, "asset_code");
  assert.equal(rows[3].asset_code, "800089 - 213940");
  assert.equal(rows[3].machine_reg, "62782 / 17543");
  assert.equal(rows[4].asset_code, "CSS1003");
  assert.equal(rows[4].input_errors[0].field, "serial_number");
  assert.equal(rows[5].asset_code, "123456");
  assert.deepEqual(rows[5].input_errors.map((issue) => issue.field), ["asset_code"]);
});

test("numeric conversion advisory excludes values beyond Excel precision", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Register");
  sheet.addRow(["Asset ID", "Region"]);
  sheet.addRow([217076, "North"]);
  sheet.addRow([1083.0912, "North"]);
  sheet.addRow([1234567890123456, "North"]);
  const register = await readPlantRegister(asFile(await workbook.xlsx.writeBuffer()));
  const rows = mapPlantRegister(register, register.mapping, { North: "North" });
  assert.deepEqual(convertedNumericIdentifiers(register, register.mapping, rows), [
    { row_number: 2, field: "asset_code", value: "217076" },
    { row_number: 3, field: "asset_code", value: "1083.0912" },
  ]);
  assert.match(rows[2].input_errors[0].message, /precision or formatting/);
});

test("error report prevents spreadsheet formula injection", () => {
  const report = makeErrorReport([{ row_number: 2, asset_code: "=1+1", errors: [], warnings: [], existing: true, duplicate: false }]);
  assert.match(report, /"'=1\+1"/);
  const reconciliation = makeReconciliationReport(
    [{ row_number: 2, asset_code: "=1+1", outcome: "created" }],
    [{ row_number: 2, asset_code: "=1+1", errors: [], warnings: [], duplicate: false }],
    [{ row_number: 2, original_asset_code: "=1+1" }],
  );
  assert.match(reconciliation, /"'=1\+1"/);
});

test("saved reconciliation exports include exclusions and safe Excel text", async () => {
  const report = [
    { row_number: 2, uploaded_asset_code: "=1+1", asset_code: "SYNTH", outcome: "unchanged",
      batch_id: "ref", actor_id: "actor", recorded_at: "2026-01-01", before: { description: "Old" },
      after: { description: "Old", added_division_names: [] }, decisions: { description: { action: "retain" } } },
    { row_number: 3, uploaded_asset_code: "BAD", asset_code: "BAD", outcome: "excluded", reasons: ["Unknown division"] },
  ];
  assert.match(makeReconciliationReport(report), /"'=1\+1"/);
  assert.equal(summarizeReconciliation(report).retained, 1);
  const reconciliation = {
    regions: [{ source: "North West", affected_rows: 2, action: "create", new_name: "North West", applied: true,
      suggested_name: null, suggestion_reason: "No similar spelling.", similar_matches: [] }],
    suppliers: [], plant_types: [],
  };
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await makeReconciliationWorkbook({ reference: "ref", occurred_at: "2026-01-01", actor_id: "actor", report, reconciliation }));
  const sheet = book.getWorksheet("Reconciliation report");
  assert.equal(sheet.getCell("B6").value, "=1+1");
  assert.equal(sheet.getCell("B6").formula, undefined);
  assert.match(sheet.getCell("M7").value, /Unknown division/);
  assert.equal(book.getWorksheet("Structure reconciliation").getCell("B2").value, "North West");
  assert.match(makeReconciliationReport(report, null, null, reconciliation), /North West/);
});

test("unique-index migration fails without changing existing case-colliding records", async () => {
  const db = new PGlite();
  await db.exec("create role authenticated; create table public.plant_assets (asset_code text not null); insert into public.plant_assets values ('SYNTH'), (' synth ')");
  await assert.rejects(db.exec(await readFile(new URL("../supabase/sql/plant-import/20261216_plant_reconciliation.sql", import.meta.url), "utf8")), /unique index|duplicated/);
  await db.exec("rollback");
  assert.equal((await db.query("select count(*)::int as n from public.plant_assets")).rows[0].n, 2);
  assert.equal((await db.query("select to_regclass('public.plant_assets_normalized_asset_code_unique') as name")).rows[0].name, null);
  await db.close();
});

test("non-superuser deployment removes default grants after function ownership transfer", async () => {
  const db = new PGlite();
  const migration = await readFile(new URL("../supabase/sql/plant-import/20261216_plant_reconciliation.sql", import.meta.url), "utf8");
  const start = migration.indexOf("grant create on schema public to plant_import_executor;");
  const end = migration.indexOf("do $$", start);
  assert.ok(start >= 0 && end > start);
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create role plant_deployer createrole;
    alter schema public owner to plant_deployer;
    alter default privileges for role plant_deployer in schema public
      grant execute on functions to anon, authenticated, service_role;
    set role plant_deployer;
    create role plant_import_executor nologin;
    create function public.confirm_plant_import(uuid, jsonb) returns boolean language sql as $$ select true $$;
    ${migration.slice(start, end)}
  `);
  const { rows } = await db.query(`
    select has_function_privilege('anon', 'public.confirm_plant_import(uuid,jsonb)', 'execute') as anon,
      has_function_privilege('service_role', 'public.confirm_plant_import(uuid,jsonb)', 'execute') as service,
      has_function_privilege('authenticated', 'public.confirm_plant_import(uuid,jsonb)', 'execute') as authenticated,
      pg_has_role('plant_deployer', 'plant_import_executor', 'usage') as deployer_inherits
  `);
  assert.deepEqual(rows[0], { anon: false, service: false, authenticated: true, deployer_inherits: false });
  await db.close();
});

test("register migration and rollback work for a non-superuser deployment role", async () => {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create role plant_deployer createrole;
    grant authenticated to plant_deployer with admin option;
    alter schema public owner to plant_deployer;
    create schema auth authorization plant_deployer;
    set role plant_deployer;
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
    create table public.user_roles (user_id uuid, role text);
    create table public.divisions (id uuid primary key, name text);
    create table public.plant_assets (id uuid primary key default gen_random_uuid(), asset_code text unique,
      display_name text, serial_number text, machine_reg text, division_id uuid, is_active boolean);
    create table public.plant_asset_divisions (asset_id uuid, division_id uuid);
    create function public.get_maintenance_status() returns table(enabled boolean, is_super_user boolean)
      language sql as $$ select false, false $$;
    grant select on public.user_roles, public.divisions, public.plant_assets, public.plant_asset_divisions to authenticated;
    grant insert, update on public.plant_assets to authenticated;
    grant insert on public.plant_asset_divisions to authenticated;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  `);
  for (const name of ["20261216_plant_import.sql", "20261216_plant_reconciliation.sql",
    "20261217_plant_register_fields.sql", "20261217_plant_register_fields_rollback.sql"]) {
    await db.exec(await readFile(new URL(`../supabase/sql/plant-import/${name}`, import.meta.url), "utf8"));
  }
  const grants = (await db.query(`select
    has_function_privilege('anon', 'public.confirm_plant_import(uuid,jsonb)', 'execute') as anon_confirm,
    has_table_privilege('anon', 'public.plant_suppliers', 'select') as anon_catalog,
    has_function_privilege('authenticated', 'public.reconcile_plant_import(jsonb,uuid)', 'execute') as internal_call`)).rows[0];
  assert.deepEqual(grants, { anon_confirm: false, anon_catalog: false, internal_call: false });
  await db.close();
});

test("database preview and atomic import enforce authorization and reject repeated imports", async () => {
  const db = new PGlite();
  const admin = "00000000-0000-4000-8000-000000000001";
  const user = "00000000-0000-4000-8000-000000000002";
  const north = "00000000-0000-4000-8000-000000000011";
  const south = "00000000-0000-4000-8000-000000000012";
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
    create table public.user_roles (user_id uuid, role text);
    create table public.divisions (id uuid primary key default gen_random_uuid(), name text unique not null);
    create table public.user_divisions (user_id uuid, division_id uuid);
    create table public.plant_assets (id uuid primary key default gen_random_uuid(), asset_code text unique not null,
      display_name text, serial_number text, machine_reg text, division_id uuid not null references public.divisions,
      is_active boolean not null default true);
    create table public.plant_asset_divisions (asset_id uuid references public.plant_assets on delete cascade,
      division_id uuid references public.divisions, primary key(asset_id, division_id));
    create table public.test_maintenance (enabled boolean, is_super_user boolean);
    insert into public.test_maintenance values (false, false);
    create function public.get_maintenance_status() returns table(enabled boolean, is_super_user boolean)
      language sql security definer as $$ select enabled, is_super_user from public.test_maintenance $$;
    grant select, insert on public.divisions to authenticated;
    grant select on public.user_roles, public.user_divisions, public.plant_assets, public.plant_asset_divisions to authenticated;
    grant update on public.divisions to authenticated;
    grant insert, update on public.plant_assets to authenticated;
    grant insert, delete on public.plant_asset_divisions to authenticated;
    alter table public.plant_assets enable row level security;
    alter table public.plant_asset_divisions enable row level security;
    alter table public.divisions enable row level security;
    create policy divisions_read on public.divisions for select to authenticated using (true);
    create policy divisions_admin_insert on public.divisions for insert to authenticated with check
      (exists(select 1 from public.user_roles where user_id=auth.uid() and role='admin'));
    create policy active_read on public.plant_assets for select to authenticated using (is_active);
    create policy mapping_read on public.plant_asset_divisions for select to authenticated using (true);
    create policy plant_write on public.plant_assets for insert to authenticated with check
      (exists(select 1 from public.user_roles where user_id=auth.uid() and role='admin'));
    create policy plant_update on public.plant_assets for update to authenticated using
      (exists(select 1 from public.user_roles where user_id=auth.uid() and role='admin'))
      with check (exists(select 1 from public.user_roles where user_id=auth.uid() and role='admin'));
    create policy mapping_write on public.plant_asset_divisions for insert to authenticated with check
      (exists(select 1 from public.user_roles where user_id=auth.uid() and role='admin'));
    insert into public.user_roles values ('${admin}', 'admin'), ('${user}', 'user');
    insert into public.divisions values ('${north}', 'North'), ('${south}', 'South');
    insert into public.plant_assets (asset_code, division_id, is_active) values ('EXISTING', '${north}', false);
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  `);
  await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261216_plant_import.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261216_plant_reconciliation.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261217_plant_register_fields.sql", import.meta.url), "utf8"));
  const row = (code, divs = "North, South") => ({ row_number: 2, asset_code: code, description: "", serial_number: "00005", machine_reg: "", divisions: divs });
  const query = async (name, rows) => {
    if (name !== "reconcile_plant_import" && name !== "import_plant_batch") {
      return db.query(`select public.${name}($1::jsonb) as result`, [JSON.stringify(rows)]);
    }
    const request = name === "import_plant_batch" ? rows.map((item) => ({ ...item, action: "create" })) : rows;
    const response = await db.query("select public.confirm_plant_import($1::uuid, $2::jsonb) as result", [randomUUID(), JSON.stringify(request)]);
    if (name === "import_plant_batch") response.rows[0].result = response.rows[0].result.length;
    return response;
  };
  const confirmReconciled = (reference, rows, reconciliation) => db.query(
    "select public.confirm_plant_import_reconciled($1::uuid, $2::jsonb, $3::jsonb) as result",
    [reference, JSON.stringify(rows), JSON.stringify(reconciliation)],
  );
  await db.exec("set role service_role");
  await assert.rejects(query("preview_plant_import", [row("00001")]), /permission denied/);
  await assert.rejects(query("import_plant_batch", [row("00001")]), /permission denied/);
  await assert.rejects(query("reconcile_plant_import", [row("00001")]), /permission denied/);
  await assert.rejects(confirmReconciled(randomUUID(), [row("00001")], { regions: [], suppliers: [], plant_types: [] }), /permission denied/);
  await db.exec("reset role");
  await db.exec("set role anon");
  await assert.rejects(db.query("select * from public.plant_import_history"), /permission denied/);
  await assert.rejects(db.query("select * from public.plant_suppliers"), /permission denied/);
  await assert.rejects(query("reconcile_plant_import", [row("00001")]), /permission denied/);
  await assert.rejects(confirmReconciled(randomUUID(), [row("00001")], { regions: [], suppliers: [], plant_types: [] }), /permission denied/);
  await db.exec("reset role");
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}';`);
  await assert.rejects(query("preview_plant_import", [row("00001")]), /Not authorised/);
  await assert.rejects(confirmReconciled(randomUUID(), [row("00001")], { regions: [], suppliers: [], plant_types: [] }), /Not authorised/);
  assert.equal((await db.query("select count(*)::int as n from public.plant_suppliers")).rows[0].n, 0);
  await assert.rejects(db.query("insert into public.plant_suppliers(name) values ('Unauthorised')"), /row-level security/);
  await assert.rejects(query("import_plant_batch", [row("00001")]), /Not authorised/);
  await assert.rejects(query("reconcile_plant_import", [row("00001")]), /Not authorised/);
  await db.exec("reset role; update public.test_maintenance set enabled = true;");
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
  await assert.rejects(query("import_plant_batch", [row("00001")]), /unavailable during maintenance/);
  await assert.rejects(query("reconcile_plant_import", [{ ...row("00001"), action: "create" }]), /unavailable during maintenance/);
  await db.exec("reset role; update public.test_maintenance set enabled = false;");
  await db.exec(`set request.jwt.claim.sub = '${admin}';`);
  await db.exec("set role authenticated");
  await assert.rejects(db.query("delete from public.plant_types"), /permission denied/);
  await assert.rejects(db.query("update public.plant_suppliers set name='Changed'"), /permission denied/);
  await db.query("insert into public.plant_suppliers(name) values ('Clee Hill Plant Ltd')");
  await assert.rejects(db.query("insert into public.plant_suppliers(name) values ('clee hill plant ltd')"), /unique/);
  await assert.rejects(db.query("insert into public.plant_types(name) values ('  Roller  ')"), /check constraint/);
  const classified = { ...row("FLEX-001", "North"), supplier: "\t clee  hill plant ltd \t", plant_type: "\troller\t" };
  let classifiedPreview = (await query("preview_plant_import", [classified])).rows[0].result[0];
  assert.equal(classifiedPreview.supplier, "Clee Hill Plant Ltd");
  assert.equal(classifiedPreview.plant_type, "Roller");
  const typeAliasPreview = (await query("preview_plant_import", [
    { ...row("ALIAS-001", "North"), plant_type: "Tanker_Bowser" },
  ])).rows[0].result[0];
  assert.equal(typeAliasPreview.plant_type, "Tanker / Bowser");
  await assert.rejects(db.query("insert into public.plant_types(name) values ('Tanker_Bowser')"), /unique|duplicate/i);
  const planned = {
    regions: [{ source: "North West", affected_rows: 1, action: "create", target_name: null, new_name: "North West",
      suggested_name: null, suggestion_reason: "No exact or close spelling match was found.", similar_matches: [],
      similar_matches_reviewed: true, applied: true }],
    suppliers: [{ source: "New Supplier", affected_rows: 1, action: "create", target_name: null, new_name: "New Supplier",
      suggested_name: null, suggestion_reason: "No exact or close spelling match was found.", similar_matches: [],
      similar_matches_reviewed: true, applied: true }],
    plant_types: [{ source: "Tractair", affected_rows: 1, action: "create", target_name: null, new_name: "Tractair",
      suggested_name: null, suggestion_reason: "No exact or close spelling match was found.", similar_matches: [],
      similar_matches_reviewed: true, applied: true }],
  };
  const proposedRow = { ...row("NEW-REGION"), serial_number: "SER-REGION-001", divisions: "North West",
    supplier: "New Supplier", plant_type: "Tractair", action: "create" };
  const preCreationPreview = (await query("preview_plant_import", [proposedRow])).rows[0].result[0];
  assert.match(preCreationPreview.errors.join(" "), /Unknown or ambiguous division/);
  assert.equal((await db.query("select count(*)::int as n from public.divisions where name='North West'")).rows[0].n, 0);
  const createdEntities = (await confirmReconciled(randomUUID(), [proposedRow], planned)).rows[0].result;
  assert.equal(createdEntities[0].outcome, "created");
  assert.equal((await db.query("select count(*)::int as n from public.divisions where name='North West'")).rows[0].n, 1);
  assert.equal((await db.query("select count(*)::int as n from public.user_divisions")).rows[0].n, 0);
  const createdHistory = (await db.query("select reconciliation from public.plant_import_history where reference=$1", [createdEntities[0].batch_id])).rows[0];
  assert.equal(createdHistory.reconciliation.regions[0].new_name, "North West");
  assert.equal(createdHistory.reconciliation.regions[0].applied, true);
  const automaticPlan = { regions: [{ source: "NORTH", affected_rows: 1, action: "link", target_name: "North",
    new_name: null, suggested_name: "North", suggestion_reason: "Automatically linked: unique exact match.",
    similar_matches: [], similar_matches_reviewed: false, applied: false }], suppliers: [], plant_types: [] };
  const automaticReference = randomUUID();
  await confirmReconciled(automaticReference, [{ ...row("AUDIT-ONLY", "North"), action: "exclude" }], automaticPlan);
  const automaticHistory = (await db.query("select reconciliation from public.plant_import_history where reference=$1", [automaticReference])).rows[0];
  assert.equal(automaticHistory.reconciliation.regions[0].suggestion_reason, "Automatically linked: unique exact match.");
  assert.deepEqual((await confirmReconciled(createdEntities[0].batch_id, [proposedRow], planned)).rows[0].result, createdEntities);
  assert.equal((await db.query("select count(*)::int as n from public.divisions where name='North West'")).rows[0].n, 1);
  const nearMatch = { regions: [{ source: "Nort", affected_rows: 1, action: "create", target_name: null, new_name: "Nort",
    suggested_name: "North", suggestion_reason: "Possible spelling variation.", similar_matches: ["North"],
    similar_matches_reviewed: false, applied: true }], suppliers: [], plant_types: [] };
  await assert.rejects(confirmReconciled(randomUUID(), [{ ...row("NEAR"), divisions: "Nort", action: "create" }], nearMatch), /Review possible spelling/);
  assert.equal((await db.query("select count(*)::int as n from public.divisions where name='Nort'")).rows[0].n, 0);
  const staleMatch = { ...nearMatch, regions: [{ ...nearMatch.regions[0], similar_matches: [] }] };
  await assert.rejects(confirmReconciled(randomUUID(), [{ ...row("STALE"), divisions: "Nort", action: "create" }], staleMatch), /name conflicts changed/);
  const created = (await query("reconcile_plant_import", [{ ...classified, action: "create" }])).rows[0].result[0];
  assert.equal(created.after.supplier, "Clee Hill Plant Ltd");
  assert.equal(created.after.plant_type, "Roller");
  const classifiedStored = (await db.query("select supplier, plant_type from public.plant_assets where asset_code='FLEX-001'")).rows[0];
  assert.deepEqual(classifiedStored, { supplier: "Clee Hill Plant Ltd", plant_type: "Roller" });
  classifiedPreview = (await query("preview_plant_import", [{ ...classified, supplier: "Unknown" }])).rows[0].result[0];
  assert.match(classifiedPreview.errors.join(" "), /Unknown supplier/);
  const existingClassified = (await query("preview_plant_import", [classified])).rows[0].result[0].existing_asset;
  const classificationDecisions = {
    description: { action: "retain" }, serial_number: { action: "retain" }, machine_reg: { action: "retain" },
    supplier: { action: "accept" }, plant_type: { action: "edit", value: "excavator" },
  };
  await assert.rejects(query("reconcile_plant_import", [{
    ...classified, supplier: "", action: "update", expected: existingClassified, add_divisions: false, fields: classificationDecisions,
  }]), /populated field cannot be replaced/);
  const changedClassified = (await query("reconcile_plant_import", [{
    ...classified, action: "update", expected: existingClassified, add_divisions: false, fields: classificationDecisions,
  }])).rows[0].result[0];
  assert.equal(changedClassified.before.plant_type, "Roller");
  assert.equal(changedClassified.after.plant_type, "Excavator");
  assert.equal(changedClassified.uploaded.supplier, "Clee Hill Plant Ltd");
  const savedHistory = (await db.query("select request_rows, report from public.plant_import_history where reference=$1", [changedClassified.batch_id])).rows[0];
  assert.equal(savedHistory.report[0].before.plant_type, "Roller");
  assert.equal(savedHistory.report[0].after.plant_type, "Excavator");
  assert.equal(savedHistory.report[0].uploaded.supplier, "Clee Hill Plant Ltd");
  await assert.rejects(query("reconcile_plant_import", [{
    ...row("REVIEW"), action: "create", input_errors: [{ field: "asset_code", message: "Check identifier" }],
  }]), /invalid rows/);
  const excludedReview = (await query("reconcile_plant_import", [{
    ...row("REVIEW"), action: "exclude", input_errors: [{ field: "asset_code", message: "Check identifier" }],
  }])).rows[0].result[0];
  assert.match(excludedReview.reasons.join(" "), /Check identifier/);
  await assert.rejects(query("reconcile_plant_import", [{ ...row("PRIVATE"), action: "exclude", gang: "must not be saved" }]), /Unexpected import data/);
  await assert.rejects(query("reconcile_plant_import", [{
    ...classified, action: "exclude", expected: { ...existingClassified, gang: "must not be saved" },
  }]), /Unexpected import data/);
  await assert.rejects(db.query("select public.import_plant_batch($1::jsonb)", [JSON.stringify([row("NO-BYPASS")])]), /permission denied/);
  await assert.rejects(query("import_plant_batch", Array.from({ length: 1000 }, (_, index) => ({ ...row(`EXCESS-${index}`), row_number: index + 2 }))), /between 1 and 500/);
  let result = (await query("preview_plant_import", [row("existing"), { ...row("00001", "Unknown"), row_number: 3 }])).rows[0].result;
  assert.equal(result[0].existing, true);
  assert.match(result[1].errors.join(" "), /Unknown/);
  result = (await query("preview_plant_import", [row("00001"), { ...row("00001"), row_number: 3 }])).rows[0].result;
  assert.ok(result.every((item) => item.duplicate));
  result = (await query("preview_plant_import", [
    { ...row("CONFLICT"), description: "First machine", machine_reg: "AB12" },
    { ...row("conflict"), row_number: 3, description: "Different machine", machine_reg: "CD34" },
  ])).rows[0].result;
  assert.ok(result.every((item) => item.duplicate));
  await assert.rejects(query("reconcile_plant_import", [
    { ...row("CONFLICT"), action: "create", description: "First machine", machine_reg: "AB12" },
    { ...row("conflict"), row_number: 3, action: "create", description: "Different machine", machine_reg: "CD34" },
  ]), /invalid rows/);
  await assert.rejects(query("preview_plant_import", [row("FIRST"), row("SECOND")]), /Duplicate spreadsheet row number/);
  result = (await query("preview_plant_import", [row("SYNTH"), { ...row("synth"), row_number: 3 }])).rows[0].result;
  assert.ok(result.every((item) => item.duplicate));
  result = (await query("preview_plant_import", [row("00001", "north, NORTH, south")])).rows[0].result;
  assert.equal(result[0].division_ids.length, 2);
  assert.match(result[0].warnings.join(" "), /Repeated division/);
  result = (await query("preview_plant_import", [row("", "")])).rows[0].result;
  assert.match(result[0].errors.join(" "), /Asset ID is required/);
  assert.match(result[0].errors.join(" "), /division is required/);
  result = (await query("preview_plant_import", [row("\t", "\t")])).rows[0].result;
  assert.match(result[0].errors.join(" "), /Asset ID is required/);
  assert.match(result[0].errors.join(" "), /division is required/);
  assert.equal((await query("import_plant_batch", [row("00001")])).rows[0].result, 1);
  await assert.rejects(db.query(`insert into public.plant_assets(asset_code,division_id) values (' 00001 ', $1)`, [north]), /unique constraint/);
  await assert.rejects(query("import_plant_batch", [row("00001")]), /preview it again/);
  assert.equal((await db.query("select count(*)::int as n from public.plant_asset_divisions m join public.plant_assets p on p.id=m.asset_id where p.asset_code='00001'")).rows[0].n, 2);
  const available = await db.query("select asset_code, serial_number, machine_reg from public.plant_assets where is_active and asset_code = '00001'");
  assert.deepEqual(available.rows, [{ asset_code: "00001", serial_number: "00005", machine_reg: null }]);
  const current = (await query("preview_plant_import", [row("00001")])).rows[0].result[0].existing_asset;
  const choices = {
    description: { action: "edit", value: "Updated roller" },
    serial_number: { action: "retain" },
    machine_reg: { action: "accept" },
  };
  const reconciliation = { ...row("00001"), machine_reg: "AB12", action: "update", expected: current, fields: choices, add_divisions: true };
  const reconciled = (await query("reconcile_plant_import", [reconciliation])).rows[0].result;
  assert.equal(reconciled[0].outcome, "reconciled");
  assert.equal(reconciled[0].after.description, "Updated roller");
  assert.equal(reconciled[0].after.serial_number, "00005");
  assert.equal(reconciled[0].after.machine_reg, "AB12");
  await assert.rejects(query("reconcile_plant_import", [reconciliation]), /changed or is unavailable/);
  assert.ok((await db.query("select count(*)::int as n from public.plant_change_audit")).rows[0].n >= 4);
  await assert.rejects(db.query("delete from public.plant_change_audit"), /permission denied/);
  const inactive = (await query("preview_plant_import", [row("EXISTING")])).rows[0].result[0].existing_asset;
  assert.deepEqual(inactive, { is_active: false });
  const beforeNew = (await query("reconcile_plant_import", [{ ...row("RECON", "North"), action: "create" }])).rows[0].result[0];
  const suggestion = (await query("preview_plant_import", [row("RECOX", "North")])).rows[0].result[0];
  assert.ok(suggestion.potential_matches.some((candidate) => candidate.asset_code === "RECON"));
  const hiddenSuggestion = (await query("preview_plant_import", [{ ...row("EXISTINX"), serial_number: "" }])).rows[0].result[0];
  assert.ok(!hiddenSuggestion.potential_matches.some((candidate) => candidate.asset_code === "EXISTING"));
  await db.exec("reset role");
  await db.exec("create table public.test_defects (plant_asset_id uuid references public.plant_assets(id))");
  await db.query("insert into public.test_defects values ($1)", [beforeNew.asset_id]);
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
  const additional = { ...row("recon", "South"), description: "New description", serial_number: "000099", machine_reg: "IGNORE" };
  const snapshot = (await query("preview_plant_import", [additional])).rows[0].result[0].existing_asset;
  const update = {
    ...additional, original_asset_code: "RECOX", action: "update", expected: snapshot, add_divisions: true,
    fields: { description: { action: "accept" }, serial_number: { action: "edit", value: "000098" }, machine_reg: { action: "disregard" } },
  };
  const outcome = (await query("reconcile_plant_import", [update])).rows[0].result[0];
  assert.equal(outcome.after.description, "New description");
  assert.equal(outcome.after.serial_number, "000098");
  assert.equal(outcome.after.machine_reg, null);
  assert.equal(outcome.after.added_division_ids.length, 1);
  assert.deepEqual(outcome.after.added_division_names, ["South"]);
  const auditContext = await db.query("select actor_id, context from public.plant_change_audit where asset_id=$1 and operation='UPDATE' order by occurred_at desc limit 1", [beforeNew.asset_id]);
  assert.equal(auditContext.rows[0].actor_id, admin);
  assert.equal(auditContext.rows[0].context.batch_id, outcome.batch_id);
  assert.equal(auditContext.rows[0].context.decisions.description.action, "accept");
  assert.equal(auditContext.rows[0].context.uploaded_asset_code, "RECOX");
  const afterSnapshot = (await query("preview_plant_import", [additional])).rows[0].result[0].existing_asset;
  const auditCount = (await db.query("select count(*)::int as n from public.plant_change_audit")).rows[0].n;
  const unchanged = (await query("reconcile_plant_import", [{
    ...update, expected: afterSnapshot, add_divisions: false,
    fields: { description: { action: "retain" }, serial_number: { action: "disregard" }, machine_reg: { action: "retain" } },
  }])).rows[0].result[0];
  assert.equal(unchanged.outcome, "unchanged");
  assert.equal((await db.query("select count(*)::int as n from public.plant_change_audit")).rows[0].n, auditCount);
  assert.equal((await db.query("select count(*)::int as n from public.plant_import_history where reference=$1", [unchanged.batch_id])).rows[0].n, 1);
  const disregarded = (await query("reconcile_plant_import", [{
    ...update, expected: afterSnapshot, add_divisions: false,
    fields: { description: { action: "disregard" }, serial_number: { action: "disregard" }, machine_reg: { action: "disregard" } },
  }])).rows[0].result[0];
  assert.equal(disregarded.outcome, "unchanged");
  assert.equal(summarizeReconciliation([disregarded]).disregarded, 3);
  assert.equal((await db.query("select count(*)::int as n from public.plant_import_history where reference=$1", [disregarded.batch_id])).rows[0].n, 1);
  const reference = randomUUID();
  const excludedRows = [
    { ...row("RECON", "North, South"), description: "New description", serial_number: "000098", expected: afterSnapshot, action: "exclude" },
    { ...row("INVALID", "Unknown"), row_number: 3, action: "exclude" },
  ];
  const confirm = (ref, rows) => db.query("select public.confirm_plant_import($1::uuid, $2::jsonb) as result", [ref, JSON.stringify(rows)]);
  const first = (await confirm(reference, excludedRows)).rows[0].result;
  assert.equal(first[0].outcome, "exact_duplicate");
  assert.equal(first[1].outcome, "excluded");
  assert.match(first[1].reasons.join(" "), /Unknown/);
  assert.deepEqual((await confirm(reference, excludedRows)).rows[0].result, first);
  await assert.rejects(confirm(reference, [{ ...excludedRows[0], description: "Different" }]), /already used/);
  await assert.rejects(confirm(randomUUID(), [{ ...excludedRows[0], expected: snapshot }]), /changed or is unavailable/);
  assert.equal((await db.query("select count(*)::int as n from public.plant_import_history where reference=$1", [reference])).rows[0].n, 1);
  await assert.rejects(db.query("delete from public.plant_import_history"), /permission denied/);
  await assert.rejects(db.query("update public.plant_import_history set report='[]'"), /permission denied/);
  await assert.rejects(db.query("insert into public.plant_import_history(reference,actor_id,request_rows,report) values ($1,$2,'[]','[]')", [randomUUID(), admin]), /permission denied/);
  assert.equal((await db.query("select count(*)::int as n from public.plant_asset_divisions where asset_id=$1", [beforeNew.asset_id])).rows[0].n, 2);
  await assert.rejects(db.query("update public.plant_assets set asset_code=' ReCoN ' where asset_code='00001'"), /unique constraint/);
  await assert.rejects(query("reconcile_plant_import", [
    { ...row("ATOMIC"), action: "create" }, { ...update, row_number: 3 },
  ]), /changed or is unavailable/);
  assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code='ATOMIC'")).rows[0].n, 0);
  await db.exec("reset role");
  assert.equal((await db.query("select count(*)::int as n from public.test_defects where plant_asset_id=$1", [beforeNew.asset_id])).rows[0].n, 1);
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}';`);
  assert.equal((await db.query("select count(*)::int as n from public.plant_change_audit")).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from public.plant_import_history")).rows[0].n, 0);
  await assert.rejects(confirm(randomUUID(), excludedRows), /Not authorised/);
  await assert.rejects(db.query("insert into public.plant_change_audit(asset_id, source_table, operation) values ($1,'fake','INSERT')", [beforeNew.asset_id]), /permission denied/);
  await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
  result = (await query("preview_plant_import", [row("00002")])).rows[0].result;
  assert.match(result[0].warnings.join(" "), /duplicate serial/i);
  result = (await query("preview_plant_import", [
    { ...row("REG1"), machine_reg: "AB 12 CDE" }, { ...row("REG2"), row_number: 3, machine_reg: "ab12cde" },
  ])).rows[0].result;
  assert.ok(result.every((item) => item.warnings.some((warning) => /duplicate registration/i.test(warning))));
  const simultaneous = await Promise.allSettled([
    query("import_plant_batch", [row("00003")]),
    query("import_plant_batch", [row("00003")]),
  ]);
  assert.equal(simultaneous.filter((entry) => entry.status === "fulfilled").length, 1);
  await db.exec("reset role");
  await db.exec(`
    create function public.test_fail_mapping() returns trigger language plpgsql as $$
    begin
      if exists(select 1 from public.plant_assets where id=new.asset_id and asset_code='SYNTH-FAIL') then
        raise exception 'Synthetic mapping failure';
      end if;
      return new;
    end $$;
    create trigger test_fail_mapping before insert on public.plant_asset_divisions
      for each row execute function public.test_fail_mapping();
  `);
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
  await assert.rejects(query("import_plant_batch", [row("SYNTH-ROLLBACK"), { ...row("SYNTH-FAIL"), row_number: 3 }]), /Synthetic mapping failure/);
  assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code='SYNTH-ROLLBACK'")).rows[0].n, 0);
  await db.exec("reset role");
  assert.equal((await db.query("select count(*)::int as n from public.plant_change_audit where after_data->>'asset_code' in ('SYNTH-ROLLBACK', 'SYNTH-FAIL')")).rows[0].n, 0);
  const deleted = (await db.query("delete from public.plant_assets where asset_code='00003' returning id")).rows[0].id;
  assert.ok((await db.query("select count(*)::int as n from public.plant_change_audit where asset_id=$1 and operation='DELETE'", [deleted])).rows[0].n > 0);
  await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261217_plant_register_fields_rollback.sql", import.meta.url), "utf8"));
  assert.deepEqual((await db.query("select supplier, plant_type from public.plant_assets where asset_code='FLEX-001'")).rows[0],
    { supplier: "Clee Hill Plant Ltd", plant_type: "Excavator" });
  assert.equal((await db.query("select has_function_privilege('anon', 'public.confirm_plant_import(uuid,jsonb)', 'execute') as allowed")).rows[0].allowed, false);
  await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261216_plant_reconciliation_rollback.sql", import.meta.url), "utf8"));
  assert.ok((await db.query("select count(*)::int as n from public.plant_change_audit")).rows[0].n > 0);
  assert.equal((await db.query("select count(*)::int as n from public.plant_import_history where reference=$1", [reference])).rows[0].n, 1);
  await assert.rejects(db.query(`insert into public.plant_assets(asset_code,division_id) values (' recoN ', $1)`, [north]), /unique constraint/);
  await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261216_plant_import_rollback.sql", import.meta.url), "utf8"));
  await db.close();
});
