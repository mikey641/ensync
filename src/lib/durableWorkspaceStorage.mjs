import {
  WORKSPACE_SNAPSHOT_BACKUP_KEY,
  WORKSPACE_SNAPSHOT_DURABLE_KEY,
  WORKSPACE_SNAPSHOT_STAGING_KEY,
  WORKSPACE_SNAPSHOT_STORAGE_KEY,
  createWorkspaceSnapshotKeys,
  readWorkspaceSnapshotEncoded,
  workspaceSnapshotRevision,
} from './workspacePersistence.mjs'

/**
 * Desktop workspace snapshots live in the main process (one fsynced file per
 * window under userData/workspaces-v1). This overlay presents each disk
 * snapshot to the renderer as a virtual `…-v3-durable` storage key, so every
 * reader that already enumerates and reads snapshot keys (history recovery,
 * routing, orphan merge) sees disk data, while all other keys pass through to
 * localStorage. localStorage remains the fallback when the disk is unwritable
 * and the only store in browser builds.
 */

export const CANONICAL_SNAPSHOT_TARGET = 'canonical'
const NAMESPACE_PREFIX = 'ensync-native-workspace:'
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const DURABLE_KEY_PATTERN = new RegExp(`^${NAMESPACE_PREFIX}(${UUID}):${WORKSPACE_SNAPSHOT_DURABLE_KEY}$`, 'i')
const LOCAL_SLOT_PATTERN = new RegExp(
  `^${NAMESPACE_PREFIX}(${UUID}):ensync-workspace-snapshot-v3(?:-staging|-backup)?$`,
  'i',
)
const CANONICAL_LOCAL_SLOTS = new Set([
  WORKSPACE_SNAPSHOT_STORAGE_KEY,
  WORKSPACE_SNAPSHOT_STAGING_KEY,
  WORKSPACE_SNAPSHOT_BACKUP_KEY,
])

export class DurableWorkspaceWriteError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'DurableWorkspaceWriteError'
    this.code = code
  }
}

export function durableSnapshotTargetForKey(key) {
  if (key === WORKSPACE_SNAPSHOT_DURABLE_KEY) return CANONICAL_SNAPSHOT_TARGET
  const match = typeof key === 'string' ? DURABLE_KEY_PATTERN.exec(key) : null
  return match ? match[1].toLowerCase() : null
}

export function durableSnapshotKeyForTarget(target) {
  return target === CANONICAL_SNAPSHOT_TARGET
    ? WORKSPACE_SNAPSHOT_DURABLE_KEY
    : `${NAMESPACE_PREFIX}${target}:${WORKSPACE_SNAPSHOT_DURABLE_KEY}`
}

/** Snapshot keys (including the durable slot) of a disk/localStorage target. */
export function snapshotKeysForTarget(target) {
  return target === CANONICAL_SNAPSHOT_TARGET
    ? createWorkspaceSnapshotKeys()
    : createWorkspaceSnapshotKeys((key) => `${NAMESPACE_PREFIX}${target}:${key}`)
}

function isSnapshotApi(api) {
  return Boolean(api) && ['list', 'read', 'write', 'archive'].every((name) => typeof api[name] === 'function')
}

/**
 * @param local window.localStorage (or a compatible Storage)
 * @param api   the preload `ensyncDesktop.workspaceSnapshots` bridge
 */
