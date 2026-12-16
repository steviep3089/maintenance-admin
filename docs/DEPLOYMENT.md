# Deployment — single source of truth

`maintenance-admin` is the ONLY place Maintenance Edge Functions are deployed from.
The old `maintenance-admin-testbranch` folder is an archive: never deploy from it.

## Layout

| Path | Purpose |
|---|---|
| `supabase/functions/` | The eleven LIVE functions + `_shared/`. Only deployable folder. |
| `supabase/config.toml` | `verify_jwt=false` for the eleven functions (auth is done in each handler). No `project_id`. |
| `supabase/migrations/` | Migration history (already applied on LIVE). Do not `db push`. |
| `supabase/held/` | Inert Maintenance Mode enforcement drafts. |
| `supabase/sql/notifications`, `sql/hardening` | LIVE SQL drafts with rollbacks. Run manually in the SQL editor after review. |
| `supabase/sql/testing/` | TESTING-only SQL. Never run on LIVE. |
| `supabase-testing/` | TESTING-only `prodcheck-*` functions (own `--workdir`). |
| `supabase/sql/live-generated/` | Gitignored output of `scripts/maintenance-mode/build-live-scripts.mjs` (contains a personal email). |
| `scripts/deploy/` | The only supported deploy commands. |

## Deploy to LIVE (one function at a time)

```powershell
.\scripts\deploy\deploy-live.ps1 -Function notify-defect
```

Safeguards: allow-list of eleven names, hard-coded LIVE ref and explicit `--remote` (ignores `supabase/.temp`),
must run from the `maintenance-admin` repo on `master` with a clean tree, prints file hash, requires typing the name,
always `--no-verify-jwt`. Never run `supabase functions deploy` bare or without a name.

## Deploy to TESTING

```powershell
.\scripts\deploy\deploy-testing.ps1 -Function prodcheck-notify-defect
```

## Before every deploy

```powershell
node --test scripts\maintenance-mode\repo-guard.test.mjs scripts\maintenance-mode\email-encoding.test.mjs scripts\maintenance-mode\defect-recipients.test.mjs
```

## Rollback

Redeploy the previous good commit: `git checkout <good-commit> -- supabase/functions/<name>`, commit on `master`,
then run `deploy-live.ps1`. SQL rollbacks sit beside each SQL draft (`*_rollback.sql`).

## Contracts asset lookup

The lookup function is authenticated by a dedicated HMAC key, not a Maintenance
API key in Contracts. Its private admission table and service-only RPC are in
`supabase/sql/asset-lookup/`. Apply the reviewed SQL explicitly, never with
`db push`; confirm anonymous and authenticated roles cannot execute the RPC.
The function accepts at most 120 authenticated requests per minute and retains
request IDs for ten minutes. Invalid signatures do not access the database.

To rotate without needing to retrieve the current key, generate a new key and
first set it as Maintenance `CONTRACTS_ASSET_SIGNING_KEY_PREVIOUS` while leaving
the current key in place. Switch Contracts `MAINTENANCE_ASSET_SIGNING_KEY` to
the new value and verify lookup. Then set Maintenance `CONTRACTS_ASSET_SIGNING_KEY`
to the new value and remove `CONTRACTS_ASSET_SIGNING_KEY_PREVIOUS`. Do not log
or commit key values. Supabase function secrets are project-wide, so all
Maintenance Edge Functions can access this signing key.

Rollback Contracts to its captured previous function first. Disable or delete
only the new Maintenance lookup function, remove its dedicated signing secrets,
then apply the adjacent admission rollback after verifying no caller still uses
it. The old Contracts function uses its previous credential and may still fail
if that credential is retired; rollback does not restore that credential.
Never alter notification configuration or existing Maintenance grants.

## Plant bulk import

Plant Management administrators can download the two-sheet workbook, enter
assets on Plant Import, preview exclusions and warnings, and confirm selected rows.
Asset ID and at least one existing division are required; the description,
serial number and registration are optional. Asset IDs and serial numbers must
be entered as text to preserve leading zeros. The import never creates
divisions. Division names are matched without regard
to case, and repeated names on a row are assigned only once. Files are limited
to 2 MB and 500 data rows; formulas are rejected. The original distributed
template remains compatible. The download fetches the
division list afresh; workbook copies are snapshots and should be re-downloaded
if the divisions change.

Existing matches are excluded by default. Each description, serial number and
registration can be retained, accepted, edited or disregarded; accepting or
editing an empty optional value clears it. An empty description becomes the
existing Asset ID. Division additions require explicit selection and never
remove prior assignments. Existing Asset IDs are not changed in reconciliation:
some historical defect visibility still relies on their text. Similar IDs and
matching serials or registrations suggest up to three active candidates. A
candidate must be explicitly selected for comparison; suggestions are not
proof that records identify the same machine. A stale record or assignment
invalidates confirmation. Every confirmed review, even one containing only
excluded or unchanged rows, stores a report with server time, administrator,
reference, outcomes, decisions, reasons and values. Administrators can page
through import history and view or download reports as CSV or Excel. Treat
these reports as operational data.

