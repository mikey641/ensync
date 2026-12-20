import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ChatJobJournal, ChatJobJournalInUseError } from './chat-job-journal.mjs'
import { ChatJobError, ChatJobService } from './chat-jobs.mjs'
import { createEnsyncHost } from './server.mjs'

const JOB_A = 'job_1111111111111111'
const JOB_B = 'job_2222222222222222'
const JOB_C = 'job_3333333333333333'
const PREDECESSOR_FINGERPRINT = 'a'.repeat(64)

function waitFor(predicate, timeoutMs = 1_000) {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve()
      if (Date.now() - startedAt >= timeoutMs) return reject(new Error('Timed out waiting for chat job state.'))
      setTimeout(poll, 5)
    }
    poll()
  })
}

test('a detached subscriber can reconnect without cancelling the provider job', async () => {
  let release
  let receivedSignal
  const service = new ChatJobService({
    runLocal: async (_request, options) => {
      receivedSignal = options.signal
      options.onEvent({
        type: 'started', provider: 'codex', cwd: '/project', command: 'codex exec -', at: '2026-08-07T10:00:00.000Z',
      })
      await new Promise((resolve) => { release = resolve })
      return { provider: 'codex', response: 'done', completedAt: '2026-08-07T10:00:03.000Z' }
    },
    runRemote: async () => { throw new Error('not used') },
    now: (() => {
      const values = ['2026-08-07T10:00:00.000Z', '2026-08-07T10:00:03.000Z']
      return () => values.shift() ?? '2026-08-07T10:00:03.000Z'
    })(),
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { prompt: 'continue' } })
  const firstEvents = []
  const detach = service.subscribe(JOB_A, { onEvent: (event) => firstEvents.push(event), onEnd() {} })
  await waitFor(() => firstEvents.some((event) => event.type === 'started'))
  assert.equal(detach(), true)
  assert.equal(receivedSignal.aborted, false)

  release()
  await waitFor(() => service.get(JOB_A).state === 'completed')
  const recoveredEvents = []
  let ended = false
  service.subscribe(JOB_A, {
    afterSequence: 0,
    onEvent: (event) => recoveredEvents.push(event),
    onEnd: () => { ended = true },
  })

  assert.equal(ended, true)
  assert.deepEqual(recoveredEvents.map((event) => event.type), ['started', 'completed'])
  assert.deepEqual(recoveredEvents.map((event) => event.sequence), [1, 2])
  assert.equal(service.get(JOB_A).providerProcessStarted, true)
})

test('a throwing subscriber cannot fail a provider job or another subscriber', async () => {
  let release
  const service = new ChatJobService({
    runLocal: async (_request, options) => {
      options.onEvent({ type: 'started', provider: 'codex', cwd: '/project', command: 'codex exec -' })
      await new Promise((resolve) => { release = resolve })
      options.onEvent({ type: 'notice', message: 'working' })
      return { provider: 'codex', response: 'done' }
    },
    runRemote: async () => { throw new Error('not used') },
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'continue' } })
  service.subscribe(JOB_A, {
    onEvent() { throw new Error('disconnected renderer') },
    onEnd() { throw new Error('disconnected renderer') },
  })
  const events = []
  let ended = false
  service.subscribe(JOB_A, {
    onEvent: (event) => events.push(event.type),
    onEnd: () => { ended = true },
  })
  await waitFor(() => typeof release === 'function')
  release()
  await waitFor(() => service.get(JOB_A).state === 'completed' && ended)

  assert.deepEqual(events, ['started', 'notice', 'completed'])
})

test('background landing cannot pin terminal state, subscribers, or the next same-chat job', async () => {
  const landingNeverFinishes = new Promise(() => {})
  let workspaceOwned = false
  let executions = 0
  const service = new ChatJobService({
    admit: async () => {
      if (workspaceOwned) return { disposition: 'occupied', owner: { jobId: JOB_A } }
      workspaceOwned = true
      return {
        disposition: 'acquired',
        lease: {
          async release() { workspaceOwned = false },
        },
      }
    },
    runLocal: async (_request, options) => {
      executions += 1
      options.onEvent({ type: 'notice', code: 'automatic_landing_queued', at: new Date().toISOString() })
      queueMicrotask(() => void landingNeverFinishes)
      return { provider: 'codex', response: 'done', completedAt: new Date().toISOString() }
    },
    runRemote: async () => { throw new Error('not used') },
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'first' } })
  let firstEnded = false
  service.subscribe(JOB_A, { onEvent() {}, onEnd() { firstEnded = true } })
  await waitFor(() => service.get(JOB_A).state === 'completed' && firstEnded)
  await service.start({ jobId: JOB_B, kind: 'local', request: { provider: 'codex', prompt: 'second' } })
  await waitFor(() => service.get(JOB_B).state === 'completed')

  assert.equal(executions, 2)
  assert.equal(workspaceOwned, false)
})

test('a repaired provider stream is reported as recovery instead of a chat error', async () => {
  const service = new ChatJobService({
    runLocal: async () => ({
      provider: 'codex',
      response: 'done',
      completedAt: '2026-08-07T10:00:03.000Z',
      outputRecovery: { applied: true, normalizedLineCount: 1, discardedLineCount: 1 },
    }),
    runRemote: async () => { throw new Error('not used') },
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'continue' } })
  await waitFor(() => service.get(JOB_A).state === 'completed')
  const events = []
  service.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })

  assert.deepEqual(events.map((event) => event.type), ['notice', 'completed'])
  assert.match(events[0].message, /automatically repaired 2 malformed provider output lines/i)
})

test('only explicit cancellation aborts the exact retained job', async () => {
  let firstSignal
  let secondSignal
  const run = (capture) => async (_request, options) => {
    capture(options.signal)
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
    const error = new Error('stopped')
    error.code = 'run_cancelled'
    error.status = 499
    throw error
  }
  const service = new ChatJobService({
    runLocal: async (request, options) => request.which === 'first'
      ? run((signal) => { firstSignal = signal })(request, options)
      : run((signal) => { secondSignal = signal })(request, options),
    runRemote: async () => { throw new Error('not used') },
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { which: 'first' } })
  await service.start({ jobId: JOB_B, kind: 'local', request: { which: 'second' } })
  await waitFor(() => firstSignal && secondSignal)
  service.cancel(JOB_A)
  await waitFor(() => service.get(JOB_A).state === 'cancelled')

  assert.equal(firstSignal.aborted, true)
  assert.equal(secondSignal.aborted, false)
  assert.equal(service.get(JOB_B).state, 'running')
  service.cancel(JOB_B)
})

