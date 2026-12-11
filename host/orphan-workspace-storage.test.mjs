import assert from 'node:assert/strict'
import test from 'node:test'

import {
  commitWorkspaceSnapshot,
  createWorkspaceSnapshotKeys,
  readWorkspaceSnapshot,
} from '../src/lib/workspacePersistence.mjs'
import {
  commitWorkspaceSnapshotReclaimingOrphans,
  estimateStorageUsageBytes,
  isStorageQuotaError,
  listOrphanWorkspaces,
  mergeOrphanWorkspaceChats,
  pruneOrphanWorkspaceStorage,
} from '../src/lib/orphanWorkspaceStorage.mjs'
import { recoverOpenedProjectHistory } from '../src/lib/openedProjectHistory.mjs'

const CURRENT = { id: '11111111-1111-4111-8111-111111111111', kind: 'isolated' }
const RETAINED = { id: '22222222-2222-4222-8222-222222222222', kind: 'isolated' }
const CANONICAL = { id: '33333333-3333-4333-8333-333333333333', kind: 'canonical' }
const ORPHAN_OLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORPHAN_NEW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PROJECT = { id: 'local-shprinzak', name: 'Shprinzak', path: '/Users/m/dev/shprinzak', host: 'local' }
const OTHER_PROJECT = { id: 'local-other', name: 'Other', path: '/Users/m/dev/other', host: 'local' }

function quotaError() {
  const error = new Error('The quota has been exceeded.')
  error.name = 'QuotaExceededError'
  error.code = 22
  return error
}

/** localStorage stand-in with a byte quota measured like Chromium (UTF-16). */
function createStorage(quotaBytes = Infinity) {
  const values = new Map()
  const used = () => [...values].reduce((total, [key, value]) => total + (key.length + value.length) * 2, 0)
  return {
    get length() { return values.size },
    key(index) { return [...values.keys()][index] ?? null },
    getItem(key) { return values.has(key) ? values.get(key) : null },
    setItem(key, value) {
      const next = String(value)
      const previous = values.get(key)
      const delta = (key.length + next.length) * 2 - (previous === undefined ? 0 : (key.length + previous.length) * 2)
      if (used() + delta > quotaBytes) throw quotaError()
      values.set(key, next)
    },
    removeItem(key) { values.delete(key) },
    values,
    used,
  }
}

function keysFor(id) {
  return createWorkspaceSnapshotKeys((key) => `ensync-native-workspace:${id}:${key}`)
}

function chat(id, projectId = PROJECT.id, messages = 1, padding = 0) {
  return {
    id,
    projectId,
    title: id,
    messages: Array.from({ length: messages }, (_, index) => ({ role: 'user', text: `m${index}${'x'.repeat(padding)}` })),
  }
}

/** Bytes a commit needs while staging and primary both hold the new copy. */
function transientCommitBytes(state, id = CURRENT.id) {
  const scratch = createStorage()
  commitWorkspaceSnapshot(scratch, state, { keys: keysFor(id) })
  return scratch.used() * 2
}

/** Caps storage so the commit of `state` misses by exactly one byte. */
function capJustBelow(storage, state, copies = 2, deficit = 0) {
  const limit = storage.used() + (transientCommitBytes(state) / 2) * copies - 1 - deficit
  const original = storage.setItem
  storage.setItem = function setItem(key, value) {
    const previous = storage.values.get(key)
    const delta = (key.length + String(value).length) * 2 - (previous === undefined ? 0 : (key.length + previous.length) * 2)
    if (storage.used() + delta > limit) throw quotaError()
    return original.call(this, key, value)
  }
}

function writeSnapshot(storage, id, state, committedAt) {
  return commitWorkspaceSnapshot(storage, state, { keys: keysFor(id), now: () => committedAt })
}

const OPTIONS = {
  currentWorkspace: CURRENT,
  retainedWorkspaces: [CURRENT, RETAINED],
}

