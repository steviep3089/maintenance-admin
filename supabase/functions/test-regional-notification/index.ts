import { createMaintenanceAdminClient } from '../_shared/maintenance_admin_client.ts'
import { enforceMaintenance } from '../_shared/maintenance_guard.ts'
import { getAuthenticatedUser } from '../_shared/user_auth.ts'
import { getDefectNotificationSafety } from '../_shared/notification_safety.ts'
import { findRegionalRecipientEmails } from '../_shared/regional_recipients.ts'
import { sendNotificationEmail } from '../_shared/notification_smtp.ts'
import { sendRegionalTest } from '../_shared/regional_notification_test_send.ts'

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Content-Type': 'application/json',
}
const respond = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers })

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers })
  if (req.method !== 'POST') return respond(405, { success: false, error: 'Method not allowed' })
  try {
    const supabase = createMaintenanceAdminClient()
    const user = await getAuthenticatedUser(req, supabase)
    if (!user) return respond(401, { success: false, error: 'Unauthorized' })
    const { data: role, error: roleError } = await supabase.from('user_roles')
      .select('role').eq('user_id', user.id).maybeSingle()
    if (roleError || role?.role !== 'admin') return respond(403, { success: false, error: 'Forbidden' })
    const blocked = await enforceMaintenance(supabase, user.id, headers)
    if (blocked) return blocked
    const body = await req.json()
    if (!body || body.confirmed !== true || typeof body.divisionId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.divisionId)) {
      return respond(400, { success: false, error: 'Invalid test request' })
    }
    if (getDefectNotificationSafety({
      allowDryRun: Deno.env.get('ALLOW_DRY_RUN'),
      defectEmailsEnabled: Deno.env.get('DEFECT_EMAILS_ENABLED'),
    }, {}).dryRun) return respond(503, { success: false, error: 'Email delivery is disabled' })
    const recipients = await findRegionalRecipientEmails({
      getRecipients: async (id) => {
        const { data, error } = await supabase.from('regional_notification_recipients')
          .select('user_id,email').eq('division_id', id).order('id').limit(201)
        if (error || !data || data.length > 200) return { data: null, error: error || new Error('Invalid recipient count') }
        return { data, error: null }
      },
      getUser: (id) => supabase.auth.admin.getUserById(id),
    }, body.divisionId)
    if (!recipients.emails.length || recipients.invalid) {
      return respond(400, { success: false, error: 'No valid recipient configuration' })
    }
    const result = await sendRegionalTest(recipients.emails, (email) => sendNotificationEmail(
      email, 'Maintenance: test regional defect notification',
      '<p>This is a test of the regional defect notification configuration. No defect is being reported.</p>',
    ))
    return respond(200, { success: result.uncertain.length === 0, ...result })
  } catch (error) {
    console.error('Regional test notification failed', error)
    return respond(500, { success: false, error: 'Could not complete the test notification' })
  }
})
