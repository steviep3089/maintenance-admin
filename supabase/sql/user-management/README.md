# Regional routing cutover and rollback

These scripts have only been exercised against isolated test databases. Do not
apply them to production without a separately approved release.

## Cutover

1. Back up the database and record the deployed application and function
   versions. Pause manual Drive saves during the function and application
   transition.
2. Apply `20261218_regional_routing.sql`, then
   `20261219_regional_drive_jobs.sql`. The first migration initially mirrors
   regional administrator assignments into the recipient list. Assignment and
   role changes remain mirrored until finalization; recipient editing is blocked.
   Existing regions retain the existing global Drive destination. New regions
   have no implicit fallback.
3. Deploy the matching functions and compatible application together. In
   particular, the new Drive function requires the matching application:
   older clients do not identify the defect. Deploy the notification function
   before finalizing recipients.
4. Verify the migration, access controls, existing recipients, Drive folder
   permissions, and simulated integrations. With an authorized operator and
   separately approved production release, invoke
   `public.finalize_regional_routing_cutover()` as the service role. Thereafter
   recipient lists are authoritative and no longer follow administrator access.
   Enable configuration editing and resume manual saves.

## Rollback

The data-preserving rollback disables recipient and Drive configuration writes
but deliberately retains the new delivery functions, tables, history, existing
assignments and all-region propagation. It refuses to run while a Drive save is
unfinished. Reconcile uncertain notifications and Drive saves before rollback;
do not delete Drive files or discard incomplete job payloads to force it through.
Before finalization, the legacy-recipient bridge continues tracking assignment
changes after rollback. After finalization, the authoritative recipient list is
retained unchanged. Rollback also revokes service-role access to finalization.

Keep the compatible application and new notification and Drive functions in
place. The old notification function cannot represent external recipients or
non-administrator recipients without changing permissions, and the old Drive
client cannot identify the defect's region. Reverting those components would
therefore lose routing or break saves. Restore configuration-write grants only
as part of a reviewed roll-forward.

After finalization, the recovery sequence is:

1. Pause manual Drive saves and recipient or destination changes. Do not enable
   a general maintenance mode that blocks mobile defect reporting.
2. Reconcile uncertain notifications and all unfinished Drive jobs. The
   rollback intentionally fails while any Drive job is unfinished.
3. Apply the configuration-freeze rollback and retain the compatible
   application, delivery functions and routing tables. Check that the retained
   recipient and destination settings match the pre-freeze snapshot.
4. Investigate and roll forward to a reviewed compatible application and
   function release. Re-enable configuration writes only as part of that
   reviewed change; do not restore the old notification or Drive functions
   merely to make the earlier application work.

The isolated routing tests verify that finalized external recipients and
regional destinations survive the freeze, and that already-sent notification
claims remain deduplicated. This does not verify production email or Drive
delivery, or make an incompatible earlier application safe to restore.

## Previous application and function recovery

The pre-cutover production application is Vercel deployment
`dpl_gNrpN2GELM1JDHb28g6SNM5PPF35`. An operator can use Vercel's
`rollback` command with that deployment ID to restore its production alias,
but only after the compatibility checks below. Inspect the deployment and
confirm the target project and alias first; do not promote a synthetic preview.

The previously deployed function sources and their dependencies were captured
as separate encrypted archives: `create-user` v51, `list-users` v35,
`notify-defect` v32 and `upload-drive` v22. The archives and database backups
are in the restricted local pre-cutover backup directory. Windows DPAPI binds
these files to the Windows user profile that created them; loss of that profile
can make them unrecoverable. Do not commit them, their decrypted contents, or
credentials. The four functions had gateway JWT verification disabled and
authenticate inside their handlers; preserve that setting when restoring them.

To restore a function, decrypt only its archive under that Windows profile into
a restricted temporary directory. First verify that the backup directory is
restricted to the recovery operator and SYSTEM and that new directories inherit
those restrictions. For example, for `create-user`:

```powershell
$base = Join-Path $env:USERPROFILE '.copilot\private-backups\maintenance-20261219-precutover'
$stage = Join-Path $base 'restore-create-user'
if (Test-Path -LiteralPath $stage) { throw 'Recovery staging directory already exists' }
New-Item -ItemType Directory -Path $stage | Out-Null
Add-Type -AssemblyName System.Security
$zip = Join-Path $stage 'source.zip'
$plain = $null
try {
  $encrypted = [IO.File]::ReadAllBytes((Join-Path $base 'edge-create-user-v51.zip.dpapi'))
  $plain = [Security.Cryptography.ProtectedData]::Unprotect(
    $encrypted, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [IO.File]::WriteAllBytes($zip, $plain)
  Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $stage 'functions')
} finally {
  if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
  if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
}
```

The extracted files remain sensitive; remove the staging directory after use.
Inspect the captured `index.ts` and `_shared` dependencies. Put the exact
captured sources into a reviewed recovery
commit on a clean `master` worktree, then deploy that function with the guarded
`scripts\deploy\deploy-live.ps1` command. The guard checks the project,
function, branch, clean worktree and explicit confirmation. Each archive
captures its own dependency graph: do not assume identically named shared files
from different archives are interchangeable. Verify the resulting deployed
version and authentication settings, then remove plaintext temporary copies
according to the local security policy. Never use `--prune` or redeploy unrelated
functions.

Before reverting any application or function, pause manual Drive saves and
reconcile all incomplete or uncertain Drive jobs and notification deliveries.
Before finalization, the legacy-recipient bridge continues following
administrator assignments; verify it and compare current recipients and Drive
configuration before switching compatible components together. After
finalization, a previous application or function is not a generally safe
rollback: external or non-administrator recipients and regional Drive
destinations cannot be represented by the old routing. Do not revert them until
the current configuration has been preserved, compatibility and continued
delivery have been explicitly established, and operators have approved the
recovery sequence. Otherwise retain the compatible release and use the
configuration-freeze rollback or a reviewed roll-forward.

The targeted isolated rehearsal restored affected application tables, ownership,
ACLs, policies, triggers, selected function definitions and supporting objects.
It compared existing data and metadata, and exercised both migrations and the
configuration-freeze rollback before and after finalization. Local role
memberships were reconstructed with equivalent membership options, not original
grantor provenance.

The official Supabase CLI stack also applied a synthetic baseline and both
release migrations. Local routing compatibility and the actual rollback were
tested there. Vault encryption and decryption used a synthetic local secret;
`pg_net` called only the local Supabase gateway, which returned HTTP 404 because
no local Edge Function was served. No email or external endpoint was reached.
The local stack used `pg_net` 0.20.4 while production uses 0.19.5, so this
verifies the compatible request path, not the exact production extension
version. The production Vault secret and encryption root key were not copied
into the local environment.

These rehearsals do not constitute a full-platform restore. The managed backup
and logical archives are not a verified full-platform restore, and database
backups do not contain Storage object bytes or deployed functions.

Drive jobs store the original PDF privately until all destinations confirm;
completion clears that payload and retains the prior file reference and delivery
history. A changed defect region or status blocks completion and requires
administrator investigation. Never retry by creating a separate report until
the incomplete save and any files already created have been reconciled.
