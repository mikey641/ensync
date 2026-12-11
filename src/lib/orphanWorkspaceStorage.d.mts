import type { WorkspaceSnapshotKeys } from './workspacePersistence.mjs'

type WorkspaceRef = { id: string | null; kind: 'canonical' | 'isolated' }
type StorageLike = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>

export const LOCAL_STORAGE_QUOTA_BYTES: number
export const ORPHAN_PRUNE_USAGE_RATIO: number

export type OrphanWorkspaceOptions = {
  currentWorkspace: WorkspaceRef
  retainedWorkspaces: WorkspaceRef[]
  /** ISO time the retained roster was last read from the shell. */
  retainedObservedAt?: string | null
}

export type OrphanReclaimSummary = {
  evictedKeys: string[]
  evictedWorkspaceIds: string[]
  discardedChats: number
  skippedWithoutCopy: string[]
  freedBytes: number
  satisfied: boolean
}

export function isStorageQuotaError(error: unknown): boolean
export function estimateStorageUsageBytes(storage: Pick<Storage, 'length' | 'key' | 'getItem'>): number
export function listOrphanWorkspaces(storage: Pick<Storage, 'length' | 'key' | 'getItem'>, options: OrphanWorkspaceOptions): Array<{
  id: string
  storageKeys: string[]
  bytes: number
  snapshotKeys: WorkspaceSnapshotKeys
  snapshot: { state: Record<string, unknown>; revision: number; committedAt: string; source: 'durable' | 'primary' | 'staging' | 'backup' } | null
}>
export function mergeOrphanWorkspaceChats<T extends object>(
  currentState: T,
  storage: Pick<Storage, 'length' | 'key' | 'getItem'>,
  options: OrphanWorkspaceOptions & { now?: () => string },
): { state: T; summary: { scannedWorkspaces: number; mergedChats: number; mergedWorkspaceIds: string[] } }
export function reclaimOrphanWorkspaceStorage(storage: StorageLike, options: OrphanWorkspaceOptions & {
  pendingState?: object | null
  allowLossy?: boolean
  afterRound?: (summary: OrphanReclaimSummary) => boolean
  onDiscard?: (orphan: { id: string }, chats: Array<{ id: string; title?: string }>) => void
}): OrphanReclaimSummary
export function commitWorkspaceSnapshotReclaimingOrphans<T extends object>(storage: StorageLike, state: T, options: OrphanWorkspaceOptions & {
  keys: WorkspaceSnapshotKeys
  now?: () => string
  allowLossy?: boolean
  onDiscard?: (orphan: { id: string }, chats: Array<{ id: string; title?: string }>) => void
}): {
  commit: { revision: number; committedAt: string; source: 'durable' | 'primary' | 'staging'; durableError?: unknown }
  degraded: boolean
  reclaimed: OrphanReclaimSummary | null
}
export function pruneOrphanWorkspaceStorage(storage: StorageLike, options: OrphanWorkspaceOptions & {
  pendingState?: object | null
  quotaBytes?: number
  usageRatio?: number
}): { pruned: boolean; usageBytes: number; reclaimed: OrphanReclaimSummary | null }
export function workspacePersistenceWarning(outcome: {
  result?: { commit: { source: string; durableError?: unknown }; degraded: boolean } | null
  error?: unknown
}): string | null
