import { reviewNotificationDelivery } from './regional_notification_recovery.ts'

Deno.test('manual recovery only sends after a successful claim and records uncertainty', async () => {
  const calls: string[] = []
  let recorded = ''
  const client = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.push(name)
      if (name === 'review_regional_notification_delivery') {
        if (args.p_verified !== true || args.p_actor_id !== 'admin') return Promise.resolve({ data: null, error: 'denied' })
        return Promise.resolve({ data: { state: 'claimed', token: 'token', subject: 'Subject', html: 'Body' }, error: null })
      }
      recorded = String(args.p_state)
      return Promise.resolve({ data: true, error: null })
    },
  }
  const result = await reviewNotificationDelivery(client, {
    actorId: 'admin', requestId: 'request', email: 'recipient@example.test', action: 'retry', note: 'Checked Gmail',
  }, async () => { calls.push('send'); throw new Error('Connection lost') })
  if (result !== 'unknown' || recorded !== 'unknown' || calls.join(',') !==
      'review_regional_notification_delivery,send,finish_regional_notification_delivery') {
    throw new Error('Incorrect recovery outcome')
  }
})

Deno.test('failed recovery claim never calls the mail transport', async () => {
  let sent = false
  const client = { rpc: () => Promise.resolve({ data: null, error: 'denied' }) }
  try {
    await reviewNotificationDelivery(client, {
      actorId: 'user', requestId: 'request', email: 'recipient@example.test', action: 'retry', note: 'Checked Gmail',
    }, async () => { sent = true })
    throw new Error('Expected review to fail')
  } catch (error) {
    if (sent || !(error instanceof Error) || error.message !== 'Notification review could not be recorded') throw error
  }
})
