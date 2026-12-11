import {
  WORKSPACE_SNAPSHOT_BACKUP_KEY,
  WORKSPACE_SNAPSHOT_STAGING_KEY,
  WORKSPACE_SNAPSHOT_STORAGE_KEY,
  commitWorkspaceSnapshot,
  createWorkspaceSnapshotKeys,
  readWorkspaceSnapshot,
} from './workspacePersistence.mjs'
import { NATIVE_WORKSPACE_ID_PATTERN, isNativeWorkspaceIdentity } from './nativeWorkspaceIdentity.mjs'
import { mergeRecoveredWorkspaceState } from './workspaceRecovery.mjs'

/**
 * Native windows keep their workspace in renderer localStorage under
 * `ensync-native-workspace:<id>:…`. A window the shell no longer retains is an
 * orphan: nothing will reopen it, but its bytes still count against the
 * origin's single localStorage quota. Once that quota is full every window
 * stops persisting, so this module (1) merges an orphan's still-unique chats
 * into a window that has the same project open, and (2) reclaims orphan bytes
 * — lossless copies first — when a commit hits the quota.
 */

const NAMESPACE_PATTERN = /^ensync-native-workspace:([0-9a-f-]{36}):/i
const RECOVERED_ID_SEPARATOR = '-recovered-'
const MAX_MERGE_MARKERS = 256
const SNAPSHOT_SLOTS = [WORKSPACE_SNAPSHOT_STORAGE_KEY, WORKSPACE_SNAPSHOT_STAGING_KEY, WORKSPACE_SNAPSHOT_BACKUP_KEY]
const CHAT_SCOPED_KEYS = [
  'chatSessions',
  'readCompletionByChat',
  'executionPanelOpenByChat',
  'deliveryPanelOpenByChat',
  'drafts',
  'draftAttachments',
  'chatErrors',
  'chatExecutionEvents',
  'promptQueues',
]

/** Chromium grants one origin 50 MiB of localStorage in the Ensync shell. */
export const LOCAL_STORAGE_QUOTA_BYTES = 50 * 1024 * 1024
export const ORPHAN_PRUNE_USAGE_RATIO = 0.7

export function isStorageQuotaError(error) {
  if (!error || typeof error !== 'object') return false
  return error.name === 'QuotaExceededError'
    || error.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || error.code === 22
    || error.code === 1014
}

function allKeys(storage) {
  const length = Number.isSafeInteger(storage?.length) && storage.length > 0 ? storage.length : 0
  const keys = []
  for (let index = 0; index < length; index += 1) {
    const key = storage.key(index)
    if (typeof key === 'string') keys.push(key)
  }
  return keys
}

function entryBytes(key, value) {
  // Chromium stores DOMStrings as UTF-16; this is a conservative estimate.
  return (key.length + (typeof value === 'string' ? value.length : 0)) * 2
}

export function estimateStorageUsageBytes(storage) {
  return allKeys(storage).reduce((total, key) => total + entryBytes(key, storage.getItem(key)), 0)
}

function namespaceSnapshotKeys(id) {
  return createWorkspaceSnapshotKeys((key) => `ensync-native-workspace:${id}:${key}`)
}

function snapshotKeysFor(workspace) {
  return workspace.kind === 'canonical' ? createWorkspaceSnapshotKeys() : namespaceSnapshotKeys(workspace.id)
}

function pathIdentity(value) {
  if (typeof value !== 'string') return ''
  const normalized = value.replaceAll('\\', '/').replace(/\/+$/, '')
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized
}

function normalizeContext(options) {
  const currentWorkspace = options?.currentWorkspace
  if (!isNativeWorkspaceIdentity(currentWorkspace)) return null
  const current = { id: currentWorkspace.id.toLowerCase(), kind: currentWorkspace.kind }
  const retained = (Array.isArray(options.retainedWorkspaces) ? options.retainedWorkspaces : [])
    .filter(isNativeWorkspaceIdentity)
    .map((workspace) => ({ id: workspace.id.toLowerCase(), kind: workspace.kind }))
  if (!retained.some((workspace) => workspace.id === current.id)) retained.push(current)
  return { current, retained, retainedIds: new Set(retained.map((workspace) => workspace.id)) }
}

