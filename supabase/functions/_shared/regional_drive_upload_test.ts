import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { processRegionalDriveJob, type DriveJob } from './regional_drive_upload.ts'

Deno.test('Drive retries use the persisted file ID and only confirm verified uploads', async () => {
  const job: DriveJob = {
    id: 'job', token: 'token', filename: 'report.pdf', pdf_base64: 'cGRm', sha256: 'digest',
    targets: [
      { id: 'a', folder_id: 'folder-a', file_id: null, state: 'pending' },
      { id: 'b', folder_id: 'folder-b', file_id: null, state: 'pending' },
    ],
  }
  const files = new Map<string, { id: string; parents: string[]; sha256Checksum: string }>()
  const calls: string[] = []
  let sequence = 0, failB = true
  const client = {
    rpc(name: string, args: Record<string, unknown>) {
      if (name === 'reserve_regional_drive_file') job.targets.find((t) => t.id === args.p_target_id)!.file_id = String(args.p_file_id)
      if (name === 'finish_regional_drive_target') job.targets.find((t) => t.id === args.p_target_id)!.state = args.p_state as 'confirmed' | 'unknown'
      if (name === 'finish_regional_drive_job') return Promise.resolve({ data: {
        complete: job.targets.every((t) => t.state === 'confirmed'), confirmed: job.targets.filter((t) => t.state === 'confirmed').length, total: 2,
      }, error: null })
      return Promise.resolve({ data: true, error: null })
    },
  }
  const drive = {
    generateId: () => Promise.resolve(`file-${++sequence}`),
    upload(id: string, folder: string) {
      calls.push(id)
      if (folder === 'folder-b' && failB) return Promise.reject(new Error('offline'))
      files.set(id, { id, parents: [folder], sha256Checksum: 'digest' })
      return Promise.resolve()
    },
    lookup: (id: string) => Promise.resolve(files.get(id) || null),
  }
  assertEquals(await processRegionalDriveJob(client, job, drive), { complete: false, confirmed: 1, total: 2 })
  failB = false
  assertEquals(await processRegionalDriveJob(client, job, drive), { complete: true, confirmed: 2, total: 2 })
  assertEquals(calls, ['file-1', 'file-2', 'file-2'])
  assertEquals(sequence, 2)
})

Deno.test('Drive upload never starts if its generated ID cannot be persisted', async () => {
  let uploaded = false
  const job: DriveJob = { id: 'job', token: 'token', filename: 'report.pdf', pdf_base64: 'cGRm', sha256: 'digest',
    targets: [{ id: 'a', folder_id: 'folder', file_id: null, state: 'pending' }] }
  await assertRejects(() => processRegionalDriveJob(
    { rpc: () => Promise.resolve({ data: false, error: null }) }, job,
    { generateId: () => Promise.resolve('file'), upload: () => { uploaded = true; return Promise.resolve() }, lookup: () => Promise.resolve(null) },
  ))
  assertEquals(uploaded, false)
})

Deno.test('a wrong folder or content checksum never counts as confirmed', async () => {
  const states: unknown[] = []
  const job: DriveJob = { id: 'job', token: 'token', filename: 'report.pdf', pdf_base64: 'cGRm', sha256: 'expected',
    targets: [{ id: 'a', folder_id: 'folder', file_id: 'file', state: 'unknown' }] }
  const client = {
    rpc(name: string, args: Record<string, unknown>) {
      if (name === 'finish_regional_drive_target') states.push(args.p_state)
      return Promise.resolve({ data: name === 'finish_regional_drive_job' ? { complete: false, confirmed: 0, total: 1 } : true, error: null })
    },
  }
  for (const file of [
    { id: 'file', parents: ['wrong'], sha256Checksum: 'expected' },
    { id: 'file', parents: ['folder'], sha256Checksum: 'wrong' },
  ]) {
    await processRegionalDriveJob(client, job, {
      generateId: () => Promise.resolve('unexpected'),
      upload: () => Promise.reject(new Error('conflict')),
      lookup: () => Promise.resolve(file),
    })
  }
  assertEquals(states, ['unknown', 'unknown'])
})