test('admission dispositions reconnect an identical job and refuse an occupied workspace', async () => {
  let releaseRun
  const localRuns = []
  const persisted = []
  const lease = {
    workspace: { projectPath: '/protected-project', branch: 'ensync/chat-a' },
    signal: new AbortController().signal,
    assertHeld() {},
    updateOwner() {},
    async release() {},
  }
  const service = new ChatJobService({
    admit: async (input, owner) => input.jobId === JOB_A
      ? { disposition: 'acquired', lease }
      : {
          disposition: 'occupied',
          owner: {
            jobId: JOB_A, provider: 'codex', targetKind: 'local',
            startedAt: owner.startedAt, providerProcessStarted: false,
            steerable: false, nativeWorkspaceId: null,
          },
        },
    journal: { load: () => [], save: (jobs) => persisted.push(jobs) },
    runLocal: async (_request, options) => {
      localRuns.push(options)
      await new Promise((resolve) => { releaseRun = resolve })
      return { provider: 'codex', response: 'done' }
    },
    runRemote: async () => { throw new Error('not used') },
  })
  const firstInput = {
    jobId: JOB_A,
    kind: 'local',
    request: { provider: 'codex', prompt: 'continue', projectPath: '/project', workspaceKey: 'workspace:chat-a' },
    navigation: { nativeWorkspaceId: null, projectId: 'project-a', chatId: 'chat-a' },
  }
  const secondInput = { ...firstInput, jobId: JOB_B }

  assert.equal((await service.start(firstInput)).disposition, 'started')
  assert.equal((await service.start(firstInput)).disposition, 'reconnected')
  const occupied = await service.start(secondInput)
  assert.equal(occupied.disposition, 'occupied')
  await waitFor(() => localRuns.length === 1)
  assert.equal(localRuns[0].preAcquiredWorkspaceLease, lease)
  assert.throws(() => service.get(JOB_B), { code: 'chat_job_not_found' })
  assert.equal(persisted[0].length, 1)
  assert.equal(persisted[0][0].id, JOB_A)

  releaseRun()
  await waitFor(() => service.get(JOB_A).state === 'completed')
})

test('turn navigation stays live-only and is returned only for an occupied job retained by this Host', async () => {
  let releaseRun
  let providerRequest
  let providerOptions
  let admittedOwner
  const journalWrites = []
  const service = new ChatJobService({
    admit: async (input, owner) => {
      if (input.jobId === JOB_A) {
        admittedOwner = owner
        return { disposition: 'acquired', lease: null }
      }
      return {
        disposition: 'occupied',
        owner: {
          jobId: input.jobId === JOB_B ? JOB_A : 'job_other_host_00000001',
          provider: 'codex',
          targetKind: 'local',
          startedAt: '2026-08-07T10:00:00.000Z',
          providerProcessStarted: true,
          steerable: true,
          nativeWorkspaceId: null,
          turnId: 'must-not-trust-cross-host-owner-data',
          predecessorTranscriptFingerprint: 'b'.repeat(64),
        },
      }
    },
    journal: { load: () => [], save: (jobs) => journalWrites.push(structuredClone(jobs)) },
    runLocal: async (request, options) => {
      providerRequest = request
      providerOptions = options
      await new Promise((resolve) => { releaseRun = resolve })
      return { provider: 'codex', response: 'done' }
    },
    runRemote: async () => { throw new Error('not used') },
  })
  const input = {
    jobId: JOB_A,
    kind: 'local',
    request: { provider: 'codex', prompt: 'private provider request' },
    navigation: {
      nativeWorkspaceId: 'workspace-native-a',
      projectId: 'project-a',
      chatId: 'chat-a',
      turnId: 'turn-owner-a',
      predecessorTranscriptFingerprint: PREDECESSOR_FINGERPRINT,
    },
  }

  assert.equal((await service.start(input)).disposition, 'started')
  assert.equal((await service.start({
    ...input,
    navigation: { ...input.navigation, turnId: 'presentation-data-does-not-change-the-request-hash' },
  })).disposition, 'reconnected')
  const sameHost = await service.start({ ...input, jobId: JOB_B })
  const crossHost = await service.start({ ...input, jobId: JOB_C })
  await waitFor(() => releaseRun)

  assert.equal(sameHost.disposition, 'occupied')
  assert.equal('predecessorTranscriptFingerprint' in admittedOwner, false)
  assert.equal(sameHost.owner.turnId, 'turn-owner-a')
  assert.equal(sameHost.owner.predecessorTranscriptFingerprint, PREDECESSOR_FINGERPRINT)
  assert.equal(crossHost.disposition, 'occupied')
  assert.equal(crossHost.owner.turnId, null)
  assert.equal(crossHost.owner.predecessorTranscriptFingerprint, null)
  assert.deepEqual(providerRequest, input.request)
  assert.equal('navigation' in providerOptions, false)
  assert.equal(providerOptions.turnId, 'turn-owner-a')
  assert.equal(JSON.stringify(journalWrites).includes('turn-owner-a'), false)
  assert.equal(JSON.stringify(journalWrites).includes(PREDECESSOR_FINGERPRINT), false)

  releaseRun()
  await waitFor(() => service.get(JOB_A).state === 'completed')
})

async function loadEnsyncHostModule() {
  const typescript = await import('typescript')
  const ensyncHostPath = new URL('../src/lib/ensyncHost.ts', import.meta.url)
  const source = await readFile(ensyncHostPath, 'utf8')
  let javascript = typescript.transpileModule(source, {
    compilerOptions: {
      module: typescript.ModuleKind.ESNext,
      target: typescript.ScriptTarget.ES2022,
    },
  }).outputText
  for (const dependency of ['ndjsonStream.mjs', 'chatJobReconnect.mjs', 'jsonResponse.mjs', 'deliveryStatus.mjs']) {
    javascript = javascript.replace(
      `./${dependency}`,
      new URL(dependency, new URL('../src/lib/', import.meta.url)).href,
    )
  }
  return import(`data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`)
}