/**
 * Lists every native namespace the shell no longer retains, including ones
 * that hold only a staging or backup snapshot (both are valid commits).
 */
export function listOrphanWorkspaces(storage, options = {}) {
  const context = normalizeContext(options)
  if (!context || !storage || typeof storage.key !== 'function') return []
  const byId = new Map()
  for (const key of allKeys(storage)) {
    const id = NAMESPACE_PATTERN.exec(key)?.[1]?.toLowerCase()
    if (!id || !NATIVE_WORKSPACE_ID_PATTERN.test(id) || context.retainedIds.has(id)) continue
    const entry = byId.get(id) ?? { id, storageKeys: [], bytes: 0 }
    entry.storageKeys.push(key)
    entry.bytes += entryBytes(key, storage.getItem(key))
    byId.set(id, entry)
  }
  return [...byId.values()].map((entry) => {
    const snapshotKeys = namespaceSnapshotKeys(entry.id)
    return { ...entry, snapshotKeys, snapshot: readWorkspaceSnapshot(storage, { keys: snapshotKeys }) }
  })
}

/**
 * Chat IDs held by retained windows (read from storage, except the current
 * window whose live state is passed in). A `-recovered-` copy made by
 * mergeRecoveredWorkspaceState also preserves its source chat ID.
 */
function preservedChatIds(storage, context, currentState) {
  const preserved = new Set()
  const add = (state) => {
    for (const chat of Array.isArray(state?.chats) ? state.chats : []) {
      if (typeof chat?.id !== 'string') continue
      preserved.add(chat.id)
      const separator = chat.id.indexOf(RECOVERED_ID_SEPARATOR)
      if (separator > 0) preserved.add(chat.id.slice(0, separator))
    }
  }
  for (const workspace of context.retained) {
    if (workspace.id === context.current.id) continue
    add(readWorkspaceSnapshot(storage, { keys: snapshotKeysFor(workspace) })?.state)
  }
  add(currentState)
  return preserved
}

function uniqueChats(orphan, preserved) {
  return (Array.isArray(orphan.snapshot?.state?.chats) ? orphan.snapshot.state.chats : [])
    .filter((chat) => typeof chat?.id === 'string' && !preserved.has(chat.id))
}

function messageCount(chat) {
  return Array.isArray(chat?.messages) ? chat.messages.length : 0
}

/**
 * Merges chats from orphaned windows whose project is open in the current
 * window. Chats another retained window still holds are left to that window;
 * a chat the current window already has is merged (as a `-recovered-` copy)
 * only when the orphan holds more of its transcript. Each orphan revision and
 * project is recorded in `orphanWorkspaceMergeIds`, so a chat the user later
 * deletes is not resurrected.
 */
