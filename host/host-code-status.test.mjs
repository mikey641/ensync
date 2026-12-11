import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createHostCodeStatus,
  hostSourceStamp,
  hostWorkBusyReasons,
  readHostCodeCommit,
} from './daemon-lifecycle.mjs'
import { createEnsyncHost } from './server.mjs'
import { hostCodeNotice } from '../src/lib/hostCodeNotice.mjs'

const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)

async function hostDirectory(context) {
  const root = await mkdtemp(join(tmpdir(), 'ensync-host-code-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const host = join(root, 'host')
  await mkdir(host)
  await writeFile(join(host, 'server.mjs'), 'export const v = 1\n')
  await writeFile(join(root, 'build-info.json'), JSON.stringify({ buildId: 'build-1', sourceCommit: COMMIT_A }))
  return { root, host }
}

test('Host code status reports the loaded version and turns stale when installed host code changes', async (context) => {
  const { host } = await hostDirectory(context)
  const status = createHostCodeStatus({
    hostDirectory: host,
    loadedStamp: await hostSourceStamp(host),
    loadedCommit: await readHostCodeCommit(host),
    cacheMs: 0,
  })

  const before = await status()
  assert.equal(before.stale, false)
  assert.equal(before.sourceCommit, COMMIT_A)
  assert.equal(before.buildId, 'build-1')
  assert.equal(before.version, before.installedVersion)

  await writeFile(join(host, 'server.mjs'), 'export const v = 22\n')
  await utimes(join(host, 'server.mjs'), new Date(), new Date(Date.now() + 5_000))
  await writeFile(join(host, 'code-version.json'), JSON.stringify({ sourceCommit: COMMIT_B }))
  const after = await status()
  assert.equal(after.stale, true)
  assert.equal(after.sourceCommit, COMMIT_A)
  assert.equal(after.installedSourceCommit, COMMIT_B)
  assert.notEqual(after.version, after.installedVersion)
})

test('Host code status never reports stale from an unknown stamp', async () => {
  const status = createHostCodeStatus({ hostDirectory: '/nowhere', loadedStamp: 'abc', stamp: async () => null, readCommit: async () => ({}) })
  assert.equal((await status()).stale, false)
  const unloaded = createHostCodeStatus({ hostDirectory: '/nowhere', loadedStamp: null, stamp: async () => 'def', readCommit: async () => ({}) })
  assert.equal((await unloaded()).stale, false)
})

test('restart-blocking work ignores window leases and an idle phone broker, but not running work', () => {
  assert.deepEqual(hostWorkBusyReasons({}), [])
  assert.deepEqual(hostWorkBusyReasons({ brokerActiveJobs: 0 }), [])
  assert.deepEqual(hostWorkBusyReasons({
    chatJobsRunning: true,
    landingActive: true,
    deliveryActive: true,
    scheduledActive: true,
    brokerActiveJobs: 2,
  }), ['chat_job', 'landing', 'delivery', 'scheduled_task', 'phone_broker'])
})

test('Host health reports code and work, and retire-if-idle answers 202 only when the Host retires', async (context) => {
  let answer = { retired: false, reason: 'busy', busy: ['chat_job'] }
  const requests = []
  const server = createEnsyncHost({
    instanceId: 'instance-1',
    hostLifecycle: {
      codeStatus: async () => ({ version: 'v1', installedVersion: 'v2', stale: true, sourceCommit: COMMIT_A, installedSourceCommit: COMMIT_B }),
      workBusy: () => ['chat_job'],
      retireIfIdle: async (request) => { requests.push(request); return answer },
    },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`

  const health = await fetch(`${base}/api/health`).then((response) => response.json())
  assert.equal(health.code.stale, true)
  assert.equal(health.code.installedSourceCommit, COMMIT_B)
  assert.deepEqual(health.work, { busy: true, reasons: ['chat_job'] })
  assert.equal(health.capabilities.retireIfIdle, true)

  const retire = () => fetch(`${base}/api/daemon/retire-if-idle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId: 'instance-1' }),
  })
  const refused = await retire()
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).reason, 'busy')

  answer = { retired: true, reason: 'stale_code' }
  const accepted = await retire()
  assert.equal(accepted.status, 202)
  assert.deepEqual(requests, [{ instanceId: 'instance-1' }, { instanceId: 'instance-1' }])
})

test('a Host without lifecycle hooks reports no code and offers no retire route', async (context) => {
  const server = createEnsyncHost()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const health = await fetch(`${base}/api/health`).then((response) => response.json())
  assert.equal(health.code, null)
  assert.equal(health.capabilities.retireIfIdle, false)
  const response = await fetch(`${base}/api/daemon/retire-if-idle`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
  assert.notEqual(response.status, 202)
})

test('the window notice appears only for a stale Host and names what it waits for', () => {
  assert.equal(hostCodeNotice(null), null)
  assert.equal(hostCodeNotice({ code: { stale: false } }), null)
  const waiting = hostCodeNotice({
    code: { stale: true, sourceCommit: COMMIT_A, installedSourceCommit: COMMIT_B, version: 'x', installedVersion: 'y' },
    work: { busy: true, reasons: ['chat_job'] },
  })
  assert.match(waiting, /older code \(aaaaaaa; installed bbbbbbb\)/)
  assert.match(waiting, /a chat is running/)
  assert.match(hostCodeNotice({ code: { stale: true, version: '1234567890', installedVersion: 'abcdef0123' }, work: { busy: false, reasons: [] } }), /once it stays idle/)
})