test('runChatJob serializes its optional navigation beside the provider request', async () => {
  const ensyncHost = await loadEnsyncHostModule()
  const originalFetch = globalThis.fetch
  let submitted
  globalThis.fetch = async (_url, init) => {
    submitted = JSON.parse(String(init?.body))
    return new Response(JSON.stringify({
      disposition: 'occupied',
      owner: {
        jobId: JOB_A,
        provider: 'codex',
        targetKind: 'local',
        startedAt: '2026-08-07T10:00:00.000Z',
        providerProcessStarted: true,
        steerable: true,
        nativeWorkspaceId: 'workspace-native-a',
        turnId: 'turn-owner-a',
        predecessorTranscriptFingerprint: PREDECESSOR_FINGERPRINT,
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const navigation = {
      nativeWorkspaceId: 'workspace-native-a',
      projectId: 'project-a',
      chatId: 'chat-a',
      turnId: 'turn-owner-a',
      predecessorTranscriptFingerprint: PREDECESSOR_FINGERPRINT,
    }
    const client = new ensyncHost.EnsyncHostClient('http://host.test/api')
    await assert.rejects(
      client.runChatJob(JOB_A, 'local', { prompt: 'provider-only' }, () => {}, undefined, navigation),
      ensyncHost.ChatJobOccupiedError,
    )
    assert.deepEqual(submitted, {
      jobId: JOB_A,
      kind: 'local',
      request: { prompt: 'provider-only' },
      navigation,
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a verified quota failure ends the turn instead of reattaching the finished job forever', async () => {
  const ensyncHost = await loadEnsyncHostModule()
  const originalFetch = globalThis.fetch
  const failure = {
    type: 'error',
    error: 'Claude Code reported a quota, rate-limit, or capacity failure before any tool activity.',
    code: 'provider_quota',
    status: 429,
    safeToRetry: true,
    at: '2026-08-07T10:03:12.000Z',
    sequence: 2,
  }
  let streamAttempts = 0
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/chat/jobs')) {
      return new Response(JSON.stringify({ disposition: 'started', job: { id: JOB_A, state: 'running' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (!target.includes('/stream')) throw new Error(`Unexpected Host request: ${target}`)
    streamAttempts += 1
    if (streamAttempts === 1) {
      return new Response(`${JSON.stringify(failure)}\n`, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson' },
      })
    }
    // Only a wedged client asks again. Refuse in a way it cannot loop on, so
    // the reattach bug fails this test instead of hanging it.
    return new Response(
      JSON.stringify({ error: 'That chat job is no longer available.', code: 'chat_job_not_found' }),
      { status: 404, headers: { 'Content-Type': 'application/json' } },
    )
  }
  try {
    const client = new ensyncHost.EnsyncHostClient('http://host.test/api')
    const events = []
    await assert.rejects(
      client.runChatJob(JOB_A, 'local', { provider: 'claude', prompt: 'continue' }, (event) => events.push(event)),
      (error) => error instanceof ensyncHost.EnsyncHostError
        && error.code === 'provider_quota'
        && error.safeToRetry === true
        && error.terminal === true,
    )
    assert.equal(streamAttempts, 1)
    assert.deepEqual(
      events.map((event) => [event.type, event.outcome, event.code]),
      [['finished', 'failed', 'provider_quota']],
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a rejected push refreshes the exact stalled reader and recovers an interrupted turn without sending or stopping it', { timeout: 4000 }, async (t) => {
  const { EnsyncHostClient } = await loadEnsyncHostModule()
  const calls = []
  const events = []
  let oldReader
  let late
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname + new URL(url).search
    calls.push([options.method ?? 'GET', path])
    if (path.endsWith('/stream?after=105')) {
      oldReader = options.signal
      // Simulate a desktop reader that never gets EOF from the original Host.
      return new Response(new ReadableStream({ start(controller) { late = controller } }))
    }
    if (path.endsWith('/steer')) return Response.json({
      code: 'live_steer_unavailable', safeToRetry: true, error: 'Already finished.',
    }, { status: 409 })
    if (path.endsWith('/stream?after=103')) return Response.json({
      type: 'error', code: 'host_job_orphaned', status: 409, safeToRetry: false,
      error: 'The Host ended.', sequence: 104, at: '2026-12-20T11:51:47.000Z',
    })
    // The old renderer saw one event beyond the last journal checkpoint.
    return Response.json({ job: { id: JOB_A, state: 'failed', lastSequence: 104 } })
  })
  const client = new EnsyncHostClient('http://host.test/api')
  const stop = new AbortController()
  const run = client.attachChatJob(JOB_A, event => events.push(event), stop.signal, 105)
  const failed = assert.rejects(run, { code: 'host_job_orphaned', terminal: true, safeToRetry: false })
  await assert.rejects(client.steerChatJob(JOB_A, 'queued', 'queue-entry'), { code: 'live_steer_unavailable' })
  await failed
  assert.equal(oldReader.aborted, true)
  assert.equal(stop.signal.aborted, false)
  late.enqueue(new TextEncoder().encode('{"type":"completed","result":{"response":"stale"}}\n'))
  late.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events.map(event => [event.type, event.outcome]), [['finished', 'interrupted']])
  assert.deepEqual(calls, [
    ['GET', `/api/chat/jobs/${JOB_A}/stream?after=105`],
    ['POST', `/api/chat/jobs/${JOB_A}/steer`],
    ['GET', `/api/chat/jobs/${JOB_A}`],
    ['GET', `/api/chat/jobs/${JOB_A}/stream?after=103`],
  ])
})

test('a quiet owner waits through transient and mismatched probes and reads the saved completion once', { timeout: 4000 }, async (t) => {
  const { EnsyncHostClient } = await loadEnsyncHostModule()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = []
  const probes = [
    new Response('busy', { status: 503 }),
    Response.json({ job: { id: JOB_B, state: 'failed', lastSequence: 1 } }),
    Response.json({ job: { id: JOB_A, state: 'running', lastSequence: 5 } }),
    Response.json({ job: { id: JOB_A, state: 'completed', lastSequence: 6 } }),
  ]
  let idleStream
  let streams = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method ?? 'GET', 'GET')
    if (!url.includes('/stream')) return probes.shift()
    streams++
    if (streams === 1) {
      idleStream = options.signal
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"type":"note","sequence":5}\n'))
      } }))
    }
    assert.ok(url.endsWith('/stream?after=5'))
    return Response.json({ type: 'completed', sequence: 6, result: { response: 'done' } })
  })
  const client = new EnsyncHostClient('http://host.test/api')
  const run = client.attachChatJob(JOB_A, event => events.push(event))
  await new Promise(resolve => setImmediate(resolve))
  for (let i = 0; i < 4; i++) {
    assert.equal(streams, 1)
    assert.equal(idleStream.aborted, false)
    t.mock.timers.tick(20_000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(await run, { response: 'done' })
  assert.equal(streams, 2)
  assert.deepEqual(events.map(event => event.type), ['note', 'finished'])
})

test('an empty stream past a restored journal cursor still returns its terminal event', async (t) => {
  const { EnsyncHostClient } = await loadEnsyncHostModule()
  const reads = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method ?? 'GET', 'GET')
    reads.push(url)
    if (url.endsWith('/stream?after=8')) return new Response('')
    if (url.endsWith('/stream?after=7')) return Response.json({
      type: 'error', code: 'host_job_orphaned', error: 'Interrupted', safeToRetry: false, status: 409, sequence: 8,
    })
    return Response.json({ job: { id: JOB_A, state: 'failed', lastSequence: 8 } })
  })
  const client = new EnsyncHostClient('http://host.test/api')
  await assert.rejects(client.attachChatJob(JOB_A, () => {}, undefined, 8), {
    code: 'host_job_orphaned', terminal: true,
  })
  assert.equal(reads.length, 3)
})

test('Stop during a silent job check cancels the exact job once and ignores a late snapshot', async (t) => {
  const { EnsyncHostClient } = await loadEnsyncHostModule()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = []
  const events = []
  let answer
  const stop = new AbortController()
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([init.method ?? 'GET', new URL(url).pathname])
    if (url.includes('/stream')) return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
    if (url.endsWith('/cancel')) return Response.json({ job: { id: JOB_A, state: 'cancelled' } })
    return new Promise(resolve => { answer = resolve })
  })
  const client = new EnsyncHostClient('http://host.test/api')
  const run = client.attachChatJob(JOB_A, event => events.push(event), stop.signal)
  t.mock.timers.tick(20_000)
  stop.abort()
  await assert.rejects(run, { code: 'run_cancelled' })
  answer(Response.json({ job: { id: JOB_A, state: 'completed', lastSequence: 10 } }))
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(60_000)
  assert.deepEqual(events.map(event => event.outcome), ['cancelled'])
  assert.deepEqual(calls, [
    ['GET', `/api/chat/jobs/${JOB_A}/stream`],
    ['GET', `/api/chat/jobs/${JOB_A}`],
    ['POST', `/api/chat/jobs/${JOB_A}/cancel`],
  ])
})