export function mergeOrphanWorkspaceChats(currentState, storage, options = {}) {
  const empty = { state: currentState, summary: { scannedWorkspaces: 0, mergedChats: 0, mergedWorkspaceIds: [] } }
  const context = normalizeContext(options)
  if (!context || !currentState || typeof currentState !== 'object' || Array.isArray(currentState)
    || !storage || typeof storage.getItem !== 'function') return empty

  const orphans = listOrphanWorkspaces(storage, options)
    .filter((orphan) => orphan.snapshot)
    .sort((left, right) => left.snapshot.committedAt.localeCompare(right.snapshot.committedAt)
      || left.id.localeCompare(right.id))
  if (orphans.length === 0) return empty

  const applied = Array.isArray(currentState.orphanWorkspaceMergeIds)
    ? currentState.orphanWorkspaceMergeIds.filter((value) => typeof value === 'string')
    : []
  const appliedSet = new Set(applied)
  const markers = [...applied]
  const otherWindowsChats = preservedChatIds(storage, context, null)
  let state = currentState
  let mergedChats = 0
  const mergedWorkspaceIds = []

  for (const orphan of orphans) {
    const source = orphan.snapshot.state
    const currentProjects = Array.isArray(state.projects) ? state.projects : []
    const currentByPath = new Map(currentProjects.map((project) => [pathIdentity(project?.path), project]))
    const currentChats = new Map((Array.isArray(state.chats) ? state.chats : []).map((chat) => [chat?.id, chat]))
    const projects = []
    const projectIds = new Set()
    for (const project of Array.isArray(source?.projects) ? source.projects : []) {
      if (!project || typeof project.id !== 'string') continue
      const path = pathIdentity(project.path)
      const open = (path && currentByPath.get(path))
        || currentProjects.find((candidate) => candidate?.id === project.id && !path)
      if (!open) continue
      const marker = `${orphan.id}:${orphan.snapshot.revision}:${project.id}`
      if (appliedSet.has(marker)) continue
      appliedSet.add(marker)
      markers.push(marker)
      projects.push(project)
      projectIds.add(project.id)
    }
    if (projects.length === 0) continue

    const chats = (Array.isArray(source.chats) ? source.chats : []).filter((chat) => {
      if (!chat || typeof chat.id !== 'string' || !projectIds.has(chat.projectId)) return false
      if (otherWindowsChats.has(chat.id)) return false
      const existing = currentChats.get(chat.id)
      return !existing || messageCount(chat) > messageCount(existing)
    })
    if (chats.length === 0) continue
    const chatIds = new Set(chats.map((chat) => chat.id))
    const recovered = { projects, chats, tabs: [] }
    for (const key of CHAT_SCOPED_KEYS) {
      recovered[key] = Object.fromEntries(
        Object.entries(source[key] ?? {}).filter(([chatId]) => chatIds.has(chatId)),
      )
    }
    const merged = mergeRecoveredWorkspaceState(state, recovered, options.now ? { now: options.now } : {})
    if (merged.summary.addedChats === 0) continue
    state = merged.state
    mergedChats += merged.summary.addedChats
    mergedWorkspaceIds.push(orphan.id)
  }

  if (markers.length === applied.length) return { ...empty, summary: { ...empty.summary, scannedWorkspaces: orphans.length } }
  return {
    state: { ...state, orphanWorkspaceMergeIds: markers.slice(-MAX_MERGE_MARKERS) },
    summary: { scannedWorkspaces: orphans.length, mergedChats, mergedWorkspaceIds },
  }
}

function newestSlotCommittedAt(storage, orphan) {
  let newest = null
  for (const key of Object.values(orphan.snapshotKeys)) {
    const snapshot = readWorkspaceSnapshot(storage, {
      keys: { primary: key, staging: `${key}\u0000`, backup: `${key}\u0001` },
    })
    if (snapshot && (!newest || snapshot.committedAt > newest)) newest = snapshot.committedAt
  }
  return newest
}

function evictionCandidates(storage, options) {
  const observedAt = typeof options.retainedObservedAt === 'string' ? options.retainedObservedAt : null
  return listOrphanWorkspaces(storage, options)
    // A namespace written after this renderer last refreshed the shell roster
    // may belong to a window opened since; never treat it as abandoned.
    .filter((orphan) => {
      if (!observedAt) return true
      const newest = newestSlotCommittedAt(storage, orphan)
      return !newest || newest <= observedAt
    })
    .sort((left, right) => (left.snapshot?.committedAt ?? '').localeCompare(right.snapshot?.committedAt ?? '')
      || right.bytes - left.bytes
      || left.id.localeCompare(right.id))
}

function removeKeys(storage, keys) {
  let freedBytes = 0
  for (const key of keys) {
    const value = storage.getItem(key)
    if (value === null) continue
    freedBytes += entryBytes(key, value)
    storage.removeItem(key)
  }
  return freedBytes
}

/**
 * Reclaims orphan bytes in rounds, from lossless to lossy, and calls
 * `afterRound` after each; it stops when `afterRound` returns true.
 *   1. Redundant snapshot slots of orphans (the backup and any older slot).
 *   2. Orphans none of whose chats are unique (another retained window, or
 *      the current window's pending state, already holds every chat).
 *   3. (only with allowLossy) Remaining orphans one at a time, oldest and
 *      then largest first.
 * The current window and every retained window are never touched.
 */
