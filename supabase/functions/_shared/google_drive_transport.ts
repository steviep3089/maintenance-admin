export function googleDriveTransport(accessToken: string, fetcher: typeof fetch = fetch) {
  const headers = { Authorization: `Bearer ${accessToken}` }
  return {
    async generateId(): Promise<string> {
      const response = await fetcher('https://www.googleapis.com/drive/v3/files/generateIds?count=1&space=drive', { headers })
      if (!response.ok) throw new Error('Drive ID generation failed')
      const result = await response.json()
      if (!Array.isArray(result.ids) || typeof result.ids[0] !== 'string') throw new Error('Invalid Drive ID response')
      return result.ids[0]
    },
    async upload(id: string, folderId: string, filename: string, pdfBase64: string): Promise<void> {
      const binary = atob(pdfBase64)
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
      const boundary = `maintenance_${crypto.randomUUID().replaceAll('-', '')}`
      const metadata = JSON.stringify({ id, name: filename, parents: [folderId], mimeType: 'application/pdf' })
      const payload = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
        `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`, bytes, `\r\n--${boundary}--\r\n`,
      ], { type: `multipart/related; boundary=${boundary}` })
      const response = await fetcher(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink',
        { method: 'POST', headers, body: payload },
      )
      if (!response.ok) throw new Error('Drive upload not confirmed')
    },
    async lookup(id: string): Promise<{ id: string; parents?: string[]; sha256Checksum?: string; trashed?: boolean } | null> {
      const response = await fetcher(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,parents,sha256Checksum,trashed`, { headers })
      if (response.status === 404) return null
      if (!response.ok) throw new Error('Drive file verification failed')
      const file = await response.json()
      if (!file || typeof file.id !== 'string') throw new Error('Invalid Drive file response')
      return file
    },
  }
}