Run `node --test scripts\plant-import.test.mjs` and `npm run build` before a
release. After separate approval, check for collisions using the exact
`lower(regexp_replace(asset_code, '^[[:space:]]+|[[:space:]]+$', '', 'g'))`
expression. Resolve collisions through a separately approved, auditable process;
never delete or merge history automatically. Apply
`supabase/sql/plant-import/20261216_plant_import.sql`, then
`supabase/sql/plant-import/20261216_plant_reconciliation.sql`, explicitly before
releasing the portal; never use `db push`. The unique index also protects
manual inserts and edits. Index creation takes a table lock and fails the whole
reconciliation SQL transaction if a collision appears. Plan a maintenance
window and recheck immediately beforehand.

The preview uses definer rights for duplicate detection, but only administrators
may invoke it and inactive assets return no details. The confirmation wrapper
uses the `plant_import_executor` non-login, non-bypass role, which inherits
authenticated privileges and remains subject to existing plant RLS. Only this
role can insert import history; authenticated administrators have RLS-limited
read access and cannot insert, change or delete it. The wrapper checks the
administrator and the maintenance-mode gate. The obsolete unaudited batch RPC
is revoked from authenticated users. The SQL creates a database role and
temporarily grants role membership and schema CREATE to transfer function
ownership, then revokes those temporary grants. Confirm the deployment account
has the necessary role-creation and membership privileges before release.
The reconciliation transaction adds divisions and updates the same asset UUID,
never deletes/recreates it. Audit triggers retain server time, actor, old/new
values and reconciliation context. Their table is writable only by the trigger;
administrators can read history for assets visible under existing plant RLS.
The interface shows at most 50 recent events. Earlier changes are not backfilled,
and deleted/inactive asset history remains restricted. Neither audit table has automatic deletion. Retain the history alongside
machinery history pending confirmation of the company policy; no original
workbook is stored. The parsed request is temporarily kept in browser
sessionStorage until confirmation succeeds or the administrator abandons the
retry. Protect the browser session as operational data. A unique reference
makes a retry of the same request return the original report without new writes;
a different request using the reference is rejected. After an interrupted
confirmation, retry the same request or check import history before abandoning
it. History is not an immutable ledger against database owners or superusers.

Reconciliation revalidates under an advisory lock, a `SHARE` lock on divisions,
and `SHARE ROW EXCLUSIVE` locks on plant and division assignments. The two-second timeout limits
lock acquisition waits, not lock duration; locks remain until transaction
commit or rollback. Reads and existing-asset defect foreign-key inserts passed
isolated concurrent tests, while conflicting plant, assignment and division writes wait. The new unique index
prevents case/whitespace variants through manual entry, edits and imports.
Durations vary with database size and load; local results are not production
guarantees. Large previews also scan existing records for possible matches.

The workbook uses the unofficial `exceljs-hardened` fork, pinned at 5.1.1.
It fixes the disclosed conditional-formatting and defined-name prototype
pollution issues in upstream ExcelJS; tests exercise both crafted files. The
archive preflight remains in place. A scoped override updates Node-only archive
`minimatch` to 11.0.13; its actual glob path is tested, but the override crosses
its parent's declared major-version range and needs monitoring. The build reports
an `eval` in a bundled ASN.1/VM shim. The bundle's ASN.1 definitions use fixed
names; normal workbook round-tripping passed with a CSP disallowing unsafe-eval,
but this is not a complete security audit of the unofficial fork. Existing PDF
advisories need a separate upgrade: the current portal passes cloned elements
to html2pdf, not the string input used by its reported XSS; the reported jsPDF
filesystem issue affects Node builds, and direct AcroForm calls were not found.
This does not establish that all PDF/image inputs are safe. Existing `ws`
advisories affect its Node implementation; the portal's browser realtime client
uses the native WebSocket. Keep its update, the PDF upgrade and unrelated
development dependency advisories separate from this release.

To roll back, restore the previous portal deployment, then apply
`20261216_plant_reconciliation_rollback.sql` followed by
`20261216_plant_import_rollback.sql`. This removes the new RPCs but retains the
unique index, restricted executor role, audit triggers, restricted audit tables,
records and assignments.
Do not reapply the initial reconciliation SQL unchanged after rollback: it
creates objects intentionally retained; prepare and review a forward migration.
Review any imported records separately rather than deleting them as rollback.

## Migration history and `supabase db push`

**Do not run `supabase db push` (or `db pull`/`migration repair`) from this repo** until the migration history is
reconciled: `supabase/migrations/` holds older files, some already applied manually in the SQL Editor and not recorded in
the remote history, and one historical file is redacted and must never be executed. Apply SQL only by running reviewed
files from `supabase/sql/` in the SQL Editor.

## Notes

- Secrets live only in Supabase (Edge Function secrets / Vault). Never commit them.
- The legacy service_role JWT that was committed in `20260105_defect_notifications.sql` is redacted in the working
  tree but remains in Git history; see `docs/RETIREMENT.md` for current status.
- Docs moved from the old testbranch folder describe historical steps; where a command differs, this file wins.
  Path mapping: `production/supabase/migrations` → `supabase/sql/notifications`,
  `production/hardening` → `supabase/sql/hardening` + `docs/`, `testing-validation` → `supabase-testing` +
  `supabase/sql/testing` + `scripts/testing`.
