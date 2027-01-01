import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DeliveryCoordinator,
  landingQueueProgress,
  deliveryTurnIdFromCommitMessage,
  deliveryTurnIdentityFromCommitMessage,
} from './delivery-coordinator.mjs'

const SHA = 'a'.repeat(40)
const item = { id: 'landing-1', repositoryPath: '/repo', projectPath: '/repo/app', targetBranch: 'main', savedSha: 'b'.repeat(40), branch: 'ensync/chat-1', provider: 'codex' }

class MemoryJournal {
  records = []
  async list() { return structuredClone(this.records) }
  async upsertLanding(input, state) {
    let record = this.records.find((candidate) => candidate.savedSha === input.savedSha)
    if (!record) {
      const now = new Date().toISOString()
      record = { ...input, id: `delivery-${this.records.length + 1}`, state, productionCommitSha: null, replacementCommitSha: null, sourceBranches: [input.branch], sourceProviders: [input.provider], turnIds: [input.turnId].filter(Boolean), turnIdentityProof: input.turnIdentityProof ?? (input.turnId ? 'captured' : null), productionAncestryVerified: false, landingState: input.state ?? null, deliveryTarget: input.deliveryTarget ?? 'production', attemptedProviders: [], repairAttempts: 0, repairState: 'idle', createdAt: now, updatedAt: now }
      this.records.push(record)
    } else Object.assign(record, {
      state,
      landingState: input.state ?? record.landingState,
      deliveryTarget: input.deliveryTarget ?? record.deliveryTarget,
      turnIds: [...new Set([...record.turnIds, input.turnId].filter(Boolean))],
      turnIdentityProof: record.turnIdentityProof ?? input.turnIdentityProof ?? (input.turnId ? 'captured' : null),
    })
    return structuredClone(record)
  }
  async update(id, patch) {
    const record = this.records.find((candidate) => candidate.id === id)
    Object.assign(record, patch, { updatedAt: new Date().toISOString() })
    return structuredClone(record)
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test('delivery queue progress distinguishes landed predecessors from work still ahead', () => {
  const savedA = '1'.repeat(40)
  const savedB = '2'.repeat(40)
  const savedC = '3'.repeat(40)
  const targetSha = '4'.repeat(40)
  const record = {
    ...item,
    landingIds: ['target-landing'],
    savedSha: targetSha,
  }
  const progress = landingQueueProgress(record, [
    { ...item, id: 'a', savedSha: savedA, completionSequence: 10, state: 'landed' },
    // Older Hosts could enqueue the same no-op snapshot twice. It remains one
    // user-visible unit even if only the later duplicate reached landed state.
    { ...item, id: 'a-copy', savedSha: savedA, completionSequence: 11, state: 'landed' },
    { ...item, id: 'b', savedSha: savedB, completionSequence: 12, state: 'landed' },
    { ...item, id: 'c', savedSha: savedC, completionSequence: 13, state: 'integrating' },
    { ...item, id: 'target-landing', savedSha: targetSha, completionSequence: 14, state: 'retry' },
    { ...item, id: 'later', savedSha: '5'.repeat(40), completionSequence: 15, state: 'queued' },
  ])

  assert.deepEqual(progress, {
    targetSequence: 14,
    targetState: 'retry',
    targetLanded: false,
    mergedBefore: 2,
    remainingBefore: 1,
    totalBefore: 3,
    remainingAfter: 1,
    activeSequence: 13,
    activeSavedSha: savedC,
    etaMs: null,
  })
})

test('delivery queue progress estimates time left from the recent landing pace', () => {
  const targetSha = '4'.repeat(40)
  const record = { ...item, landingIds: ['target'], savedSha: targetSha }
  const landedAt = (minute) => new Date(Date.UTC(2026, 9, 10, 8, minute)).toISOString()
  const progress = landingQueueProgress(record, [
    // An idle hour between landings is ignored rather than averaged in.
    { ...item, id: 'old', savedSha: '0'.repeat(40), completionSequence: 1, state: 'landed', updatedAt: new Date(Date.UTC(2026, 9, 10, 6, 0)).toISOString() },
    { ...item, id: 'a', savedSha: '1'.repeat(40), completionSequence: 2, state: 'landed', updatedAt: landedAt(0) },
    { ...item, id: 'b', savedSha: '2'.repeat(40), completionSequence: 3, state: 'landed', updatedAt: landedAt(4) },
    { ...item, id: 'c', savedSha: '3'.repeat(40), completionSequence: 4, state: 'landed', updatedAt: landedAt(8) },
    { ...item, id: 'd', savedSha: '5'.repeat(40), completionSequence: 5, state: 'landed', updatedAt: landedAt(14) },
    { ...item, id: 'e', savedSha: '6'.repeat(40), completionSequence: 6, state: 'integrating', updatedAt: landedAt(14) },
    { ...item, id: 'f', savedSha: '7'.repeat(40), completionSequence: 7, state: 'queued', updatedAt: landedAt(14) },
    { ...item, id: 'target', savedSha: targetSha, completionSequence: 8, state: 'queued', updatedAt: landedAt(14) },
  ])

  // Intervals 4, 4 and 6 minutes give a 4-minute median; two ahead plus itself.
  assert.equal(progress.etaMs, 3 * 4 * 60_000)
})

test('delivery queue progress gives no estimate without enough recent landings', () => {
  const targetSha = '4'.repeat(40)
  const record = { ...item, landingIds: ['target'], savedSha: targetSha }
  const progress = landingQueueProgress(record, [
    { ...item, id: 'a', savedSha: '1'.repeat(40), completionSequence: 1, state: 'landed', updatedAt: '2026-10-10T08:00:00.000Z' },
    { ...item, id: 'b', savedSha: '2'.repeat(40), completionSequence: 2, state: 'landed', updatedAt: '2026-10-10T08:05:00.000Z' },
    { ...item, id: 'target', savedSha: targetSha, completionSequence: 3, state: 'queued' },
  ])

  assert.equal(progress.etaMs, null)
})

test('delivery queue progress keeps a landed target distinct from later queued work', () => {
  const targetSha = '4'.repeat(40)
  const record = { ...item, landingIds: ['target'], savedSha: targetSha }
  const progress = landingQueueProgress(record, [
    { ...item, id: 'earlier', savedSha: '1'.repeat(40), completionSequence: 1, state: 'landed' },
    { ...item, id: 'target', savedSha: targetSha, completionSequence: 2, state: 'landed' },
    { ...item, id: 'later', savedSha: '5'.repeat(40), completionSequence: 3, state: 'integrating' },
    { ...item, id: 'later-copy', savedSha: '5'.repeat(40), completionSequence: 4, state: 'retry' },
  ])

  assert.equal(progress.targetLanded, true)
  assert.equal(progress.remainingBefore, 0)
  assert.equal(progress.remainingAfter, 1)
  assert.equal(progress.activeSequence, 3)
})

test('commit metadata recovers explicit and legacy Host-authored turn identities', () => {
  assert.equal(deliveryTurnIdFromCommitMessage([
    'Ensync agent work (succeeded)',
    '',
    'Provider: codex',
    'Job: job-turn-1788609131718-x3osi7-codex-1',
    'Turn-ID: turn-explicit',
  ].join('\n')), 'turn-explicit')
  assert.equal(deliveryTurnIdFromCommitMessage([
    'Ensync agent work (succeeded)',
    '',
    'Provider: codex',
    'Job: job-turn-1788609131718-x3osi7-codex-1',
  ].join('\n')), 'turn-1788609131718-x3osi7')
  assert.equal(deliveryTurnIdFromCommitMessage('Provider: codex\nJob: unrelated-job'), null)
  assert.deepEqual(deliveryTurnIdentityFromCommitMessage([
    'Provider: codex',
    'Job: job-turn-1788609131718-x3osi7-codex-1',
    'Workspace-Branch: ensync/chat-one',
  ].join('\n'), { provider: 'codex', branch: 'ensync/chat-one' }), {
    turnId: 'turn-1788609131718-x3osi7',
    proof: 'legacy_job',
  })
  assert.equal(deliveryTurnIdentityFromCommitMessage([
    'Provider: codex',
    'Job: job-turn-1788609131718-x3osi7-codex-1',
    'Workspace-Branch: ensync/chat-other',
  ].join('\n'), { provider: 'codex', branch: 'ensync/chat-one' }), null)
})

test('status durably repairs a legacy delivery record from immutable commit identity', async () => {
  const journal = new MemoryJournal()
  const legacy = await journal.upsertLanding({ ...item, turnId: null }, 'saved')
  await journal.update(legacy.id, { state: 'production', productionCommitSha: SHA })
  let recoveries = 0
  const coordinator = new DeliveryCoordinator({
    journal,
    resolveTurnId: async (record) => {
      recoveries += 1
      assert.equal(record.savedSha, item.savedSha)
      return { turnId: 'turn-recovered', proof: 'legacy_job' }
    },
    isAncestor: async (repositoryPath, savedSha, productionSha) => {
      assert.equal(repositoryPath, '/repo')
      assert.equal(savedSha, item.savedSha)
      assert.equal(productionSha, SHA)
      return true
    },
  })

  const status = await coordinator.status('/repo/app', 'ensync/chat-1')
  assert.deepEqual(status.current.turnIds, ['turn-recovered'])
  assert.equal(status.current.turnIdentityProof, 'legacy_job')
  assert.equal(status.current.productionAncestryVerified, true)
  assert.deepEqual(journal.records[0].turnIds, ['turn-recovered'])
  await coordinator.status('/repo/app', 'ensync/chat-1')
  assert.equal(recoveries, 1)
})

test('status refuses to certify prompt production when Git ancestry is absent', async () => {
  const journal = new MemoryJournal()
  const tracked = await journal.upsertLanding({ ...item, turnId: 'turn-current' }, 'saved')
  await journal.update(tracked.id, { state: 'production', productionCommitSha: SHA })
  const coordinator = new DeliveryCoordinator({ journal, isAncestor: async () => false })

  const status = await coordinator.status('/repo/app', 'ensync/chat-1')

  assert.equal(status.current.turnIdentityProof, 'captured')
  assert.equal(status.current.productionAncestryVerified, false)
})

test('delivery follows an exact pushed SHA through build to production', async () => {
  const journal = new MemoryJournal()
  let inspection = 0
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 5,
    adapters: [{ inspect: async () => (++inspection === 1
      ? { available: true, provider: 'vercel', state: 'building', deploymentId: 'd1' }
      : { available: true, provider: 'vercel', state: 'ready', deploymentId: 'd1' }) }],
  })
  coordinator.handleLandingEvent({ type: 'queued', item })
  await settle()
  coordinator.handleLandingEvent({ type: 'pushed', items: [item], repositoryPath: '/repo', productionCommitSha: SHA, targetBranch: 'main' })
  await new Promise((resolve) => setTimeout(resolve, 40))
  const status = await coordinator.status('/repo/app')
  assert.equal(status.current.productionCommitSha, SHA)
  assert.equal(status.current.state, 'production')
  await coordinator.shutdown()
})

