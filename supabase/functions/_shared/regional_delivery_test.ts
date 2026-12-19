import { deliverRegionalNotification } from './regional_delivery.ts'

Deno.test('duplicate and indeterminate delivery attempts are never resent', async () => {
  const states = new Map<string, string>()
  const sent: string[] = []
  const client = {
    rpc(name: string, args: Record<string, unknown>) {
      const email = String(args.p_email)
      if (name === 'claim_regional_notification_delivery') {
        const state = states.get(email)
        if (state) return Promise.resolve({ data: { state }, error: null })
        states.set(email, 'sending')
        return Promise.resolve({ data: { state: 'claimed', token: 'token' }, error: null })
      }
      if (name === 'finish_regional_notification_delivery') {
        states.set(email, String(args.p_state))
        return Promise.resolve({ data: true, error: null })
      }
      throw new Error('Unexpected RPC')
    },
  }
  const send = async (email: string) => {
    sent.push(email)
    if (email === 'failed@example.test') throw new Error('connection lost')
  }
  const emails = ['ONE@example.test', 'one@example.test', 'failed@example.test']
  const first = await deliverRegionalNotification(client, 'defect:1', emails, send)
  const second = await deliverRegionalNotification(client, 'defect:1', emails, send)
  if (first.sent !== 1 || first.unresolved !== 1 || second.sent !== 0 || second.unresolved !== 1) {
    throw new Error('Incorrect delivery outcome')
  }
  if (sent.join(',') !== 'one@example.test,failed@example.test') throw new Error('Unexpected duplicate send')
})