test('job starts are idempotent only for the same request', async () => {
  const service = new ChatJobService({
    runLocal: async () => new Promise(() => {}),
    runRemote: async () => new Promise(() => {}),
  })
  const input = { jobId: JOB_A, kind: 'local', request: { prompt: 'same' } }

  assert.equal((await service.start(input)).job.id, JOB_A)
  assert.equal((await service.start(input)).job.id, JOB_A)
  await assert.rejects(
    service.start({ ...input, request: { prompt: 'different' } }),
    (error) => error instanceof ChatJobError && error.code === 'chat_job_conflict',
  )
})

test('a pending admission reserves capacity and reports the Host as busy', async () => {
  let resolveFirstAdmission
  let admissionCalls = 0
  let providerRuns = 0
  const service = new ChatJobService({
    maxJobs: 1,
    admit: async (input) => {
      admissionCalls += 1
      if (input.jobId === JOB_A) {
        return new Promise((resolve) => { resolveFirstAdmission = resolve })
      }
      return { disposition: 'acquired', lease: null }
    },
    runLocal: async (_request, options) => {
      providerRuns += 1
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
      return { provider: 'codex', response: 'stopped' }
    },
    runRemote: async () => { throw new Error('not used') },
  })
  const first = service.start({ jobId: JOB_A, kind: 'local', request: { prompt: 'first' } })
  await waitFor(() => resolveFirstAdmission)
  const busyWhilePending = service.hasRunningJobs()
  let capacityError = null
  try {
    await service.start({ jobId: JOB_B, kind: 'local', request: { prompt: 'second' } })
  } catch (error) {
    capacityError = error
  } finally {
    resolveFirstAdmission({
      disposition: 'occupied',
      owner: { jobId: 'job_other_host_00000001' },
    })
    await first
    try {
      if (service.get(JOB_B).state === 'running') service.cancel(JOB_B)
    } catch {
      // The capacity-safe path never registers JOB_B.
    }
  }

  assert.equal(busyWhilePending, true)
  assert.equal(capacityError?.code, 'chat_job_capacity')
  assert.equal(admissionCalls, 1)
  assert.equal(providerRuns, 0)
  assert.equal(service.hasRunningJobs(), false)
})

test('shutdown fences a pending admission, releases its acquired lease, and rejects later starts', async () => {
  let resolveAdmission
  let shutdownSettled = false
  let providerRuns = 0
  let releases = 0
  let admissions = 0
  const lease = { async release() { releases += 1 } }
  const service = new ChatJobService({
    admit: async () => {
      admissions += 1
      return admissions === 1
        ? new Promise((resolve) => { resolveAdmission = resolve })
        : { disposition: 'acquired', lease: null }
    },
    runLocal: async (_request, options) => {
      providerRuns += 1
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
      return { provider: 'codex', response: 'stopped' }
    },
    runRemote: async () => { throw new Error('not used') },
  })
  const starting = service.start({ jobId: JOB_A, kind: 'local', request: { prompt: 'pending' } })
  await waitFor(() => resolveAdmission)
  const busyWhilePending = service.hasRunningJobs()
  const shutdown = service.shutdown().then(() => { shutdownSettled = true })
  await new Promise((resolve) => setImmediate(resolve))
  const settledBeforeAdmission = shutdownSettled
  resolveAdmission({ disposition: 'acquired', lease })

  let startError = null
  try {
    await starting
  } catch (error) {
    startError = error
  }
  if (!startError) {
    try { service.cancel(JOB_A) } catch {
      // The shutdown-safe path never registers JOB_A.
    }
  }
  await shutdown

  let laterError = null
  try {
    await service.start({ jobId: JOB_B, kind: 'local', request: { prompt: 'too late' } })
  } catch (error) {
    laterError = error
  }
  if (!laterError) {
    try { service.cancel(JOB_B) } catch {
      // The shutdown fence rejects JOB_B before registration.
    }
  }

  assert.equal(busyWhilePending, true)
  assert.equal(settledBeforeAdmission, false)
  assert.equal(startError?.code, 'chat_job_shutting_down')
  assert.equal(laterError?.code, 'chat_job_shutting_down')
  assert.equal(providerRuns, 0)
  assert.equal(releases, 1)
  assert.equal(service.hasRunningJobs(), false)
})

test('shutdown aborts and awaits a cancellation-aware pending admission', async () => {
  let admissionSignal = null
  let admissionStarted
  const started = new Promise((resolve) => { admissionStarted = resolve })
  const service = new ChatJobService({
    admit: async (_input, _owner, runtime) => {
      admissionSignal = runtime.signal
      admissionStarted()
      await new Promise((resolve) => runtime.signal.addEventListener('abort', resolve, { once: true }))
      throw new ChatJobError('run_cancelled', 'admission stopped', 499)
    },
    runLocal: async () => { throw new Error('provider must not run') },
    runRemote: async () => { throw new Error('provider must not run') },
  })
  const starting = service.start({ jobId: JOB_A, kind: 'local', request: { prompt: 'pending' } })
  await started

  const shutdown = service.shutdown()

  assert.equal(admissionSignal.aborted, true)
  await assert.rejects(starting, (error) => error?.code === 'run_cancelled')
  await shutdown
  assert.equal(service.hasRunningJobs(), false)
})

test('Host shutdown marks an active provider run interrupted instead of stopped by the user', async () => {
  let providerStarted
  const started = new Promise((resolve) => { providerStarted = resolve })
  const service = new ChatJobService({
    runLocal: async (_request, options) => {
      providerStarted()
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
      throw new ChatJobError('run_cancelled', 'Run stopped by user.', 499)
    },
    runRemote: async () => { throw new Error('not used') },
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { prompt: 'active work' } })
  await started
  await service.shutdown()

  assert.equal(service.get(JOB_A).state, 'failed')
  const events = []
  service.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).code, 'host_job_orphaned')
  assert.doesNotMatch(events.at(-1).error, /stopped by user/i)
})

test('an output-limit failure auto-continues with a fresh session when the worktree is clean', async () => {
  let attempts = 0
  const service = new ChatJobService({
    runLocal: async (request, options) => {
      attempts++
      options.onEvent({ type: 'started', provider: 'codex', cwd: '/project', command: 'codex exec -', at: '2026-08-07T10:00:00.000Z' })
      if (attempts === 1) {
        throw new ChatJobError('invalid_cli_output', 'Codex produced more output than the verified limit.', 502, false)
      }
      return { provider: 'codex', response: 'done', completedAt: '2026-08-07T10:00:03.000Z' }
    },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => true,
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'work', sessionId: 'session-1' } })
  await waitFor(() => service.get(JOB_A).state === 'completed')

  assert.equal(attempts, 2)
  assert.equal(service.get(JOB_A).state, 'completed')
  const events = []
  service.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  assert.ok(events.some((event) => event.type === 'notice' && event.code === 'auto_continuation'))
  assert.equal(events.at(-1).type, 'completed')
})

