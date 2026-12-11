import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  commitWorkspaceSnapshot,
  createWorkspaceSnapshotKeys,
  readWorkspaceSnapshot,
} from '../src/lib/workspacePersistence.mjs'
import {
  createDurableWorkspaceStorage,
  migrateLocalWorkspaceSnapshotsToDisk,
} from '../src/lib/durableWorkspaceStorage.mjs'
import {
  commitWorkspaceSnapshotReclaimingOrphans,
  isStorageQuotaError,
  mergeOrphanWorkspaceChats,
  reclaimOrphanWorkspaceStorage,
  workspacePersistenceWarning,
} from '../src/lib/orphanWorkspaceStorage.mjs'
import {
  createWorkspaceSnapshotIpcHandlers,
  createWorkspaceSnapshotStore,
} from '../desktop/src/workspace-snapshots.mjs'

const CURRENT = { id: '11111111-1111-4111-8111-111111111111', kind: 'isolated' }
const CANONICAL = { id: '33333333-3333-4333-8333-333333333333', kind: 'canonical' }
const ORPHAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PROJECT = { id: 'local-nadlan', name: 'nadlan-desk', path: '/Users/m/dev/nadlan-desk', host: 'local' }
const OPTIONS = { currentWorkspace: CURRENT, retainedWorkspaces: [CANONICAL, CURRENT] }

function quotaError() {
  const error = new Error('The quota has been exceeded.')
  error.name = 'QuotaExceededError'
  error.code = 22
  return error
}

function createLocalStorage() {
  const values = new Map()
  return {
    get length() { return values.size },
    key(index) { return [...values.keys()][index] ?? null },
    getItem(key) { return values.has(key) ? values.get(key) : null },
    setItem(key, value) { values.set(key, String(value)) },
    removeItem(key) { values.delete(key) },
    values,
  }
}

function tempDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ensync-durable-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/**
 * The exact synchronous shape preload exposes: each call runs the main
 * process handler and returns its event.returnValue (ipcRenderer.sendSync).
 */
function bridgeFor(store, identity = CURRENT) {
  const handlers = createWorkspaceSnapshotIpcHandlers({
    isAuthorized: () => true,
    identityForWebContents: () => identity,
    store: () => store,
  })
  const sendSync = (handler, argument) => {
    const event = { sender: {} }
    handler(event, argument)
    return event.returnValue
  }
  return {
    list: () => sendSync(handlers.list),
    read: (target) => sendSync(handlers.read, target),
    write: (target, encoded, options) => sendSync(handlers.write, { target, encoded, onlyIfNewer: options?.onlyIfNewer === true }),
    archive: (target, encoded) => sendSync(handlers.archive, { target, encoded }),
  }
}

function keysFor(id) {
  return createWorkspaceSnapshotKeys((key) => `ensync-native-workspace:${id}:${key}`)
}

function chat(id, projectId = PROJECT.id) {
  return { id, projectId, title: id, messages: [{ role: 'user', text: id }] }
}

test('a desktop commit is written to disk, frees localStorage, and is read back after reload', (t) => {
  const directory = tempDirectory(t)
  const local = createLocalStorage()
  const keys = keysFor(CURRENT.id)
  // An older localStorage copy exists from before the disk store.
  commitWorkspaceSnapshot(local, { chats: [chat('old')] }, { keys })

  const storage = createDurableWorkspaceStorage(local, bridgeFor(createWorkspaceSnapshotStore({ directory })))
  const first = commitWorkspaceSnapshot(storage, { projects: [PROJECT], chats: [chat('a')] }, { keys })
  assert.equal(first.source, 'durable')
  assert.equal(first.revision, 2, 'the revision continues past the localStorage copy')
  assert.equal(local.getItem(keys.primary), null, 'older localStorage copies are removed once disk is verified')
  assert.equal(local.getItem(keys.backup), null)
  const second = commitWorkspaceSnapshot(storage, { projects: [PROJECT], chats: [chat('a'), chat('b')] }, { keys })
  assert.equal(second.revision, 3)
  assert.ok(existsSync(join(directory, `${CURRENT.id}.json`)))
  assert.ok(existsSync(join(directory, `${CURRENT.id}.json.bak`)), 'one .bak of the previous commit is kept')
  assert.equal([...local.values.keys()].length, 0)

  // Reload: a fresh renderer with a fresh overlay and store instance.
  const reloaded = createDurableWorkspaceStorage(local, bridgeFor(createWorkspaceSnapshotStore({ directory })))
  const snapshot = readWorkspaceSnapshot(reloaded, { keys })
  assert.equal(snapshot.source, 'durable')
  assert.equal(snapshot.revision, 3)
  assert.deepEqual(snapshot.state.chats.map((item) => item.id), ['a', 'b'])
})