export function reclaimOrphanWorkspaceStorage(storage, options = {}) {
  const summary = {
    evictedKeys: [],
    evictedWorkspaceIds: [],
    discardedChats: 0,
    freedBytes: 0,
    satisfied: false,
  }
  const context = normalizeContext(options)
  if (!context || !storage || typeof storage.removeItem !== 'function') return summary
  const afterRound = typeof options.afterRound === 'function' ? options.afterRound : () => false
  const done = () => {
    summary.satisfied = Boolean(afterRound(summary))
    return summary.satisfied
  }

  const redundant = []
  for (const orphan of evictionCandidates(storage, options)) {
    if (!orphan.snapshot) continue
    const keep = orphan.snapshotKeys[orphan.snapshot.source]
    for (const key of Object.values(orphan.snapshotKeys)) {
      if (key !== keep && storage.getItem(key) !== null) redundant.push(key)
    }
  }
  if (redundant.length > 0) {
    summary.freedBytes += removeKeys(storage, redundant)
    summary.evictedKeys.push(...redundant)
    if (done()) return summary
  }

  const preserved = preservedChatIds(storage, context, options.pendingState ?? null)
  const absorbed = evictionCandidates(storage, options)
    .filter((orphan) => uniqueChats(orphan, preserved).length === 0)
  if (absorbed.length > 0) {
    for (const orphan of absorbed) {
      summary.freedBytes += removeKeys(storage, orphan.storageKeys)
      summary.evictedKeys.push(...orphan.storageKeys)
      summary.evictedWorkspaceIds.push(orphan.id)
    }
    if (done()) return summary
  }

  if (!options.allowLossy) return summary
  for (const orphan of evictionCandidates(storage, options)) {
    const lost = uniqueChats(orphan, preserved)
    options.onDiscard?.(orphan, lost)
    summary.freedBytes += removeKeys(storage, orphan.storageKeys)
    summary.evictedKeys.push(...orphan.storageKeys)
    summary.evictedWorkspaceIds.push(orphan.id)
    summary.discardedChats += lost.length
    if (done()) return summary
  }
  return summary
}

/**
 * Commits like commitWorkspaceSnapshot. When the quota rejects the commit, or
 * only the staging slot could be written, orphaned namespaces are reclaimed
 * round by round with one retry after each round. Throws the storage error if
 * the commit still cannot be written; a staging-only commit is returned with
 * `degraded: true` because its bytes are durable but no longer duplicated.
 */
export function commitWorkspaceSnapshotReclaimingOrphans(storage, state, options = {}) {
  const commitOptions = { keys: options.keys, ...(options.now ? { now: options.now } : {}) }
  let lastError = null
  let degraded = null
  const attempt = () => {
    try {
      const commit = commitWorkspaceSnapshot(storage, state, commitOptions)
      if (commit.source === 'primary') return commit
      degraded = commit
      return null
    } catch (error) {
      if (!isStorageQuotaError(error)) throw error
      lastError = error
      return null
    }
  }

  const first = attempt()
  if (first) return { commit: first, degraded: false, reclaimed: null }

  let committed = null
  const reclaimed = reclaimOrphanWorkspaceStorage(storage, {
    ...options,
    pendingState: state,
    allowLossy: options.allowLossy !== false,
    afterRound: () => {
      committed = attempt()
      return Boolean(committed)
    },
  })
  if (committed) return { commit: committed, degraded: false, reclaimed }
  if (degraded) return { commit: degraded, degraded: true, reclaimed }
  const error = lastError ?? new Error('The workspace snapshot could not be written.')
  try { error.reclaimed = reclaimed } catch { /* frozen host error */ }
  throw error
}

/**
 * Startup housekeeping: once usage passes the threshold, drop only lossless
 * orphan bytes (redundant slots and fully absorbed orphans).
 */
export function pruneOrphanWorkspaceStorage(storage, options = {}) {
  const quota = options.quotaBytes ?? LOCAL_STORAGE_QUOTA_BYTES
  const ratio = options.usageRatio ?? ORPHAN_PRUNE_USAGE_RATIO
  const usage = estimateStorageUsageBytes(storage)
  if (usage <= quota * ratio) return { pruned: false, usageBytes: usage, reclaimed: null }
  const reclaimed = reclaimOrphanWorkspaceStorage(storage, {
    ...options,
    allowLossy: false,
    afterRound: () => estimateStorageUsageBytes(storage) <= quota * ratio,
  })
  return { pruned: reclaimed.evictedKeys.length > 0, usageBytes: estimateStorageUsageBytes(storage), reclaimed }
}
