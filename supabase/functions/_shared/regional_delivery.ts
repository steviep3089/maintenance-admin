type RpcResult = { data: unknown; error: unknown }
type DeliveryClient = {
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<RpcResult>
}

export async function deliverRegionalNotification(
  client: DeliveryClient,
  requestId: string,
  emails: string[],
  send: (email: string) => Promise<void>,
): Promise<{ sent: number; unresolved: number }> {
  let sent = 0
  let unresolved = 0
  for (const email of [...new Set(emails.map((value) => value.trim().toLowerCase()))]) {
    const claim = await client.rpc('claim_regional_notification_delivery', {
      p_request_id: requestId, p_email: email,
    })
    if (claim.error || !claim.data || typeof claim.data !== 'object') {
      throw new Error('Notification delivery claim failed')
    }
    const result = claim.data as { state?: unknown; token?: unknown }
    if (result.state === 'sent') continue
    if (result.state === 'sending' || result.state === 'unknown') {
      unresolved++
      continue
    }
    if (result.state !== 'claimed' || typeof result.token !== 'string') {
      throw new Error('Invalid notification delivery claim')
    }
    let state: 'sent' | 'unknown' = 'sent'
    try {
      await send(email)
    } catch {
      state = 'unknown'
      unresolved++
    }
    const finish = await client.rpc('finish_regional_notification_delivery', {
      p_request_id: requestId, p_email: email, p_token: result.token, p_state: state,
    })
    if (finish.error || finish.data !== true) throw new Error('Notification delivery result could not be recorded')
    if (state === 'sent') sent++
  }
  return { sent, unresolved }
}
