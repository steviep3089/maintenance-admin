import { resolveRegionalDriveDestinations } from './regional_drive.ts'

Deno.test('Drive routing uses the recorded region and deduplicates folders', () => {
  const rows = [
    { id: '1', division_id: 'north', name: 'North', folder_id: 'folder_north', uses_existing_global: false },
    { id: '2', division_id: 'south', name: 'South', folder_id: 'folder_south', uses_existing_global: false },
    { id: '3', division_id: 'north', name: 'Legacy', folder_id: null, uses_existing_global: true },
    { id: '4', division_id: 'north', name: 'Duplicate', folder_id: 'global_folder', uses_existing_global: false },
  ]
  const result = resolveRegionalDriveDestinations('north', rows, 'global_folder', false)
  if (result.map((item) => item.folderId).join(',') !== 'folder_north,global_folder') {
    throw new Error('Incorrect regional destinations')
  }
})

Deno.test('global Drive fallback is opt-in and configuration errors remain visible', () => {
  if (resolveRegionalDriveDestinations('south', [], 'global_folder', false).length !== 0) throw new Error('Unexpected fallback')
  if (resolveRegionalDriveDestinations('south', [], 'global_folder', true)[0]?.folderId !== 'global_folder') throw new Error('Missing fallback')
  let failed = false
  try { resolveRegionalDriveDestinations('south', [], '', true) } catch { failed = true }
  if (!failed) throw new Error('Missing global folder must not appear successful')
})
