import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  createWorkspaceSnapshotIpcHandlers,
  createWorkspaceSnapshotStore,
  decodeWorkspaceSnapshotEnvelope,
  WORKSPACE_SNAPSHOT_ARCHIVE_CHANNEL,
  WORKSPACE_SNAPSHOT_LIST_CHANNEL,
  WORKSPACE_SNAPSHOT_READ_CHANNEL,
  WORKSPACE_SNAPSHOT_WRITE_CHANNEL,
} from '../src/workspace-snapshots.mjs'

const ISOLATED = { id: '11111111-1111-4111-8111-111111111111', kind: 'isolated' }
const OTHER = '22222222-2222-4222-8222-222222222222'

function checksum(value) {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function envelope(revision, state = { chats: [] }) {
  const payload = JSON.stringify(state)
  return JSON.stringify({
    format: 'ensync-workspace',
    version: 3,
    revision,
    committedAt: `2026-12-11T00:00:0${revision % 10}.000Z`,
    checksum: checksum(payload),
    payload,
  })
}

function tempDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ensync-snapshots-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('writes are atomic, keep one .bak, and read back the newest valid revision', (t) => {
  const directory = tempDirectory(t)
  const store = createWorkspaceSnapshotStore({ directory })
  assert.deepEqual(store.write(ISOLATED.id, envelope(1)), { ok: true, written: true, revision: 1 })
  assert.deepEqual(store.write(ISOLATED.id, envelope(2)), { ok: true, written: true, revision: 2 })
  assert.equal(store.read(ISOLATED.id).revision, 2)
  assert.equal(decodeWorkspaceSnapshotEnvelope(readFileSync(join(directory, `${ISOLATED.id}.json.bak`), 'utf8')).revision, 1)
  assert.equal(existsSync(join(directory, `${ISOLATED.id}.json.tmp`)), false)
  store.write('canonical', envelope(1))
  assert.ok(existsSync(join(directory, 'canonical.json')))
  assert.deepEqual(store.list(), [ISOLATED.id, 'canonical'].sort())
})

test('a corrupt primary falls back to .bak, and a crash between renames recovers from tmp', (t) => {
  const directory = tempDirectory(t)
  const store = createWorkspaceSnapshotStore({ directory })
  const file = join(directory, `${ISOLATED.id}.json`)
  store.write(ISOLATED.id, envelope(1))
  store.write(ISOLATED.id, envelope(2))
  writeFileSync(file, '{"truncated":')
  assert.equal(store.read(ISOLATED.id).revision, 1)

  // Crash after `file -> .bak` but before `tmp -> file`.
  store.write(ISOLATED.id, envelope(3))
  writeFileSync(`${file}.tmp`, envelope(4))
  renameSync(file, `${file}.bak`)
  assert.equal(store.read(ISOLATED.id).revision, 4)
  store.write(ISOLATED.id, envelope(5))
  assert.equal(store.read(ISOLATED.id).revision, 5)
  assert.equal(decodeWorkspaceSnapshotEnvelope(readFileSync(`${file}.bak`, 'utf8')).revision, 4, 'the tmp commit became the backup')
})

test('invalid envelopes are refused and stale commits never overwrite newer bytes', (t) => {
  const directory = tempDirectory(t)
  const store = createWorkspaceSnapshotStore({ directory })
  assert.throws(() => store.write(ISOLATED.id, '{"format":"ensync-workspace"}'), /checksum validation/)
  const tampered = JSON.parse(envelope(1))
  tampered.payload = '{"chats":[1]}'
  assert.throws(() => store.write(ISOLATED.id, JSON.stringify(tampered)), /checksum validation/)
  assert.throws(() => store.write('../escape', envelope(1)), /valid workspace snapshot target/)

  store.write(ISOLATED.id, envelope(3))
  assert.deepEqual(store.write(ISOLATED.id, envelope(2)), { ok: false, error: 'stale', revision: 3 })
  assert.deepEqual(store.write(ISOLATED.id, envelope(2), { onlyIfNewer: true }), { ok: true, written: false, revision: 3 })
  assert.deepEqual(store.write(ISOLATED.id, envelope(3)), { ok: true, written: false, revision: 3 })
  assert.equal(store.read(ISOLATED.id).revision, 3)
})

test('archives are verified, content-addressed, and idempotent', (t) => {
  const directory = tempDirectory(t)
  const store = createWorkspaceSnapshotStore({ directory })
  const first = store.archive(OTHER, envelope(7))
  const second = store.archive(OTHER, envelope(7))
  assert.equal(first.path, second.path)
  assert.equal(readFileSync(first.path, 'utf8'), envelope(7))
  assert.match(first.path, new RegExp(`archive[\\\\/]${OTHER}-r7-[0-9a-f]{16}\\.json$`))
  assert.deepEqual(store.list(), [], 'archives are not live workspaces')
})

test('IPC handlers always set returnValue and only let a window commit its own workspace', (t) => {
  const directory = tempDirectory(t)
  const store = createWorkspaceSnapshotStore({ directory })
  let authorized = true
  const handlers = createWorkspaceSnapshotIpcHandlers({
    isAuthorized: () => authorized,
    identityForWebContents: () => ISOLATED,
    store: () => store,
  })
  const call = (handler, argument) => {
    const event = { sender: {} }
    handler(event, argument)
    assert.ok(Object.hasOwn(event, 'returnValue'), 'a sendSync caller is always released')
    return event.returnValue
  }
  assert.equal(call(handlers.write, { target: ISOLATED.id, encoded: envelope(1) }).ok, true)
  assert.deepEqual(call(handlers.write, { target: OTHER, encoded: envelope(1) }), { ok: false, error: 'foreign_target' })
  assert.deepEqual(call(handlers.write, { target: 'canonical', encoded: envelope(1) }), { ok: false, error: 'foreign_target' })
  assert.equal(call(handlers.write, { target: OTHER, encoded: envelope(1), onlyIfNewer: true }).ok, true, 'migration may write any workspace')
  assert.equal(call(handlers.read, ISOLATED.id).revision, 1)
  assert.deepEqual(call(handlers.list).targets, [ISOLATED.id, OTHER].sort())
  assert.equal(call(handlers.archive, { target: OTHER, encoded: envelope(2) }).ok, true)
  assert.equal(call(handlers.write, { target: ISOLATED.id, encoded: 'garbage' }).ok, false)
  const broken = createWorkspaceSnapshotIpcHandlers({
    isAuthorized: () => true,
    identityForWebContents: () => ISOLATED,
    store: () => { throw new Error('disk gone') },
  })
  assert.deepEqual(call(broken.read, ISOLATED.id), { ok: false, error: 'disk gone' })
  authorized = false
  assert.deepEqual(call(handlers.read, ISOLATED.id), { ok: false, error: 'unauthorized' })
})

test('workspace snapshot IPC is synchronous end to end and packaged', async () => {
  const desktopRoot = resolve(import.meta.dirname, '..')
  const [main, preload, manifest] = await Promise.all([
    readFile(resolve(desktopRoot, 'src/main.mjs'), 'utf8'),
    readFile(resolve(desktopRoot, 'src/preload.cjs'), 'utf8'),
    readFile(resolve(desktopRoot, 'package.json'), 'utf8').then(JSON.parse),
  ])
  const bridgeBlock = main.slice(main.indexOf('function registerNativeBridge()'), main.indexOf('function unregisterNativeBridge()'))
  for (const [name, channel] of [
    ['LIST', WORKSPACE_SNAPSHOT_LIST_CHANNEL],
    ['READ', WORKSPACE_SNAPSHOT_READ_CHANNEL],
    ['WRITE', WORKSPACE_SNAPSHOT_WRITE_CHANNEL],
    ['ARCHIVE', WORKSPACE_SNAPSHOT_ARCHIVE_CHANNEL],
  ]) {
    assert.ok(bridgeBlock.includes(`ipcMain.on(WORKSPACE_SNAPSHOT_${name}_CHANNEL`), `${name} uses ipcMain.on`)
    assert.ok(main.includes(`ipcMain.removeListener(WORKSPACE_SNAPSHOT_${name}_CHANNEL`))
    assert.ok(preload.includes(`const WORKSPACE_SNAPSHOT_${name}_CHANNEL = '${channel}'`))
    assert.match(preload, new RegExp(`ipcRenderer\\.sendSync\\(WORKSPACE_SNAPSHOT_${name}_CHANNEL`))
  }
  assert.ok(manifest.build.files.includes('src/workspace-snapshots.mjs'))
})
