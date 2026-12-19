export type DriveTarget = {
  id: string
  folder_id: string
  file_id: string | null
  state: 'pending' | 'unknown' | 'confirmed'
}

export type DriveJob = {
  id: string
  token: string
  filename: string
  pdf_base64: string
  sha256: string
  targets: DriveTarget[]
}

type RpcClient = {
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>
}

type DriveFile = { id: string; parents?: string[]; sha256Checksum?: string; trashed?: boolean }
type DriveTransport = {
  generateId: () => Promise<string>
  upload: (id: string, folderId: string, filename: string, pdf: string) => Promise<void>
  lookup: (id: string) => Promise<DriveFile | null>
}

async function rpc(client: RpcClient, name: string, args: Record<string, unknown>) {
  const result = await client.rpc(name, args)
  if (result.error) throw new Error(`Drive job ${name} failed`)
  return result.data
}

export async function processRegionalDriveJob(client: RpcClient, job: DriveJob, drive: DriveTransport) {
  for (const target of job.targets) {
    if (target.state === 'confirmed') continue
    let fileId = target.file_id
    if (!fileId) {
      fileId = await drive.generateId()
      if (!/^[A-Za-z0-9_-]+$/.test(fileId)) throw new Error('Invalid generated Drive ID')
      const reserved = await rpc(client, 'reserve_regional_drive_file', {
        p_job_id: job.id, p_token: job.token, p_target_id: target.id, p_file_id: fileId,
      })
      if (reserved !== true) throw new Error('Drive job claim lost')
    }

    let confirmed = false
    try {
      await drive.upload(fileId, target.folder_id, job.filename, job.pdf_base64)
    } catch {
      // The upload may have succeeded despite a lost response; the reserved ID prevents duplication.
    }
    try {
      const file = await drive.lookup(fileId)
      confirmed = !!file && file.id === fileId && file.trashed !== true &&
        !!file.parents?.includes(target.folder_id) && file.sha256Checksum === job.sha256
    } catch {
      confirmed = false
    }
    const saved = await rpc(client, 'finish_regional_drive_target', {
      p_job_id: job.id, p_token: job.token, p_target_id: target.id,
      p_state: confirmed ? 'confirmed' : 'unknown',
    })
    if (saved !== true) throw new Error('Drive job claim lost')
  }
  const result = await rpc(client, 'finish_regional_drive_job', {
    p_job_id: job.id, p_token: job.token,
  })
  if (!result || typeof result !== 'object') throw new Error('Invalid Drive job result')
  return result as { complete: boolean; confirmed: number; total: number; destinations?: { name: string; state: string }[] }
}