test('a successful authenticated retry clears an earlier lookup failure', async () => {
  const journal = new MemoryJournal()
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 5,
    adapters: [{ inspect: async () => ({
      available: true,
      provider: 'vercel',
      state: 'ready',
      deploymentId: 'exact-deployment',
    }) }],
  })
  coordinator.handleLandingEvent({ type: 'queued', item })
  await settle()
  await journal.update(journal.records[0].id, {
    state: 'unavailable',
    failureCode: 'forbidden',
    failureMessage: 'Vercel deployment lookup returned HTTP 403.',
    failureLog: 'stale lookup failure',
  })
  coordinator.handleLandingEvent({ type: 'pushed', items: [item], repositoryPath: '/repo', productionCommitSha: SHA, targetBranch: 'main' })
  await settle()
  const status = await coordinator.status('/repo/app')
  assert.equal(status.current.state, 'production')
  assert.equal(status.current.failureCode, null)
  assert.equal(status.current.failureMessage, null)
  assert.equal(status.current.failureLogAvailable, false)
  await coordinator.shutdown()
})

test('landing status exposes exact merge activity, prompt identity, and merge description', async () => {
  const journal = new MemoryJournal()
  const tracked = { ...item, state: 'integrating', turnId: 'turn-signed-contract', completionSequence: 3 }
  const coordinator = new DeliveryCoordinator({
    journal,
    describeCommit: async () => 'Update signing completion recovery',
    listLandingItems: async () => [
      { ...item, id: 'earlier-1', savedSha: '1'.repeat(40), completionSequence: 1, state: 'landed' },
      { ...item, id: 'earlier-2', savedSha: '2'.repeat(40), completionSequence: 2, state: 'retry' },
      tracked,
    ],
  })
  coordinator.handleLandingEvent({ type: 'integrating', item: tracked })
  await settle()

  const status = await coordinator.status('/repo/app', 'ensync/chat-1')
  assert.equal(status.pending.landingState, 'integrating')
  assert.deepEqual(status.pending.turnIds, ['turn-signed-contract'])
  assert.equal(status.pending.description, 'Update signing completion recovery')
  assert.equal(status.pending.queueProgress.mergedBefore, 1)
  assert.equal(status.pending.queueProgress.remainingBefore, 1)
})

