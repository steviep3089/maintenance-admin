# Deployment — single source of truth

`maintenance-admin` is the ONLY place Maintenance Edge Functions are deployed from.
The old `maintenance-admin-testbranch` folder is an archive: never deploy from it.

## Layout

| Path | Purpose |
|---|---|
| `supabase/functions/` | The LIVE functions + `_shared/`. Only deployable folder. |
| `supabase/config.toml` | `verify_jwt=false` for the allow-listed functions (auth is done in each handler). No `project_id`. |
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

Safeguards: allow-list of function names, hard-coded LIVE ref and explicit `--remote` (ignores `supabase/.temp`),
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
Asset ID and at least one division are required; the description,
serial number, registration, combined machine identifier, supplier and plant type are optional. Text is recommended for identifiers:
Excel may already have discarded leading zeros or significant digits from numeric
cells. Simple numeric zero-padding and fixed-decimal formats are supported;
ambiguous formats and unsafe precision are flagged for administrator review.
Reliably representable numeric cells are converted to text automatically and
listed in an optional review. Excel may already have removed leading zeros or
formatting; those cannot be reconstructed. Existing
division names are matched without regard to case, and repeated names on a row
are assigned only once. New divisions are created only after an administrator
accepts the staged reconciliation and confirms an import that uses them. Files are limited
to 2 MB and 500 data rows; formulas are rejected. The original distributed
template remains compatible. The download fetches the
division list afresh; workbook copies are snapshots and should be re-downloaded
if the divisions change. The original five-column, seven-column and new
eight-column templates are supported. Recognised, unambiguous columns are mapped automatically;
missing optional columns do not prevent review. Administrators can inspect and
change the mappings. Missing required or ambiguous recognised columns require review.
When a register has multiple eligible worksheets, the administrator must
select the intended sheet; the Guide sheet is never imported.
Unclassified `Machine` and standalone `Machine Reg` columns map to the combined
identifier without guessing whether they are registrations or serial numbers.
When both separate registration and serial columns are supplied, they remain
separate. Existing template columns retain their original meaning. Region values are reconciled per upload.
Unique exact matches in the available catalogues are accepted automatically and
recorded as automatic matches in the existing reconciliation audit. They can be
reviewed and changed before confirmation; ambiguous names are never auto-linked.
The guided review offers a single-decision card and a searchable, paginated
list; leaving or returning to a step retains the reviewed choices. Unmatched regions can be linked to another searchable division, staged
for creation under the existing `divisions` structure, or disregarded/deferred.
Non-exact suggestions may use spelling or shared name components, but never link
automatically; the administrator must decide whether the areas are the same.
The importer does not infer geographic equivalence. Proposed names are checked
again for exact and near-name conflicts
at final confirmation. No division or catalogue entry is created during preview;
selected proposals are created in the same transaction as the import and included
in its permanent audit report. Gang, unnamed, Order Type,
Business and employee-name columns cannot be mapped and are not included in
confirmation or audit records. Formulas anywhere in the import sheet are rejected.
Only mapped values are sent to the server. Suppliers and plant types use the
existing administrator-managed catalogues and the same per-upload reconciliation
choices: link an existing value, create a reviewed new value, leave the field
blank/disregard it, or defer the affected rows. Matching ignores case and
surrounding whitespace; plant type matching also normalizes spaces, underscores
and slash separators, so register variants such as `Tanker_Bowser` resolve to
the catalogue name `Tanker / Bowser`. Potential spelling conflicts require
explicit review before a separate entry can be created. Existing machinery is
not backfilled.

The combined identifier is stored separately from existing registration and
serial fields, which are neither reclassified nor merged. The existing Contracts
lookup currently returns only `asset_no`, `serial_no` and `machine_reg`; a
separately reviewed Contracts integration must extend its signed lookup and
client search to include `machine_identifier`. Checksheet fields that require a
known registration or serial number should display N/A when unavailable, not
copy an unclassified identifier into either field or store N/A as a value.
Future Contracts integration must filter machinery by the user's assigned
regions, include machinery assigned to multiple regions, and return each
machine only once. This filtering has not yet been implemented in Contracts.
No Contracts or mobile deployment is part of this change.

