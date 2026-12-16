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
import { makePlantTemplate, readPlantWorkbook, makeErrorReport, makeReconciliationReport, makeReconciliationWorkbook, summarizeReconciliation } from "../src/plantImportWorkbook.js";

const divisions = [{ name: "Midlands" }, { name: "North" }, { name: "South" }];
const asFile = (bytes, name = "plant.xlsx") => new File([bytes], name);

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
  for (let column = 1; column <= 5; column++) {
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

test("rejects formulas, numeric identifiers, bad headers and wrong file types", async () => {
  for (const [value, expected] of [[{ formula: "1+1", result: 2 }, /formulas/], [724, /must be text/]]) {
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
  await assert.rejects(readPlantWorkbook(asFile(oversizedReference)), /archive is invalid|out-of-range/);
  const encodedReference = zipSync({ "xl/worksheets/sheet1.xml": strToU8('<worksheet><row label=">" r="&#57;&#57;&#57;&#57;"/></worksheet>') });
  await assert.rejects(readPlantWorkbook(asFile(encodedReference)), /archive is invalid|invalid worksheet reference/);
  const traversal = zipSync({ "xl/worksheets/../worksheets/sheet1.xml": strToU8("test") });
  await assert.rejects(readPlantWorkbook(asFile(traversal)), /invalid archive paths/);
  const bomb = zipSync({ "xl/worksheets/sheet1.xml": new Uint8Array(17 * 1024 * 1024) });
  await assert.rejects(readPlantWorkbook(asFile(bomb)), /allowed size/);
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
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await makeReconciliationWorkbook({ reference: "ref", occurred_at: "2026-01-01", actor_id: "actor", report }));
  const sheet = book.getWorksheet("Reconciliation report");
  assert.equal(sheet.getCell("B6").value, "=1+1");
  assert.equal(sheet.getCell("B6").formula, undefined);
  assert.match(sheet.getCell("L7").value, /Unknown division/);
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
    create table public.divisions (id uuid primary key, name text unique not null);
    create table public.plant_assets (id uuid primary key default gen_random_uuid(), asset_code text unique not null,
      display_name text, serial_number text, machine_reg text, division_id uuid not null references public.divisions,
      is_active boolean not null default true);
    create table public.plant_asset_divisions (asset_id uuid references public.plant_assets on delete cascade,
      division_id uuid references public.divisions, primary key(asset_id, division_id));
    create table public.test_maintenance (enabled boolean, is_super_user boolean);
    insert into public.test_maintenance values (false, false);
    create function public.get_maintenance_status() returns table(enabled boolean, is_super_user boolean)
      language sql security definer as $$ select enabled, is_super_user from public.test_maintenance $$;
    grant select on public.user_roles, public.divisions, public.plant_assets, public.plant_asset_divisions to authenticated;
    grant update on public.divisions to authenticated;
    grant insert, update on public.plant_assets to authenticated;
    grant insert, delete on public.plant_asset_divisions to authenticated;
    alter table public.plant_assets enable row level security;
    alter table public.plant_asset_divisions enable row level security;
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
  await db.exec("set role service_role");
  await assert.rejects(query("preview_plant_import", [row("00001")]), /permission denied/);
  await assert.rejects(query("import_plant_batch", [row("00001")]), /permission denied/);
  await assert.rejects(query("reconcile_plant_import", [row("00001")]), /permission denied/);
  await db.exec("reset role");
  await db.exec("set role anon");
  await assert.rejects(db.query("select * from public.plant_import_history"), /permission denied/);
  await assert.rejects(query("reconcile_plant_import", [row("00001")]), /permission denied/);
  await db.exec("reset role");
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}';`);
  await assert.rejects(query("preview_plant_import", [row("00001")]), /Not authorised/);
  await assert.rejects(query("import_plant_batch", [row("00001")]), /Not authorised/);
  await assert.rejects(query("reconcile_plant_import", [row("00001")]), /Not authorised/);
  await db.exec("reset role; update public.test_maintenance set enabled = true;");
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
  await assert.rejects(query("import_plant_batch", [row("00001")]), /unavailable during maintenance/);
  await assert.rejects(query("reconcile_plant_import", [{ ...row("00001"), action: "create" }]), /unavailable during maintenance/);
  await db.exec("reset role; update public.test_maintenance set enabled = false;");
  await db.exec(`set request.jwt.claim.sub = '${admin}';`);
  await db.exec("set role authenticated");
  await assert.rejects(db.query("select public.import_plant_batch($1::jsonb)", [JSON.stringify([row("NO-BYPASS")])]), /permission denied/);
  await assert.rejects(query("import_plant_batch", Array.from({ length: 1000 }, (_, index) => ({ ...row(`EXCESS-${index}`), row_number: index + 2 }))), /between 1 and 500/);
  let result = (await query("preview_plant_import", [row("existing"), { ...row("00001", "Unknown"), row_number: 3 }])).rows[0].result;
  assert.equal(result[0].existing, true);
  assert.match(result[1].errors.join(" "), /Unknown/);
  result = (await query("preview_plant_import", [row("00001"), { ...row("00001"), row_number: 3 }])).rows[0].result;
  assert.ok(result.every((item) => item.duplicate));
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
  assert.equal((await db.query("select count(*)::int as n from public.plant_asset_divisions")).rows[0].n, 2);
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
  await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261216_plant_reconciliation_rollback.sql", import.meta.url), "utf8"));
  assert.ok((await db.query("select count(*)::int as n from public.plant_change_audit")).rows[0].n > 0);
  assert.equal((await db.query("select count(*)::int as n from public.plant_import_history where reference=$1", [reference])).rows[0].n, 1);
  await assert.rejects(db.query(`insert into public.plant_assets(asset_code,division_id) values (' recoN ', $1)`, [north]), /unique constraint/);
  await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261216_plant_import_rollback.sql", import.meta.url), "utf8"));
  await db.close();
});