test('protected-branch-only delivery is saved without deployment polling', async () => {
  const journal = new MemoryJournal()
  let inspections = 0
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 1,
    adapters: [{ inspect: async () => { inspections += 1; return { available: true, provider: 'vercel', state: 'ready' } } }],
  })
  coordinator.handleLandingEvent({
    type: 'held',
    item: { ...item, state: 'held', deliveryTarget: 'protected_branch', turnId: 'turn-held' },
  })
  await settle()
  const status = await coordinator.status('/repo/app')

  assert.equal(status.pending.state, 'saved')
  assert.equal(status.pending.deliveryTarget, 'protected_branch')
  assert.equal(status.pending.landingState, 'held')
  assert.equal(inspections, 0)
})

test('a running user chat owns repair and prevents a duplicate provider run', async () => {
  const journal = new MemoryJournal()
  let repairStarts = 0
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 50,
    adapters: [{ inspect: async () => ({ available: true, provider: 'vercel', state: 'failed', failureMessage: 'build failed' }) }],
    findActiveChat: () => ({ id: 'job-manual', provider: 'claude' }),
    startRepair: async () => { repairStarts++; throw new Error('should not run') },
  })
  coordinator.handleLandingEvent({ type: 'queued', item })
  await settle()
  coordinator.handleLandingEvent({ type: 'pushed', items: [item], repositoryPath: '/repo', productionCommitSha: SHA, targetBranch: 'main' })
  await settle()
  const status = await coordinator.status('/repo/app')
  assert.equal(status.current.repairState, 'manual')
  assert.equal(status.current.repairJobId, 'job-manual')
  assert.equal(repairStarts, 0)
  await coordinator.shutdown()
})

