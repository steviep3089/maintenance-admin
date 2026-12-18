import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

const admin = "00000000-0000-4000-8000-000000000001";
const user = "00000000-0000-4000-8000-000000000002";
const north = "00000000-0000-4000-8000-000000000011";

async function setup() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create role plant_deployer createrole;
    grant authenticated to plant_deployer with admin option;
    alter schema public owner to plant_deployer;
    create schema auth authorization plant_deployer;
    set role plant_deployer;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
    create table public.user_roles (user_id uuid, role text);
    create table public.divisions (id uuid primary key default gen_random_uuid(), name text unique not null);
    create table public.user_divisions (user_id uuid, division_id uuid);
    create table public.plant_assets (
      id uuid primary key default gen_random_uuid(),
      asset_code text unique not null,
      display_name text,
      serial_number text,
      machine_reg text,
      division_id uuid not null references public.divisions,
      is_active boolean not null default true
    );
    create table public.plant_asset_divisions (
      asset_id uuid references public.plant_assets on delete cascade,
      division_id uuid references public.divisions,
      primary key(asset_id, division_id)
    );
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
    insert into public.divisions values ('${north}', 'North');
    insert into public.plant_assets (asset_code, division_id, is_active, serial_number)
      values ('AUTO-000001', '${north}', true, 'LEGACY-SERIAL');
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  `);
  for (const name of [
    "20261216_plant_import.sql",
    "20261216_plant_reconciliation.sql",
    "20261217_plant_register_fields.sql",
    "20261218_plant_machine_identifier.sql",
  ]) {
    await db.exec(await readFile(new URL(`../supabase/sql/plant-import/${name}`, import.meta.url), "utf8"));
  }
  await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
  return db;
}

const row = (asset_code, overrides = {}) => ({
  row_number: 2,
  asset_code,
  description: "Machine",
  serial_number: "",
  machine_reg: "",
  machine_identifier: "",
  divisions: "North",
  ...overrides,
});

async function preview(db, rows) {
  return (await db.query("select public.preview_plant_import($1::jsonb) as result", [JSON.stringify(rows)])).rows[0].result;
}

async function confirm(db, reference, rows) {
  return (await db.query("select public.confirm_plant_import($1::uuid, $2::jsonb) as result", [
    reference,
    JSON.stringify(rows),
  ])).rows[0].result;
}

async function confirmReconciled(db, reference, rows, reconciliation = { regions: [], suppliers: [], plant_types: [] }) {
  return (await db.query("select public.confirm_plant_import_reconciled($1::uuid, $2::jsonb, $3::jsonb) as result", [
    reference,
    JSON.stringify(rows),
    JSON.stringify(reconciliation),
  ])).rows[0].result;
}

test("migration exposes optional combined identifier and backward-compatible preview", async () => {
  const db = await setup();
  try {
    const schema = (await db.query(`
      select is_nullable from information_schema.columns
      where table_schema='public' and table_name='plant_assets' and column_name='machine_identifier'
    `)).rows[0];
    assert.deepEqual(schema, { is_nullable: "YES" });
    const oldClientPreview = (await preview(db, [row("AUTO-000001", { machine_identifier: undefined })]))[0];
    assert.equal(oldClientPreview.existing_asset.machine_identifier, null);
    assert.equal(oldClientPreview.existing_asset.serial_number, "LEGACY-SERIAL");
    const legacyClientRow = row("LEGACY-CLIENT");
    delete legacyClientRow.machine_identifier;
    legacyClientRow.action = "create";
    const legacyClientReport = await confirm(db, randomUUID(), [legacyClientRow]);
    assert.equal(legacyClientReport[0].uploaded.machine_identifier, null);
    assert.equal(legacyClientReport[0].asset_id_generated, false);
    assert.equal((await db.query("select machine_identifier from public.plant_assets where asset_code='LEGACY-CLIENT'")).rows[0].machine_identifier, null);
    await db.exec("reset role");
    await db.query("insert into public.plant_assets(asset_code, division_id) values ('AUTO-000003', $1)", [north]);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const generatedPreview = (await preview(db, [row("AUTO-000002", { asset_id_generated: true })]))[0];
    assert.deepEqual(generatedPreview.potential_matches, []);
    const sameUpload = await preview(db, [
      row("UPLOAD-1", { row_number: 4, serial_number: "MATCH-1" }),
      row("UPLOAD-2", { row_number: 5, machine_identifier: "match-1" }),
    ]);
    assert.match(sameUpload[0].warnings.join(" "), /Potential duplicate serial number/);
    assert.match(sameUpload[1].warnings.join(" "), /Potential duplicate machine identifier/);
    const ids = await db.query("select public.allocate_plant_asset_ids(2) as ids");
    assert.deepEqual(ids.rows[0].ids, ["AUTO-000002", "AUTO-000004"]);
    assert.equal((await db.query("select count(*)::int as n from public.plant_assets")).rows[0].n, 3);
    const next = await db.query("select public.allocate_plant_asset_ids(1) as ids");
    assert.deepEqual(next.rows[0].ids, ["AUTO-000005"]);
    const parallel = await Promise.all([
      db.query("select public.allocate_plant_asset_ids(1) as ids"),
      db.query("select public.allocate_plant_asset_ids(1) as ids"),
    ]);
    assert.notEqual(parallel[0].rows[0].ids[0], parallel[1].rows[0].ids[0]);
  } finally {
    await db.close();
  }
});

test("preview preserves combined identifier review errors and supports all eight fields", async () => {
  const db = await setup();
  try {
    const overprecision = "Combined identifier exceeds Excel's safe numeric precision";
    const result = await preview(db, [
      row("PRECISION-1", {
        row_number: 4,
        machine_identifier: "9007199254740993",
        input_errors: [{ field: "machine_identifier", message: overprecision }],
      }),
    ]);
    assert.deepEqual(result[0].errors, [overprecision]);
    const fields = ["asset_code", "description", "serial_number", "machine_reg", "divisions", "supplier", "plant_type", "machine_identifier"];
    const errors = fields.map((field) => ({ field, message: `Review ${field}` }));
    const eightFieldResult = await preview(db, [row("EIGHT-FIELDS", { input_errors: errors })]);
    assert.equal(eightFieldResult[0].errors.length, 8);
    for (const error of errors) assert.ok(eightFieldResult[0].errors.includes(error.message));
  } finally {
    await db.close();
  }
});

test("combined identifiers cross-match candidates, persist separately, and appear in exact audits", async () => {
  const db = await setup();
  const reference = randomUUID();
  try {
    await db.query(`
      insert into public.plant_assets(asset_code, display_name, serial_number, machine_reg, machine_identifier, division_id)
      values ('CROSS-1', 'Cross match', 'SER-OLD', 'REG-OLD', 'COMBINED-1', $1)
    `, [north]);
    const candidates = await preview(db, [row("NEW-ID", { serial_number: "combined-1" })]);
    assert.deepEqual(candidates[0].potential_matches.map((item) => item.asset_code), ["CROSS-1"]);
    const registrationMatch = await preview(db, [row("NEW-ID-2", { machine_identifier: "reg-old" })]);
    assert.deepEqual(registrationMatch[0].potential_matches.map((item) => item.asset_code), ["CROSS-1"]);
    const createdInput = row("MACH-1", {
      machine_identifier: "combined-2",
      serial_number: "serial-2",
      machine_reg: "reg-2",
      asset_id_generated: true,
      asset_code: "AUTO-000005",
      action: "create",
    });
    const created = await confirm(db, reference, [createdInput]);
    assert.equal(created[0].asset_id_generated, true);
    assert.equal(created[0].uploaded.machine_identifier, "combined-2");
    assert.equal(created[0].after.machine_identifier, "combined-2");
    const stored = (await db.query(
      "select machine_identifier, serial_number, machine_reg from public.plant_assets where asset_code='AUTO-000005'",
    )).rows[0];
    assert.deepEqual(stored, {
      machine_identifier: "combined-2",
      serial_number: "serial-2",
      machine_reg: "reg-2",
    });
    const request = (await db.query("select request_rows, report from public.plant_import_history where reference=$1", [reference])).rows[0];
    assert.deepEqual(request.request_rows, [createdInput]);
    assert.equal(request.report[0].asset_id_generated, true);
    const audits = (await db.query(`
      select context, before_data, after_data from public.plant_change_audit
      where after_data->>'asset_code' = 'AUTO-000005'
      order by id
    `)).rows;
    assert.ok(audits.length >= 1);
    assert.equal(audits[0].context.asset_id_generated, true);
    assert.equal(audits[0].after_data.machine_identifier, "combined-2");
    assert.deepEqual(await confirm(db, reference, [createdInput]), created);
    await assert.rejects(confirm(db, reference, [{ ...createdInput, asset_id_generated: false }]), /already used/i);
  } finally {
    await db.close();
  }
});

test("existing-asset previews flag cross-identifier matches without self-matches", async () => {
  const db = await setup();
  try {
    await db.query(`
      insert into public.plant_assets(asset_code, display_name, serial_number, machine_reg, machine_identifier, division_id)
      values
        ('MATCHED-ASSET', 'Matched', 'OWN-SERIAL', 'OWN-REG', 'OWN-COMBINED', $1),
        ('OTHER-ASSET', 'Other', 'OTHER-SERIAL', 'OTHER-REG', 'OTHER-COMBINED', $1)
    `, [north]);
    const ownMatch = (await preview(db, [row("MATCHED-ASSET", {
      serial_number: "",
      machine_reg: "",
      machine_identifier: "OWN-COMBINED",
    })]))[0];
    assert.equal(ownMatch.warnings.includes("Potential duplicate machine identifier"), false);
    const ownSerial = (await preview(db, [row("MATCHED-ASSET", {
      serial_number: "OWN-SERIAL",
      machine_reg: "",
      machine_identifier: "",
    })]))[0];
    assert.equal(ownSerial.warnings.includes("Potential duplicate serial number"), false);
    const ownRegistration = (await preview(db, [row("MATCHED-ASSET", {
      serial_number: "",
      machine_reg: "OWN-REG",
      machine_identifier: "",
    })]))[0];
    assert.equal(ownRegistration.warnings.includes("Potential duplicate registration"), false);
    const crossSerial = (await preview(db, [row("MATCHED-ASSET", {
      serial_number: "OTHER-REG",
      machine_reg: "",
      machine_identifier: "",
    })]))[0];
    assert.ok(crossSerial.warnings.includes("Potential duplicate serial number"));
    const crossRegistration = (await preview(db, [row("MATCHED-ASSET", {
      serial_number: "",
      machine_reg: "OTHER-SERIAL",
      machine_identifier: "",
    })]))[0];
    assert.ok(crossRegistration.warnings.includes("Potential duplicate registration"));
    const crossMatch = (await preview(db, [row("MATCHED-ASSET", {
      serial_number: "",
      machine_reg: "",
      machine_identifier: "OTHER-REG",
    })]))[0];
    assert.ok(crossMatch.warnings.includes("Potential duplicate machine identifier"));
    const sameUpload = await preview(db, [
      row("MATCHED-ASSET", {
        row_number: 4,
        serial_number: "",
        machine_reg: "",
        machine_identifier: "OWN-COMBINED",
      }),
      row("NEW-ASSET", {
        row_number: 5,
        machine_identifier: "OWN-COMBINED",
      }),
    ]);
    assert.ok(sameUpload[0].warnings.includes("Potential duplicate machine identifier"));
  } finally {
    await db.close();
  }
});

test("updates preserve serial and registration, include optimistic combined state, and retry exactly", async () => {
  const db = await setup();
  try {
    await db.query(`
      insert into public.plant_assets(asset_code, display_name, serial_number, machine_reg, machine_identifier, division_id)
      values ('UPDATE-1', 'Before', 'SER-1', 'REG-1', 'MACHINE-1', $1)
    `, [north]);
    const current = (await preview(db, [row("UPDATE-1")]))[0].existing_asset;
    const updateInput = row("UPDATE-1", {
      description: "After",
      machine_identifier: "MACHINE-2",
      action: "update",
      expected: current,
      add_divisions: false,
      fields: {
        description: { action: "accept" },
        serial_number: { action: "retain" },
        machine_reg: { action: "retain" },
        machine_identifier: { action: "edit", value: "MACHINE-2" },
        supplier: { action: "retain" },
        plant_type: { action: "retain" },
      },
    });
    const reference = randomUUID();
    const report = await confirm(db, reference, [updateInput]);
    assert.equal(report[0].before.machine_identifier, "MACHINE-1");
    assert.equal(report[0].after.machine_identifier, "MACHINE-2");
    assert.deepEqual((await db.query(
      "select machine_identifier, serial_number, machine_reg from public.plant_assets where asset_code='UPDATE-1'",
    )).rows[0], { machine_identifier: "MACHINE-2", serial_number: "SER-1", machine_reg: "REG-1" });
    const updateAudit = (await db.query(`
      select context, before_data, after_data from public.plant_change_audit
      where after_data->>'asset_code'='UPDATE-1' and after_data->>'machine_identifier'='MACHINE-2'
      order by id desc limit 1
    `)).rows[0];
    assert.equal(updateAudit.context.asset_id_generated, false);
    assert.equal(updateAudit.context.machine_identifier, "MACHINE-2");
    assert.equal(updateAudit.before_data.machine_identifier, "MACHINE-1");
    assert.equal(updateAudit.after_data.machine_identifier, "MACHINE-2");
    assert.deepEqual(await confirm(db, reference, [updateInput]), report);
    const combinedOnlyExpected = (await preview(db, [row("UPDATE-1")]))[0].existing_asset;
    const combinedOnly = await confirm(db, randomUUID(), [row("UPDATE-1", {
      description: "After",
      machine_identifier: "MACHINE-3",
      action: "update",
      expected: combinedOnlyExpected,
      add_divisions: false,
      fields: {
        description: { action: "retain" },
        serial_number: { action: "retain" },
        machine_reg: { action: "retain" },
        machine_identifier: { action: "edit", value: "MACHINE-3" },
        supplier: { action: "retain" },
        plant_type: { action: "retain" },
      },
    })]);
    assert.equal(combinedOnly[0].outcome, "reconciled");
    assert.equal(combinedOnly[0].before.machine_identifier, "MACHINE-2");
    assert.equal(combinedOnly[0].after.machine_identifier, "MACHINE-3");
    assert.deepEqual((await db.query(
      "select serial_number, machine_reg from public.plant_assets where asset_code='UPDATE-1'",
    )).rows[0], { serial_number: "SER-1", machine_reg: "REG-1" });
    const unchangedSnapshot = (await preview(db, [row("UPDATE-1")]))[0].existing_asset;
    const legacyExpected = { ...unchangedSnapshot };
    delete legacyExpected.machine_identifier;
    const oldClientUpdate = row("UPDATE-1", {
      action: "update",
      expected: legacyExpected,
      add_divisions: false,
      fields: {
        description: { action: "retain" },
        serial_number: { action: "retain" },
        machine_reg: { action: "retain" },
        supplier: { action: "retain" },
        plant_type: { action: "retain" },
      },
    });
    delete oldClientUpdate.machine_identifier;
    const legacyReport = await confirm(db, randomUUID(), [oldClientUpdate]);
    assert.equal(legacyReport[0].after.machine_identifier, "MACHINE-3");
    const staleSnapshot = (await preview(db, [row("UPDATE-1")]))[0].existing_asset;
    await db.exec("reset role");
    await db.query("update public.plant_assets set machine_identifier='MACHINE-STALE' where asset_code='UPDATE-1'");
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    await assert.rejects(confirm(db, randomUUID(), [row("UPDATE-1", {
      action: "update",
      expected: staleSnapshot,
      add_divisions: false,
      fields: {
        description: { action: "retain" },
        serial_number: { action: "retain" },
        machine_reg: { action: "retain" },
        supplier: { action: "retain" },
        plant_type: { action: "retain" },
      },
    })]), /changed or is unavailable/i);
  } finally {
    await db.close();
  }
});

test("N/A identifiers are rejected while legacy values remain unchanged", async () => {
  const db = await setup();
  try {
    await db.exec("reset role; alter table public.plant_assets disable trigger plant_assets_reject_na_identifiers");
    await db.query(`
      insert into public.plant_assets(asset_code, display_name, serial_number, machine_reg, machine_identifier, division_id)
      values ('LEGACY-NA', 'Legacy', 'N/A', 'N/A', 'N/A', $1)
    `, [north]);
    await db.exec(`alter table public.plant_assets enable trigger plant_assets_reject_na_identifiers;
      set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const triggerGrant = (await db.query(`
      select has_function_privilege('authenticated',
        'public.plant_assets_reject_na_identifiers()', 'execute') as authenticated,
        has_function_privilege('anon',
        'public.plant_assets_reject_na_identifiers()', 'execute') as anon,
        has_function_privilege('service_role',
        'public.plant_assets_reject_na_identifiers()', 'execute') as service
    `)).rows[0];
    assert.deepEqual(triggerGrant, { authenticated: false, anon: false, service: false });
    const identifierFields = ["asset_code", "machine_identifier", "serial_number", "machine_reg"];
    for (const field of identifierFields) {
      if (field === "asset_code") {
        await assert.rejects(
          db.query("insert into public.plant_assets(asset_code, division_id) values ($1, $2)", [" n / a ", north]),
          /N\/A is not a valid/i,
        );
        await db.query("insert into public.plant_assets(asset_code, division_id) values ('MANUAL-GUARD', $1)", [north]);
      } else {
        await assert.rejects(
          db.query(`insert into public.plant_assets(asset_code, division_id, ${field}) values ($1, $2, $3)`,
            [`MANUAL-${field}`, north, "n / A"]),
          /N\/A is not a valid/i,
        );
      }
      await assert.rejects(
        db.query(`update public.plant_assets set ${field}=$1 where asset_code='MANUAL-GUARD'`, [" N / a "]),
        /N\/A is not a valid/i,
      );
    }
    await db.query("update public.plant_assets set display_name='Unrelated legacy edit' where asset_code='LEGACY-NA'");
    await db.query("update public.plant_assets set machine_identifier=machine_identifier where asset_code='LEGACY-NA'");
    await assert.rejects(
      db.query("update public.plant_assets set serial_number=' n / a ' where asset_code='LEGACY-NA'"),
      /N\/A is not a valid/i,
    );
    const legacy = (await preview(db, [row("LEGACY-NA", { serial_number: "", machine_reg: "", machine_identifier: "" })]))[0];
    assert.deepEqual(legacy.errors, []);
    assert.equal(legacy.existing_asset.serial_number, "N/A");
    assert.equal(legacy.existing_asset.machine_reg, "N/A");
    assert.equal(legacy.existing_asset.machine_identifier, "N/A");
    for (const field of ["asset_code", "serial_number", "machine_reg", "machine_identifier"]) {
      const bad = (await preview(db, [row("NEW-NA", { [field]: " n/a " })]))[0];
      assert.match(bad.errors.join(" "), /N\/A is not a valid/i);
      await assert.rejects(confirm(db, randomUUID(), [row("NEW-NA", {
        [field]: "N/A",
        action: "create",
      })]), /N\/A is not a valid|changed or contains invalid/i);
    }
    const current = (await preview(db, [row("LEGACY-NA", { serial_number: "", machine_reg: "", machine_identifier: "" })]))[0].existing_asset;
    await assert.rejects(confirm(db, randomUUID(), [row("LEGACY-NA", {
      action: "update",
      expected: current,
      add_divisions: false,
      fields: {
        description: { action: "retain" },
        serial_number: { action: "edit", value: "N/A" },
        machine_reg: { action: "retain" },
        machine_identifier: { action: "retain" },
      },
    })]), /N\/A is not a valid/i);
    const preserved = (await db.query(
      "select serial_number, machine_reg, machine_identifier from public.plant_assets where asset_code='LEGACY-NA'",
    )).rows[0];
    assert.deepEqual(preserved, { serial_number: "N/A", machine_reg: "N/A", machine_identifier: "N/A" });
  } finally {
    await db.close();
  }
});

