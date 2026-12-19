const EMAIL_PATTERN = /^[^\s<>@"',;:\\]+@[^\s<>@"',;:\\]+\.[^\s<>@"',;:\\]+$/

type RecipientRow = { user_id: string | null; email: string | null }
type Account = { email?: unknown; banned_until?: unknown } | null
type UserResult = { data: { user: Account } | null; error: { status?: number; code?: string } | null }
type RegionalClient = {
  getRecipients: (divisionId: string) => PromiseLike<{ data: RecipientRow[] | null; error: unknown }>
  getUser: (id: string) => PromiseLike<UserResult>
}

function isActive(user: Account): boolean {
  if (!user) return false
  const banned = user.banned_until
  if (banned === null || banned === undefined || banned === '') return true
  if (typeof banned !== 'string') return false
  const until = Date.parse(banned)
  return Number.isFinite(until) && until <= Date.now()
}

export async function findRegionalRecipientEmails(client: RegionalClient, divisionId: string): Promise<{ emails: string[]; invalid: number }> {
  const { data, error } = await client.getRecipients(divisionId)
  if (error || !Array.isArray(data)) throw new Error('Regional recipient lookup failed')

  const emails = new Set<string>()
  let invalid = 0
  for (const row of data) {
    let email: unknown = row.email
    if (row.user_id) {
      const { data: accountData, error: accountError } = await client.getUser(row.user_id)
      if (accountError) {
        if (accountError.status === 404 || accountError.code === 'user_not_found') continue
        throw new Error('Recipient account lookup failed')
      }
      if (!isActive(accountData?.user ?? null)) continue
      email = accountData?.user?.email
    }
    if (typeof email !== 'string' || !EMAIL_PATTERN.test(email.trim())) {
      invalid++
      continue
    }
    emails.add(email.trim().toLowerCase())
  }
  return { emails: [...emails], invalid }
}
