import { findRegionalRecipientEmails } from './regional_recipients.ts'

function fixture(
  rows: Array<{ user_id: string | null; email: string | null }>,
  users: Record<string, { email: string; banned_until?: string }>,
) {
  return {
    getRecipients(value: string) {
      if (value !== 'north') throw new Error('Wrong region')
      return Promise.resolve({ data: rows, error: null })
    },
    getUser(id: string) {
      const user = users[id]
      return Promise.resolve(user ? { data: { user }, error: null } : {
        data: null, error: { status: 404 },
      })
    },
  }
}

Deno.test('configured recipients are independent of role and assignment and deduplicated by email', async () => {
  const client = fixture([
    { user_id: 'operative', email: null },
    { user_id: null, email: 'SHARED@example.test' },
    { user_id: null, email: 'operative@example.test' },
    { user_id: 'inactive', email: null },
  ], {
    operative: { email: 'Operative@example.test' },
    inactive: { email: 'inactive@example.test', banned_until: '2999-01-01T00:00:00Z' },
  })
  const { emails, invalid } = await findRegionalRecipientEmails(client, 'north')
  if (emails.join(',') !== 'operative@example.test,shared@example.test' || invalid !== 0) throw new Error('Unexpected recipients')
})

Deno.test('invalid recipients are reported without blocking valid recipients', async () => {
  const client = fixture([{ user_id: null, email: 'not-an-email' }, { user_id: null, email: 'valid@example.test' }], {})
  const result = await findRegionalRecipientEmails(client, 'north')
  if (result.invalid !== 1 || result.emails.join(',') !== 'valid@example.test') throw new Error('Incorrect invalid recipient handling')
})

Deno.test('recipient lookup failures are reported', async () => {
  const client = {
    getRecipients() { return Promise.resolve({ data: null, error: 'failed' }) },
    getUser() { return Promise.resolve({ data: null, error: { status: 500 } }) },
  }
  let failed = false
  try { await findRegionalRecipientEmails(client, 'north') } catch { failed = true }
  if (!failed) throw new Error('Lookup failure must not look like an empty recipient list')
})