test('an unload-time commit is on disk before the synchronous call returns', (t) => {
  const directory = tempDirectory(t)
  const storage = createDurableWorkspaceStorage(createLocalStorage(), bridgeFor(createWorkspaceSnapshotStore({ directory })))
  const keys = keysFor(CURRENT.id)
  const listeners = []
  const window = { addEventListener: (type, listener) => listeners.push([type, listener]) }
  let returned = null
  window.addEventListener('pagehide', () => {
    returned = commitWorkspaceSnapshot(storage, { chats: [chat('typed-just-before-quit')] }, { keys })
  })
  // Dispatch synchronously, then read the file in the same tick: nothing is awaited.
  for (const [type, listener] of listeners) if (type === 'pagehide') listener()
  assert.equal(typeof returned?.then, 'undefined', 'the commit is not asynchronous')
  const onDisk = JSON.parse(readFileSync(join(directory, `${CURRENT.id}.json`), 'utf8'))
  assert.equal(onDisk.revision, returned.revision)
  assert.equal(JSON.parse(onDisk.payload).chats[0].id, 'typed-just-before-quit')
})

test('startup migration copies every localStorage snapshot to disk, then frees it', (t) => {
  const directory = tempDirectory(t)
  const local = createLocalStorage()
  const store = createWorkspaceSnapshotStore({ directory })
  commitWorkspaceSnapshot(local, { chats: [chat('c1')] }, { keys: keysFor(CURRENT.id) })
  commitWorkspaceSnapshot(local, { chats: [chat('c1'), chat('c2')] }, { keys: keysFor(CURRENT.id) })
  commitWorkspaceSnapshot(local, { chats: [chat('canonical')] }, { keys: createWorkspaceSnapshotKeys() })
  // A closed window that left only a staging slot (the original incident).
  const orphanKeys = keysFor(ORPHAN)
  commitWorkspaceSnapshot(local, { projects: [PROJECT], chats: [chat('staging-only')] }, { keys: orphanKeys })
  local.setItem(orphanKeys.staging, local.getItem(orphanKeys.primary))
  local.removeItem(orphanKeys.primary)
  local.setItem('ensync-split-layout-v1', '{"keep":true}')

  const storage = createDurableWorkspaceStorage(local, bridgeFor(store))
  const summary = migrateLocalWorkspaceSnapshotsToDisk(local, storage)
  assert.deepEqual(summary.migratedTargets.sort(), [CURRENT.id, ORPHAN, 'canonical'].sort())
  assert.deepEqual(summary.failedTargets, [])
  assert.deepEqual([...local.values.keys()], ['ensync-split-layout-v1'], 'only non-snapshot keys remain')
  assert.equal(store.read(CURRENT.id).revision, 2)
  assert.equal(readWorkspaceSnapshot(storage, { keys: keysFor(CURRENT.id) }).state.chats.length, 2)
  assert.equal(readWorkspaceSnapshot(storage, { keys: createWorkspaceSnapshotKeys() }).state.chats[0].id, 'canonical')
  assert.equal(readWorkspaceSnapshot(storage, { keys: orphanKeys }).state.chats[0].id, 'staging-only')

  // Idempotent, and an older localStorage copy never overwrites newer disk.
  commitWorkspaceSnapshot(local, { chats: [chat('stale')] }, { keys: keysFor(CURRENT.id) })
  const again = migrateLocalWorkspaceSnapshotsToDisk(local, storage)
  assert.deepEqual(again.migratedTargets, [CURRENT.id])
  assert.equal(store.read(CURRENT.id).revision, 2)
  assert.equal(JSON.parse(JSON.parse(store.read(CURRENT.id).encoded).payload).chats.length, 2)
  assert.equal(local.getItem(keysFor(CURRENT.id).primary), null)
})