test('deployment failure starts one automatic max-effort repair owner', async () => {
  const journal = new MemoryJournal()
  const repairs = []
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 100,
    adapters: [{ inspect: async () => ({ available: true, provider: 'vercel', state: 'failed', failureMessage: 'build failed' }) }],
    startRepair: async (record) => {
      repairs.push(record)
      return { jobId: 'deliveryrepair-1', provider: 'codex', completion: new Promise(() => {}) }
    },
  })
  coordinator.handleLandingEvent({ type: 'queued', item })
  await settle()
  coordinator.handleLandingEvent({ type: 'pushed', items: [item], repositoryPath: '/repo', productionCommitSha: SHA, targetBranch: 'main' })
  await settle()
  const status = await coordinator.status('/repo/app')
  assert.equal(repairs.length, 1)
  assert.equal(status.current.repairState, 'running')
  assert.equal(status.current.repairProvider, 'codex')
  await coordinator.shutdown()
})

test('historical records sharing one failed replacement SHA share one repair owner', async () => {
  const journal = new MemoryJournal()
  const replacementSha = 'c'.repeat(40)
  const first = await journal.upsertLanding(item, 'pushed')
  await journal.update(first.id, {
    state: 'repairing',
    productionCommitSha: SHA,
    replacementCommitSha: replacementSha,
    failureCode: 'BUILD_FAILED',
    failureMessage: 'old failure',
  })
  const second = await journal.upsertLanding({
    ...item,
    id: 'landing-2',
    savedSha: 'd'.repeat(40),
    branch: 'ensync/chat-2',
  }, 'pushed')
  await journal.update(second.id, { state: 'pushed', productionCommitSha: replacementSha })

  const inspected = []
  let repairStarts = 0
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 100,
    adapters: [{ inspect: async (record) => {
      inspected.push(record.productionCommitSha)
      return { available: true, provider: 'vercel', state: 'failed', failureMessage: 'build failed' }
    } }],
    startRepair: async (record) => {
      repairStarts += 1
      assert.equal(record.productionCommitSha, replacementSha)
      return { jobId: 'deliveryrepair-shared', provider: 'codex', completion: new Promise(() => {}) }
    },
  })

  await coordinator.start()
  await settle()

  assert.equal(repairStarts, 1)
  assert.deepEqual(new Set(inspected), new Set([replacementSha]))
  assert.deepEqual(new Set(journal.records.map((record) => record.repairJobId)), new Set(['deliveryrepair-shared']))
  await coordinator.shutdown()
})

