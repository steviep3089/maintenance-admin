import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const migration = await readFile(new URL("../supabase/sql/user-management/20261218_regional_routing.sql", import.meta.url), "utf8");
const rollback = await readFile(new URL("../supabase/sql/user-management/20261218_regional_routing_rollback.sql", import.meta.url), "utf8");
const driveMigration = await readFile(new URL("../supabase/sql/user-management/20261219_regional_drive_jobs.sql", import.meta.url), "utf8");
const admin = "11111111-1111-4111-8111-111111111111";
const user = "22222222-2222-4222-8222-222222222222";
const north = "33333333-3333-4333-8333-333333333333";
const south = "44444444-4444-4444-8444-444444444444";

test("routing draft snapshots legacy recipients, protects configuration and retains data on rollback", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      create schema auth;
      create function auth.uid() returns uuid language sql stable
        as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create table auth.users (id uuid primary key, email text not null);
      create table public.user_roles (user_id uuid primary key, role text not null);
      create table public.divisions (id uuid primary key, name text not null);
      create table public.user_divisions (
        user_id uuid references auth.users(id), division_id uuid references public.divisions(id),
        primary key(user_id, division_id)
      );
      create table public.plant_assets (id uuid primary key, asset_code text);
      create table public.plant_asset_divisions (asset_id uuid, division_id uuid);
      create table public.defects (id uuid primary key, division_id uuid, status text, drive_file_id text, drive_file_url text, asset text);
      create table public.defect_activity (defect_id uuid, message text, performed_by text);
      insert into public.defects values ('${user}', '${north}', 'Completed', 'historic-file', 'historic-url', 'asset-1');
      insert into auth.users values ('${admin}', 'admin@example.test'), ('${user}', 'user@example.test');
      insert into public.user_roles values ('${admin}', 'admin'), ('${user}', 'user');
      insert into public.divisions values ('${north}', 'North'), ('${south}', 'South');
      insert into public.user_divisions values ('${admin}', '${north}'), ('${user}', '${south}');
      grant usage on schema auth to authenticated;
      grant select on public.user_roles to authenticated;
    `);
    await db.exec(migration);
    await db.exec(driveMigration);
    await db.exec(`insert into public.user_divisions values ('${admin}', '${south}')`);
    assert.equal((await db.query(`select count(*)::int as count from public.regional_notification_recipients where division_id = '${south}'`)).rows[0].count, 1);
    await db.exec(`delete from public.user_divisions where user_id = '${admin}' and division_id = '${south}'`);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    await db.exec(`select public.set_user_regional_access('${admin}', array[]::uuid[], true)`);
    await db.exec('reset role');
    const allRegionRecipients = await db.query(`select division_id from public.regional_notification_recipients where user_id = '${admin}'`);
    assert.deepEqual(allRegionRecipients.rows, [{ division_id: north }], "all-region access must preserve existing recipients without subscribing to additional regions");
    await db.exec("set role service_role");
    await db.exec("select public.finalize_regional_routing_cutover()");
    assert.equal((await db.query(`select public.can_save_regional_drive_defect('${user}', '${user}') as allowed`)).rows[0].allowed, false);
    assert.equal((await db.query(`select public.can_save_regional_drive_defect('${admin}', '${user}') as allowed`)).rows[0].allowed, true);
    const targets = JSON.stringify([{ name: 'Reports', folderId: 'folder-a' }, { name: 'Archive', folderId: 'folder-b' }]);
    const start = `select public.start_regional_drive_job('${admin}', '${user}', 'report.pdf', 'cGRm', '${'a'.repeat(64)}', '${targets}'::jsonb, false, '${north}', array(select id from public.regional_drive_destinations where division_id = '${north}'), false) as id`;
    const jobId = (await db.query(start)).rows[0].id;
    assert.equal((await db.query(start)).rows[0].id, jobId, 'unfinished jobs resume');
    let job = (await db.query(`select public.claim_regional_drive_job('${jobId}') as job`)).rows[0].job;
    assert.equal((await db.query(`select public.claim_regional_drive_job('${jobId}') as job`)).rows[0].job.state, 'busy');
    const [targetA, targetB] = job.targets;
    assert.equal((await db.query(`select public.reserve_regional_drive_file('${jobId}','${job.token}','${targetA.id}','file-a') as ok`)).rows[0].ok, true);
    assert.equal((await db.query(`select public.finish_regional_drive_target('${jobId}','${job.token}','${targetA.id}','confirmed') as ok`)).rows[0].ok, true);
    assert.equal((await db.query(`select public.reserve_regional_drive_file('${jobId}','${job.token}','${targetB.id}','file-b') as ok`)).rows[0].ok, true);
    assert.equal((await db.query(`select public.finish_regional_drive_target('${jobId}','${job.token}','${targetB.id}','unknown') as ok`)).rows[0].ok, true);
    assert.equal((await db.query(`select public.finish_regional_drive_job('${jobId}','${job.token}') as result`)).rows[0].result.complete, false);
    await db.exec('reset role');
    await assert.rejects(db.exec(rollback), /Finish or reconcile all Drive saves/);
    await db.exec('rollback');
    assert.equal((await db.query(`select drive_file_id from public.defects where id = '${user}'`)).rows[0].drive_file_id, 'historic-file');
    await db.exec('set role service_role');
    job = (await db.query(`select public.claim_regional_drive_job('${jobId}') as job`)).rows[0].job;
    assert.equal(job.targets.find((target) => target.id === targetB.id).file_id, 'file-b');
    assert.equal((await db.query(`select public.finish_regional_drive_target('${jobId}','${job.token}','${targetB.id}','confirmed') as ok`)).rows[0].ok, true);
    assert.equal((await db.query(`select public.finish_regional_drive_job('${jobId}','${job.token}') as result`)).rows[0].result.complete, true);
    await assert.rejects(db.query(start), /Explicit new report confirmation required/);
    await db.exec('reset role');
    assert.equal((await db.query(`select pdf_base64 from public.regional_drive_jobs where id = '${jobId}'`)).rows[0].pdf_base64, null);
    assert.equal((await db.query(`select count(*)::int as count from public.defect_activity`)).rows[0].count, 1);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}';`);
    assert.equal((await db.query("select count(*)::int as count from public.regional_drive_jobs")).rows[0].count, 0);
    await assert.rejects(db.exec("select pdf_base64 from public.regional_drive_jobs"));
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    assert.equal((await db.query("select count(*)::int as count from public.regional_drive_jobs")).rows[0].count, 1);
    await assert.rejects(db.exec("select html from public.regional_notification_events"));
    await assert.rejects(db.exec("select * from public.regional_routing_cutover"));
    await db.exec('reset role');
    await db.exec('set role service_role');
    const claim = await db.query("select public.claim_regional_notification_delivery('defect:1','recipient@example.test') as result");
    assert.equal(claim.rows[0].result.state, "claimed");
    assert.equal((await db.query("select public.claim_regional_notification_delivery('defect:1','recipient@example.test') as result")).rows[0].result.state, "sending");
    const token = claim.rows[0].result.token;
    assert.equal((await db.query(`select public.finish_regional_notification_delivery('defect:1','recipient@example.test','${token}','sent') as ok`)).rows[0].ok, true);
    assert.equal((await db.query("select public.claim_regional_notification_delivery('defect:1','recipient@example.test') as result")).rows[0].result.state, "sent");
    await db.exec(`select public.record_regional_notification_event('defect:recover','${user}','${north}','Subject','Body')`);
    const recoveryClaim = await db.query("select public.claim_regional_notification_delivery('defect:recover','recipient@example.test') as result");
    await db.exec(`select public.finish_regional_notification_delivery('defect:recover','recipient@example.test','${recoveryClaim.rows[0].result.token}','unknown')`);
    await assert.rejects(db.exec(`select public.review_regional_notification_delivery('${user}','defect:recover','recipient@example.test','retry',true,'Checked Gmail')`));
    await assert.rejects(db.exec(`select public.review_regional_notification_delivery('${admin}','defect:recover','recipient@example.test','retry',false,'Checked Gmail')`));
    const recovery = await db.query(`select public.review_regional_notification_delivery('${admin}','defect:recover','recipient@example.test','retry',true,'Checked Gmail') as result`);
    assert.equal(recovery.rows[0].result.state, "claimed");
    assert.equal(recovery.rows[0].result.html, "Body");
    await assert.rejects(db.exec(`select public.review_regional_notification_delivery('${admin}','defect:recover','recipient@example.test','retry',true,'Checked Gmail')`));
    assert.equal((await db.query(`select public.finish_regional_notification_delivery('defect:recover','recipient@example.test','${recovery.rows[0].result.token}','sent') as ok`)).rows[0].ok, true);
    await db.exec(`select public.record_unrouted_notification('defect:2','${south}',1,'no_recipients')`);
    await db.exec("reset role");
    assert.equal((await db.query("select priority from public.regional_notification_unrouted where request_id = 'defect:2'")).rows[0].priority, 1);
    const recipients = await db.query("select division_id, user_id from public.regional_notification_recipients");
    assert.deepEqual(recipients.rows, [{ division_id: north, user_id: admin }]);
    const destinations = await db.query("select count(*)::int as count from public.regional_drive_destinations where uses_existing_global");
    assert.equal(destinations.rows[0].count, 2);

    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${user}';`);
    const hidden = await db.query("select count(*)::int as count from public.regional_notification_recipients");
    assert.equal(hidden.rows[0].count, 0);
    await assert.rejects(db.exec(`insert into public.user_all_divisions (user_id) values ('${user}')`));
    await assert.rejects(db.exec(`select public.set_user_regional_access('${user}', array['${south}'::uuid], true)`));
    await assert.rejects(db.exec(`select public.save_regional_notification_recipients('${north}', '[]'::jsonb, true, array[]::uuid[])`));
    await db.exec(`reset role; set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    await assert.rejects(db.exec(`insert into public.regional_drive_destinations (division_id, name) values ('${north}', 'Invalid')`));
    const expectedRecipients = `array(select id from public.regional_notification_recipients where division_id = '${north}')`;
    await assert.rejects(db.exec(`select public.save_regional_notification_recipients('${north}', '[{"email":"invalid"}]'::jsonb, false, ${expectedRecipients})`));
    await assert.rejects(db.exec(`select public.save_regional_notification_recipients('${north}', '[]'::jsonb, false, ${expectedRecipients})`));
    await assert.rejects(db.exec(`select public.save_regional_notification_recipients('${north}', '[{"user_id":"${admin}"},{"email":"ADMIN@example.test"}]'::jsonb, false, ${expectedRecipients})`));
    await assert.rejects(db.exec(`select public.save_regional_notification_recipients('${north}', '[{"email":"comma,user@example.test"}]'::jsonb, false, ${expectedRecipients})`));
    await assert.rejects(db.exec(`select public.save_regional_notification_recipients('${north}', '[]'::jsonb, true, array[]::uuid[])`));
    await db.exec(`select public.save_regional_notification_recipients('${north}',
      '[{"user_id":"${admin}"},{"email":"shared@example.test"},{"email":"another@example.test"}]'::jsonb, false, ${expectedRecipients})`);
    const expectedDestinations = `array(select id from public.regional_drive_destinations where division_id = '${north}')`;
    await assert.rejects(db.exec(`select public.save_regional_drive_configuration('${north}',
      '[{"name":"Bad","global":false,"folder_id":"folder_a"},{"name":"Duplicate","global":false,"folder_id":"folder_a"}]'::jsonb,
      false, ${expectedDestinations}, false)`));
    await db.exec(`select public.save_regional_drive_configuration('${north}',
      '[{"name":"Existing Drive folder","global":true},{"name":"Regional reports","global":false,"folder_id":"folder_a"},{"name":"Archive","global":false,"folder_id":"folder_b"}]'::jsonb,
      false, ${expectedDestinations}, false)`);
    await db.exec(`select public.set_user_regional_access('${user}', array['${south}'::uuid], true)`);
    await db.exec("reset role");
    const allAssignments = await db.query(`select count(*)::int as count from public.user_divisions where user_id = '${user}'`);
    assert.equal(allAssignments.rows[0].count, 2);
    const southRecipients = await db.query(`select count(*)::int as count from public.regional_notification_recipients where division_id = '${south}'`);
    assert.equal(southRecipients.rows[0].count, 0, "all-region access must not subscribe administrators");
    await db.exec("insert into public.divisions values ('55555555-5555-4555-8555-555555555555', 'New region')");
    const future = await db.query(`select count(*)::int as count from public.user_divisions where user_id = '${user}'`);
    assert.equal(future.rows[0].count, 3);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    await db.exec(`select public.set_user_regional_access('${user}', array['${south}'::uuid], false)`);
    await assert.rejects(db.exec(`select public.set_user_regional_access('${user}', array['66666666-6666-4666-8666-666666666666'::uuid], false)`));
    await db.exec("reset role");
    const restricted = await db.query(`select division_id from public.user_divisions where user_id = '${user}'`);
    assert.deepEqual(restricted.rows, [{ division_id: south }]);
    assert.equal((await db.query(`select count(*)::int as count from public.user_all_divisions where user_id = '${user}'`)).rows[0].count, 0);
    const routingBeforeRollback = await db.query(`select division_id, user_id, email
      from public.regional_notification_recipients order by id`);
    const destinationsBeforeRollback = await db.query(`select division_id, name, folder_id, uses_existing_global
      from public.regional_drive_destinations order by id`);
    await db.exec(rollback);
    const preserved = await db.query("select count(*)::int as count from public.regional_routing_audit");
    assert.ok(preserved.rows[0].count > 0);
    assert.equal((await db.query("select count(*)::int as count from public.regional_notification_recipients")).rows[0].count, 3);
    assert.equal((await db.query("select count(*)::int as count from public.regional_drive_destinations")).rows[0].count, 4);
    assert.deepEqual((await db.query(`select division_id, user_id, email
      from public.regional_notification_recipients order by id`)).rows, routingBeforeRollback.rows);
    assert.deepEqual((await db.query(`select division_id, name, folder_id, uses_existing_global
      from public.regional_drive_destinations order by id`)).rows, destinationsBeforeRollback.rows);
    await db.exec("set role service_role");
    assert.equal((await db.query("select public.claim_regional_notification_delivery('defect:1','recipient@example.test') as result")).rows[0].result.state, "sent");
    await db.exec("reset role");
    assert.equal((await db.query("select count(*)::int as count from public.regional_notification_unrouted")).rows[0].count, 1);
    await db.exec("insert into public.divisions values ('77777777-7777-4777-8777-777777777777', 'Post-rollback region')");
    assert.equal((await db.query(`select count(*)::int as count from public.user_divisions
      where user_id = '${admin}' and division_id = '77777777-7777-4777-8777-777777777777'`)).rows[0].count, 1);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${admin}';`);
    await assert.rejects(db.exec(`select public.save_regional_notification_recipients('${north}', '[]'::jsonb, true, array[]::uuid[])`));
    await assert.rejects(db.exec(`select public.save_regional_drive_configuration('${north}', '[]'::jsonb, false, array[]::uuid[], false)`));
  } finally {
    await db.close();
  }
});

test("rollback before finalization keeps mirroring legacy recipients", async () => {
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
      insert into auth.users values ('${admin}', 'admin@example.test');
      insert into public.user_roles values ('${admin}', 'admin');
      insert into public.divisions values ('${north}', 'North'), ('${south}', 'South');
      insert into public.user_divisions values ('${admin}', '${north}');
    `);
    await db.exec(migration);
    await db.exec(driveMigration);
    await db.exec(rollback);
    await db.exec(`insert into public.user_divisions values ('${admin}', '${south}')`);
    assert.equal((await db.query("select count(*)::int as count from public.regional_notification_recipients")).rows[0].count, 2);
    await db.exec("set role service_role");
    await assert.rejects(db.exec("select public.finalize_regional_routing_cutover()"));
  } finally { await db.close(); }
});