test('migration keeps localStorage copies when the disk cannot be written', (t) => {
  const parent = tempDirectory(t)
  const blocked = join(parent, 'not-a-directory')
  writeFileSync(blocked, 'file in the way')
  const local = createLocalStorage()
  commitWorkspaceSnapshot(local, { chats: [chat('keep-me')] }, { keys: keysFor(CURRENT.id) })
  const storage = createDurableWorkspaceStorage(local, bridgeFor(createWorkspaceSnapshotStore({ directory: blocked })))
  const summary = migrateLocalWorkspaceSnapshotsToDisk(local, storage)
  assert.deepEqual(summary.migratedTargets, [])
  assert.equal(summary.failedTargets.length, 1)
  assert.ok(local.getItem(keysFor(CURRENT.id).primary))
})

test('an unwritable disk falls back to localStorage and keeps the warning visible', (t) => {
  const parent = tempDirectory(t)
  const blocked = join(parent, 'not-a-directory')
  writeFileSync(blocked, 'file in the way')
  const local = createLocalStorage()
  const storage = createDurableWorkspaceStorage(local, bridgeFor(createWorkspaceSnapshotStore({ directory: blocked })))
  const keys = keysFor(CURRENT.id)

  const result = commitWorkspaceSnapshotReclaimingOrphans(storage, { chats: [chat('fallback')] }, { ...OPTIONS, keys })
  assert.equal(result.commit.source, 'primary')
  assert.ok(result.commit.durableError, 'the disk failure is carried on the result')
  assert.equal(result.degraded, true)
  assert.equal(readWorkspaceSnapshot(local, { keys }).state.chats[0].id, 'fallback')
  const warning = workspacePersistenceWarning({ result })
  assert.match(warning, /could not save this window to disk/)

  // Disk and browser storage both failing: the commit throws and the warning says so.
  local.setItem = () => { throw quotaError() }
  let thrown = null
  try {
    commitWorkspaceSnapshotReclaimingOrphans(storage, { chats: [chat('nowhere')] }, { ...OPTIONS, keys })
  } catch (error) {
    thrown = error
  }
  assert.ok(isStorageQuotaError(thrown))
  assert.match(workspacePersistenceWarning({ error: thrown }), /cannot save this window.*Saving to disk also failed/s)

  // A healthy durable commit clears the warning.
  const healthy = createDurableWorkspaceStorage(createLocalStorage(), bridgeFor(createWorkspaceSnapshotStore({ directory: join(parent, 'ok') })))
  const ok = commitWorkspaceSnapshotReclaimingOrphans(healthy, { chats: [] }, { ...OPTIONS, keys })
  assert.equal(ok.commit.source, 'durable')
  assert.equal(workspacePersistenceWarning({ result: ok }), null)
})

