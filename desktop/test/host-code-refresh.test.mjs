import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { refreshStaleHost, writeHostCodeVersion } from '../scripts/host-code-refresh.mjs'
import { refreshStaleHostCheck } from '../scripts/continuous-update.mjs'
import { performIncrementalUpdate } from '../scripts/app-bundle-update.mjs'

const OLD = { pid: 4100, port: 51000, token: 't'.repeat(64), instanceId: 'old-instance', startedAt: '2026-12-06T15:48:00.000Z' }
const NEW = { pid: 4200, port: 51001, token: 'u'.repeat(64), instanceId: 'new-instance', startedAt: '2026-12-11T20:23:00.000Z' }

function staleHealth(descriptor, { reasons = [], retireIfIdle = true, stale = true } = {}) {
  return {
    ok: true,
    instanceId: descriptor.instanceId,
    capabilities: { retireIfIdle },
    code: { version: 'old', installedVersion: stale ? 'new' : 'old', stale, sourceCommit: 'a'.repeat(40), installedSourceCommit: 'b'.repeat(40) },
    work: { busy: reasons.length > 0, reasons },
  }
}

/**
 * A scripted Host: `descriptors` is what the rendezvous file shows over time,
 * `healthFor` answers health per descriptor, and retiring swaps in `NEW`.
 */
function fakeHost(overrides = {}) {
  const calls = []
  const logs = []
  let current = OLD
  let retired = false
  const deps = {
    log: (message) => logs.push(message),
    readHostDescriptor: async () => current,
    fetchHostHealth: async (descriptor) => descriptor.instanceId === OLD.instanceId
      ? (retired ? null : staleHealth(OLD))
      : staleHealth(NEW, { stale: false }),
    hasActiveLanding: async () => false,
    hasRunningChatJobs: async () => false,
    brokerKeepsHostBusy: async () => false,
    isAppShellRunning: async () => true,
    requestHostRetire: async (descriptor) => {
      calls.push(['retire', descriptor.instanceId])
      retired = true
      return { retired: true, reason: 'stale_code' }
    },
    sendSigterm: (pid) => { calls.push(['sigterm', pid]); retired = true; return true },
    waitForProcessExit: async (pid) => {
      calls.push(['waitForExit', pid])
      if (!retired) return false
      // The window's heartbeat respawns a Host right after the old one exits.
      if (overrides.respawn !== false) current = NEW
      else current = null
      return true
    },
    sleep: async (ms) => { calls.push(['sleep', ms]) },
    now: (() => { let t = 0; return () => (t += 1_000) })(),
    respawnTimeoutMs: 5_000,
    launchApp: async () => { calls.push(['launchApp']); current = NEW; return true },
    newestHostCodeMtimeMs: async () => Date.parse('2026-12-06T15:58:00.000Z'),
    ...overrides,
  }
  return { deps, calls, logs, setCurrent: (value) => { current = value } }
}

test('busy stale Host: waits without stopping it, and logs the wait once', async () => {
  const { deps, calls, logs } = fakeHost({ hasRunningChatJobs: async () => true })
  const state = {}

  assert.deepEqual(await refreshStaleHost(deps, state), { status: 'waiting', reason: 'an Ensync chat job is running' })
  assert.deepEqual(await refreshStaleHost(deps, state), { status: 'waiting', reason: 'an Ensync chat job is running' })

  assert.deepEqual(calls, [])
  assert.equal(logs.length, 1)
  assert.match(logs[0], /runs older code .* waiting: an Ensync chat job is running/)
})

test('busy per the Host itself (landing, phone broker job) also waits', async () => {
  const { deps, calls } = fakeHost({
    fetchHostHealth: async () => staleHealth(OLD, { reasons: ['phone_broker'] }),
  })
  const result = await refreshStaleHost(deps, {})
  assert.equal(result.status, 'waiting')
  assert.equal(result.reason, 'a phone job is running')
  assert.deepEqual(calls, [])
})

test('idle stale Host with the window open: re-checks, asks it to retire, and verifies the respawned Host', async () => {
  const { deps, calls, logs } = fakeHost()

  const result = await refreshStaleHost(deps, {})

  assert.deepEqual(result, { status: 'restarted', respawned: true, pid: NEW.pid, stale: false })
  assert.deepEqual(calls, [['sleep', 3_000], ['retire', OLD.instanceId], ['waitForExit', OLD.pid]])
  assert.ok(logs.some((line) => /Restarted the Ensync Host \(pid 4100\)/.test(line)))
  assert.ok(logs.some((line) => /new Ensync Host is up \(pid 4200\) on the installed code/.test(line)))
})

test('a job that starts during the settle wait aborts the restart', async () => {
  let checks = 0
  const { deps, calls, logs } = fakeHost({
    hasRunningChatJobs: async () => ++checks > 1,
  })

  const result = await refreshStaleHost(deps, {})

  assert.deepEqual(result, { status: 'aborted', reason: 'an Ensync chat job is running' })
  assert.deepEqual(calls, [['sleep', 3_000]])
  assert.ok(logs.some((line) => /Work started while the stale Ensync Host was about to restart/.test(line)))
})