test('a ready replacement certifies every historical record that points at it', async () => {
  const journal = new MemoryJournal()
  const replacementSha = 'c'.repeat(40)
  const first = await journal.upsertLanding(item, 'pushed')
  await journal.update(first.id, {
    state: 'repairing',
    productionCommitSha: SHA,
    replacementCommitSha: replacementSha,
  })
  const second = await journal.upsertLanding({
    ...item,
    id: 'landing-2',
    savedSha: 'd'.repeat(40),
    branch: 'ensync/chat-2',
  }, 'pushed')
  await journal.update(second.id, { state: 'pushed', productionCommitSha: replacementSha })

  const coordinator = new DeliveryCoordinator({
    journal,
    adapters: [{ inspect: async (record) => {
      assert.equal(record.productionCommitSha, replacementSha)
      return { available: true, provider: 'vercel', state: 'ready', deploymentId: 'replacement-ready' }
    } }],
  })

  await coordinator.start()
  await settle()

  assert.deepEqual(new Set(journal.records.map((record) => record.state)), new Set(['production']))
  assert.deepEqual(new Set(journal.records.map((record) => record.deploymentId)), new Set(['replacement-ready']))
  assert.deepEqual(new Set(journal.records.map((record) => record.failureCode)), new Set([null]))
  assert.deepEqual(new Set(journal.records.map((record) => record.failureMessage)), new Set([null]))
  await coordinator.shutdown()
})

test('status replaces stale failure evidence with the successful replacement deployment', async () => {
  const journal = new MemoryJournal()
  const replacementSha = 'c'.repeat(40)
  const first = await journal.upsertLanding(item, 'production')
  await journal.update(first.id, {
    state: 'production',
    productionCommitSha: SHA,
    replacementCommitSha: replacementSha,
    deploymentId: 'failed-original',
    deploymentUrl: 'https://failed.example',
    failureCode: 'BUILD_FAILED',
    failureMessage: 'old failure',
  })
  const second = await journal.upsertLanding({
    ...item,
    id: 'landing-2',
    savedSha: 'd'.repeat(40),
    branch: 'ensync/chat-2',
  }, 'production')
  await journal.update(second.id, {
    state: 'production',
    productionCommitSha: replacementSha,
    productionAt: '2026-09-05T18:46:54.836Z',
    deploymentProvider: 'vercel',
    deploymentId: 'replacement-ready',
    deploymentUrl: 'https://ready.example',
    deploymentDashboardUrl: 'https://vercel.example/replacement-ready',
  })

  const coordinator = new DeliveryCoordinator({ journal })
  const status = await coordinator.status('/repo/app', 'ensync/chat-1')

  assert.equal(status.current.deploymentId, 'replacement-ready')
  assert.equal(status.current.deploymentUrl, 'https://ready.example')
  assert.equal(status.current.failureCode, null)
  assert.equal(status.current.failureMessage, null)
})