test('an output-limit failure does not auto-continue when the worktree has mutations', async () => {
  let attempts = 0
  const service = new ChatJobService({
    runLocal: async () => {
      attempts++
      throw new ChatJobError('invalid_cli_output', 'Codex produced more output than the verified limit.', 502, false)
    },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => false,
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'work', sessionId: 'session-1' } })
  await waitFor(() => service.get(JOB_A).state === 'failed')

  assert.equal(attempts, 1)
  const events = []
  service.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).code, 'invalid_cli_output')
})

test('a journal restore marks an orphaned job safe to retry when the worktree is clean', async () => {
  const now = '2026-08-07T10:00:00.000Z'
  const journal = {
    load: () => [{
      id: JOB_A,
      kind: 'local',
      requestHash: 'abc123',
      projectPath: '/project',
      workspaceKey: 'conversation:test-1',
      state: 'running',
      startedAt: now,
      finishedAt: null,
      providerProcessStarted: true,
      sequence: 1,
      events: [{ type: 'started', sequence: 1, at: now }],
    }],
    save: () => {},
  }

  const service = new ChatJobService({
    journal,
    runLocal: async () => { throw new Error('not used') },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => true,
    now: () => now,
  })

  await service.ready()
  assert.equal(service.get(JOB_A).state, 'failed')
  const events = []
  service.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).code, 'host_job_orphaned_retry')
  assert.equal(events.at(-1).safeToRetry, true)
})

test('a journal restore keeps an orphaned job non-retryable when the worktree is dirty', async () => {
  const now = '2026-08-07T10:00:00.000Z'
  const journal = {
    load: () => [{
      id: JOB_A,
      kind: 'local',
      requestHash: 'abc123',
      projectPath: '/project',
      workspaceKey: 'conversation:test-1',
      state: 'running',
      startedAt: now,
      finishedAt: null,
      providerProcessStarted: true,
      sequence: 1,
      events: [{ type: 'started', sequence: 1, at: now }],
    }],
    save: () => {},
  }

  const service = new ChatJobService({
    journal,
    runLocal: async () => { throw new Error('not used') },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => false,
    now: () => now,
  })

  await service.ready()
  assert.equal(service.get(JOB_A).state, 'failed')
  const events = []
  service.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).code, 'host_job_orphaned')
  assert.equal(events.at(-1).safeToRetry, false)
})

test('a running local Codex job accepts steering while unsupported jobs reject it safely', async () => {
  let releaseCodex
  let codexStarted = false
  let codexSteerReady = false
  const steered = []
  const service = new ChatJobService({
    runLocal: async (_request, options) => {
      codexStarted = options.liveTurnId === JOB_A
      await new Promise((resolve) => { releaseCodex = resolve })
      return { provider: 'codex', response: 'done' }
    },
    runRemote: async () => new Promise(() => {}),
    steerLocal: async (jobId, input) => {
      steered.push({ jobId, input })
      return { turnId: 'provider-turn-1' }
    },
    canSteerLocal: (jobId) => codexSteerReady && jobId === JOB_A,
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'start' } })
  await service.start({ jobId: JOB_B, kind: 'ssh', request: { provider: 'codex', prompt: 'remote' } })
  await waitFor(() => codexStarted)

  assert.equal(service.get(JOB_A).steerable, false)
  await assert.rejects(
    service.steer(JOB_A, { idempotencyKey: 'entry_111111111111', prompt: 'too early' }),
    (error) => error instanceof ChatJobError && error.code === 'live_steer_unavailable' && error.safeToRetry,
  )
  codexSteerReady = true
  assert.equal(service.get(JOB_A).steerable, true)
  assert.equal(service.get(JOB_B).steerable, false)
  assert.deepEqual(await service.steer(JOB_A, { idempotencyKey: 'entry_222222222222', prompt: 'change direction' }), { turnId: 'provider-turn-1' })
  assert.deepEqual(steered, [{ jobId: JOB_A, input: { prompt: 'change direction' } }])
  await assert.rejects(
    service.steer(JOB_B, { idempotencyKey: 'entry_333333333333', prompt: 'cannot steer remote yet' }),
    (error) => error instanceof ChatJobError && error.code === 'live_steer_unavailable' && error.safeToRetry,
  )

  releaseCodex()
  service.cancel(JOB_B)
})

test('live steer ready and closed events update the retained lease owner immediately', async () => {
  let releaseRun
  let emittedClosed = false
  let releases = 0
  const ownerUpdates = []
  const lease = {
    updateOwner(patch) { ownerUpdates.push(structuredClone(patch)) },
    async release() { releases += 1 },
  }
  const service = new ChatJobService({
    admit: async () => ({ disposition: 'acquired', lease }),
    runLocal: async (_request, options) => {
      options.onEvent({ type: 'started', provider: 'codex', at: '2026-08-07T10:00:00.000Z' })
      options.onEvent({ type: 'notice', code: 'live_steer_ready', at: '2026-08-07T10:00:01.000Z' })
      options.onEvent({ type: 'notice', code: 'live_steer_closed', at: '2026-08-07T10:00:02.000Z' })
      emittedClosed = true
      await new Promise((resolve) => { releaseRun = resolve })
      return { provider: 'codex', response: 'done' }
    },
    runRemote: async () => { throw new Error('not used') },
    canSteerLocal: () => false,
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'continue' } })
  await waitFor(() => emittedClosed)
  assert.deepEqual(ownerUpdates, [
    { providerProcessStarted: false, steerable: false },
    { providerProcessStarted: true },
    { steerable: true },
    { steerable: false },
  ])

  releaseRun()
  await waitFor(() => releases === 1)
  assert.deepEqual(ownerUpdates.at(-1), { steerable: false })
})