export function createDurableWorkspaceStorage(local, api, options = {}) {
  if (!isSnapshotApi(api)) throw new TypeError('A synchronous workspace snapshot bridge is required.')
  const listTtlMs = options.listTtlMs ?? 1000
  const clock = options.clock ?? (() => Date.now())
  // Only values this renderer wrote are cached: a durable namespace has one
  // writer (its window), so another window's snapshot is always read fresh.
  const written = new Map()
  let listCache = null

  const durableTargets = () => {
    if (listCache && clock() - listCache.at < listTtlMs) return listCache.targets
    let targets = []
    try {
      const result = api.list()
      if (result?.ok && Array.isArray(result.targets)) targets = result.targets
    } catch (error) {
      console.error('[ensync-workspace-persistence] durable snapshot list failed', error)
    }
    listCache = { at: clock(), targets }
    return targets
  }

  const keys = () => {
    const result = []
    const length = Number.isSafeInteger(local.length) ? local.length : 0
    for (let index = 0; index < length; index += 1) {
      const key = local.key(index)
      if (typeof key === 'string') result.push(key)
    }
    for (const target of durableTargets()) result.push(durableSnapshotKeyForTarget(target))
    return result
  }
  let keySnapshot = null

  return {
    durable: true,
    get length() {
      keySnapshot = keys()
      return keySnapshot.length
    },
    key(index) {
      keySnapshot ??= keys()
      return keySnapshot[index] ?? null
    },
    getItem(key) {
      const target = durableSnapshotTargetForKey(key)
      if (!target) return local.getItem(key)
      if (written.has(target)) return written.get(target)
      try {
        const result = api.read(target)
        return result?.ok && typeof result.encoded === 'string' ? result.encoded : null
      } catch (error) {
        console.error('[ensync-workspace-persistence] durable snapshot read failed', error)
        return null
      }
    },
    setItem(key, value) {
      const target = durableSnapshotTargetForKey(key)
      if (!target) {
        local.setItem(key, value)
        return
      }
      let result
      try {
        result = api.write(target, String(value), {})
      } catch (error) {
        throw new DurableWorkspaceWriteError(error instanceof Error ? error.message : String(error), 'ipc')
      }
      if (!result?.ok) {
        written.delete(target)
        throw new DurableWorkspaceWriteError(
          `The workspace snapshot could not be saved to disk (${result?.error ?? 'no response'}).`,
          result?.error ?? 'unknown',
        )
      }
      written.set(target, String(value))
      listCache = null
      keySnapshot = null
    },
    removeItem(key) {
      // Disk snapshots are never deleted from the renderer.
      if (durableSnapshotTargetForKey(key)) return
      local.removeItem(key)
      keySnapshot = null
    },
    /** Copies an encoded snapshot to the disk archive; true once verified. */
    archiveSnapshot(target, encoded) {
      try {
        return api.archive(target, encoded)?.ok === true
      } catch (error) {
        console.error('[ensync-workspace-persistence] snapshot archive failed', error)
        return false
      }
    },
    /** Writes a snapshot of any target unless disk already has a newer one. */
    migrateSnapshot(target, encoded) {
      const result = api.write(target, encoded, { onlyIfNewer: true })
      listCache = null
      keySnapshot = null
      return result
    },
  }
}

/**
 * Copies every localStorage workspace snapshot (all windows, including closed
 * ones) to disk. A localStorage slot is removed only once disk verifiably
 * holds that revision or a newer one, and only if the slot was not rewritten
 * in the meantime.
 */
export function migrateLocalWorkspaceSnapshotsToDisk(local, durableStorage) {
  const summary = { migratedTargets: [], removedKeys: [], failedTargets: [] }
  if (!durableStorage?.durable || typeof durableStorage.migrateSnapshot !== 'function') return summary
  const targets = new Set()
  const length = Number.isSafeInteger(local.length) ? local.length : 0
  for (let index = 0; index < length; index += 1) {
    const key = local.key(index)
    if (CANONICAL_LOCAL_SLOTS.has(key)) targets.add(CANONICAL_SNAPSHOT_TARGET)
    const match = typeof key === 'string' ? LOCAL_SLOT_PATTERN.exec(key) : null
    if (match) targets.add(match[1].toLowerCase())
  }
  for (const target of [...targets].sort()) {
    const { primary, staging, backup } = snapshotKeysForTarget(target)
    const localKeys = { primary, staging, backup }
    const snapshot = readWorkspaceSnapshotEncoded(local, { keys: localKeys })
    if (!snapshot) continue
    let result
    try {
      result = durableStorage.migrateSnapshot(target, snapshot.encoded)
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (!result?.ok || !Number.isSafeInteger(result.revision) || result.revision < snapshot.revision) {
      summary.failedTargets.push({ target, error: result?.error ?? 'unverified' })
      continue
    }
    summary.migratedTargets.push(target)
    for (const key of Object.values(localKeys)) {
      const value = local.getItem(key)
      if (value === null) continue
      const revision = workspaceSnapshotRevision(value)
      // Invalid bytes carry no recoverable commit; a newer slot is kept.
      if (revision === null || revision <= result.revision) {
        local.removeItem(key)
        summary.removedKeys.push(key)
      }
    }
  }
  return summary
}

let workspaceStorage = null

/**
 * Installs the storage every workspace-snapshot reader and writer uses. In
 * the desktop shell this is the durable overlay (after migrating any
 * localStorage snapshots); otherwise plain localStorage.
 */
export function initializeWorkspaceSnapshotStorage(target = globalThis) {
  const local = target?.localStorage
  const api = target?.ensyncDesktop?.workspaceSnapshots
  if (!isSnapshotApi(api)) {
    workspaceStorage = local ?? null
    return { durable: false, migration: null }
  }
  workspaceStorage = createDurableWorkspaceStorage(local, api)
  let migration = null
  try {
    migration = migrateLocalWorkspaceSnapshotsToDisk(local, workspaceStorage)
    if (migration.failedTargets.length > 0) {
      console.error('[ensync-workspace-persistence] some localStorage snapshots could not be copied to disk', migration.failedTargets)
    }
  } catch (error) {
    console.error('[ensync-workspace-persistence] localStorage snapshot migration failed', error)
  }
  return { durable: true, migration }
}

/** The installed workspace-snapshot storage, or the target's localStorage. */
export function getWorkspaceSnapshotStorage(target = globalThis) {
  return workspaceStorage ?? target?.localStorage
}