test('startup recovers an already-pushed production head and reports pending work separately', async () => {
  const journal = new MemoryJournal()
  await journal.upsertLanding(item, 'landing')
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 5,
    resolvePushedHead: async () => SHA,
    adapters: [{ inspect: async (record) => ({
      available: true,
      provider: 'vercel',
      state: record.productionCommitSha === SHA ? 'ready' : 'missing',
      deploymentId: 'production-deployment',
    }) }],
  })
  await coordinator.start()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const status = await coordinator.status('/repo/app')
  assert.equal(status.production.productionCommitSha, SHA)
  assert.equal(status.production.state, 'production')
  assert.equal(status.pending.savedSha, item.savedSha)
  assert.equal(status.pending.state, 'landing')
  assert.equal(status.current.id, status.pending.id)
  await coordinator.shutdown()
})

test('newer landing work remains current when polling touches an older unavailable delivery', async () => {
  const journal = new MemoryJournal()
  await journal.upsertLanding({ ...item, id: 'landing-old', savedSha: 'c'.repeat(40) }, 'unavailable')
  await journal.upsertLanding({ ...item, id: 'landing-new', savedSha: 'd'.repeat(40), state: 'integrating' }, 'landing')
  Object.assign(journal.records[0], {
    createdAt: '2026-09-05T02:00:00.000Z',
    updatedAt: '2026-09-05T04:00:00.000Z',
  })
  Object.assign(journal.records[1], {
    createdAt: '2026-09-05T03:00:00.000Z',
    updatedAt: '2026-09-05T03:00:00.000Z',
  })
  const coordinator = new DeliveryCoordinator({ journal })

  const status = await coordinator.status('/repo/app')

  assert.equal(status.current.savedSha, 'd'.repeat(40))
  assert.equal(status.pending.savedSha, 'd'.repeat(40))
})

test('delivery status isolates records to the requesting conversation branch', async () => {
  const journal = new MemoryJournal()
  const other = { ...item, id: 'landing-2', savedSha: 'c'.repeat(40), branch: 'ensync/chat-2' }
  const firstRecord = await journal.upsertLanding(item, 'production')
  await journal.update(firstRecord.id, { productionCommitSha: SHA, productionAt: new Date().toISOString() })
  await journal.upsertLanding(other, 'landing')
  const coordinator = new DeliveryCoordinator({ journal })

  const firstStatus = await coordinator.status('/repo/app', 'ensync/chat-1')
  const secondStatus = await coordinator.status('/repo/app', 'ensync/chat-2')

  assert.equal(firstStatus.production.savedSha, item.savedSha)
  assert.equal(firstStatus.pending, null)
  assert.equal(secondStatus.production, null)
  assert.equal(secondStatus.pending.savedSha, other.savedSha)
})

test('a delivery waiting for its next re-check does not keep the Host busy', async () => {
  const journal = new MemoryJournal()
  await journal.upsertLanding(item, 'pushed')
  await journal.update('delivery-1', { productionCommitSha: SHA })
  let inspections = 0
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 60_000,
    // No linked Vercel project: this record is re-checked forever.
    adapters: [{ inspect: async () => { inspections += 1; return { available: false, provider: 'vercel', reason: 'No linked Vercel project was found for this repository.' } } }],
  })
  await coordinator.start()
  await settle()
  assert.equal(inspections, 1)
  assert.equal((await journal.list())[0].state, 'unavailable')
  // The next re-check is scheduled, but nothing is in flight.
  assert.equal(coordinator.hasActiveWork(), false)
  await coordinator.shutdown()
})

