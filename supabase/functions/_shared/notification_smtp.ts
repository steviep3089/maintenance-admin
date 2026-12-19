import { encodeBodyBase64, encodeSubject } from "./mime.ts"

export async function sendNotificationEmail(to: string, subject: string, html: string) {
  const sender = Deno.env.get('GMAIL_USER') || ''
  const password = Deno.env.get('GMAIL_APP_PASSWORD') || ''
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(to) ||
      !/^[^\s<>@]+@[^\s<>@]+$/.test(sender) || !password || /[\r\n]/.test(subject)) {
    throw new Error('Invalid notification email configuration')
  }
  const conn = await Deno.connectTls({ hostname: 'smtp.gmail.com', port: 465 })
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let pending = ''
  async function writeBytes(bytes: Uint8Array) {
    let offset = 0
    while (offset < bytes.length) {
      const count = await conn.write(bytes.subarray(offset))
      if (count === 0) throw new Error('SMTP connection closed')
      offset += count
    }
  }
  async function readResponse(expected: string[]) {
    while (true) {
      const end = pending.indexOf('\r\n')
      if (end >= 0) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        const match = /^(\d{3})([ -])/.exec(line)
        if (!match) throw new Error('Invalid SMTP response')
        if (match[2] === ' ') {
          if (!expected.includes(match[1])) throw new Error('SMTP command rejected')
          return
        }
        continue
      }
      const buffer = new Uint8Array(1024)
      const count = await conn.read(buffer)
      if (!count) throw new Error('SMTP connection closed')
      pending += decoder.decode(buffer.subarray(0, count))
    }
  }
  async function command(value: string, expected: string[]) {
    await writeBytes(encoder.encode(`${value}\r\n`))
    await readResponse(expected)
  }
  try {
    await readResponse(['220'])
    await command('EHLO localhost', ['250'])
    await command('AUTH LOGIN', ['334'])
    await command(btoa(sender), ['334'])
    await command(btoa(password), ['235'])
    await command(`MAIL FROM:<${sender}>`, ['250'])
    await command(`RCPT TO:<${to}>`, ['250', '251'])
    await command('DATA', ['354'])
    const email = [
      `From: ${sender}`, `To: ${to}`, `Subject: ${encodeSubject(subject)}`,
      'MIME-Version: 1.0', 'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64', '', encodeBodyBase64(html),
    ].join('\r\n')
    await writeBytes(encoder.encode(`${email.replace(/(^|\r\n)\./g, '$1..')}\r\n.\r\n`))
    await readResponse(['250'])
    await command('QUIT', ['221'])
  } finally {
    conn.close()
  }
}
