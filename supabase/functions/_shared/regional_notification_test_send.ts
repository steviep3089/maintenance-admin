export async function sendRegionalTest(
  emails: string[],
  send: (email: string) => Promise<void>,
): Promise<{ sent: number; uncertain: string[] }> {
  let sent = 0
  const uncertain: string[] = []
  for (const email of new Set(emails.map((value) => value.trim().toLowerCase()))) {
    try {
      await send(email)
      sent++
    } catch {
      uncertain.push(email)
    }
  }
  return { sent, uncertain }
}
