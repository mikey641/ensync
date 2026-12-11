export const CANONICAL_SNAPSHOT_TARGET: 'canonical'

export class DurableWorkspaceWriteError extends Error {
  code: string
  constructor(message: string, code: string)
}

export type WorkspaceSnapshotBridge = {
  list(): { ok: boolean; targets?: string[]; error?: string }
  read(target: string): { ok: boolean; encoded?: string | null; revision?: number | null; error?: string }
  write(target: string, encoded: string, options?: { onlyIfNewer?: boolean }): { ok: boolean; revision?: number; written?: boolean; error?: string }
  archive(target: string, encoded: string): { ok: boolean; path?: string; revision?: number; error?: string }
}

export type DurableWorkspaceStorage = Storage & {
  durable: true
  archiveSnapshot(target: string, encoded: string): boolean
  migrateSnapshot(target: string, encoded: string): ReturnType<WorkspaceSnapshotBridge['write']>
}

export function durableSnapshotTargetForKey(key: string): string | null
export function durableSnapshotKeyForTarget(target: string): string
export function snapshotKeysForTarget(target: string): { primary: string; staging: string; backup: string; durable?: string }
export function createDurableWorkspaceStorage(
  local: Storage,
  api: WorkspaceSnapshotBridge,
  options?: { listTtlMs?: number; clock?: () => number },
): DurableWorkspaceStorage
export function migrateLocalWorkspaceSnapshotsToDisk(local: Storage, durableStorage: DurableWorkspaceStorage): {
  migratedTargets: string[]
  removedKeys: string[]
  failedTargets: Array<{ target: string; error: string }>
}
export function initializeWorkspaceSnapshotStorage(target?: unknown): {
  durable: boolean
  migration: ReturnType<typeof migrateLocalWorkspaceSnapshotsToDisk> | null
}
export function getWorkspaceSnapshotStorage(target?: unknown): Storage