test('waiting for the provider to answer a deployment check does not keep the Host busy', async () => {
  const journal = new MemoryJournal()
  await journal.upsertLanding(item, 'pushed')
  await journal.update('delivery-1', { productionCommitSha: SHA })
  let answer
  let repairStarted
  let finishRepair
  const started = new Promise((resolve) => { repairStarted = resolve })
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 60_000,
    adapters: [{ inspect: () => new Promise((resolve) => { answer = resolve }) }],
    startRepair: () => {
      repairStarted()
      return new Promise((resolve) => { finishRepair = resolve })
    },
  })
  await coordinator.start()
  await settle()
  assert.equal(typeof answer, 'function', 'the lookup is in flight')
  assert.equal(coordinator.hasActiveWork(), false)
  // Acting on the answer is work again.
  answer({ available: true, provider: 'vercel', state: 'failed', failureMessage: 'Build failed.' })
  await started
  assert.equal(coordinator.hasActiveWork(), true)
  finishRepair({ jobId: 'repair-1', provider: 'claude' })
  await settle()
  assert.equal(coordinator.hasActiveWork(), false)
  await coordinator.shutdown()
})

test('a push whose deployment has not appeared for hours is re-checked less often', async () => {
  const inspectionsFor = async (ageMs) => {
    const journal = new MemoryJournal()
    await journal.upsertLanding(item, 'pushed')
    await journal.update('delivery-1', { productionCommitSha: SHA, createdAt: new Date(Date.now() - ageMs).toISOString() })
    let inspections = 0
    const coordinator = new DeliveryCoordinator({
      journal,
      pollMs: 1,
      adapters: [{ inspect: async () => { inspections += 1; return { available: true, provider: 'vercel', state: 'missing' } } }],
    })
    await coordinator.start()
    await settle()
    await settle()
    await coordinator.shutdown()
    return inspections
  }
  assert.ok(await inspectionsFor(0) > 1)
  assert.equal(await inspectionsFor(2 * 60 * 60_000), 1)
})

test('an undeployed push is settled by a newer production deploy that contains it, and polling stops', async () => {
  const journal = new MemoryJournal()
  const older = 'c'.repeat(40)
  const newer = 'd'.repeat(40)
  await journal.upsertLanding({ ...item, savedSha: '1'.repeat(40) }, 'pushed')
  await journal.update('delivery-1', { productionCommitSha: older })
  await journal.upsertLanding({ ...item, id: 'landing-2', savedSha: '2'.repeat(40) }, 'pushed')
  await journal.update('delivery-2', { productionCommitSha: newer })
  let inspections = 0
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 5,
    isAncestor: async (_repository, ancestor, descendant) => ancestor === older && descendant === newer,
    // Vercel built only the newest push.
    adapters: [{ inspect: async (record) => {
      inspections += 1
      return record.productionCommitSha === newer
        ? { available: true, provider: 'vercel', state: 'ready', deploymentId: 'dpl_new', deploymentUrl: 'https://app.example' }
        : { available: true, provider: 'vercel', state: 'missing' }
    } }],
  })
  await coordinator.start()
  await settle()
  await settle()
  const [first, second] = await journal.list()
  assert.equal(second.state, 'production')
  assert.equal(first.state, 'production')
  assert.equal(first.supersededByCommitSha, newer)
  const settledAt = inspections
  await settle()
  assert.equal(inspections, settledAt, 'nothing is polled once both are live')
  assert.equal(coordinator.hasActiveWork(), false)
  await coordinator.shutdown()
})

test('a landing that never pushed and a repository with no deploy target are not polled forever', async () => {
  const journal = new MemoryJournal()
  await journal.upsertLanding({ ...item, savedSha: '7'.repeat(40) }, 'landing')
  await journal.upsertLanding({ ...item, id: 'landing-2', savedSha: '8'.repeat(40) }, 'pushed')
  await journal.update('delivery-2', { productionCommitSha: SHA })
  let inspections = 0
  const coordinator = new DeliveryCoordinator({
    journal,
    pollMs: 5,
    adapters: [{ inspect: async () => { inspections += 1; return { available: false, provider: 'vercel', reason: 'No linked Vercel project was found for this repository.' } } }],
  })
  await coordinator.start()
  await settle()
  await settle()
  assert.equal(inspections, 1)
  assert.equal(coordinator.timers.size, 0)
  await coordinator.shutdown()
})