test("both confirmation RPCs preserve explicit exclusion provenance", async () => {
  const db = await setup();
  try {
    await db.query(`
      insert into public.plant_assets(asset_code, display_name, division_id)
      values ('EXCLUDE-DIRECT', 'Same', $1), ('EXCLUDE-RECONCILED', 'Same', $1)
    `, [north]);
    for (const [assetCode, submit] of [
      ["EXCLUDE-DIRECT", (rows) => confirm(db, randomUUID(), rows)],
      ["EXCLUDE-RECONCILED", (rows) => confirmReconciled(db, randomUUID(), rows)],
    ]) {
      const current = (await preview(db, [row(assetCode, { description: "Same" })]))[0].existing_asset;
      const request = row(assetCode, {
        description: "Same",
        action: "exclude",
        expected: current,
        exclusion_reason: "Excluded by administrator",
      });
      const result = await submit([request]);
      assert.equal(result[0].outcome, "excluded");
      assert.notEqual(result[0].outcome, "exact_duplicate");
      assert.equal(result[0].exclusion_reason, "Excluded by administrator");
      assert.deepEqual(result[0].reasons, ["Excluded by administrator"]);
      const stored = (await db.query("select request_rows, report from public.plant_import_history where reference=$1",
        [result[0].batch_id])).rows[0];
      assert.deepEqual(stored.request_rows[0].exclusion_reason, "Excluded by administrator");
      assert.equal(stored.report[0].outcome, "excluded");
      for (const [id, invalid] of [
        ["MISSING", { asset_code: "" }],
        ["ASSET-NA", { asset_code: "N/A" }],
        ["MACHINE-NA", { machine_identifier: "N/A" }],
      ]) {
        const invalidRequest = row(`${assetCode}-${id}`, {
          ...invalid,
          action: "exclude",
          exclusion_reason: "Excluded by administrator",
        });
        const invalidResult = await submit([invalidRequest]);
        assert.equal(invalidResult[0].outcome, "excluded");
        assert.ok(invalidResult[0].reasons.includes("Excluded by administrator"));
        assert.equal(invalidResult[0].exclusion_reason, "Excluded by administrator");
        if (id === "MISSING") assert.ok(invalidResult[0].reasons.includes("Asset ID is required"));
        if (id === "ASSET-NA") assert.ok(invalidResult[0].reasons.some((reason) => /N\/A is not a valid Asset ID/.test(reason)));
        assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code=$1",
          [invalidRequest.asset_code])).rows[0].n, 0);
      }
    }
    await assert.rejects(confirm(db, randomUUID(), [row("BAD-REASON", {
      action: "exclude",
      exclusion_reason: "Other",
    })]), /Invalid exclusion_reason/i);
    await assert.rejects(confirm(db, randomUUID(), [row("BAD-TYPE", {
      action: "exclude",
      exclusion_reason: 42,
    })]), /Invalid exclusion_reason/i);
    await assert.rejects(confirmReconciled(db, randomUUID(), [row("BAD-ACTION", {
      action: "create",
      exclusion_reason: "Excluded by administrator",
    })]), /Invalid exclusion_reason/i);
  } finally {
    await db.close();
  }
});