test('steering idempotency joins and replays one retained delivery outcome', async () => {
  let releaseRun
  let resolveDelivery
  const deliveries = []
  const service = new ChatJobService({
    runLocal: async () => new Promise((resolve) => { releaseRun = resolve }),
    runRemote: async () => { throw new Error('not used') },
    canSteerLocal: () => true,
    steerLocal: async (jobId, input) => {
      deliveries.push({ jobId, input })
      return new Promise((resolve) => { resolveDelivery = resolve })
    },
  })
  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'start' } })
  await waitFor(() => releaseRun)
  const input = { idempotencyKey: 'entry_111111111111', prompt: 'change direction', attachments: ['/private/a.png'] }
  const first = service.steer(JOB_A, input)
  const second = service.steer(JOB_A, { ...input, attachments: ['/private/a.png'] })
  await waitFor(() => deliveries.length === 1)
  resolveDelivery({ turnId: 'provider-turn-1' })
  assert.deepEqual(await first, { turnId: 'provider-turn-1' })
  assert.deepEqual(await second, { turnId: 'provider-turn-1' })
  assert.deepEqual(await service.steer(JOB_A, input), { turnId: 'provider-turn-1' })
  assert.equal(deliveries.length, 1)
  await assert.rejects(
    service.steer(JOB_A, { ...input, prompt: 'different instruction' }),
    (error) => error instanceof ChatJobError && error.code === 'live_steer_conflict' && error.status === 409,
  )
  await assert.rejects(
    service.steer(JOB_A, { ...input, attachments: ['/private/other.png'] }),
    (error) => error instanceof ChatJobError && error.code === 'live_steer_conflict' && error.status === 409,
  )

  const ambiguous = { idempotencyKey: 'entry_222222222222', prompt: 'ambiguous delivery' }
  let rejectAmbiguous
  const ambiguousService = new ChatJobService({
    runLocal: async () => new Promise(() => {}),
    runRemote: async () => { throw new Error('not used') },
    canSteerLocal: () => true,
    steerLocal: async () => new Promise((_resolve, reject) => { rejectAmbiguous = reject }),
  })
  await ambiguousService.start({ jobId: JOB_B, kind: 'local', request: { provider: 'codex', prompt: 'start' } })
  const firstAmbiguous = ambiguousService.steer(JOB_B, ambiguous)
  await waitFor(() => rejectAmbiguous)
  const ambiguousError = new ChatJobError('live_steer_ambiguous', 'Delivery outcome is unknown.', 502, false)
  rejectAmbiguous(ambiguousError)
  await assert.rejects(firstAmbiguous, (error) => error === ambiguousError)
  await assert.rejects(
    ambiguousService.steer(JOB_B, ambiguous),
    (error) => error === ambiguousError,
  )
  releaseRun({ provider: 'codex', response: 'done' })
})

test('the HTTP stream can disconnect and later recover the same Host-owned job', async (context) => {
  let release
  let providerSignal
  const service = new ChatJobService({
    runLocal: async (_request, options) => {
      providerSignal = options.signal
      options.onEvent({
        type: 'started', provider: 'codex', cwd: '/project', command: 'codex exec -', at: '2026-08-07T10:00:00.000Z',
      })
      await new Promise((resolve) => { release = resolve })
      return {
        provider: 'codex', projectPath: '/project', response: 'recovered', sessionId: 'session-a',
        model: null, requestedModel: null, requestedEffort: null, usage: null, durationMs: 10,
        completedAt: '2026-08-07T10:00:03.000Z',
      }
    },
    runRemote: async () => { throw new Error('not used') },
  })
  const server = createEnsyncHost({ chatJobService: service })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`

  const start = await fetch(`${baseUrl}/api/chat/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: JOB_A, kind: 'local', request: { prompt: 'continue' } }),
  })
  assert.equal(start.status, 202)

  const detached = new AbortController()
  const firstStream = await fetch(`${baseUrl}/api/chat/jobs/${JOB_A}/stream`, { signal: detached.signal })
  const reader = firstStream.body.getReader()
  await reader.read()
  detached.abort()
  await reader.cancel().catch(() => {})
  await waitFor(() => providerSignal)
  assert.equal(providerSignal.aborted, false)

  release()
  await waitFor(() => service.get(JOB_A).state === 'completed')
  const recovered = await fetch(`${baseUrl}/api/chat/jobs/${JOB_A}/stream?after=0`)
  const events = (await recovered.text()).trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(events.map((event) => event.type), ['started', 'completed'])
  assert.equal(events.at(-1).result.response, 'recovered')
})

test('the durable journal prevents duplicate execution and never stores prompts or raw secrets', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-journal-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  let executions = 0
  const input = {
    jobId: JOB_A,
    kind: 'local',
    request: { prompt: 'private prompt must not be journaled', provider: 'codex' },
  }
  const first = new ChatJobService({
    journal: new ChatJobJournal({ filePath }),
    runLocal: async () => {
      executions += 1
      return {
        provider: 'codex', response: 'authorization=top-secret-value', sessionId: null,
        completedAt: '2026-08-07T10:00:03.000Z',
      }
    },
    runRemote: async () => { throw new Error('not used') },
  })
  await first.start(input)
  await waitFor(() => first.get(JOB_A).state === 'completed')

  const serialized = await readFile(filePath, 'utf8')
  assert.doesNotMatch(serialized, /private prompt|top-secret-value/)
  assert.match(serialized, /\[REDACTED\]/)

  const restored = new ChatJobService({
    journal: new ChatJobJournal({ filePath }),
    runLocal: async () => { executions += 1 },
    runRemote: async () => { throw new Error('not used') },
  })
  assert.equal((await restored.start(input)).job.state, 'completed')
  assert.equal(executions, 1)
  const events = []
  restored.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  assert.equal(events.at(-1).type, 'completed')
  assert.equal(events.at(-1).result.response, 'authorization=[REDACTED]')
})

test('a Host restart reconciles a journaled running job instead of replaying it', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-orphan-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  const journal = new ChatJobJournal({ filePath })
  journal.save([{
    id: JOB_A,
    kind: 'local',
    requestHash: '7bf3c781e21d7c80d1a3a4f3dadaf2b80cf8a5c124e40fb16a0c89b91f02d935',
    state: 'running',
    startedAt: '2026-08-07T10:00:00.000Z',
    finishedAt: null,
    providerProcessStarted: true,
    sequence: 1,
    events: [{ type: 'started', sequence: 1, at: '2026-08-07T10:00:00.000Z' }],
  }])
  let executions = 0
  const restored = new ChatJobService({
    journal: new ChatJobJournal({ filePath }),
    runLocal: async () => { executions += 1 },
    runRemote: async () => { throw new Error('not used') },
  })
  assert.equal(restored.get(JOB_A).state, 'failed')
  const events = []
  restored.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  assert.equal(events.at(-1).code, 'host_job_orphaned')
  assert.equal(events.at(-1).safeToRetry, false)
  assert.equal(executions, 0)
})

test('a second live Host cannot reconcile or overwrite the first Host journal', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-journal-fence-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  const first = new ChatJobJournal({
    filePath,
    writer: { instanceId: 'host-a', pid: process.pid },
  })
  first.save([])

  const competing = new ChatJobJournal({
    filePath,
    writer: { instanceId: 'host-b', pid: process.pid },
  })
  assert.throws(() => competing.load(), ChatJobJournalInUseError)
  assert.throws(() => competing.save([]), ChatJobJournalInUseError)
})

test('a Host that saved the journal itself still yields when another Host writes it later', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-journal-refence-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  const owner = new ChatJobJournal({ filePath, writer: { instanceId: 'host-a', pid: process.pid } })
  owner.save([])
  owner.save([])
  assert.equal(owner.revision, 2)

  // Another live Host takes the file over; the owner's cached stamp must not
  // let it skip the writer check and overwrite that Host's jobs.
  const other = new ChatJobJournal({ filePath, writer: { instanceId: 'host-b', pid: process.pid + 1 } })
  const envelope = JSON.parse(await readFile(filePath, 'utf8'))
  const payload = { ...envelope.payload, revision: 7, writer: { instanceId: 'host-b', pid: process.pid } }
  const checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  await writeFile(filePath, JSON.stringify({ version: 1, checksum, payload }))
  assert.ok(other)
  assert.throws(() => owner.save([]), ChatJobJournalInUseError)
})