test('a quota error during commit evicts orphan namespaces and the retry succeeds', () => {
  const storage = createStorage()
  writeSnapshot(storage, RETAINED.id, { projects: [PROJECT], chats: [chat('kept')] }, '2026-12-01T00:00:00.000Z')
  // Two commits give the orphan a backup copy as well as a primary.
  writeSnapshot(storage, ORPHAN_OLD, { projects: [PROJECT], chats: [chat('kept', PROJECT.id, 1, 40_000)] }, '2026-11-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_OLD, { projects: [PROJECT], chats: [chat('kept', PROJECT.id, 1, 40_000)] }, '2026-11-02T00:00:00.000Z')
  assert.ok(storage.getItem(keysFor(ORPHAN_OLD).backup))

  const state = { projects: [PROJECT], chats: [chat('current', PROJECT.id, 1, 30_000)] }
  // Even the staging write is rejected until orphan bytes are reclaimed.
  capJustBelow(storage, state, 1)
  const result = commitWorkspaceSnapshotReclaimingOrphans(storage, state, { ...OPTIONS, keys: keysFor(CURRENT.id) })
  assert.equal(result.commit.source, 'primary')
  assert.equal(result.degraded, false)
  assert.ok(result.reclaimed, 'the first attempt failed and storage was reclaimed')
  assert.ok(result.reclaimed.evictedKeys.includes(keysFor(ORPHAN_OLD).backup))
  assert.deepEqual(readWorkspaceSnapshot(storage, { keys: keysFor(CURRENT.id) }).state, state)
  // The retained window is untouched.
  assert.equal(readWorkspaceSnapshot(storage, { keys: keysFor(RETAINED.id) }).state.chats[0].id, 'kept')
})

test('redundant backups go first, then absorbed orphans, then oldest unique orphans', () => {
  const storage = createStorage()
  writeSnapshot(storage, RETAINED.id, { projects: [PROJECT], chats: [chat('shared')] }, '2026-12-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_OLD, { projects: [OTHER_PROJECT], chats: [chat('unique-old', OTHER_PROJECT.id, 1, 20_000)] }, '2026-10-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_NEW, { projects: [PROJECT], chats: [chat('shared', PROJECT.id, 1, 20_000)] }, '2026-11-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_NEW, { projects: [PROJECT], chats: [chat('shared', PROJECT.id, 1, 20_000)] }, '2026-11-02T00:00:00.000Z')
  const state = { projects: [PROJECT], chats: [chat('current', PROJECT.id, 1, 25_000)] }
  const backupBytes = (keysFor(ORPHAN_NEW).backup.length + storage.getItem(keysFor(ORPHAN_NEW).backup).length) * 2
  // Dropping the redundant backup alone is not enough.
  capJustBelow(storage, state, 2, backupBytes)
  const discarded = []
  const result = commitWorkspaceSnapshotReclaimingOrphans(storage, state, {
    ...OPTIONS,
    keys: keysFor(CURRENT.id),
    onDiscard: (orphan, chats) => discarded.push([orphan.id, chats.map((item) => item.id)]),
  })
  assert.equal(result.commit.source, 'primary')
  // ORPHAN_NEW's chat is held by a retained window, so it went before the
  // older orphan whose chat is unique; the unique orphan survived.
  assert.equal(result.reclaimed.evictedKeys[0], keysFor(ORPHAN_NEW).backup)
  assert.deepEqual(result.reclaimed.evictedWorkspaceIds, [ORPHAN_NEW])
  assert.equal(result.reclaimed.discardedChats, 0)
  assert.deepEqual(discarded, [])
  assert.ok(readWorkspaceSnapshot(storage, { keys: keysFor(ORPHAN_OLD) }))
})

test('retained and current windows are never evicted, even when the commit still fails', () => {
  const storage = createStorage()
  writeSnapshot(storage, RETAINED.id, { projects: [PROJECT], chats: [chat('r', PROJECT.id, 1, 20_000)] }, '2026-12-01T00:00:00.000Z')
  writeSnapshot(storage, CURRENT.id, { projects: [PROJECT], chats: [chat('c', PROJECT.id, 1, 20_000)] }, '2026-12-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_OLD, { projects: [OTHER_PROJECT], chats: [chat('o', OTHER_PROJECT.id, 1, 1_000)] }, '2026-10-01T00:00:00.000Z')
  storage.setItem = () => { throw quotaError() }
  const retainedBefore = storage.getItem(keysFor(RETAINED.id).primary)
  const currentBefore = storage.getItem(keysFor(CURRENT.id).primary)

  assert.throws(
    () => commitWorkspaceSnapshotReclaimingOrphans(storage, { chats: [] }, { ...OPTIONS, keys: keysFor(CURRENT.id) }),
    (error) => isStorageQuotaError(error) && error.reclaimed.evictedWorkspaceIds.includes(ORPHAN_OLD),
  )
  assert.equal(storage.getItem(keysFor(RETAINED.id).primary), retainedBefore)
  assert.equal(storage.getItem(keysFor(CURRENT.id).primary), currentBefore)
  assert.equal(listOrphanWorkspaces(storage, OPTIONS).length, 0)
})

test('an orphan written after the roster was observed is treated as a possibly new window', () => {
  const storage = createStorage()
  writeSnapshot(storage, ORPHAN_NEW, { projects: [PROJECT], chats: [] }, '2026-12-10T12:00:00.000Z')
  storage.setItem = () => { throw quotaError() }
  assert.throws(() => commitWorkspaceSnapshotReclaimingOrphans(storage, { chats: [] }, {
    ...OPTIONS,
    keys: keysFor(CURRENT.id),
    retainedObservedAt: '2026-12-10T11:00:00.000Z',
  }), isStorageQuotaError)
  assert.ok(readWorkspaceSnapshot(storage, { keys: keysFor(ORPHAN_NEW) }))
})

test('a non-native (browser) window never treats namespaces as orphans', () => {
  const storage = createStorage()
  writeSnapshot(storage, ORPHAN_OLD, { projects: [PROJECT], chats: [chat('x')] }, '2026-10-01T00:00:00.000Z')
  assert.deepEqual(listOrphanWorkspaces(storage, { currentWorkspace: { id: null, kind: 'canonical' }, retainedWorkspaces: [] }), [])
})

test('orphan chats for a project open in this window are merged, including a staging-only orphan', () => {
  const storage = createStorage()
  const orphanState = {
    projects: [PROJECT, OTHER_PROJECT],
    chats: [chat('lost-1'), chat('lost-2'), chat('elsewhere'), chat('other-project', OTHER_PROJECT.id), chat('longer', PROJECT.id, 3)],
    drafts: { 'lost-1': 'draft text' },
  }
  writeSnapshot(storage, ORPHAN_OLD, orphanState, '2026-12-01T00:00:00.000Z')
  // Simulate the incident: only the staging slot survived.
  const keys = keysFor(ORPHAN_OLD)
  storage.setItem(keys.staging, storage.getItem(keys.primary))
  storage.removeItem(keys.primary)
  writeSnapshot(storage, RETAINED.id, { projects: [PROJECT], chats: [chat('elsewhere')] }, '2026-12-01T00:00:00.000Z')

  const current = {
    projects: [{ ...PROJECT, id: 'local-shprinzak-new' }],
    activeProjectId: 'local-shprinzak-new',
    chats: [chat('longer', 'local-shprinzak-new', 1)],
    tabs: [],
  }
  const merged = mergeOrphanWorkspaceChats(current, storage, OPTIONS)
  const ids = merged.state.chats.map((item) => item.id)
  assert.ok(ids.includes('lost-1'))
  assert.ok(ids.includes('lost-2'))
  assert.ok(ids.some((id) => id.startsWith('longer-recovered-')), 'a longer orphan transcript is kept as a recovered copy')
  assert.ok(!ids.includes('elsewhere'), 'a chat another retained window holds stays there')
  assert.ok(!ids.includes('other-project'), 'chats of projects not open here are not merged')
  assert.equal(merged.state.chats.find((item) => item.id === 'lost-1').projectId, 'local-shprinzak-new')
  assert.equal(merged.state.drafts['lost-1'], 'draft text')
  assert.deepEqual(merged.state.projects, current.projects)
  assert.deepEqual(merged.summary.mergedWorkspaceIds, [ORPHAN_OLD])

  // Idempotent: a second pass (e.g. after the user deleted a merged chat) adds nothing.
  const afterDelete = { ...merged.state, chats: merged.state.chats.filter((item) => item.id !== 'lost-2') }
  const again = mergeOrphanWorkspaceChats(afterDelete, storage, OPTIONS)
  assert.equal(again.summary.mergedChats, 0)
  assert.deepEqual(again.state.chats.map((item) => item.id), afterDelete.chats.map((item) => item.id))
})

test('merged orphans become absorbed and are reclaimed before any lossy eviction', () => {
  const storage = createStorage()
  writeSnapshot(storage, ORPHAN_OLD, { projects: [PROJECT], chats: [chat('lost', PROJECT.id, 1, 30_000)] }, '2026-12-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_NEW, { projects: [OTHER_PROJECT], chats: [chat('other', OTHER_PROJECT.id, 1, 30_000)] }, '2026-11-01T00:00:00.000Z')
  const merged = mergeOrphanWorkspaceChats({ projects: [PROJECT], chats: [], tabs: [] }, storage, OPTIONS)
  assert.equal(merged.summary.mergedChats, 1)

  capJustBelow(storage, merged.state)
  const result = commitWorkspaceSnapshotReclaimingOrphans(storage, merged.state, { ...OPTIONS, keys: keysFor(CURRENT.id) })
  assert.equal(result.commit.source, 'primary')
  // The older orphan (ORPHAN_NEW, unique chats) would be first in a lossy
  // round; the absorbed one was reclaimed losslessly instead.
  assert.deepEqual(result.reclaimed.evictedWorkspaceIds, [ORPHAN_OLD])
  assert.equal(result.reclaimed.discardedChats, 0)
  assert.ok(readWorkspaceSnapshot(storage, { keys: keysFor(ORPHAN_NEW) }))
  assert.ok(readWorkspaceSnapshot(storage, { keys: keysFor(CURRENT.id) }).state.chats.some((item) => item.id === 'lost'))
})

test('a staging-only commit is surfaced as degraded instead of succeeding silently', () => {
  const storage = createStorage()
  const keys = keysFor(CURRENT.id)
  const original = storage.setItem
  storage.setItem = function setItem(key, value) {
    if (key === keys.primary) throw quotaError()
    return original.call(this, key, value)
  }
  const result = commitWorkspaceSnapshotReclaimingOrphans(storage, { chats: [] }, { ...OPTIONS, keys })
  assert.equal(result.degraded, true)
  assert.equal(result.commit.source, 'staging')
})

test('non-quota storage errors are rethrown untouched', () => {
  const storage = createStorage()
  storage.setItem = () => { throw new Error('disk on fire') }
  assert.throws(
    () => commitWorkspaceSnapshotReclaimingOrphans(storage, { chats: [] }, { ...OPTIONS, keys: keysFor(CURRENT.id) }),
    /disk on fire/,
  )
})

test('startup prune runs only past the usage threshold and never discards unique chats', () => {
  const storage = createStorage()
  writeSnapshot(storage, RETAINED.id, { projects: [PROJECT], chats: [chat('shared')] }, '2026-12-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_OLD, { projects: [PROJECT], chats: [chat('shared', PROJECT.id, 1, 10_000)] }, '2026-10-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_NEW, { projects: [OTHER_PROJECT], chats: [chat('unique', OTHER_PROJECT.id, 1, 10_000)] }, '2026-10-01T00:00:00.000Z')
  const usage = estimateStorageUsageBytes(storage)

  const idle = pruneOrphanWorkspaceStorage(storage, { ...OPTIONS, quotaBytes: usage * 10 })
  assert.equal(idle.pruned, false)
  assert.equal(listOrphanWorkspaces(storage, OPTIONS).length, 2)

  const pruned = pruneOrphanWorkspaceStorage(storage, { ...OPTIONS, quotaBytes: usage, usageRatio: 0.5 })
  assert.equal(pruned.pruned, true)
  assert.deepEqual(pruned.reclaimed.evictedWorkspaceIds, [ORPHAN_OLD])
  assert.ok(readWorkspaceSnapshot(storage, { keys: keysFor(ORPHAN_NEW) }))
})

test('canonical retained storage is protected and read for preserved chats', () => {
  const storage = createStorage()
  commitWorkspaceSnapshot(storage, { projects: [PROJECT], chats: [chat('in-canonical')] }, { keys: createWorkspaceSnapshotKeys() })
  writeSnapshot(storage, ORPHAN_OLD, { projects: [PROJECT], chats: [chat('in-canonical')] }, '2026-10-01T00:00:00.000Z')
  const options = { currentWorkspace: CURRENT, retainedWorkspaces: [CANONICAL, CURRENT] }
  const merged = mergeOrphanWorkspaceChats({ projects: [PROJECT], chats: [] }, storage, options)
  assert.equal(merged.summary.mergedChats, 0)
  const pruned = pruneOrphanWorkspaceStorage(storage, { ...options, quotaBytes: 1 })
  assert.deepEqual(pruned.reclaimed.evictedWorkspaceIds, [ORPHAN_OLD])
  assert.ok(readWorkspaceSnapshot(storage, { keys: createWorkspaceSnapshotKeys() }))
})

test('a new project window seeds from a staging-only snapshot of a closed window', () => {
  const storage = createStorage()
  writeSnapshot(storage, ORPHAN_OLD, { projects: [PROJECT], chats: [chat('a'), chat('b'), chat('c')] }, '2026-12-01T00:00:00.000Z')
  const keys = keysFor(ORPHAN_OLD)
  storage.setItem(keys.staging, storage.getItem(keys.primary))
  storage.removeItem(keys.primary)
  const result = recoverOpenedProjectHistory(null, storage, {
    projectLaunch: { projectId: PROJECT.id, projectPath: PROJECT.path, sourceWorkspace: RETAINED },
  })
  assert.equal(result.summary.recovered, true)
  assert.deepEqual(result.state.chats.map((item) => item.id), ['a', 'b', 'c'])
})

test('as a last resort the oldest unique orphan is discarded and reported', () => {
  const storage = createStorage()
  writeSnapshot(storage, ORPHAN_OLD, { projects: [OTHER_PROJECT], chats: [chat('old-unique', OTHER_PROJECT.id, 1, 30_000)] }, '2026-09-01T00:00:00.000Z')
  writeSnapshot(storage, ORPHAN_NEW, { projects: [OTHER_PROJECT], chats: [chat('new-unique', OTHER_PROJECT.id, 1, 30_000)] }, '2026-11-01T00:00:00.000Z')
  const state = { projects: [PROJECT], chats: [chat('current', PROJECT.id, 1, 20_000)] }
  capJustBelow(storage, state)
  const discarded = []
  const result = commitWorkspaceSnapshotReclaimingOrphans(storage, state, {
    ...OPTIONS,
    keys: keysFor(CURRENT.id),
    onDiscard: (orphan, chats) => discarded.push([orphan.id, chats.map((item) => item.id)]),
  })
  assert.equal(result.commit.source, 'primary')
  assert.deepEqual(discarded, [[ORPHAN_OLD, ['old-unique']]])
  assert.equal(result.reclaimed.discardedChats, 1)
  assert.ok(readWorkspaceSnapshot(storage, { keys: keysFor(ORPHAN_NEW) }), 'only as much as needed is discarded')
})
