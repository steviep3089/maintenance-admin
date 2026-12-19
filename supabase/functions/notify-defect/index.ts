import { verifySignedRequest } from "../_shared/signed_request.ts"
import { runNotificationOnce } from "../_shared/notification_dedup.ts"
import { sendNotificationEmail } from "../_shared/notification_smtp.ts"
import { getDefectNotificationSafety } from "../_shared/notification_safety.ts"
import { parseDivisionId } from "../_shared/defect_recipients.ts"
import { findRegionalRecipientEmails } from "../_shared/regional_recipients.ts"
import { deliverRegionalNotification } from "../_shared/regional_delivery.ts"
import { escapeHtml } from "../_shared/html.ts"
import { createNotificationAdminClient } from "../_shared/notification_supabase.ts"
import { getNotificationSigningKey } from "../_shared/notification_signing_key.ts"

const SIGNING_KEY = getNotificationSigningKey(
  Deno.env.get('DEFECT_WEBHOOK_SIGNING_KEY'),
  Deno.env.get('DEFECT_WEBHOOK_SECRET'),
)

class EmailDeliveryError extends Error {}

Deno.serve(async (req: Request) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type, x-request-id, x-timestamp, x-signature',
  }

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  // Only the database trigger caller may call this function.
  // Authenticate using an HMAC-SHA256 signed request (no raw secrets in headers).
  if (!SIGNING_KEY) {
    console.error('DEFECT_WEBHOOK_SIGNING_KEY is not configured; rejecting request')
    return new Response(
      JSON.stringify({ success: false, error: 'Service unavailable' }),
      { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    )
  }

  const auth = await verifySignedRequest(req, {
    signingKey: SIGNING_KEY,
    expectedPathAndQuery: '/functions/v1/notify-defect',
    expectedRuntimePathAndQuery: '/notify-defect',
  })
  if (!auth.ok) {
    const body = await auth.denied.text()
    return new Response(body, {
      status: auth.denied.status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    })
  }

  let supabase
  try {
    supabase = createNotificationAdminClient()
  } catch {
    console.error('Notification database credentials are not configured')
    return new Response(
      JSON.stringify({ success: false, error: 'Service unavailable' }),
      { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    )
  }

  try {
    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(auth.verified.bodyText)
    } catch {
      return new Response(
        JSON.stringify({ success: false, error: 'Invalid request body' }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      )
    }
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return new Response(
        JSON.stringify({ success: false, error: 'Invalid request body' }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      )
    }
    const defect = parsedBody as Record<string, unknown>
    if (typeof defect.id !== 'string' || defect.id.length === 0) {
      return new Response(
        JSON.stringify({ success: false, error: 'Invalid request body' }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      )
    }

    const safety = getDefectNotificationSafety({
      allowDryRun: Deno.env.get('ALLOW_DRY_RUN'),
      defectEmailsEnabled: Deno.env.get('DEFECT_EMAILS_ENABLED'),
    }, defect)
    const processing = await runNotificationOnce(
      supabase,
      'notify-defect',
      auth.verified.requestId,
      async () => {
    // A defect without a valid division is never sent to all recipients.
    const divisionId = parseDivisionId(defect.division_id)
    const priority = typeof defect.priority === 'number' ? defect.priority : 0
    if (!divisionId) {
      if (safety.dryRun) return new Response(
        JSON.stringify({ success: true, message: 'Dry run: no valid region', sent: 0, total: 0 }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      )
      const { error } = await supabase.rpc('record_unrouted_notification', {
        p_request_id: auth.verified.requestId, p_division_id: null,
        p_priority: priority, p_reason: 'no_valid_region',
      })
      if (error) throw new Error('Could not record unrouted notification')
      throw new Error('Defect has no valid region; notification requires review')
    }

    const recipientResult = await findRegionalRecipientEmails({
      getRecipients: async (id) => {
        const recipients: Array<{ user_id: string | null; email: string | null }> = []
        for (let offset = 0; ; offset += 500) {
          const { data, error } = await supabase.from('regional_notification_recipients')
            .select('user_id,email').eq('division_id', id).order('id').range(offset, offset + 499)
          if (error || !data) return { data: null, error: error || new Error('Invalid recipient response') }
          recipients.push(...data)
          if (data.length < 500) return { data: recipients, error: null }
        }
      },
      getUser: (id) => supabase.auth.admin.getUserById(id),
    }, divisionId)
    const recipientEmails = recipientResult.emails

    if (recipientResult.invalid > 0 && recipientEmails.length > 0 && !safety.dryRun) {
      const { error } = await supabase.rpc('record_unrouted_notification', {
        p_request_id: auth.verified.requestId, p_division_id: divisionId,
        p_priority: priority, p_reason: 'invalid_recipients',
      })
      if (error) throw new Error('Could not record invalid recipient configuration')
    }

    if (recipientEmails.length === 0) {
      console.warn('No configured active regional recipients; notification skipped')
      if (safety.dryRun) return new Response(
        JSON.stringify({ success: true, message: 'Dry run: no eligible recipients', sent: 0, total: 0 }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      )
      const { error } = await supabase.rpc('record_unrouted_notification', {
        p_request_id: auth.verified.requestId, p_division_id: divisionId,
        p_priority: priority, p_reason: 'no_recipients',
      })
      if (error) throw new Error('Could not record unrouted notification')
      throw new Error('No configured active regional recipients; notification requires review')
    }

    // Determine urgency based on priority
    const isUrgent = priority === 1 || priority === 2
    const priorityLabels: Record<number, string> = {
      1: 'Dangerous',
      2: 'Major',
      3: 'Routine',
      4: 'Minor',
      5: 'Cosmetic',
      6: 'Improvement / Preventative maintenance'
    }
    const priorityLabel = priorityLabels[priority] || 'Unknown'
    const priorityColors: Record<number, string> = {
      1: '#ff4d4d',
      2: '#ff944d',
      3: '#ffd24d',
      4: '#4da6ff',
      5: '#d9d9d9',
      6: '#3cb371'
    }
    const priorityColor = priorityColors[priority] || '#666'

    // Build email subject
    const safeTitleForSubject = String(defect.title ?? '').replace(/[\r\n]+/g, ' ')
    const subject = isUrgent
      ? `🚨 URGENT: ${priorityLabel} Defect Reported - ${safeTitleForSubject}`
      : `📋 New ${priorityLabel} Defect Reported - ${safeTitleForSubject}`

    // Build email body
    const urgencyText = isUrgent
      ? '<p style="color: #ff0000; font-weight: bold; font-size: 18px;">⚠️ This defect requires your URGENT ATTENTION</p>'
      : '<p style="color: #666; font-size: 16px;">This defect requires your attention.</p>'

    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
          .container { max-width: 600px; margin: 0 auto; padding: 20px; }
          .header { background: ${priorityColor}; color: ${priority <= 2 ? '#fff' : '#333'}; padding: 20px; border-radius: 8px 8px 0 0; }
          .content { background: #f9f9f9; padding: 20px; border-radius: 0 0 8px 8px; }
          .field { margin: 15px 0; }
          .label { font-weight: bold; color: #555; }
          .value { margin-top: 5px; }
          .footer { margin-top: 20px; padding-top: 20px; border-top: 1px solid #ddd; font-size: 12px; color: #666; }
          .button { display: inline-block; background: #007aff; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; margin-top: 15px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1 style="margin: 0;">New Defect Reported</h1>
          </div>
          <div class="content">
            ${urgencyText}
            
            <div class="field">
              <div class="label">Priority:</div>
              <div class="value" style="color: ${priorityColor}; font-weight: bold; font-size: 18px;">${priorityLabel} (Priority ${escapeHtml(defect.priority)})</div>
            </div>

            <div class="field">
              <div class="label">Asset:</div>
              <div class="value">${escapeHtml(defect.asset)}</div>
            </div>

            <div class="field">
              <div class="label">Title:</div>
              <div class="value"><strong>${escapeHtml(defect.title)}</strong></div>
            </div>

            <div class="field">
              <div class="label">Description:</div>
              <div class="value">${escapeHtml(defect.description)}</div>
            </div>

            <div class="field">
              <div class="label">Category:</div>
              <div class="value">${escapeHtml(defect.category)}</div>
            </div>

            <div class="field">
              <div class="label">Submitted By:</div>
              <div class="value">${escapeHtml(defect.submitted_by)}</div>
            </div>

            <div class="field">
              <div class="label">Status:</div>
              <div class="value">${escapeHtml(defect.status)}</div>
            </div>

            <a href="https://maintenance-admin.vercel.app" class="button">View in Admin Portal</a>

            <div class="footer">
              <p>This is an automated notification from the Maintenance Portal.</p>
              <p>Defect ID: ${escapeHtml(defect.id)}</p>
            </div>
          </div>
        </div>
      </body>
      </html>
    `

    if (safety.dryRun) {
      console.warn('Dry run enabled; skipping defect notification emails')
      return new Response(
        JSON.stringify({ success: true, message: 'Dry run: notification skipped', sent: 0, total: recipientEmails.length }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      )
    }

    const { error: eventError } = await supabase.rpc('record_regional_notification_event', {
      p_request_id: auth.verified.requestId,
      p_defect_id: defect.id,
      p_division_id: divisionId,
      p_subject: subject,
      p_html: html,
    })
    if (eventError) throw new Error('Could not record notification for recovery')

    const delivery = await deliverRegionalNotification(
      supabase, auth.verified.requestId, recipientEmails,
      (email) => sendNotificationEmail(email, subject, html),
    )
    if (delivery.unresolved > 0) {
      throw new EmailDeliveryError('One or more notification deliveries require review')
    }

    return new Response(
      JSON.stringify({ 
        success: true, 
        sent: delivery.sent,
        total: recipientEmails.length
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    )
      },
    )

    if (processing.kind === 'duplicate') {
      return new Response(
        JSON.stringify({ success: true, duplicate: true }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      )
    }
    if (processing.kind === 'database-error') {
      console.error('Notification request state could not be updated')
      return new Response(
        JSON.stringify({ success: false, error: 'Service unavailable' }),
        { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      )
    }
    if (processing.kind === 'processing-error') {
      console.error('Defect notification processing failed')
      return new Response(
        JSON.stringify({
          success: false,
          error: processing.error instanceof EmailDeliveryError
            ? 'Notification delivery failed'
            : 'Notification processing failed',
        }),
        {
          status: processing.error instanceof EmailDeliveryError ? 502 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      )
    }
    return processing.value
  } catch (error) {
    console.error('notify-defect request failed')
    return new Response(
      JSON.stringify({ success: false, error: 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    )
  }
})