The machinery review lists automatic numeric conversions for optional checking.
Missing Asset IDs require administrator approval of an available registration,
serial number or combined identifier, a manually entered ID, or explicit
exclusion. The proposed ID is checked against existing records and the workbook;
the database checks again when saving. The chosen value does not change the
classification or content of the original identifier. Missing IDs, duplicate or possible matching records, and other errors
are grouped separately. Issue counts distinguish decisions from affected rows;
optional numeric conversion reviews are not counted as outstanding decisions.
Records can be searched and paged. The final confirmation
summarises selected changes, additions and exclusions and links excluded rows
back to review. Counts are based on the preview and are revalidated on saving.
The final confirmation is a separate step, and no data is written while
moving through the review screens.

Known workbook and mapping problems include correction guidance; unexpected
failures do not display raw technical errors. Failed previews retain the
current review where possible. After an uncertain confirmation, check import
history using the displayed import reference before explicitly retrying the
same request or abandoning it. This is an import-history reference, not a
correlated error-log reference; failures that cannot be traced through existing
records do not display an invented error reference. No new diagnostic service,
workbook logging or notification emails are added by this interface.

New divisions become visible through the existing authenticated `divisions`
read policy and appear in normal Maintenance division selectors and reports.
Creation does not add `user_divisions` assignments or change any user's access;
division-specific defect notifications continue to go only to active admins
explicitly assigned to that division. Existing plant/division RLS remains in
force. The Contracts lookup reads active plant asset identifiers through its
existing signed, rate-limited endpoint and does not use the proposed division
name as an access grant or filter. Division creation therefore changes the
shared Maintenance division list and can affect reports for assets explicitly
assigned to it, but does not expand Contracts lookup access by itself. Review
business ownership and notification-recipient assignments separately before
using a new division operationally.

Existing matches are excluded by default. Each description, serial number,
registration, supplier and plant type can be retained, accepted, edited or
disregarded. Populated fields cannot be replaced with blanks. An empty description becomes the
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

Run `node --test scripts\plant-import.test.mjs scripts\plant-identifiers.test.mjs scripts\plant-machine-identifier-db.test.mjs`
and `npm run build` before a release. After separate approval, check for collisions using the exact
`lower(regexp_replace(asset_code, '^[[:space:]]+|[[:space:]]+$', '', 'g'))`
expression. Resolve collisions through a separately approved, auditable process;
never delete or merge history automatically. Apply
`supabase/sql/plant-import/20261216_plant_import.sql`, then
`supabase/sql/plant-import/20261216_plant_reconciliation.sql`, then
`supabase/sql/plant-import/20261217_plant_register_fields.sql`, then
`supabase/sql/plant-import/20261218_plant_machine_identifier.sql` explicitly before
releasing the portal; never use `db push`. On an installation that already has
the first three migrations, apply only the fourth. The unique index also protects
manual inserts and edits. Index creation takes a table lock and fails the whole
reconciliation SQL transaction if a collision appears. Plan a maintenance
window and recheck immediately beforehand. Isolated PostgreSQL 17 tests covered
concurrent allocation, confirmation retries and conflicting manual Asset IDs;
repeat these checks on a representative non-production environment before release.
In-memory PGlite tests do not establish multi-session concurrency.

The guided duplicate-resolution release also requires
`supabase/sql/plant-import/20261219_plant_duplicate_selection.sql`, after the
identifier and allocator-removal migrations and before deploying its portal.
Run `node --test scripts\plant-duplicate-groups.test.mjs` as well. Rehearse the
migration and its adjacent rollback with the authorised deployment role on a
representative non-production database. The migration preserves existing role
memberships and validates selected rows separately from excluded source rows;
the existing unique index, transaction locks, RLS and administrator checks
remain in force. It records source rows, original mapped cells, existing
comparison values and resolution decisions in import history and exports.
Reports are operational data, not a stored copy of the workbook.

Before rolling back, resolve pending confirmations and return to a portal
version that does not call `confirm_plant_import_with_duplicates`; then apply
`20261219_plant_duplicate_selection_rollback.sql`. It retains machinery,
assignments and historical reports, including duplicate-resolution metadata,
but restores the earlier confirmation behavior that rejects duplicate Asset IDs
even when one source row is excluded. Rollback does not undo imports. Do not
deploy or run either SQL script without separate production authorisation.

Formatting-tolerant automatic consolidation additionally requires
`20261220_plant_duplicate_refinement.sql` after the duplicate-selection
migration and before its portal release. It compares only approved formatting
differences while retaining the original source values in history. Rehearse the
adjacent rollback before release. Rollback retains historical reports but
restores exact-only automatic validation, so first return to a compatible portal
and resolve pending confirmations. Neither script is authorised for production
until separately approved.

