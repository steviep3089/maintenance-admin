import { createMaintenanceAdminClient } from '../_shared/maintenance_admin_client.ts'
import { enforceMaintenance } from '../_shared/maintenance_guard.ts'
import { getAuthenticatedUser } from '../_shared/user_auth.ts'
import { getDefectNotificationSafety } from '../_shared/notification_safety.ts'
import { reviewNotificationDelivery } from '../_shared/regional_notification_recovery.ts'
import { sendNotificationEmail } from '../_shared/notification_smtp.ts'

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
    if (!body || typeof body !== 'object' || typeof body.requestId !== 'string' ||
        typeof body.email !== 'string' || body.email !== body.email.trim().toLowerCase() ||
        !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(body.email) ||
        !['mark_sent', 'retry'].includes(body.action) || body.verified !== true ||
        typeof body.note !== 'string' || body.note.trim().length < 3 || body.note.length > 500) {
      return respond(400, { success: false, error: 'Invalid review' })
    }
    if (body.action === 'retry' && getDefectNotificationSafety({
      allowDryRun: Deno.env.get('ALLOW_DRY_RUN'),
      defectEmailsEnabled: Deno.env.get('DEFECT_EMAILS_ENABLED'),
    }, {}).dryRun) {
      return respond(503, { success: false, error: 'Email delivery is disabled' })
    }
    const state = await reviewNotificationDelivery(supabase, {
      actorId: user.id, requestId: body.requestId, email: body.email,
      action: body.action, note: body.note.trim(),
    }, sendNotificationEmail)
    return respond(state === 'sent' ? 200 : 502, {
      success: state === 'sent', state,
      ...(state === 'unknown' ? { error: 'Delivery remains uncertain; review before trying again' } : {}),
    })
  } catch (error) {
    console.error('Notification review failed', error)
    return respond(500, { success: false, error: 'Could not complete notification review' })
  }
})
