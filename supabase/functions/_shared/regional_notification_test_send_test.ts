import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { sendRegionalTest } from './regional_notification_test_send.ts'

Deno.test('test messages deduplicate recipients and report uncertain deliveries', async () => {
  const calls: string[] = []
  const result = await sendRegionalTest(['A@example.test', 'a@example.test', 'b@example.test'], (email) => {
    calls.push(email)
    if (email.startsWith('b@')) return Promise.reject(new Error('Network failed'))
    return Promise.resolve()
  })
  assertEquals(calls, ['a@example.test', 'b@example.test'])
  assertEquals(result, { sent: 1, uncertain: ['b@example.test'] })
})