Persistent import mappings require `20261221_plant_import_mappings.sql` after
the duplicate-refinement migration and before deploying the portal. The
confirmation wrapper saves explicitly selected mappings atomically with the
confirmed import, including reviews with no selected machinery. Approved
non-exact links are remembered by default unless the administrator chooses
"Apply to this upload only"; previews and cancelled reviews never write
mappings. Only administrators can read
or manage mappings, and management changes are recorded separately. Existing
exact catalogue names take precedence. Saved targets that are missing or
ambiguous must be reviewed. The current catalogues have no active-status flag.
The portal automatically uses the existing Contracting profile, creating it
through the existing administrator-only RPC if necessary. Saved mappings and
their audit events remain scoped to that profile. Previous reconciliation
decisions can be individually approved in Manage import mappings; they are
not automatically converted into saved mappings.
Rehearse the migration and adjacent rollback before a separately authorised
release. Rollback requires the previous portal first and retains mapping data,
events and history. Reapplying after rollback requires a reviewed forward
script because those tables are intentionally retained.

The prepared `20261222_plant_import_mapping_reapproval.sql` additionally permits
an explicitly approved replacement of a saved mapping in the same transaction
as confirmation. It checks the previously observed target and update time to
reject stale changes. Mapping management performs the same check when an
administrator chooses to create, amend or remove a mapping. The checked endpoint retains the
existing administrator and maintenance-mode checks and writes the same audit
events. Direct authenticated access to the unchecked management endpoint is
revoked; existing browser tabs must reload after deployment to manage mappings.
Before applying the adjacent rollback, resolve pending confirmations and return
to the previous portal. The rollback restores the old management endpoint and
retains mapping records, audit events and confirmed imports.

The subsequent `20261218_remove_asset_id_generation.sql` removes the allocator
RPC and its sequence without modifying existing records or historical reports.
Rehearse it with the authorised deployment role and deploy it alongside the
updated portal; the previous portal's generation controls will no longer work.
Do not restore the allocator when rolling back the portal. A rollback to a
compatible portal or a reviewed forward fix must keep generation disabled.
The `plant-identifier-recovery-20261218` tag contains a tested recovery based on
the previous portal with generation removed. If needed, restore its
`src/App.jsx` and `src/PlantBulkImport.jsx` into a clean release branch, review
the diff, then commit and deploy the portal. It supports manually entered IDs
and exclusions but does not include the newer identifier suggestions or compact
presentation. Leave the allocator-removal migration in place.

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
The combined-identifier migration and rollback temporarily obtain the executor
membership needed to manage its owned confirmation function. They restore and
verify the deployment role's original membership grants and options; the
migration also restores and verifies the original public-schema grants.
The reconciliation transaction may add explicitly approved divisions, suppliers
and plant types and updates the same asset UUID, never deletes/recreates it.
Division creation uses the existing RLS-authorized `divisions` table. The wrapper
is `SECURITY INVOKER`, checks administrator and maintenance-mode status, and
does not grant access or insert `user_divisions` rows. The transaction holds a
short-lived lock on `divisions` while rechecking names and creating selected
entries; the configured two-second `lock_timeout` limits waiting to acquire a
lock, not how long a successful transaction holds it. Existing Maintenance
division writes may wait during confirmation. Audit triggers retain server time, actor, old/new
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
it. Resolve pending confirmations before deploying the register-fields
migration: a pre-deployment snapshot may no longer match the extended record
shape. If a pending retry is rejected after upgrade, check import history before
abandoning it and preparing a fresh preview. History is not an immutable ledger
against database owners or superusers.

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

To roll back the combined identifier changes, restore the previous portal
deployment, then use `20261218_plant_machine_identifier_rollback.sql`. This
rollback refuses to run if any combined identifiers have been recorded; preserve
those values and agree a separate migration before proceeding. Run it with a
deployment role that can temporarily obtain the existing executor role; do not
change the owner of the confirmation function or unrelated objects.

To roll back the earlier catalogue changes, first roll back the combined
identifier changes as above, then apply
`20261217_plant_register_fields_rollback.sql` to restore the previous import
functions while retaining the supplier/type columns, catalogues and data. A
reviewed forward migration is required before reapplying the new functions,
because the catalogue objects are intentionally retained. The restored earlier
reconciliation functions also restore their previous behaviour of allowing an
administrator to clear optional values. To remove the entire
original import feature as well, apply `20261216_plant_reconciliation_rollback.sql` followed by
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