test('repeated saves keep a journal that decodes to the latest jobs and revision', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-journal-roundtrip-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  const journal = new ChatJobJournal({ filePath })
  for (let index = 1; index <= 5; index += 1) {
    journal.save([{ id: JOB_A, note: `save-${index}`, text: 'quote " backslash \\ unicode \u05e9' }])
  }
  const reloaded = new ChatJobJournal({ filePath })
  assert.deepEqual(reloaded.load(), [{ id: JOB_A, note: 'save-5', text: 'quote " backslash \\ unicode \u05e9' }])
  assert.equal(reloaded.revision, 5)
})

test('a running job journals only its newest events', async () => {
  let release
  const saves = []
  const service = new ChatJobService({
    journal: { load: () => [], save: (jobs) => { saves.push(structuredClone(jobs)) } },
    maxJournalEvents: 5,
    runLocal: async (_request, options) => {
      options.onEvent({ type: 'started', at: new Date().toISOString() })
      for (let index = 0; index < 20; index += 1) {
        options.onEvent({ type: 'output', text: `chunk-${index}`, at: new Date().toISOString() })
      }
      options.onEvent({ type: 'started', at: new Date().toISOString() })
      await new Promise((resolve) => { release = resolve })
      return { provider: 'codex', response: 'done' }
    },
    runRemote: async () => { throw new Error('not used') },
  })
  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'continue' } })
  await waitFor(() => release)
  const journaled = saves.at(-1)[0].events
  assert.equal(journaled.length, 5)
  assert.equal(journaled.at(-2).text, 'chunk-19')
  const replayed = []
  service.subscribe(JOB_A, { onEvent: (event) => replayed.push(event), onEnd() {} })
  assert.ok(replayed.length > 20, 'the live replay buffer keeps every event')
  release()
  await waitFor(() => service.get(JOB_A).state === 'completed')
})

test('frequent live output checkpoints are batched while terminal events remain durable', async () => {
  let release
  let saves = 0
  const journal = {
    load: () => [],
    save: () => { saves += 1 },
  }
  const service = new ChatJobService({
    journal,
    persistDelayMs: 250,
    runLocal: async (_request, options) => {
      options.onEvent({ type: 'started', at: new Date().toISOString() })
      for (let index = 0; index < 100; index += 1) {
        options.onEvent({ type: 'output', text: `chunk-${index}`, at: new Date().toISOString() })
      }
      await new Promise((resolve) => { release = resolve })
      return { provider: 'codex', response: 'done' }
    },
    runRemote: async () => { throw new Error('not used') },
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'continue' } })
  await waitFor(() => release)
  assert.equal(saves, 2)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(saves, 3)
  release()
  await waitFor(() => service.get(JOB_A).state === 'completed')
  assert.equal(saves, 4)
})

test('finished jobs persist only the terminal recovery event', async () => {
  const saves = []
  const journal = {
    load: () => [],
    save: (jobs) => saves.push(structuredClone(jobs)),
  }
  const service = new ChatJobService({
    journal,
    runLocal: async (_request, options) => {
      options.onEvent({ type: 'started', at: '2026-08-07T10:00:00.000Z' })
      options.onEvent({ type: 'output', text: 'large transient provider output' })
      return { provider: 'codex', response: 'durable final response' }
    },
    runRemote: async () => { throw new Error('not used') },
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'continue' } })
  await waitFor(() => service.get(JOB_A).state === 'completed')

  const persisted = saves.at(-1).find((job) => job.id === JOB_A)
  assert.deepEqual(persisted.events.map((event) => event.type), ['completed'])
  assert.equal(persisted.events[0].result.response, 'durable final response')
})

test('restoring a legacy finished stream rewrites it as one terminal recovery event', () => {
  const saves = []
  const now = new Date().toISOString()
  const journal = {
    load: () => [{
      id: JOB_A,
      kind: 'local',
      requestHash: 'legacy-request-hash',
      state: 'completed',
      startedAt: now,
      finishedAt: now,
      providerProcessStarted: true,
      sequence: 3,
      events: [
        { type: 'started', sequence: 1, at: now },
        { type: 'output', text: 'large legacy provider output', sequence: 2, at: now },
        {
          type: 'completed',
          result: { provider: 'codex', response: 'durable final response' },
          sequence: 3,
          at: now,
        },
      ],
    }],
    save: (jobs) => saves.push(structuredClone(jobs)),
  }

  new ChatJobService({
    journal,
    runLocal: async () => { throw new Error('not used') },
    runRemote: async () => { throw new Error('not used') },
  })

  assert.equal(saves.length, 1)
  assert.deepEqual(saves[0][0].events.map((event) => event.type), ['completed'])
  assert.equal(saves[0][0].events[0].result.response, 'durable final response')
})

// Fixtures the production writer cannot produce: a save() always stamps
// savedAt with the current time, but these cases need a record whose stamp
// predates this process. Each fixture carries a real job so a fixture the
// module rejects as corrupt fails the test instead of silently returning [].
const FENCE_FIXTURE_JOB = {
  id: JOB_A,
  kind: 'local',
  state: 'completed',
  sequence: 1,
  events: [],
}

async function writeJournalFixture(filePath, { writer, savedAt, revision = 42 }) {
  const payload = {
    revision,
    ...(savedAt === undefined ? {} : { savedAt }),
    ...(writer ? { writer } : {}),
    jobs: [FENCE_FIXTURE_JOB],
  }
  await writeFile(filePath, JSON.stringify({
    version: 1,
    checksum: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
    payload,
  }), 'utf8')
}

function thisProcessStartedAtMs() {
  return Date.now() - Math.round(process.uptime() * 1000)
}

async function retiredPid() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' })
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  const { pid } = child
  child.kill('SIGKILL')
  await new Promise((resolve) => child.once('exit', resolve))
  return pid
}

test('a writer PID recycled since the record was written does not fence the journal', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-journal-recycled-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  // The reboot case: the PID is alive, but whatever holds it now started long
  // after the record was written, so it cannot be the Host that wrote it.
  await writeJournalFixture(filePath, {
    writer: { instanceId: 'host-before-reboot', pid: process.pid },
    savedAt: new Date(thisProcessStartedAtMs() - 600_000).toISOString(),
  })

  const afterReboot = new ChatJobJournal({
    filePath,
    writer: { instanceId: 'host-after-reboot', pid: process.pid },
  })
  assert.deepEqual(afterReboot.load(), [FENCE_FIXTURE_JOB])
  assert.doesNotThrow(() => afterReboot.save([FENCE_FIXTURE_JOB]))
})