test("reconciled invoker wrapper retains RLS and hides the legacy endpoint", async () => {
  const db = await setup();
  try {
    const grants = (await db.query(`
      select has_function_privilege('authenticated',
          'public.confirm_plant_import_reconciled(uuid,jsonb,jsonb)', 'execute') as wrapper,
        has_function_privilege('authenticated',
          'public.confirm_plant_import_reconciled_legacy(uuid,jsonb,jsonb)', 'execute') as legacy,
        has_function_privilege('anon',
          'public.confirm_plant_import_reconciled_legacy(uuid,jsonb,jsonb)', 'execute') as anon_legacy,
        has_function_privilege('service_role',
          'public.confirm_plant_import_reconciled_legacy(uuid,jsonb,jsonb)', 'execute') as service_legacy
    `)).rows[0];
    assert.deepEqual(grants, {
      wrapper: true,
      legacy: false,
      anon_legacy: false,
      service_legacy: false,
    });
    await assert.rejects(
      db.query("select public.confirm_plant_import_reconciled_legacy($1::uuid, $2::jsonb, $3::jsonb)", [
        randomUUID(),
        JSON.stringify([row("BYPASS")]),
        JSON.stringify({ regions: [], suppliers: [], plant_types: [] }),
      ]),
      /permission denied/i,
    );

    await db.exec(`set request.jwt.claim.sub = '${user}'`);
    await assert.rejects(confirmReconciled(db, randomUUID(), [row("NON-ADMIN")]), /Not authorised/i);
    await db.exec(`set request.jwt.claim.sub = '${admin}'`);

    const reference = randomUUID();
    const request = row("RECONCILED-RLS", {
      action: "create",
      divisions: "New Reconciled Division",
      machine_identifier: "RECONCILED-COMBINED",
    });
    const reconciliation = {
      regions: [{
        source: "New Reconciled Division",
        affected_rows: 1,
        action: "create",
        new_name: "New Reconciled Division",
        suggestion_reason: "",
        similar_matches: [],
        similar_matches_reviewed: true,
        applied: true,
      }],
      suppliers: [],
      plant_types: [],
    };
    const report = await confirmReconciled(db, reference, [request], reconciliation);
    assert.equal(report[0].outcome, "created");
    assert.equal(report[0].uploaded.machine_identifier, "RECONCILED-COMBINED");
    assert.deepEqual(await confirmReconciled(db, reference, [request], reconciliation), report);
    assert.equal((await db.query(
      "select count(*)::int as n from public.divisions where name='New Reconciled Division'",
    )).rows[0].n, 1);
    assert.equal((await db.query(
      "select machine_identifier from public.plant_assets where asset_code='RECONCILED-RLS'",
    )).rows[0].machine_identifier, "RECONCILED-COMBINED");

    await db.exec("reset role; drop policy divisions_admin_insert on public.divisions; set role authenticated");
    await db.exec(`set request.jwt.claim.sub = '${admin}'`);
    const deniedRequest = row("RECONCILED-RLS-DENIED", {
      action: "create",
      divisions: "RLS Denied Division",
    });
    const deniedReconciliation = {
      ...reconciliation,
      regions: [{
        ...reconciliation.regions[0],
        source: "RLS Denied Division",
        new_name: "RLS Denied Division",
      }],
    };
    await assert.rejects(
      confirmReconciled(db, randomUUID(), [deniedRequest], deniedReconciliation),
      /row-level security|permission denied/i,
    );
    assert.equal((await db.query(
      "select count(*)::int as n from public.divisions where name='RLS Denied Division'",
    )).rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test("allocation and confirmation enforce authorization, maintenance, collisions, and rollback guard", async () => {
  const db = await setup();
  try {
    await db.exec("reset role; set role authenticated; set request.jwt.claim.sub = '" + user + "'");
    await assert.rejects(db.query("select public.allocate_plant_asset_ids(1)"), /Not authorised/i);
    const allocationGrants = (await db.query(`
      select has_function_privilege('anon', 'public.allocate_plant_asset_ids(integer)', 'execute') as anon,
        has_function_privilege('service_role', 'public.allocate_plant_asset_ids(integer)', 'execute') as service,
        has_function_privilege('authenticated', 'public.allocate_plant_asset_ids(integer)', 'execute') as authenticated
    `)).rows[0];
    assert.deepEqual(allocationGrants, { anon: false, service: false, authenticated: true });
    await db.exec("reset role; set role anon");
    await assert.rejects(db.query("select public.allocate_plant_asset_ids(1)"), /permission denied/i);
    await db.exec("reset role; set role service_role");
    await assert.rejects(db.query("select public.allocate_plant_asset_ids(1)"), /permission denied/i);
    await db.exec("reset role; update public.test_maintenance set enabled=true; set role authenticated; set request.jwt.claim.sub = '" + admin + "'");
    await assert.rejects(db.query("select public.allocate_plant_asset_ids(1)"), /unavailable during maintenance/i);
    await db.exec("reset role; update public.test_maintenance set enabled=false; set role authenticated; set request.jwt.claim.sub = '" + admin + "'");
    const generated = (await db.query("select public.allocate_plant_asset_ids(1) as ids")).rows[0].ids[0];
    await db.query("insert into public.plant_assets(asset_code, division_id) values ($1,$2)", [generated, north]);
    await assert.rejects(confirm(db, randomUUID(), [row(generated, {
      action: "create",
      asset_id_generated: true,
    })]), /no longer available/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code=$1", [generated])).rows[0].n, 1);
    await db.exec("reset role");
    await db.query("update public.plant_assets set machine_identifier='PRESERVE-ME' where asset_code=$1", [generated]);
    const rollback = await readFile(new URL("../supabase/sql/plant-import/20261218_plant_machine_identifier_rollback.sql", import.meta.url), "utf8");
    await assert.rejects(db.exec(rollback), /Rollback refused/i);
    await db.exec("rollback");
    assert.equal((await db.query("select to_regclass('public.plant_asset_id_reference_seq') as name")).rows[0].name,
      "plant_asset_id_reference_seq");
    await db.query("update public.plant_assets set machine_identifier=null");
    await db.exec(rollback);
    assert.equal((await db.query(`
      select exists(select 1 from information_schema.columns
        where table_schema='public' and table_name='plant_assets' and column_name='machine_identifier') as present
    `)).rows[0].present, false);
    assert.deepEqual((await db.query(`
      select to_regprocedure('public.plant_assets_reject_na_identifiers()') is not null as function_present,
        exists(select 1 from pg_trigger where tgrelid='public.plant_assets'::regclass
          and tgname='plant_assets_reject_na_identifiers' and not tgisinternal) as trigger_present
    `)).rows[0], { function_present: false, trigger_present: false });
  } finally {
    await db.close();
  }
});

test("non-superuser migration and rollback preserve existing role and schema grants", async () => {
  const db = await setup();
  const rollback = await readFile(new URL("../supabase/sql/plant-import/20261218_plant_machine_identifier_rollback.sql", import.meta.url), "utf8");
  const migration = await readFile(new URL("../supabase/sql/plant-import/20261218_plant_machine_identifier.sql", import.meta.url), "utf8");
  const privileges = async () => (await db.query(`
    select
      (select jsonb_agg(jsonb_build_array(a.grantor, a.admin_option, a.inherit_option, a.set_option) order by a.grantor)
       from pg_auth_members a where a.roleid='plant_import_executor'::regrole and a.member='plant_deployer'::regrole) as memberships,
      (select jsonb_agg(jsonb_build_array(x.grantor,x.grantee,x.privilege_type,x.is_grantable)
                        order by x.grantor,x.grantee,x.privilege_type,x.is_grantable)
       from pg_namespace n, lateral aclexplode(coalesce(n.nspacl, acldefault('n',n.nspowner))) x
       where n.nspname='public') as schema_grants
  `)).rows[0];
  try {
    await db.exec("reset role; set role plant_deployer");
    const beforeRollback = await privileges();
    await db.exec(rollback);
    assert.deepEqual(await privileges(), beforeRollback);
    assert.equal((await db.query("select serial_number from public.plant_assets where asset_code='AUTO-000001'")).rows[0].serial_number, "LEGACY-SERIAL");

    await db.exec(`
      grant plant_import_executor to plant_deployer with admin false, inherit false, set false granted by current_user;
      grant create on schema public to plant_import_executor;
    `);
    const beforeMigration = await privileges();
    await db.exec(migration);
    assert.deepEqual(await privileges(), beforeMigration);
    await db.exec(rollback);
    assert.deepEqual(await privileges(), beforeMigration);
  } finally {
    await db.close();
  }
});

test("removing allocation preserves machinery, history, grants and normal imports", async () => {
  const db = await setup();
  try {
    await confirm(db, randomUUID(), [row("BUSINESS-1", {
      action: "create", machine_reg: "REG 123", serial_number: "SERIAL-1", machine_identifier: "COMBINED-1",
    })]);
    const history = await confirm(db, randomUUID(), [row("AUTO-000009", {
      action: "create", asset_id_generated: true,
    })]);
    await db.exec("reset role; set role plant_deployer");
    await db.exec("grant plant_import_executor to plant_deployer with admin false, inherit false, set false granted by current_user");
    const snapshot = async () => (await db.query(`
      select
        (select jsonb_agg(to_jsonb(a) order by a.id) from public.plant_assets a) as assets,
        (select jsonb_agg(to_jsonb(h) order by h.reference) from public.plant_import_history h) as history,
        (select jsonb_agg(to_jsonb(m) order by m.roleid,m.member,m.grantor)
         from pg_auth_members m where m.roleid='plant_import_executor'::regrole) as memberships,
        (select nspacl::text from pg_namespace where nspname='public') as schema_grants
    `)).rows[0];
    const before = await snapshot();
    const migration = await readFile(new URL("../supabase/sql/plant-import/20261218_remove_asset_id_generation.sql", import.meta.url), "utf8");
    await db.exec(migration);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await db.query(`
      select to_regprocedure('public.allocate_plant_asset_ids(integer)') is null as no_allocator,
        to_regclass('public.plant_asset_id_reference_seq') is null as no_sequence
    `)).rows[0], { no_allocator: true, no_sequence: true });
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}'`);
    const probe = { row_number: 2, asset_code: " business-1 ", description: "", serial_number: "", machine_reg: "", divisions: "" };
    assert.equal((await preview(db, [probe]))[0].existing, true);
    assert.equal((await preview(db, [{ ...probe, asset_code: "UNUSED" }]))[0].existing, false);
    const result = await confirm(db, randomUUID(), [row("REG 456", { action: "create", machine_reg: "REG 456" })]);
    assert.equal(result[0].outcome, "created");
    const created = (await db.query("select machine_reg, serial_number, machine_identifier from public.plant_assets where asset_code='REG 456'")).rows[0];
    assert.deepEqual(created, { machine_reg: "REG 456", serial_number: null, machine_identifier: null });
    assert.equal(history[0].asset_id_generated, true);
    await assert.rejects(confirm(db, randomUUID(), [row("reg 456", { action: "create" })]), /already exists|duplicate/i);
  } finally {
    await db.close();
  }
});

test("existing confirmation rejects duplicate Asset IDs even when one row is excluded", async () => {
  const db = await setup();
  try {
    const reference = randomUUID();
    const rows = [
      row("DUPLICATE-TEST", { row_number: 2, action: "create" }),
      row(" duplicate-test ", { row_number: 3, action: "exclude", exclusion_reason: "Excluded by administrator" }),
    ];
    await assert.rejects(confirmReconciled(db, reference, rows), /invalid rows|duplicate/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code='DUPLICATE-TEST'")).rows[0].n, 0);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_history where reference=$1", [reference])).rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test("selected-only validation retains exclusions, idempotency and uniqueness", async () => {
  const db = await setup();
  try {
    await db.exec("reset role; set role plant_deployer");
    await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261218_remove_asset_id_generation.sql", import.meta.url), "utf8"));
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const functionInfo = async () => (await db.query(`
      select pg_get_functiondef(p.oid) as definition, p.proowner, p.proacl
      from pg_proc p where p.oid = 'public.confirm_plant_import_legacy(uuid,jsonb)'::regprocedure
    `)).rows[0];
    const deploymentGrants = async () => (await db.query(`
      select a.grantor, a.admin_option, a.inherit_option, a.set_option
      from pg_auth_members a where a.roleid='plant_import_executor'::regrole
        and a.member='plant_deployer'::regrole order by a.grantor
    `)).rows;
    const beforeFunction = await functionInfo();
    const beforeGrants = await deploymentGrants();
    await db.exec("reset role; set role plant_deployer");
    await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261219_plant_duplicate_selection.sql", import.meta.url), "utf8"));
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const migratedFunction = await functionInfo();
    assert.equal(migratedFunction.proowner, beforeFunction.proowner);
    assert.deepEqual(migratedFunction.proacl, beforeFunction.proacl);
    assert.deepEqual(await deploymentGrants(), beforeGrants);
    const privileges = (await db.query(`
      select has_function_privilege('authenticated', 'public.confirm_plant_import_with_duplicates(uuid,jsonb,jsonb,jsonb)', 'execute') as authenticated,
        has_function_privilege('anon', 'public.confirm_plant_import_with_duplicates(uuid,jsonb,jsonb,jsonb)', 'execute') as anon,
        has_function_privilege('service_role', 'public.confirm_plant_import_with_duplicates(uuid,jsonb,jsonb,jsonb)', 'execute') as service_role
    `)).rows[0];
    assert.deepEqual(privileges, { authenticated: true, anon: false, service_role: false });
    const reference = randomUUID();
    const rows = [
      row("DUPLICATE-TEST", { row_number: 2, action: "create", machine_identifier: "TEST-SERIAL" }),
      row(" duplicate-test ", { row_number: 3, action: "exclude", exclusion_reason: "Excluded by administrator", machine_identifier: "TEST-SERIAL" }),
      row("DUPLICATE-TEST", { row_number: 4, action: "exclude", exclusion_reason: "Excluded by administrator", machine_identifier: "TEST-SERIAL" }),
    ];
    const report = await confirmReconciled(db, reference, rows);
    assert.deepEqual(report.map((item) => item.outcome), ["created", "excluded", "excluded"]);
    assert.deepEqual(await confirmReconciled(db, reference, rows), report);
    const saved = (await db.query("select request_rows, report from public.plant_import_history where reference=$1", [reference])).rows[0];
    assert.deepEqual(saved.request_rows, rows);
    assert.deepEqual(saved.report, report);
    assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code='DUPLICATE-TEST'")).rows[0].n, 1);
    await assert.rejects(confirmReconciled(db, randomUUID(), [
      row("DUP-SELECTED", { row_number: 4, action: "create" }),
      row(" dup-selected ", { row_number: 5, action: "create" }),
    ]), /invalid rows|duplicate/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code='DUP-SELECTED'")).rows[0].n, 0);
    await assert.rejects(confirmReconciled(db, reference, [rows[0]]), /reference already used/i);
    const auditRows = [
      row("AUDITED-1", { row_number: 20, action: "create", machine_identifier: "SAME-ID" }),
      row("AUDITED-1", { row_number: 21, action: "exclude", machine_identifier: "SAME-ID" }),
    ];
    const audit = auditRows.map((item) => ({
      row_number: item.row_number,
      source: row("AUDITED-1", { row_number: item.row_number, machine_identifier: "SAME-ID" }),
      group_rows: [20, 21], selected_rows: [20], existing: [],
      action: "keep", fields: {}, automatic: true,
    }));
    const auditedReference = randomUUID();
    const submitAudited = async (records, decisions) => (await db.query(
      "select public.confirm_plant_import_with_duplicates($1::uuid, $2::jsonb, $3::jsonb, $4::jsonb) as result",
      [auditedReference, JSON.stringify(records), JSON.stringify({ regions: [], suppliers: [], plant_types: [] }), JSON.stringify(decisions)],
    )).rows[0].result;
    const auditedReport = await submitAudited(auditRows, audit);
    assert.deepEqual(auditedReport.map((item) => item.duplicate_resolution), audit);
    assert.deepEqual(auditedReport.map((item) => item.outcome), ["created", "exact_duplicate"]);
    assert.deepEqual(await submitAudited(auditRows, audit), auditedReport);
    await assert.rejects(submitAudited(auditRows, audit.map((item) => ({ ...item, automatic: false }))), /different duplicate resolution/i);
    await assert.rejects(submitAudited(auditRows, audit.map((item) => item.row_number === 21
      ? { ...item, source: { ...item.source, description: "Different" } } : item)), /invalid duplicate resolution audit/i);
    assert.deepEqual((await db.query("select report from public.plant_import_history where reference=$1", [auditedReference])).rows[0].report, auditedReport);
    await db.exec(`set request.jwt.claim.sub = '${user}';`);
    await assert.rejects(confirmReconciled(db, randomUUID(), [
      row("UNAUTHORISED-1", { action: "create" }),
    ]), /not authorised/i);
    await db.exec(`set request.jwt.claim.sub = '${admin}';`);
    await db.exec("reset role; set role plant_deployer");
    await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261219_plant_duplicate_selection_rollback.sql", import.meta.url), "utf8"));
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    assert.deepEqual(await functionInfo(), beforeFunction);
    assert.deepEqual(await deploymentGrants(), beforeGrants);
    assert.deepEqual((await db.query("select report from public.plant_import_history where reference=$1", [auditedReference])).rows[0].report, auditedReport);
    assert.deepEqual(await confirmReconciled(db, reference, rows), report);
    assert.deepEqual((await db.query("select request_rows, report from public.plant_import_history where reference=$1", [reference])).rows[0], saved);
    assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code='DUPLICATE-TEST'")).rows[0].n, 1);
    await assert.rejects(confirmReconciled(db, randomUUID(), [
      row("ROLLBACK-DUP", { row_number: 10, action: "create" }),
      row("ROLLBACK-DUP", { row_number: 11, action: "exclude" }),
    ]), /invalid rows|duplicate/i);
  } finally {
    await db.close();
  }
});

test("format-only automatic consolidation retains source audit and rejects material differences", async () => {
  const db = await setup();
  try {
    await db.exec("reset role; set role plant_deployer");
    for (const name of ["20261218_remove_asset_id_generation.sql", "20261219_plant_duplicate_selection.sql", "20261220_plant_duplicate_refinement.sql"]) {
      await db.exec(await readFile(new URL(`../supabase/sql/plant-import/${name}`, import.meta.url), "utf8"));
    }
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const permissions = (await db.query(`select
      has_function_privilege('authenticated','public.plant_import_duplicate_comparable(jsonb)','execute') as authenticated,
      has_function_privilege('anon','public.plant_import_duplicate_comparable(jsonb)','execute') as anon,
      has_function_privilege('service_role','public.plant_import_duplicate_comparable(jsonb)','execute') as service_role`)).rows[0];
    assert.deepEqual(permissions, { authenticated: true, anon: false, service_role: false });
    const records = [
      row("FORMAT-01", { row_number: 2, description: "Model  410.", machine_identifier: "REG-01", action: "create" }),
      row("format-01", { row_number: 3, description: "Model 410", machine_identifier: "REG-01", action: "exclude" }),
    ];
    const audit = records.map((item) => ({
      row_number: item.row_number, source: {
        ...row(item.asset_code, { row_number: item.row_number, description: item.description, machine_identifier: item.machine_identifier }),
        original_asset_code: item.asset_code,
        original_cells: { asset_code: ` ${item.asset_code} `, description: item.description, machine_identifier: "REG-01" },
      },
      group_rows: [2, 3], selected_rows: [2], existing: [], action: "keep", fields: {}, automatic: true,
    }));
    const call = (reference, entries) => db.query(
      "select public.confirm_plant_import_with_duplicates($1::uuid, $2::jsonb, $3::jsonb, $4::jsonb) as result",
      [reference, JSON.stringify(records), JSON.stringify({ regions: [], suppliers: [], plant_types: [] }), JSON.stringify(entries)],
    );
    for (const change of [
      { description: "Model 411" }, { machine_identifier: "REG 01" }, { asset_code: "FORMAT-001" },
    ]) {
      await assert.rejects(call(randomUUID(), audit.map((item) => item.row_number === 3
        ? { ...item, source: { ...item.source, ...change } } : item)), /invalid duplicate resolution audit/i);
    }
    const reference = randomUUID();
    const report = (await call(reference, audit)).rows[0].result;
    assert.deepEqual(report.map((item) => item.outcome), ["created", "exact_duplicate"]);
    assert.deepEqual(report[1].reasons, ["Automatically consolidated matching source row"]);
    assert.deepEqual(report.map((item) => item.duplicate_resolution), audit);
    assert.deepEqual((await call(reference, audit)).rows[0].result, report);
    await db.exec("reset role; set role plant_deployer");
    await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261220_plant_duplicate_refinement_rollback.sql", import.meta.url), "utf8"));
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    assert.deepEqual((await db.query("select report from public.plant_import_history where reference=$1", [reference])).rows[0].report, report);
    await assert.rejects(call(randomUUID(), audit), /invalid duplicate resolution audit/i);
  } finally { await db.close(); }
});

test("mapping-only confirmation saves approved decisions without changing machinery", async () => {
  const db = await setup();
  try {
    await db.exec("reset role; set role plant_deployer");
    for (const name of ["20261218_remove_asset_id_generation.sql", "20261219_plant_duplicate_selection.sql",
      "20261220_plant_duplicate_refinement.sql", "20261221_plant_import_mappings.sql"]) {
      await db.exec(await readFile(new URL(`../supabase/sql/plant-import/${name}`, import.meta.url), "utf8"));
    }
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const profile = (await db.query("select public.create_plant_import_mapping_profile('Contracting') as id")).rows[0].id;
    const mapping = { kind: "regions", source: "North East", target: "North" };
    const reconciliation = { regions: [{ source: "North East", affected_rows: 1, action: "link",
      target_name: "North", new_name: null, suggested_name: "North", suggestion_reason: "Approved",
      similar_matches: [], similar_matches_reviewed: false, applied: false }], suppliers: [], plant_types: [] };
    const before = (await db.query("select to_jsonb(p) as asset from public.plant_assets p where asset_code='AUTO-000001'")).rows[0].asset;
    const source = row("AUTO-000001");
    const checked = (await preview(db, [source]))[0];
    const rows = [{ ...source, action: "exclude", expected: checked.existing_asset }];
    const reference = randomUUID();
    const result = await db.query("select public.confirm_plant_import_with_mappings($1,$2::jsonb,$3::jsonb,$4::jsonb,$5::jsonb,$6::uuid) as result",
      [reference, JSON.stringify(rows), JSON.stringify(reconciliation), "[]", JSON.stringify([mapping]), profile]);
    assert.equal(result.rows[0].result.length, 1);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mappings where profile_id=$1", [profile])).rows[0].n, 1);
    assert.deepEqual((await db.query("select to_jsonb(p) as asset from public.plant_assets p where asset_code='AUTO-000001'")).rows[0].asset, before);
  } finally { await db.close(); }
});

test("reapproved mapping is saved atomically with stale-write protection and preserves rollback", async () => {
  const db = await setup();
  try {
    await db.exec("reset role; set role plant_deployer");
    for (const name of ["20261218_remove_asset_id_generation.sql", "20261219_plant_duplicate_selection.sql",
      "20261220_plant_duplicate_refinement.sql", "20261221_plant_import_mappings.sql"]) {
      await db.exec(await readFile(new URL(`../supabase/sql/plant-import/${name}`, import.meta.url), "utf8"));
    }
    const functionInfo = () => db.query(`select prosrc,proacl::text,proowner from pg_proc
      where oid='public.save_confirmed_plant_import_mappings(uuid,uuid,jsonb)'::regprocedure`);
    const original = (await functionInfo()).rows[0];
    await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261222_plant_import_mapping_reapproval.sql", import.meta.url), "utf8"));
    const updated = (await functionInfo()).rows[0];
    assert.equal(updated.proacl, original.proacl);
    assert.equal(updated.proowner, original.proowner);
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const profile = (await db.query("select public.create_plant_import_mapping_profile('Contracting') as id")).rows[0].id;
    await db.query("insert into public.divisions(name) values ('South')");
    await db.query("select public.manage_plant_import_mapping_checked($1,'regions','North East','North',null,null)", [profile]);
    const snapshot = (await db.query("select updated_at::text as updated_at from public.plant_import_mappings where profile_id=$1", [profile])).rows[0].updated_at;
    const source = row("AUTO-000001");
    const checked = (await preview(db, [source]))[0];
    const rows = [{ ...source, action: "exclude", expected: checked.existing_asset }];
    const assetBefore = (await db.query("select to_jsonb(p) as asset from public.plant_assets p where asset_code='AUTO-000001'")).rows[0].asset;
    const plan = (target) => ({ regions: [{ source: "North East", affected_rows: 1, action: "link",
      target_name: target, new_name: null, suggested_name: target, suggestion_reason: "Approved",
      similar_matches: [], similar_matches_reviewed: false, applied: false }], suppliers: [], plant_types: [] });
    const submit = (reference, target, expected) => db.query(
      "select public.confirm_plant_import_with_mappings($1,$2::jsonb,$3::jsonb,$4::jsonb,$5::jsonb,$6::uuid) as result",
      [reference, JSON.stringify(rows), JSON.stringify(plan(target)), "[]",
        JSON.stringify([{ kind: "regions", source: "North East", target, expected_target: expected, expected_updated_at: snapshot }]), profile]);
    const reference = randomUUID();
    const result = (await submit(reference, "South", "North")).rows[0].result;
    assert.deepEqual((await submit(reference, "South", "North")).rows[0].result, result);
    assert.equal((await db.query("select target_name from public.plant_import_mappings where profile_id=$1", [profile])).rows[0].target_name, "South");
    const events = (await db.query("select previous_target,target_name from public.plant_import_mapping_events order by id")).rows;
    assert.deepEqual(events.at(-1), { previous_target: "North", target_name: "South" });
    const historyCount = (await db.query("select count(*)::int as n from public.plant_import_history")).rows[0].n;
    await assert.rejects(submit(randomUUID(), "North", "North"), /saved mapping changed/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_history")).rows[0].n, historyCount);
    assert.deepEqual((await db.query("select to_jsonb(p) as asset from public.plant_assets p where asset_code='AUTO-000001'")).rows[0].asset, assetBefore);
    await db.exec("reset role; set role plant_deployer");
    await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261222_plant_import_mapping_reapproval_rollback.sql", import.meta.url), "utf8"));
    assert.deepEqual((await functionInfo()).rows[0], original);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mapping_events")).rows[0].n, 2);
    assert.equal((await db.query("select target_name from public.plant_import_mappings where profile_id=$1", [profile])).rows[0].target_name, "South");
  } finally { await db.close(); }
});

test("mapping management rejects stale create, amendment and removal and restores legacy access on rollback", async () => {
  const db = await setup();
  try {
    await db.exec("reset role; set role plant_deployer");
    for (const name of ["20261218_remove_asset_id_generation.sql", "20261219_plant_duplicate_selection.sql",
      "20261220_plant_duplicate_refinement.sql", "20261221_plant_import_mappings.sql",
      "20261222_plant_import_mapping_reapproval.sql"]) {
      await db.exec(await readFile(new URL(`../supabase/sql/plant-import/${name}`, import.meta.url), "utf8"));
    }
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const profile = (await db.query("select public.create_plant_import_mapping_profile('Contracting') as id")).rows[0].id;
    await db.query("insert into public.divisions(name) values ('South')");
    const save = (target, expected, version) => db.query(
      "select public.manage_plant_import_mapping_checked($1,'regions','North East',$2,$3,$4)", [profile, target, expected, version]);
    const version = async () => (await db.query("select updated_at::text as v from public.plant_import_mappings where profile_id=$1", [profile])).rows[0].v;
    await save("North", null, null);
    const first = await version();
    await assert.rejects(save("South", null, null), /saved mapping changed/i);
    await save("South", "North", first);
    const second = await version();
    await assert.rejects(save("North", "North", first), /saved mapping changed/i);
    await assert.rejects(save(null, "North", first), /saved mapping changed/i);
    await save("North", "South", second);
    await assert.rejects(save("South", "North", first), /saved mapping changed/i);
    const third = await version();
    await assert.rejects(db.query("select public.manage_plant_import_mapping($1,'regions','North East','North')", [profile]), /permission denied/i);
    assert.equal((await db.query("select target_name from public.plant_import_mappings where profile_id=$1", [profile])).rows[0].target_name, "North");
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mapping_events")).rows[0].n, 3);
    await db.exec(`set request.jwt.claim.sub = '${user}';`);
    await assert.rejects(save("South", "North", third), /not authorised/i);
    await db.exec(`set request.jwt.claim.sub = '${admin}';`);
    await save(null, "North", third);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mappings")).rows[0].n, 0);
    await db.exec("reset role; set role plant_deployer");
    await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261222_plant_import_mapping_reapproval_rollback.sql", import.meta.url), "utf8"));
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    await db.query("select public.manage_plant_import_mapping($1,'regions','North East','North')", [profile]);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mapping_events")).rows[0].n, 5);
  } finally { await db.close(); }
});

test("saved mappings are approved only after confirmation and honour exact-name precedence", async () => {
  const db = await setup();
  try {
    await db.exec("reset role; set role plant_deployer");
    for (const name of ["20261218_remove_asset_id_generation.sql", "20261219_plant_duplicate_selection.sql",
      "20261220_plant_duplicate_refinement.sql", "20261221_plant_import_mappings.sql"]) {
      await db.exec(await readFile(new URL(`../supabase/sql/plant-import/${name}`, import.meta.url), "utf8"));
    }
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    const profile = (await db.query("select public.create_plant_import_mapping_profile('Contracting') as id")).rows[0].id;
    const otherProfile = (await db.query("select public.create_plant_import_mapping_profile('Other business') as id")).rows[0].id;
    const mapping = { kind: "regions", source: "North East", target: "North" };
    const reconciliation = { regions: [{ source: "North East", affected_rows: 1, action: "link",
      target_name: "North", new_name: null, suggested_name: "North", suggestion_reason: "Approved",
      similar_matches: [], similar_matches_reviewed: false, applied: false }], suppliers: [], plant_types: [] };
    const records = [row("MAPPING-TEST", { action: "create" })];
    const submit = (ref, rows, plan, mappings, scope = profile) => db.query(
      "select public.confirm_plant_import_with_mappings($1,$2::jsonb,$3::jsonb,$4::jsonb,$5::jsonb,$6::uuid) as result",
      [ref, JSON.stringify(rows), JSON.stringify(plan), "[]", JSON.stringify(mappings), scope],
    );
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mappings")).rows[0].n, 0);
    await assert.rejects(submit(randomUUID(), [row("", { action: "create" })], reconciliation, [mapping]), /invalid|preview/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mappings")).rows[0].n, 0);
    const ref = randomUUID();
    const result = (await submit(ref, records, reconciliation, [mapping])).rows[0].result;
    assert.deepEqual((await submit(ref, records, reconciliation, [mapping])).rows[0].result, result);
    await assert.rejects(submit(ref, records, reconciliation, [mapping], otherProfile), /different mappings/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mapping_events")).rows[0].n, 1);
    await assert.rejects(submit(ref, records, reconciliation, []), /different mappings/i);
    await db.query("insert into public.divisions(name) values ('South')");
    const inheritedPlan = { ...reconciliation, regions: [{ ...reconciliation.regions[0], suggestion_reason: "Automatically linked: saved mapping." }] };
    await assert.rejects(submit(randomUUID(), [row("MAPPING-OTHER", { action: "create" })], inheritedPlan, [], otherProfile), /saved mapping or catalogue changed/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code='MAPPING-OTHER'")).rows[0].n, 0);
    await db.query("select public.manage_plant_import_mapping($1,'regions','North East','South')", [otherProfile]);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mappings where profile_id=$1", [profile])).rows[0].n, 1);
    await db.query("select public.manage_plant_import_mapping($1,'regions','North East','South')", [profile]);
    await assert.rejects(submit(randomUUID(), [row("MAPPING-ROLLBACK", { action: "create" })], reconciliation, [mapping]), /saved mapping changed/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_assets where asset_code='MAPPING-ROLLBACK'")).rows[0].n, 0);
    await db.query("select public.manage_plant_import_mapping($1,'regions','North East','North')", [profile]);
    await assert.rejects(db.query("select public.manage_plant_import_mapping($1,'regions','X','Missing')", [profile]), /missing or ambiguous/i);
    await db.exec(`set request.jwt.claim.sub = '${user}';`);
    await assert.rejects(db.query("select public.manage_plant_import_mapping($1,'regions','North East','North')", [profile]), /not authorised/i);
    await assert.rejects(db.query("select public.create_plant_import_mapping_profile('Not allowed')"), /not authorised/i);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mappings")).rows[0].n, 0);
    await db.exec(`set request.jwt.claim.sub = '${admin}';`);
    await db.query("insert into public.divisions(name) values ('North East')");
    const savedPlan = { ...reconciliation, regions: [{ ...reconciliation.regions[0], suggestion_reason: "Automatically linked: saved mapping." }] };
    await assert.rejects(submit(randomUUID(), [row("MAPPING-TEST-2", { action: "create" })], savedPlan, []), /saved mapping or catalogue changed/i);
    await db.query("select public.manage_plant_import_mapping($1,'plant_types','TankerBowser','Roller')", [profile]);
    const typePlan = { regions: [], suppliers: [], plant_types: [{
      source: "TankerBowser", affected_rows: 1, action: "link", target_name: "Roller",
      new_name: null, suggested_name: null, suggestion_reason: "Automatically linked: saved mapping.",
      similar_matches: [], similar_matches_reviewed: false, applied: false,
    }] };
    await assert.rejects(submit(randomUUID(), [row("MAPPING-TYPE", { action: "create" })], typePlan, []), /saved mapping or catalogue changed/i);
    await db.query("select public.manage_plant_import_mapping($1,'plant_types','TankerBowser',null)", [profile]);
    assert.deepEqual((await submit(ref, records, reconciliation, [mapping])).rows[0].result, result);
    await db.query("select public.manage_plant_import_mapping($1,'regions','North East',null)", [profile]);
    await db.query("select public.manage_plant_import_mapping($1,'regions','North East',null)", [otherProfile]);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mappings")).rows[0].n, 0);
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mapping_events")).rows[0].n, 8);
    await db.exec("reset role; set role plant_deployer");
    await db.exec(await readFile(new URL("../supabase/sql/plant-import/20261221_plant_import_mappings_rollback.sql", import.meta.url), "utf8"));
    assert.equal((await db.query("select count(*)::int as n from public.plant_import_mapping_events")).rows[0].n, 8);
  } finally { await db.close(); }
});