test('a job the Host admits at the last moment makes it refuse to retire, and nothing is signalled', async () => {
  const { deps, calls } = fakeHost({
    requestHostRetire: async () => ({ retired: false, reason: 'busy', busy: ['chat_job'] }),
  })
  assert.deepEqual(await refreshStaleHost(deps, {}), { status: 'aborted', reason: 'busy' })
  assert.deepEqual(calls, [['sleep', 3_000]])
})

test('a Host replaced during the settle wait is left alone', async () => {
  const fake = fakeHost()
  fake.deps.sleep = async () => { fake.setCurrent(NEW) }
  assert.deepEqual(await refreshStaleHost(fake.deps, {}), { status: 'aborted', reason: 'the Host changed while waiting' })
})

test('an older Host without the retire route is judged by file times and stopped with SIGTERM', async () => {
  const { deps, calls } = fakeHost({
    fetchHostHealth: async (descriptor) => descriptor.instanceId === OLD.instanceId
      ? { ok: true, instanceId: OLD.instanceId, capabilities: {} }
      : staleHealth(NEW, { stale: false }),
  })
  const result = await refreshStaleHost(deps, {})
  assert.equal(result.status, 'restarted')
  assert.equal(result.respawned, true)
  assert.deepEqual(calls.slice(0, 3), [['sleep', 3_000], ['sigterm', OLD.pid], ['waitForExit', OLD.pid]])
})

test('an older Host started after the installed files is current', async () => {
  const { deps, calls } = fakeHost({
    fetchHostHealth: async () => ({ ok: true, instanceId: OLD.instanceId, capabilities: {} }),
    newestHostCodeMtimeMs: async () => Date.parse('2026-12-01T00:00:00.000Z'),
  })
  assert.deepEqual(await refreshStaleHost(deps, {}), { status: 'current' })
  assert.deepEqual(calls, [])
})

test('when no Host respawns, Ensync is reopened and the new Host verified', async () => {
  const { deps, calls } = fakeHost({ respawn: false })
  const result = await refreshStaleHost(deps, {})
  assert.deepEqual(result, { status: 'restarted', respawned: true, launched: true, pid: NEW.pid })
  assert.ok(calls.some(([name]) => name === 'launchApp'))
})

test('with Ensync closed, the Host is retired and the next launch loads the new code', async () => {
  const { deps, calls } = fakeHost({ isAppShellRunning: async () => false, respawn: false })
  assert.deepEqual(await refreshStaleHost(deps, {}), { status: 'restarted', respawned: false, appOpen: false })
  assert.ok(!calls.some(([name]) => name === 'launchApp'))
})

test('a Host that does not exit in time is reported, not killed', async () => {
  const { deps, calls } = fakeHost({ waitForProcessExit: async () => false })
  assert.deepEqual(await refreshStaleHost(deps, {}), { status: 'retire_timeout' })
  assert.ok(!calls.some(([name]) => name === 'sigterm'))
})

test('a current Host or no Host needs nothing', async () => {
  const current = fakeHost({ fetchHostHealth: async () => staleHealth(OLD, { stale: false }) })
  assert.deepEqual(await refreshStaleHost(current.deps, {}), { status: 'current' })
  const none = fakeHost({ readHostDescriptor: async () => null })
  assert.deepEqual(await refreshStaleHost(none.deps, {}), { status: 'no_host' })
  assert.deepEqual([...current.calls, ...none.calls], [])
})

test('the poller entry point skips when the app bundle is missing', async () => {
  assert.deepEqual(await refreshStaleHostCheck({}, { pathExists: async () => false }), { status: 'skipped' })
})

test('installing host files records which commit they came from, outside the Host code stamp', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ensync-host-version-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  await writeHostCodeVersion({ hostDest: root, commit: 'c'.repeat(40), now: () => new Date('2026-12-11T00:00:00Z') })
  const written = JSON.parse(await readFile(join(root, 'code-version.json'), 'utf8'))
  assert.equal(written.sourceCommit, 'c'.repeat(40))
  assert.equal(await writeHostCodeVersion({ hostDest: root, commit: 'not a commit' }), false)

  const app = join(root, 'Ensync.app')
  const resources = join(app, 'Contents', 'Resources')
  const hostSrc = join(root, 'src-host')
  await mkdir(join(resources, 'host'), { recursive: true })
  await mkdir(hostSrc)
  await writeFile(join(hostSrc, 'server.mjs'), 'export {}\n')
  await performIncrementalUpdate({
    appBundle: app,
    hostSrc,
    hostDest: join(resources, 'host'),
    rebuildUi: false,
    killAndRelaunch: false,
    updateAsar: false,
    repoRoot: root,
    landingJournalPath: join(root, 'landing.json'),
    sourceCommit: 'd'.repeat(40),
  })
  const recorded = JSON.parse(await readFile(join(resources, 'host', 'code-version.json'), 'utf8'))
  assert.equal(recorded.sourceCommit, 'd'.repeat(40))
})