test('a journal whose writer process has exited is reclaimed with its jobs intact', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-journal-reclaim-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  await writeJournalFixture(filePath, {
    writer: { instanceId: 'host-crashed', pid: await retiredPid() },
    savedAt: new Date().toISOString(),
  })

  const successor = new ChatJobJournal({
    filePath,
    writer: { instanceId: 'host-successor', pid: process.pid },
  })
  assert.deepEqual(successor.load(), [FENCE_FIXTURE_JOB])
  assert.doesNotThrow(() => successor.save([FENCE_FIXTURE_JOB]))
})

test('a writer record with no timestamp keeps its live PID fenced', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-journal-undated-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  // Nothing here disproves the writer, and wrongly declaring a live Host dead
  // is the failure that loses jobs. The fence stays on.
  await writeJournalFixture(filePath, {
    writer: { instanceId: 'host-undated', pid: process.pid },
    savedAt: undefined,
  })

  const competing = new ChatJobJournal({
    filePath,
    writer: { instanceId: 'host-competing', pid: process.pid },
  })
  assert.throws(() => competing.load(), ChatJobJournalInUseError)
})

test('a live writer that saved during this process lifetime still fences the journal', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-chat-journal-current-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'jobs.json')
  await writeJournalFixture(filePath, {
    writer: { instanceId: 'host-live', pid: process.pid },
    savedAt: new Date().toISOString(),
  })

  const competing = new ChatJobJournal({
    filePath,
    writer: { instanceId: 'host-competing', pid: process.pid },
  })
  assert.throws(() => competing.load(), ChatJobJournalInUseError)
  assert.throws(() => competing.save([]), ChatJobJournalInUseError)
})

test('runningForProject ignores delivery repair jobs so a repair never masquerades as an active chat', async () => {
  const releases = []
  const service = new ChatJobService({
    runLocal: async (_request, options) => {
      options.onEvent({ type: 'started', provider: 'codex', cwd: '/project', command: 'codex exec -', at: '2026-09-06T10:36:52.000Z' })
      await new Promise((resolve) => { releases.push(resolve) })
      return { provider: 'codex', response: 'done', completedAt: '2026-09-06T10:40:00.000Z' }
    },
    runRemote: async () => { throw new Error('not used') },
  })

  await service.start({
    jobId: 'deliveryrepair-incident-1',
    kind: 'local',
    request: { provider: 'codex', projectPath: '/project', workspaceKey: 'delivery-repair:incident-1', prompt: 'repair' },
  })
  await waitFor(() => service.get('deliveryrepair-incident-1').state === 'running')
  assert.equal(service.runningForProject('/project'), null)

  await service.start({
    jobId: JOB_B,
    kind: 'local',
    request: { provider: 'claude', projectPath: '/project', workspaceKey: 'conversation:chat-1', prompt: 'continue' },
  })
  await waitFor(() => service.get(JOB_B).state === 'running')
  assert.deepEqual(
    { id: service.runningForProject('/project')?.id, provider: service.runningForProject('/project')?.provider },
    { id: JOB_B, provider: 'claude' },
  )

  for (const release of releases) release()
  await waitFor(() => service.get(JOB_B).state === 'completed')
  await waitFor(() => service.get('deliveryrepair-incident-1').state === 'completed')
})

test('a provider that rejects the turn before any activity auto-continues on the next provider when the worktree is clean', async () => {
  const attempts = []
  const service = new ChatJobService({
    runLocal: async (request, options) => {
      attempts.push(request.provider)
      options.onEvent({ type: 'started', provider: request.provider, cwd: '/project', command: `${request.provider} app-server`, at: '2026-09-06T12:18:49.000Z' })
      if (request.provider === 'codex') {
        throw new ChatJobError('provider_startup_failed', "Codex rejected the turn before any assistant or tool activity. The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.", 502, true)
      }
      return { provider: request.provider, response: 'ok', completedAt: '2026-09-06T12:19:30.000Z' }
    },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => true,
    selectFallbackProvider: async (attempted) => (attempted.includes('claude') ? null : 'claude'),
  })

  await service.start({ jobId: JOB_A, kind: 'local', request: { provider: 'codex', prompt: 'Is it sending?', sessionId: 'thread-1', projectPath: '/project', workspaceKey: 'conversation:chat-1' } })
  await waitFor(() => ['completed', 'failed'].includes(service.get(JOB_A).state))

  assert.deepEqual(attempts, ['codex', 'claude'])
  assert.equal(service.get(JOB_A).state, 'completed')
  const events = []
  service.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  const continuation = events.find((event) => event.type === 'notice' && event.code === 'auto_continuation')
  assert.ok(continuation, 'expected an auto_continuation notice')
  assert.match(continuation.message, /claude/)
  assert.equal(events.at(-1).type, 'completed')
  assert.equal(events.at(-1).result.provider, 'claude')
})

test('a Claude session-limit quota failure auto-continues on the next provider when the worktree is clean', async () => {
  const attempts = []
  const service = new ChatJobService({
    runLocal: async (request, options) => {
      attempts.push(request.provider)
      options.onEvent({ type: 'started', provider: request.provider, cwd: '/project', command: `${request.provider} --print`, at: '2026-09-07T01:31:02.000Z' })
      if (request.provider === 'claude') {
        throw new ChatJobError('provider_quota', "Claude Code reported a quota, rate-limit, or capacity failure before any tool activity.", 429, true)
      }
      return { provider: request.provider, response: 'ok', completedAt: '2026-09-07T01:32:00.000Z' }
    },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => true,
    selectFallbackProvider: async (attempted) => (attempted.includes('codex') ? null : 'codex'),
  })

  await service.start({
    jobId: JOB_A,
    kind: 'local',
    request: { provider: 'claude', prompt: 'fix all the todos', projectPath: '/project', workspaceKey: 'conversation:chat-session-limit' },
  })
  await waitFor(() => ['completed', 'failed'].includes(service.get(JOB_A).state))

  assert.deepEqual(attempts, ['claude', 'codex'])
  assert.equal(service.get(JOB_A).state, 'completed')
  const events = []
  service.subscribe(JOB_A, { onEvent: (event) => events.push(event), onEnd() {} })
  const continuation = events.find((event) => event.type === 'notice' && event.code === 'auto_continuation')
  assert.ok(continuation, 'expected an auto_continuation notice')
  assert.match(continuation.message, /exhausted its quota/)
  assert.match(continuation.message, /codex/)
  assert.equal(events.at(-1).result.provider, 'codex')
})

test('an unproven CLI failure never auto-continues on another provider even when the worktree is clean', async () => {
  const attempts = []
  const service = new ChatJobService({
    runLocal: async (request) => {
      attempts.push(request.provider)
      throw new ChatJobError('cli_failed', 'Codex ended the active turn with status failed.', 502, false)
    },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => true,
    selectFallbackProvider: async () => 'claude',
  })

  await service.start({ jobId: JOB_B, kind: 'local', request: { provider: 'codex', prompt: 'work', projectPath: '/project', workspaceKey: 'conversation:chat-2' } })
  await waitFor(() => ['completed', 'failed'].includes(service.get(JOB_B).state))

  assert.deepEqual(attempts, ['codex'])
  assert.equal(service.get(JOB_B).state, 'failed')
})