test('a commit whose renderer cache is stale is rejected rather than overwriting newer disk bytes', (t) => {
  const directory = tempDirectory(t)
  const store = createWorkspaceSnapshotStore({ directory })
  const keys = keysFor(CURRENT.id)
  const storage = createDurableWorkspaceStorage(createLocalStorage(), bridgeFor(store))
  commitWorkspaceSnapshot(storage, { chats: [chat('one')] }, { keys })
  // Another writer advanced the same file behind this renderer's cache.
  const other = createDurableWorkspaceStorage(createLocalStorage(), bridgeFor(store))
  commitWorkspaceSnapshot(other, { chats: [chat('two')] }, { keys })
  commitWorkspaceSnapshot(other, { chats: [chat('three')] }, { keys })
  const stale = commitWorkspaceSnapshot(storage, { chats: [chat('stale')] }, { keys })
  assert.equal(stale.source, 'primary')
  assert.match(String(stale.durableError?.message), /stale/)
  assert.equal(JSON.parse(JSON.parse(store.read(CURRENT.id).encoded).payload).chats[0].id, 'three')
  // The cache was dropped, so the next commit rereads disk and succeeds.
  assert.equal(commitWorkspaceSnapshot(storage, { chats: [chat('four')] }, { keys }).source, 'durable')
})

test('every eviction archives the snapshot to disk first, and skips it when archiving fails', (t) => {
  const directory = tempDirectory(t)
  const local = createLocalStorage()
  const orphanKeys = keysFor(ORPHAN)
  commitWorkspaceSnapshot(local, { projects: [PROJECT], chats: [chat('only-here', 'local-elsewhere')] }, {
    keys: orphanKeys,
    now: () => '2026-10-01T00:00:00.000Z',
  })
  const encoded = local.getItem(orphanKeys.primary)

  const failingBridge = { ...bridgeFor(createWorkspaceSnapshotStore({ directory })), archive: () => ({ ok: false, error: 'EACCES' }) }
  const failing = createDurableWorkspaceStorage(local, failingBridge)
  const refused = reclaimOrphanWorkspaceStorage(failing, { ...OPTIONS, allowLossy: true })
  assert.deepEqual(refused.evictedWorkspaceIds, [])
  assert.deepEqual(refused.skippedWithoutCopy, [ORPHAN])
  assert.equal(local.getItem(orphanKeys.primary), encoded)

  const storage = createDurableWorkspaceStorage(local, bridgeFor(createWorkspaceSnapshotStore({ directory })))
  const discarded = []
  const evicted = reclaimOrphanWorkspaceStorage(storage, {
    ...OPTIONS,
    allowLossy: true,
    onDiscard: (orphan, chats) => discarded.push([orphan.id, chats.map((item) => item.id)]),
  })
  assert.deepEqual(evicted.evictedWorkspaceIds, [ORPHAN])
  assert.deepEqual(discarded, [[ORPHAN, ['only-here']]])
  assert.equal(local.getItem(orphanKeys.primary), null)
  const archived = readdirSync(join(directory, 'archive')).filter((name) => name.endsWith('.json'))
  assert.equal(archived.length, 1)
  assert.match(archived[0], new RegExp(`^${ORPHAN}-r1-`))
  assert.equal(readFileSync(join(directory, 'archive', archived[0]), 'utf8'), encoded, 'the exact bytes are archived')
})

test('orphan chat merge reads closed windows from the disk store', (t) => {
  const directory = tempDirectory(t)
  const store = createWorkspaceSnapshotStore({ directory })
  const scratch = createLocalStorage()
  commitWorkspaceSnapshot(scratch, { projects: [PROJECT], chats: [chat('from-disk')] }, { keys: keysFor(ORPHAN) })
  store.write(ORPHAN, scratch.getItem(keysFor(ORPHAN).primary), { onlyIfNewer: true })

  const storage = createDurableWorkspaceStorage(createLocalStorage(), bridgeFor(store))
  const merged = mergeOrphanWorkspaceChats({ projects: [PROJECT], chats: [], tabs: [] }, storage, OPTIONS)
  assert.deepEqual(merged.state.chats.map((item) => item.id), ['from-disk'])
  assert.deepEqual(merged.summary.mergedWorkspaceIds, [ORPHAN])
  // A disk-only orphan frees no localStorage quota and is never an eviction candidate.
  const reclaimed = reclaimOrphanWorkspaceStorage(storage, { ...OPTIONS, allowLossy: true })
  assert.deepEqual(reclaimed.evictedKeys, [])
  assert.ok(store.read(ORPHAN))
})
