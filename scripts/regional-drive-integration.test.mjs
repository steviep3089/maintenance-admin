import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { processRegionalDriveJob } from "../supabase/functions/_shared/regional_drive_upload.ts";

const admin = "11111111-1111-4111-8111-111111111111";
const division = "22222222-2222-4222-8222-222222222222";
const defect = "33333333-3333-4333-8333-333333333333";
const secondAdmin = "44444444-4444-4444-8444-444444444444";
const otherDivision = "55555555-5555-4555-8555-555555555555";
const asset = "66666666-6666-4666-8666-666666666666";
const routing = await readFile(new URL("../supabase/sql/user-management/20261218_regional_routing.sql", import.meta.url), "utf8");
const jobs = await readFile(new URL("../supabase/sql/user-management/20261219_regional_drive_jobs.sql", import.meta.url), "utf8");

test("isolated database and simulated Drive recover partial uploads without duplicates", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create table auth.users(id uuid primary key, email text not null);
      create table public.user_roles(user_id uuid primary key, role text not null);
      create table public.divisions(id uuid primary key, name text not null);
      create table public.user_divisions(user_id uuid, division_id uuid, primary key(user_id, division_id));
      create table public.plant_assets(id uuid primary key, asset_code text);
      create table public.plant_asset_divisions(asset_id uuid, division_id uuid);
      create table public.defects(id uuid primary key, division_id uuid, status text, asset text, drive_file_id text, drive_file_url text);
      create table public.defect_activity(defect_id uuid, message text, performed_by text);
      insert into auth.users values ('${admin}', 'admin@example.test'), ('${secondAdmin}', 'second@example.test');
      insert into public.user_roles values ('${admin}', 'admin'), ('${secondAdmin}', 'admin');
      insert into public.divisions values ('${division}', 'Example'), ('${otherDivision}', 'Other');
      insert into public.user_divisions values ('${admin}', '${division}'), ('${secondAdmin}', '${otherDivision}');
      insert into public.plant_assets values ('${asset}', 'asset');
      insert into public.plant_asset_divisions values ('${asset}', '${division}'), ('${asset}', '${otherDivision}');
      insert into public.defects values ('${defect}', '${division}', 'Completed', 'asset', 'old-file', 'old-url');
    `);
    await db.exec(routing);
    await db.exec(jobs);
    await db.exec(`delete from public.regional_drive_destinations;
      insert into public.regional_drive_destinations(division_id,name,folder_id) values
      ('${division}','One','folder-one'), ('${division}','Two','folder-two');`);
    const expected = (await db.query("select id from public.regional_drive_destinations where division_id = $1", [division])).rows.map((row) => row.id);
    await db.exec("set role service_role; select public.finalize_regional_routing_cutover();");
    assert.equal((await db.query("select public.can_save_regional_drive_defect($1,$2) as allowed", [secondAdmin, defect])).rows[0].allowed, true);
    const targets = [{ name: "One", folderId: "folder-one" }, { name: "Two", folderId: "folder-two" }];
    const start = await db.query("select public.start_regional_drive_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as id",
      [admin, defect, "report.pdf", "cGRm", "a".repeat(64), JSON.stringify(targets), false, division, expected, false]);
    const id = start.rows[0].id;
    const client = {
      async rpc(name, args) {
        const names = Object.keys(args);
        const values = Object.values(args);
        try {
          const result = await db.query(`select public.${name}(${names.map((_, i) => `$${i + 1}`).join(",")}) as value`, values);
          return { data: result.rows[0].value, error: null };
        } catch (error) { return { data: null, error }; }
      },
    };
    const files = new Map(), attempts = [], generated = [];
    let fail = true;
    const drive = {
      generateId: async () => { const id = `generated-${generated.length + 1}`; generated.push(id); return id; },
      upload: async (id, folderId) => {
        attempts.push({ id, folderId });
        if (folderId === "folder-two" && fail) throw new Error("simulated offline");
        files.set(id, { id, parents: [folderId], sha256Checksum: "a".repeat(64) });
        if (folderId === "folder-one") throw new Error("simulated lost response");
      },
      lookup: async (id) => files.get(id) || null,
    };
    let job = (await db.query("select public.claim_regional_drive_job($1) as value", [id])).rows[0].value;
    const partial = await processRegionalDriveJob(client, job, drive);
    assert.equal(partial.complete, false);
    assert.equal(partial.confirmed, 1);
    await db.exec("reset role");
    assert.equal((await db.query("select drive_file_id from public.defects")).rows[0].drive_file_id, "old-file");
    assert.equal((await db.query("select state from public.regional_drive_jobs")).rows[0].state, "partial");
    await db.exec("set role service_role");
    fail = false;
    job = (await db.query("select public.claim_regional_drive_job($1) as value", [id])).rows[0].value;
    const complete = await processRegionalDriveJob(client, job, drive);
    assert.equal(complete.complete, true);
    assert.equal(complete.confirmed, 2);
    assert.equal(generated.length, 2);
    assert.equal(attempts.filter((attempt) => attempt.folderId === "folder-one").length, 1);
    const failedIds = attempts.filter((attempt) => attempt.folderId === "folder-two").map((attempt) => attempt.id);
    assert.equal(failedIds.length, 2);
    assert.equal(failedIds[0], failedIds[1]);
    await db.exec("reset role");
    const saved = (await db.query("select drive_file_id from public.defects")).rows[0];
    assert.notEqual(saved.drive_file_id, "old-file");
    assert.equal((await db.query("select previous_file_id from public.regional_drive_jobs")).rows[0].previous_file_id, "old-file");
    assert.equal((await db.query("select pdf_base64 from public.regional_drive_jobs")).rows[0].pdf_base64, null);
    assert.equal((await db.query("select count(*)::int as n from public.defect_activity")).rows[0].n, 1);
  } finally { await db.close(); }
});
