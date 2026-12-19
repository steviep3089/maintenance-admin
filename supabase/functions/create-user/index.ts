import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createMaintenanceAdminClient } from '../_shared/maintenance_admin_client.ts'
import { enforceMaintenance } from '../_shared/maintenance_guard.ts'
import { getAuthenticatedUser } from '../_shared/user_auth.ts'

const GMAIL_USER = Deno.env.get('GMAIL_USER')!
const GMAIL_APP_PASSWORD = Deno.env.get('GMAIL_APP_PASSWORD')!

async function sendViaGmail(to: string, subject: string, html: string) {
  const conn = await Deno.connectTls({
    hostname: "smtp.gmail.com",
    port: 465
  })

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  async function readLine(conn: Deno.TlsConn): Promise<string> {
    const buf = new Uint8Array(1024)
    const n = await conn.read(buf)
    if (!n) return ""
    return decoder.decode(buf.subarray(0, n)).trim()
  }

  async function writeLine(conn: Deno.TlsConn, line: string) {
    await conn.write(encoder.encode(line + "\r\n"))
  }

  try {
    await readLine(conn)

    await writeLine(conn, `EHLO maintenance-portal`)
    await readLine(conn)

    await writeLine(conn, `AUTH LOGIN`)
    await readLine(conn)

    const usernameB64 = btoa(GMAIL_USER)
    await writeLine(conn, usernameB64)
    await readLine(conn)

    const passwordB64 = btoa(GMAIL_APP_PASSWORD)
    await writeLine(conn, passwordB64)
    await readLine(conn)

    await writeLine(conn, `MAIL FROM:<${GMAIL_USER}>`)
    await readLine(conn)

    await writeLine(conn, `RCPT TO:<${to}>`)
    await readLine(conn)

    await writeLine(conn, `DATA`)
    await readLine(conn)

    const emailContent = [
      `From: Sitebatch Maintenance <${GMAIL_USER}>`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Content-Type: text/html; charset=utf-8`,
      ``,
      html,
      `.`
    ].join('\r\n')

    await conn.write(encoder.encode(emailContent + "\r\n"))
    await readLine(conn)

    await writeLine(conn, `QUIT`)
    await readLine(conn)

    conn.close()
    return { success: true }
  } catch (error) {
    conn.close()
    throw error
  }
}

// Validates the caller's access token and requires the admin role (fail closed).
async function authorizeAdmin(req: Request, supabase: any, corsHeaders: Record<string, string>) {
  const deny = (status: number) =>
    new Response(
      JSON.stringify({ success: false, error: status === 401 ? 'Unauthorized' : 'Forbidden' }),
      { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )

  const user = await getAuthenticatedUser(req, supabase)
  if (!user) return { userId: null, denied: deny(401) }

  const { data: roleRow, error: roleError } = await supabase
    .from('user_roles')
    .select('role')
    .eq('user_id', user.id)
    .maybeSingle()
  if (roleError) {
    console.error('Caller role lookup failed:', roleError.message)
    return { userId: null, denied: deny(403) }
  }
  if (roleRow?.role !== 'admin') return { userId: null, denied: deny(403) }

  const blocked = await enforceMaintenance(supabase, user.id as string, corsHeaders)
  if (blocked) return { userId: null, denied: blocked }

  return { userId: user.id as string, denied: null }
}

const EMAIL_PATTERN = /^[^\s@<>"',;:\\]+@[^\s@<>"',;:\\]+\.[^\s@<>"',;:\\]+$/
const ALLOWED_ROLES = ['admin', 'manager', 'user']

serve(async (req) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  }

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // Create the privileged server client only for an authorized admin caller.
    const supabase = createMaintenanceAdminClient()

    const auth = await authorizeAdmin(req, supabase, corsHeaders)
    if (auth.denied) return auth.denied

    const { email, role, redirectTo, divisions = [], otherDivisionName = "", allRegions = false } = await req.json()
    const inviteSentAt = new Date().toISOString()

    if (typeof email !== 'string' || !EMAIL_PATTERN.test(email)) {
      throw new Error('A valid email is required')
    }
    if (!ALLOWED_ROLES.includes(role)) {
      throw new Error('Invalid role')
    }
    if (typeof allRegions !== 'boolean') {
      throw new Error('Invalid regional access')
    }
    if (redirectTo !== undefined && redirectTo !== null && typeof redirectTo !== 'string') {
      throw new Error('Invalid redirectTo')
    }

    console.log('Creating user with role:', role)

    const { data: linkData, error: authError } = await supabase.auth.admin.generateLink({
      type: "invite",
      email,
      options: {
        redirectTo,
        data: {
          invited: true,
          password_set: false,
          invite_sent_at: inviteSentAt,
          inactive_due_to_non_usage: false,
          inactive_marked_at: null,
          role,
        },
      },
    })

    if (authError) {
      console.error('Auth error:', authError)
      throw authError
    }

    if (!linkData.user) {
      throw new Error('User creation failed - no user returned')
    }

    if (!linkData.properties?.action_link) {
      throw new Error('Invite link not generated')
    }

    console.log('User created in auth:', linkData.user.id)

    const { error: metadataError } = await supabase.auth.admin.updateUserById(
      linkData.user.id,
      {
        user_metadata: {
          invited: true,
          password_set: false,
          invite_sent_at: inviteSentAt,
          inactive_due_to_non_usage: false,
          inactive_marked_at: null,
          role,
        },
      }
    )

    if (metadataError) {
      console.error('Metadata update error:', metadataError)
      throw new Error(`Failed to set invite metadata: ${metadataError.message}`)
    }

    // Only insert into user_roles if role is admin or manager
    // Regular users only exist in auth.users, not user_roles
    if (role === 'admin' || role === 'manager') {
      const { data: roleData, error: roleError } = await supabase
        .from('user_roles')
        .insert({
          user_id: linkData.user.id,
          role: role
        })
        .select()

      if (roleError) {
        console.error('Role insert error:', roleError)
        console.error('Role error details:', JSON.stringify(roleError))
        // Try to delete the auth user if role insert fails
        await supabase.auth.admin.deleteUser(linkData.user.id)
        throw new Error(`Failed to assign role: ${roleError.message}`)
      }

      console.log('Role assigned successfully:', roleData)
    } else {
      console.log('Regular user - no role entry needed')
    }

    // Resolve division assignments for the invited user.
    const normalizedDivisionNames = Array.from(
      new Set(
        [
          ...((Array.isArray(divisions) ? divisions : []) as string[]),
          typeof otherDivisionName === "string" ? otherDivisionName.trim() : "",
        ]
          .map((v) => (v || "").trim())
          .filter((v) => v.length > 0)
      )
    )

    if (normalizedDivisionNames.length > 0) {
      const { data: existingDivisions, error: divisionsLoadError } = await supabase
        .from("divisions")
        .select("id, name")

      if (divisionsLoadError) {
        throw new Error(`Failed to load divisions: ${divisionsLoadError.message}`)
      }

      const existingByName = new Map(
        (existingDivisions || []).map((d) => [String(d.name).toLowerCase(), d])
      )

      const divisionIds: string[] = []

      for (const divisionName of normalizedDivisionNames) {
        const key = divisionName.toLowerCase()
        const existing = existingByName.get(key)
        if (existing?.id) {
          divisionIds.push(existing.id)
          continue
        }

        const { data: insertedDivision, error: insertDivisionError } = await supabase
          .from("divisions")
          .insert({ name: divisionName })
          .select("id, name")
          .single()

        if (insertDivisionError) {
          throw new Error(`Failed to create division \"${divisionName}\": ${insertDivisionError.message}`)
        }

        if (insertedDivision?.id) {
          existingByName.set(key, insertedDivision)
          divisionIds.push(insertedDivision.id)
        }
      }

      if (divisionIds.length > 0 && !allRegions) {
        const { error: assignmentError } = await supabase
          .from("user_divisions")
          .insert(
            divisionIds.map((divisionId) => ({
              user_id: linkData.user.id,
              division_id: divisionId,
            }))
          )

        if (assignmentError) {
          await supabase.auth.admin.deleteUser(linkData.user.id)
          throw new Error(`Failed to assign divisions: ${assignmentError.message}`)
        }
      }
    }

    if (allRegions) {
      const { error: allRegionsError } = await supabase
        .from("user_all_divisions")
        .insert({ user_id: linkData.user.id })
      if (allRegionsError) {
        await supabase.auth.admin.deleteUser(linkData.user.id)
        throw new Error('Failed to assign all-region access')
      }
    }

    const isAdmin = role === 'admin' || role === 'manager'
    const subject = isAdmin
      ? "You have been invited as an admin for the Sitebatch Maintenance Portal"
      : "You have been invited as a user for the Sitebatch Maintenance App"
    const heading = isAdmin
      ? "You have been invited as an admin for the Sitebatch Maintenance Portal"
      : "You have been invited as a user for the Sitebatch Maintenance App"
    const actionText = "Set your password"
    const actionLinkUrl = new URL(linkData.properties.action_link)
    if (redirectTo) {
      actionLinkUrl.searchParams.set("redirect_to", redirectTo)
    }
    const actionLink = actionLinkUrl.toString()

    const html = `
      <div style="font-family: Arial, sans-serif; line-height: 1.5;">
        <h2>${heading}</h2>
        <p>Please click the button below to continue:</p>
        <p>
          <a href="${actionLink}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;">
            ${actionText}
          </a>
        </p>
        <p><strong>This link expires after 24 hours.</strong> If it expires, please request a new invite.</p>
        <p>If the button does not work, copy and paste this link into your browser:</p>
        <p>${actionLink}</p>
      </div>
    `

    await sendViaGmail(email, subject, html)

    return new Response(
      JSON.stringify({ 
        success: true, 
        user: {
          id: linkData.user.id,
          email: linkData.user.email,
          role: role,
          divisions: normalizedDivisionNames,
          all_regions: allRegions,
        }
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    )

  } catch (error) {
    console.error('Exception:', error)
    
    // Return proper error messages for common cases
    let errorMessage = 'Could not create the user. Check the user list before trying again.'
    
    if (error instanceof Error && error.message.includes('already been registered')) {
      errorMessage = 'A user with this email already exists'
    }
    
    return new Response(
      JSON.stringify({ 
        success: false,
        error: errorMessage
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    )
  }
})
