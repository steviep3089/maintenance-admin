type Destination = { id: string; division_id: string; name: string; folder_id: string | null; uses_existing_global: boolean }
type ResolvedDestination = { id: string; name: string; folderId: string }

export function resolveRegionalDriveDestinations(
  divisionId: string,
  destinations: Destination[],
  existingGlobalFolderId: string,
  useGlobalFallback: boolean,
): ResolvedDestination[] {
  const resolved = new Map<string, ResolvedDestination>()
  for (const destination of destinations) {
    if (destination.division_id !== divisionId) continue
    const folderId = destination.uses_existing_global ? existingGlobalFolderId : destination.folder_id
    if (!folderId || !/^[A-Za-z0-9_-]+$/.test(folderId)) {
      throw new Error('Configured Drive folder is unavailable or invalid')
    }
    if (!resolved.has(folderId)) resolved.set(folderId, { id: destination.id, name: destination.name, folderId })
  }
  if (resolved.size === 0 && useGlobalFallback) {
    if (!existingGlobalFolderId || !/^[A-Za-z0-9_-]+$/.test(existingGlobalFolderId)) {
      throw new Error('Existing Drive fallback is unavailable or invalid')
    }
    resolved.set(existingGlobalFolderId, { id: 'existing-global-fallback', name: 'Existing Drive folder', folderId: existingGlobalFolderId })
  }
  return [...resolved.values()]
}
