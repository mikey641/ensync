import assert from 'node:assert/strict'
import test from 'node:test'
import { ChatJobError, ChatJobService } from './chat-jobs.mjs'
import { DaemonLeaseService } from './daemon-lifecycle.mjs'
import { createEnsyncHost } from './server.mjs'

const owner = 'shell_1111111111111111'
const other = 'shell_2222222222222222'
const token = 'a'.repeat(64)
const navigation = {
  projectId: 'project-a', chatId: 'chat-a', turnId: 'turn-a',
  nativeWorkspaceId: '50000000-0000-4000-8000-000000000001',
  codexAutoApprove: true,
}
const job = {
  jobId: 'job_codex_permissions_1000', kind: 'local', navigation,
  request: { projectPath: '/local', workspaceKey: 'conversation:chat-a', provider: 'codex', prompt: 'test' },
}

async function setup(context, desktop = true) {
  const runs = new Map()
  let resolve
  const done = new Promise((finish) => { resolve = finish })
  const leases = new DaemonLeaseService()
  leases.claim(owner)
  leases.claim(other)
  let saved = []
  const jobs = new ChatJobService({
    runLocal: async (_request, options) => {
      runs.set(options.liveTurnId, options)
      await done
      return { provider: 'codex', response: 'ok' }
    },
    runRemote: async () => assert.fail('unexpected SSH run'),
    canSteerLocal: () => true,
    steerLocal: async () => ({ turnId: 'turn-a' }),
    journal: { load: () => [], save: (jobs) => { saved = structuredClone(jobs) } },
  })
  const server = createEnsyncHost({
    ...(desktop ? { authToken: token, daemonLeaseService: leases } : {}),
    chatJobService: jobs,
    statusService: { list: async () => [] },
  })
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready))
  context.after(async () => {
    resolve()
    await new Promise((resolve) => server.close(resolve))
  })
  const post = (payload, path = '', from = owner) => fetch(`http://127.0.0.1:${server.address().port}/api/chat/jobs${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Ensync-Owner': from },
    body: JSON.stringify(payload),
  })
  return { post, leases, runs, jobs, journal: () => saved }
}

test('only the initiating desktop can steer an opted-in local Codex job, and the grant stays out of storage', async (context) => {
  const { post, jobs, leases, runs, journal } = await setup(context)
  const accepted = await post(job)
  assert.equal(accepted.status, 202)
  assert.doesNotMatch(await accepted.text(), /codexGrant|codexAutoApprove|shell_111/)
  const check = runs.get(job.jobId).canAutoApproveCodex
  assert.equal(check(), true)
  assert.doesNotMatch(JSON.stringify(journal()), /codexAutoApprove|codexGrant|shell_111/)
  const instruction = { idempotencyKey: 'steer_123456789', prompt: 'more' }
  const path = '/' + job.jobId + '/steer'
  await assert.rejects(jobs.steer(job.jobId, instruction), { code: 'live_steer_unavailable' })
  assert.equal((await post(instruction, path, other)).status, 409)
  assert.equal((await post(instruction, path)).status, 200)
  leases.release(owner)
  assert.equal(check(), false)
})

test('a raw request, phone job, reattach and background job cannot opt in or inherit consent', async (context) => {
  const { post, jobs, runs } = await setup(context)
  const plain = { ...job, navigation: { ...navigation, codexAutoApprove: false } }
  assert.equal((await post(plain)).status, 202)
  assert.equal((await post(job)).status, 200)
  assert.equal(runs.get(job.jobId).canAutoApproveCodex, undefined)
  await jobs.start({ ...job, jobId: 'job_codex_permissions_phone' })
  assert.equal(runs.get('job_codex_permissions_phone').canAutoApproveCodex, undefined)
  const raw = { ...plain, jobId: 'job_codex_permissions_raw', request: { ...job.request, codexAutoApprove: true } }
  assert.equal((await post(raw)).status, 202)
  assert.equal(runs.get(raw.jobId).canAutoApproveCodex, undefined)
  for (const bad of [
    { ...job, kind: 'ssh' },
    { ...job, navigation: { ...navigation, chatId: 'other' } },
    { ...job, navigation: { ...navigation, nativeWorkspaceId: null } },
    { ...job, request: { ...job.request, provider: 'claude' } },
    { ...job, request: { ...job.request, workspaceKey: 'delivery-repair:chat-a' } },
  ]) {
    assert.equal((await post(bad)).status, 403)
  }
  const browser = await setup(context, false)
  assert.equal((await browser.post(job)).status, 403)
  assert.equal(browser.runs.size, 0)
})

async function terminalEvent(jobs) {
  let last
  await new Promise((resolve) => jobs.subscribe(job.jobId, {
    onEvent: (event) => { last = event },
    onEnd: resolve,
  }))
  return last
}

test('a Host restart never replays a granted job even if the worktree is clean', async (context) => {
  const { post, journal } = await setup(context)
  assert.equal((await post(job)).status, 202)
  const saved = structuredClone(journal())
  assert.equal(saved[0].state, 'running')
  assert.equal(saved[0].request, null)
  let runs = 0
  const jobs = new ChatJobService({
    journal: { load: () => saved, save: () => {} },
    runLocal: async () => { runs++ },
    runRemote: async () => assert.fail('unexpected SSH run'),
    checkWorktreeClean: async () => true,
  })
  await jobs.ready()
  const last = await terminalEvent(jobs)
  assert.equal(runs, 0)
  assert.equal(last.code, 'host_job_orphaned')
  assert.equal(last.safeToRetry, false)
})

test('auto-approved work cannot repeat on output failure, and a proven pre-activity fallback loses the grant', async () => {
  for (const code of ['invalid_cli_output', 'provider_startup_failed']) {
    const attempts = []
    const jobs = new ChatJobService({
      runLocal: async (request, options) => {
        attempts.push([request.provider, options.canAutoApproveCodex?.()])
        if (request.provider === 'codex') throw new ChatJobError(code, 'failure', 502, code === 'provider_startup_failed')
        return { provider: request.provider, response: 'ok' }
      },
      runRemote: async () => assert.fail('unexpected SSH run'),
      selectFallbackProvider: async () => 'claude',
      checkWorktreeClean: async () => true,
    })
    await jobs.start(job, { ownerId: owner, active: () => true })
    const last = await terminalEvent(jobs)
    if (code === 'invalid_cli_output') {
      assert.equal(last.code, code)
      assert.deepEqual(attempts, [['codex', true]])
    } else {
      assert.equal(last.type, 'completed')
      assert.deepEqual(attempts, [['codex', true], ['claude', undefined]])
    }
  }
})
