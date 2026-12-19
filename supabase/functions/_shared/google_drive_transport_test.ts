import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { googleDriveTransport } from './google_drive_transport.ts'

Deno.test('Drive transport generates IDs and sends binary PDF as multipart related', async () => {
  let uploaded = false
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.includes('generateIds')) return Response.json({ ids: ['reserved-id'] })
    if (url.includes('/upload/')) {
      uploaded = true
      assertEquals(init?.method, 'POST')
      assert(init?.body instanceof Blob)
      assert(init.body.type.startsWith('multipart/related; boundary='))
      const body = await init.body.text()
      assert(body.includes('"id":"reserved-id"'))
      assert(body.includes('"parents":["folder"]'))
      assert(body.includes('Content-Type: application/pdf\r\n\r\n%PDF-'))
      return Response.json({ id: 'reserved-id' })
    }
    return Response.json({ id: 'reserved-id', parents: ['folder'], sha256Checksum: 'hash' })
  }
  const transport = googleDriveTransport('synthetic-token', fakeFetch)
  assertEquals(await transport.generateId(), 'reserved-id')
  await transport.upload('reserved-id', 'folder', 'report.pdf', btoa('%PDF-test'))
  assert(uploaded)
  assertEquals((await transport.lookup('reserved-id'))?.sha256Checksum, 'hash')
})
