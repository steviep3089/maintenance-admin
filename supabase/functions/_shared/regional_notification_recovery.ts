type RpcClient = {
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>
}

export async function reviewNotificationDelivery(
  client: RpcClient,
  input: { actorId: string; requestId: string; email: string; action: 'mark_sent' | 'retry'; note: string },
  send: (email: string, subject: string, html: string) => Promise<void>,
): Promise<'sent' | 'unknown'> {
  const review = await client.rpc('review_regional_notification_delivery', {
    p_actor_id: input.actorId, p_request_id: input.requestId, p_email: input.email,
    p_action: input.action, p_verified: true, p_note: input.note,
  })
  if (review.error || !review.data || typeof review.data !== 'object') {
    throw new Error('Notification review could not be recorded')
  }
  const claim = review.data as { state?: unknown; token?: unknown; subject?: unknown; html?: unknown }
  if (input.action === 'mark_sent' && claim.state === 'sent') return 'sent'
  if (input.action !== 'retry' || claim.state !== 'claimed' || typeof claim.token !== 'string' ||
      typeof claim.subject !== 'string' || typeof claim.html !== 'string') {
    throw new Error('Invalid notification recovery claim')
  }
  let state: 'sent' | 'unknown' = 'sent'
  try {
    await send(input.email, claim.subject, claim.html)
  } catch {
    state = 'unknown'
  }
  const finish = await client.rpc('finish_regional_notification_delivery', {
    p_request_id: input.requestId, p_email: input.email, p_token: claim.token, p_state: state,
  })
  if (finish.error || finish.data !== true) throw new Error('Notification recovery outcome could not be recorded')
  return state
}
