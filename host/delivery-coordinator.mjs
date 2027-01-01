const DEFAULT_POLL_MS = 10_000
const MAX_POLL_MS = 5 * 60_000
const MISSING_DEPLOYMENT_GIVE_UP_MS = 24 * 60 * 60_000
const DEFAULT_RETRY_DELAYS = [1_000, 5_000, 30_000, 120_000, 600_000]
const MAX_TURN_ID_CHARACTERS = 256
const TURN_IDENTITY_PROOFS = new Set(['captured', 'commit_trailer', 'legacy_job'])
const ETA_LANDING_SAMPLES = 10
const ETA_MIN_INTERVALS = 3
// A longer pause means the queue was empty, not that a landing took that long.
const ETA_MAX_INTERVAL_MS = 30 * 60_000

/**
 * The median time between this queue's recent consecutive landings, or null
 * when there are too few to be meaningful.
 */
function recentLandingIntervalMs(items) {
  const times = items
    .filter((item) => item.state === 'landed')
    .map((item) => Date.parse(item.updatedAt))
    .filter(Number.isFinite)
    .sort((left, right) => left - right)
    .slice(-(ETA_LANDING_SAMPLES + 1))
  const intervals = []
  for (let index = 1; index < times.length; index += 1) {
    const interval = times[index] - times[index - 1]
    if (interval > 0 && interval <= ETA_MAX_INTERVAL_MS) intervals.push(interval)
  }
  if (intervals.length < ETA_MIN_INTERVALS) return null
  intervals.sort((left, right) => left - right)
  return intervals[Math.floor(intervals.length / 2)]
}

function validTurnId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_TURN_ID_CHARACTERS
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

export function deliveryTurnIdentityFromCommitMessage(message, expected = {}) {
  if (typeof message !== 'string') return null
  const provider = message.match(/^Provider:\s*([a-z0-9._-]+)\s*$/im)?.[1]?.toLowerCase() ?? null
  const branch = message.match(/^Workspace-Branch:\s*([^\r\n]+)\s*$/im)?.[1]?.trim() ?? null
  if (expected.provider && provider !== String(expected.provider).toLowerCase()) return null
  if (expected.branch && branch !== expected.branch) return null

  const explicit = message.match(/^Turn-ID:\s*([^\r\n]+)\s*$/im)?.[1]?.trim()
  if (validTurnId(explicit)) return { turnId: explicit, proof: 'commit_trailer' }

  // Older Ensync snapshots encoded the turn only inside
  // Job: job-<turn-id>-<provider>-<attempt>. Both lines were Host-authored.
  const jobId = message.match(/^Job:\s*(job-[A-Za-z0-9_-]{15,127})\s*$/im)?.[1]
  if (!provider || !jobId) return null
  const providerSuffix = `-${provider}-`
  const providerIndex = jobId.lastIndexOf(providerSuffix)
  if (providerIndex <= 4 || !/^\d+$/.test(jobId.slice(providerIndex + providerSuffix.length))) return null
  const recovered = jobId.slice(4, providerIndex)
  return validTurnId(recovered) ? { turnId: recovered, proof: 'legacy_job' } : null
}

export function deliveryTurnIdFromCommitMessage(message) {
  return deliveryTurnIdentityFromCommitMessage(message)?.turnId ?? null
}

function timestampAfter(delay) {
  return new Date(Date.now() + delay).toISOString()
}

function deliveryDeploymentSha(record) {
  return record?.replacementCommitSha ?? record?.productionCommitSha ?? null
}

function deliveryRepairKey(record) {
  const sha = deliveryDeploymentSha(record)
  return sha ? `${record.repositoryPath}\0${record.targetBranch}\0${sha}` : null
}

function publicRecord(record) {
  if (!record) return null
  const { failureLog, ...safe } = record
  return { ...safe, failureLogAvailable: Boolean(failureLog) }
}

export function landingQueueProgress(record, landingItems) {
  if (!record || !Array.isArray(landingItems)) return null
  const landingIds = new Set(Array.isArray(record.landingIds) ? record.landingIds : [])
  const matching = landingItems.filter((item) => (
    item?.repositoryPath === record.repositoryPath
    && item?.targetBranch === record.targetBranch
    && item?.deliveryTarget !== 'protected_branch'
    && Number.isSafeInteger(item?.completionSequence)
  ))
  const targetEntries = matching
    .filter((item) => landingIds.has(item.id) || item.savedSha === record.savedSha)
    .sort((left, right) => left.completionSequence - right.completionSequence)
  const target = targetEntries[0]
  if (!target) return null

  // A saved SHA can appear more than once when an older Host queued a no-op
  // follow-up. Show work, not journal duplication: one exact snapshot is one
  // queue unit and counts as merged when any durable entry for it landed.
  const earlierBySha = new Map()
  for (const item of matching) {
    if (item.completionSequence >= target.completionSequence || item.savedSha === target.savedSha) continue
    const current = earlierBySha.get(item.savedSha)
    if (!current) {
      earlierBySha.set(item.savedSha, { ...item })
      continue
    }
    if (item.state === 'landed') current.state = 'landed'
    if (item.completionSequence < current.completionSequence) current.completionSequence = item.completionSequence
  }
  const earlier = [...earlierBySha.values()]
  const mergedBefore = earlier.filter((item) => item.state === 'landed').length
  const remainingBefore = earlier.length - mergedBefore
  const active = earlier
    .filter((item) => item.state === 'integrating')
    .sort((left, right) => left.completionSequence - right.completionSequence)[0] ?? null
  const laterBySha = new Map()
  for (const item of matching) {
    if (item.completionSequence <= target.completionSequence || item.savedSha === target.savedSha) continue
    const current = laterBySha.get(item.savedSha)
    if (!current || (current.state !== 'landed' && item.state === 'landed')) laterBySha.set(item.savedSha, item)
  }
  const laterPending = [...laterBySha.values()].filter((item) => item.state !== 'landed')
  const activeAnywhere = matching
    .filter((item) => item.state === 'integrating')
    .sort((left, right) => left.completionSequence - right.completionSequence)[0] ?? active
  const targetLanded = targetEntries.some((item) => item.state === 'landed')
  const landingIntervalMs = recentLandingIntervalMs(matching)
  return {
    targetSequence: target.completionSequence,
    targetState: targetLanded ? 'landed' : target.state,
    targetLanded,
    mergedBefore,
    remainingBefore,
    totalBefore: earlier.length,
    remainingAfter: laterPending.length,
    activeSequence: activeAnywhere?.completionSequence ?? null,
    activeSavedSha: activeAnywhere?.savedSha ?? null,
    // This commit still needs every item ahead of it plus its own landing.
    etaMs: targetLanded || landingIntervalMs === null
      ? null
      : landingIntervalMs * (earlier.length - mergedBefore + 1),
  }
}

export class DeliveryCoordinator {
  constructor(options = {}) {
    if (!options.journal) throw new TypeError('DeliveryCoordinator requires a delivery journal.')
    this.journal = options.journal
    this.adapters = Array.isArray(options.adapters) ? options.adapters : []
    this.findActiveChat = options.findActiveChat ?? (() => null)
    this.startRepair = options.startRepair ?? null
    this.isAncestor = options.isAncestor ?? (async () => false)
    this.resolvePushedHead = options.resolvePushedHead ?? null
    this.describeCommit = options.describeCommit ?? null
    this.resolveTurnId = options.resolveTurnId ?? null
    this.listLandingItems = options.listLandingItems ?? null
    this.redact = options.redact ?? ((value) => value)
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS
    this.retryDelays = options.retryDelays ?? DEFAULT_RETRY_DELAYS
    this.timers = new Map()
    this.running = new Set()
    // Polls that are only waiting for the provider's answer.
    this.inspecting = new Set()
    // Several historical delivery records can point at one replacement SHA.
    // Claim before starting the async provider job so concurrent polls share
    // one repair owner instead of launching one agent per historical record.
    this.repairClaims = new Map()
    this.stopping = false
  }

  async start() {
    let records = await this.journal.list()
    if (this.resolvePushedHead) {
      const projects = new Map()
      for (const record of records) {
        projects.set(`${record.repositoryPath}\0${record.targetBranch}`, record)
      }
      for (const record of projects.values()) await this.#recoverPushedHead(record)
      records = await this.journal.list()
    }
    for (const record of records) {
      if (record.deliveryTarget !== 'protected_branch' && record.state !== 'production') this.#schedule(record.id, 0)
    }
  }

  handleLandingEvent(event) {
    if (!event || this.stopping) return
    void this.#handleLandingEvent(event).catch(() => {})
  }

  async status(projectPath, sourceBranch = null) {
    let records = (await this.journal.list())
      .filter((record) => record.projectPath === projectPath || record.repositoryPath === projectPath)
    if (this.resolvePushedHead && records.length > 0 && !records.some((record) => record.state === 'production')) {
      await this.#recoverPushedHead(records[0])
      records = (await this.journal.list())
        .filter((record) => record.projectPath === projectPath || record.repositoryPath === projectPath)
    }
    // A repaired delivery retains its original production SHA for history and
    // points at the successful descendant through replacementCommitSha. Copy
    // that descendant record's exact deployment evidence so the repaired card
    // never says Production while linking to the earlier failed deployment.
    const productionBySha = new Map(records
      .filter((record) => record.state === 'production' && record.productionCommitSha)
      .map((record) => [record.productionCommitSha, record]))
    records = await Promise.all(records.map(async (record) => {
      const replacement = record.replacementCommitSha
        ? productionBySha.get(record.replacementCommitSha)
        : null
      if (!replacement || record.id === replacement.id) return record
      const patch = {
        state: 'production',
        repairState: 'idle',
        deploymentProvider: replacement.deploymentProvider ?? null,
        deploymentId: replacement.deploymentId ?? null,
        deploymentUrl: replacement.deploymentUrl ?? null,
        deploymentDashboardUrl: replacement.deploymentDashboardUrl ?? null,
        productionAt: replacement.productionAt ?? record.productionAt,
        failureCode: null,
        failureMessage: null,
        failureLog: null,
        nextActionAt: null,
      }
      const matches = Object.entries(patch).every(([key, value]) => record[key] === value)
      return matches ? record : await this.journal.update(record.id, patch) ?? record
    }))
    if (typeof sourceBranch === 'string' && sourceBranch) {
      records = records.filter((record) => record.sourceBranches.includes(sourceBranch))
    }
    if (this.resolveTurnId) {
      records = await Promise.all(records.map(async (record) => {
        if (record.turnIds.length > 0 && TURN_IDENTITY_PROOFS.has(record.turnIdentityProof)) return record
        try {
          const identity = await this.resolveTurnId(record)
          if (!validTurnId(identity?.turnId) || !TURN_IDENTITY_PROOFS.has(identity?.proof)) return record
          if (record.turnIds.length > 0 && !record.turnIds.includes(identity.turnId)) return record
          return await this.journal.update(record.id, {
            turnIds: [identity.turnId],
            turnIdentityProof: identity.proof,
            productionAncestryVerified: false,
          }) ?? record
        } catch {
          return record
        }
      }))
    }
    records = await Promise.all(records.map(async (record) => {
      if (record.state !== 'production'
        || !record.productionCommitSha
        || !TURN_IDENTITY_PROOFS.has(record.turnIdentityProof)
        || record.turnIds.length < 1
        || record.productionAncestryVerified === true) return record
      try {
        const productionSha = record.replacementCommitSha ?? record.productionCommitSha
        if (!await this.isAncestor(record.repositoryPath, record.savedSha, productionSha)) return record
        return await this.journal.update(record.id, { productionAncestryVerified: true }) ?? record
      } catch {
        return record
      }
    }))
    if (this.describeCommit) {
      records = await Promise.all(records.map(async (record) => {
        if (record.description) return record
        const commitSha = record.productionCommitSha ?? record.savedSha
        try {
          const description = await this.describeCommit(record.repositoryPath, commitSha)
          if (!description) return record
          return await this.journal.update(record.id, { description }) ?? record
        } catch {
          return record
        }
      }))
    }
    records = records
      .sort((left, right) => Number(Boolean(left.replacementCommitSha)) - Number(Boolean(right.replacementCommitSha))
        || Date.parse(right.createdAt ?? right.updatedAt) - Date.parse(left.createdAt ?? left.updatedAt))
    const production = records
      .filter((record) => record.state === 'production')
      .sort((left, right) => Date.parse(right.productionAt ?? right.updatedAt) - Date.parse(left.productionAt ?? left.updatedAt))[0] ?? null
    const pending = records.find((record) => record.state !== 'production' && !record.replacementCommitSha) ?? null
    let landingItems = []
    if (this.listLandingItems) {
      try {
        landingItems = await this.listLandingItems()
      } catch {
        // Delivery remains available if the independent landing journal cannot
        // be read; only the optional queue explanation is omitted.
      }
    }
    const present = (record) => {
      const safe = publicRecord(record)
      if (!safe) return null
      const queueProgress = landingQueueProgress(record, landingItems)
      return queueProgress ? { ...safe, queueProgress } : safe
    }
    return {
      current: present(pending ?? production ?? records[0] ?? null),
      production: present(production),
      pending: present(pending),
      records: records.slice(0, 10).map(present),
    }
  }

  /**
   * Only acting on a provider's answer is work. A scheduled re-check, or one
   * still waiting for that answer, is a read that start() repeats: every
   * non-production record is persisted, so a Host restart loses nothing. Counting the timers made the Host permanently busy,
   * because a delivery that never reaches production (no linked Vercel project,
   * or a push a later deploy superseded) is re-checked forever, and the
   * updater then never restarted a stale Host. Counting the lookups did the
   * same once a repository had over a hundred undeployed pushes: one of them
   * was nearly always in flight.
   */
  hasActiveWork() {
    return this.running.size > this.inspecting.size
  }

  async shutdown() {
    this.stopping = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    await Promise.allSettled([...this.running])
  }

  async #handleLandingEvent(event) {
    if (['held', 'queued', 'integrating', 'landed', 'retry'].includes(event.type) && event.item) {
      const state = ['held', 'queued'].includes(event.type) ? 'saved' : 'landing'
      await this.journal.upsertLanding(event.item, state)
      return
    }
    if (event.type !== 'pushed' || !Array.isArray(event.items) || !event.productionCommitSha) return
    for (const item of event.items) {
      const record = await this.journal.upsertLanding(item, 'pushed')
      await this.journal.update(record.id, {
        state: 'pushed',
        productionCommitSha: event.productionCommitSha,
        productionAncestryVerified: false,
        description: event.description ?? record.description,
        repairState: 'idle',
        nextActionAt: null,
      })
      this.#schedule(record.id, 0)
    }
    const records = await this.journal.list()
    for (const older of records) {
      if (older.productionCommitSha === event.productionCommitSha
        || older.repositoryPath !== event.repositoryPath
        || !['failed', 'repairing'].includes(older.state)) continue
      if (await this.isAncestor(older.repositoryPath, older.productionCommitSha, event.productionCommitSha)) {
        const updated = await this.journal.update(older.id, {
          state: 'repairing',
          repairState: 'waiting',
          replacementCommitSha: event.productionCommitSha,
          productionAncestryVerified: false,
          nextActionAt: null,
        })
        this.#schedule(updated.id, 0)
      }
    }
  }

  async #recoverPushedHead(record) {
    let productionCommitSha
    try {
      productionCommitSha = await this.resolvePushedHead(record.repositoryPath, record.targetBranch)
    } catch {
      return null
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(productionCommitSha ?? '')) return null
    const normalizedSha = productionCommitSha.toLowerCase()
    const existing = (await this.journal.list()).find((candidate) => (
      candidate.repositoryPath === record.repositoryPath
      && candidate.targetBranch === record.targetBranch
      && candidate.productionCommitSha === normalizedSha
    ))
    if (existing) {
      if (existing.state !== 'production') this.#schedule(existing.id, 0)
      return existing
    }
    const recovered = await this.journal.upsertLanding({
      id: `recovered-${normalizedSha}`,
      repositoryPath: record.repositoryPath,
      projectPath: record.projectPath,
      targetBranch: record.targetBranch,
      savedSha: normalizedSha,
      branch: `production/${record.targetBranch}`,
      provider: null,
    }, 'pushed')
    const updated = await this.journal.update(recovered.id, {
      state: 'pushed',
      productionCommitSha: normalizedSha,
      productionAncestryVerified: false,
      repairState: 'idle',
      nextActionAt: null,
    })
    this.#schedule(updated.id, 0)
    return updated
  }

  #schedule(id, delay = this.pollMs) {
    if (this.stopping) return
    const existing = this.timers.get(id)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.timers.delete(id)
      const running = this.#poll(id)
      this.running.add(running)
      void running.finally(() => this.running.delete(running))
    }, Math.max(0, delay))
    timer.unref?.()
    this.timers.set(id, timer)
  }

  async #poll(id) {
    const record = (await this.journal.list()).find((candidate) => candidate.id === id)
    if (!record || record.deliveryTarget === 'protected_branch' || record.state === 'production' || this.stopping) return
    // Not pushed yet: the landing's 'pushed' event schedules the first check,
    // so polling here only spun every 10 s for landings that never pushed.
    if (!record.productionCommitSha) return
    const adapter = this.adapters[0]
    if (!adapter) {
      // Terminal until something changes; the next Host start checks again.
      await this.journal.update(id, { state: 'unavailable', repairState: 'unavailable', failureMessage: 'No production deployment adapter is available.' })
      return
    }
    const deploymentSha = deliveryDeploymentSha(record)
    const inspection = Symbol(id)
    this.inspecting.add(inspection)
    let observed
    try {
      observed = await adapter.inspect(deploymentSha === record.productionCommitSha
        ? record
        : { ...record, productionCommitSha: deploymentSha })
    } finally {
      this.inspecting.delete(inspection)
    }
    if (this.stopping) return
    if (!observed.available) {
      await this.journal.update(id, {
        state: 'unavailable',
        deploymentProvider: observed.provider,
        repairState: 'unavailable',
        failureMessage: observed.reason,
      })
      // "No linked Vercel project" does not change by itself. Re-checking every
      // minute forever was pure load; the next Host start checks again.
      return
    }
    const deployment = {
      deploymentProvider: observed.provider,
      deploymentId: observed.deploymentId ?? null,
      deploymentUrl: observed.deploymentUrl ?? null,
      deploymentDashboardUrl: observed.deploymentDashboardUrl ?? null,
    }
    if (observed.state === 'missing' && await this.#markSupersededIfDeployed(record)) return
    if (observed.state === 'missing' || observed.state === 'building') {
      await this.journal.update(id, {
        ...deployment,
        state: observed.state === 'building' ? 'building' : 'pushed',
        failureCode: null,
        failureMessage: null,
        failureLog: null,
      })
      // A deployment that has not appeared a day after the push is not coming
      // (skipped or ignored build). Stop polling; a newer deploy that contains
      // it, or the next Host start, settles it.
      const ageMs = Date.now() - Date.parse(record.createdAt ?? '')
      if (observed.state === 'missing' && ageMs > MISSING_DEPLOYMENT_GIVE_UP_MS) return
      // A deployment normally appears within minutes, so an older push is
      // checked less and less often, down to once every five minutes.
      const backoffMs = observed.state === 'missing' && ageMs > 0 ? Math.min(ageMs / 20, MAX_POLL_MS) : 0
      this.#schedule(id, Math.max(this.pollMs, backoffMs))
      return
    }
    if (observed.state === 'ready') {
      const productionAt = new Date().toISOString()
      await this.journal.update(id, {
        ...deployment,
        state: 'production',
        repairState: 'idle',
        failureCode: null,
        failureMessage: null,
        failureLog: null,
        productionAt,
        nextActionAt: null,
      })
      for (const candidate of await this.journal.list()) {
        if (candidate.replacementCommitSha === deploymentSha && candidate.state !== 'production') {
          await this.journal.update(candidate.id, {
            ...deployment,
            state: 'production',
            repairState: 'idle',
            failureCode: null,
            failureMessage: null,
            failureLog: null,
            productionAt,
            nextActionAt: null,
          })
        }
      }
      await this.#settleSupersededBy({ ...record, ...deployment, productionCommitSha: deploymentSha, productionAt })
      return
    }
    const redactedLog = this.redact(observed.failureLog ?? '')
    const failed = await this.journal.update(id, {
      ...deployment,
      state: 'failed',
      failureCode: observed.failureCode ?? null,
      failureMessage: observed.failureMessage ?? 'The production deployment failed.',
      failureLog: redactedLog || null,
    })
    await this.#repair(deploymentSha === failed.productionCommitSha
      ? failed
      : { ...failed, productionCommitSha: deploymentSha })
  }

  /**
   * Vercel often builds only the newest of several quick pushes, so an older
   * commit never gets a deployment of its own and its record stayed 'pushed',
   * polled every 10 s forever. Once a newer commit that contains it is live in
   * production, so is this commit's work.
   */
  async #markSupersededIfDeployed(record) {
    const sha = deliveryDeploymentSha(record)
    for (const newer of await this.journal.list()) {
      if (newer.id === record.id || newer.state !== 'production' || !newer.productionCommitSha
        || newer.repositoryPath !== record.repositoryPath || newer.targetBranch !== record.targetBranch
        || newer.productionCommitSha === sha) continue
      if (await this.isAncestor(record.repositoryPath, sha, newer.productionCommitSha)) {
        await this.#markSuperseded(record, newer)
        return true
      }
    }
    return false
  }

  /** After a deployment goes live, closes every older waiting record it contains. */
  async #settleSupersededBy(live) {
    for (const older of await this.journal.list()) {
      const sha = deliveryDeploymentSha(older)
      if (older.id === live.id || !sha || sha === live.productionCommitSha
        || !['pushed', 'building'].includes(older.state)
        || older.repositoryPath !== live.repositoryPath || older.targetBranch !== live.targetBranch) continue
      if (await this.isAncestor(older.repositoryPath, sha, live.productionCommitSha)) await this.#markSuperseded(older, live)
    }
  }

  async #markSuperseded(record, newer) {
    const timer = this.timers.get(record.id)
    if (timer) clearTimeout(timer)
    this.timers.delete(record.id)
    await this.journal.update(record.id, {
      state: 'production',
      repairState: 'idle',
      supersededByCommitSha: newer.productionCommitSha,
      deploymentProvider: newer.deploymentProvider ?? record.deploymentProvider ?? null,
      deploymentId: newer.deploymentId ?? null,
      deploymentUrl: newer.deploymentUrl ?? null,
      deploymentDashboardUrl: newer.deploymentDashboardUrl ?? null,
      failureCode: null,
      failureMessage: null,
      failureLog: null,
      productionAt: newer.productionAt ?? new Date().toISOString(),
      nextActionAt: null,
    })
  }

  async #repair(record) {
    const active = this.findActiveChat(record.projectPath)
    if (active) {
      await this.journal.update(record.id, {
        state: 'repairing',
        repairState: 'manual',
        repairJobId: active.id,
        repairProvider: active.provider,
        nextActionAt: timestampAfter(this.pollMs),
      })
      this.#schedule(record.id, this.pollMs)
      return
    }
    if (!this.startRepair) {
      await this.journal.update(record.id, { repairState: 'unavailable', lastRepairError: 'No automatic repair runner is available.' })
      this.#schedule(record.id, 60_000)
      return
    }
    const repairKey = deliveryRepairKey(record)
    const claimed = repairKey ? this.repairClaims.get(repairKey) : null
    if (claimed) {
      try {
        const repair = await claimed
        if (this.repairClaims.get(repairKey) !== claimed) {
          this.#schedule(record.id, 0)
          return
        }
        await this.journal.update(record.id, {
          state: 'repairing',
          repairState: 'running',
          repairJobId: repair.jobId,
          repairProvider: repair.provider,
          nextActionAt: null,
          lastRepairError: null,
        })
      } catch {
        this.#schedule(record.id, this.pollMs)
      }
      return
    }
    const attempts = record.repairAttempts + 1
    const claim = Promise.resolve().then(() => this.startRepair({ ...record, repairAttempts: attempts }))
    if (repairKey) this.repairClaims.set(repairKey, claim)
    try {
      const repair = await claim
      const running = await this.journal.update(record.id, {
        state: 'repairing',
        repairState: 'running',
        repairAttempts: attempts,
        repairJobId: repair.jobId,
        repairProvider: repair.provider,
        attemptedProviders: [...record.attemptedProviders, repair.provider],
        nextActionAt: null,
        lastRepairError: null,
      })
      void Promise.resolve(repair.completion).then(async (result) => {
        if (this.stopping) return
        const related = (await this.journal.list()).filter((candidate) => candidate.repairJobId === repair.jobId)
        if (result?.state === 'completed') {
          for (const candidate of related.length > 0 ? related : [running]) {
            await this.journal.update(candidate.id, {
              state: 'repairing', repairState: 'waiting', nextActionAt: timestampAfter(this.retryDelays.at(-1) ?? 600_000),
            })
            this.#schedule(candidate.id, this.retryDelays.at(-1) ?? 600_000)
          }
        } else {
          for (const candidate of related.length > 0 ? related : [running]) {
            await this.#repairFailed(candidate, result?.error ?? 'The automatic repair run did not complete.')
          }
        }
      }).catch(async (error) => {
        const related = (await this.journal.list()).filter((candidate) => candidate.repairJobId === repair.jobId)
        for (const candidate of related.length > 0 ? related : [running]) {
          await this.#repairFailed(candidate, error instanceof Error ? error.message : String(error))
        }
      }).finally(() => {
        if (repairKey && this.repairClaims.get(repairKey) === claim) this.repairClaims.delete(repairKey)
      })
    } catch (error) {
      if (repairKey && this.repairClaims.get(repairKey) === claim) this.repairClaims.delete(repairKey)
      await this.#repairFailed({ ...record, repairAttempts: attempts }, error instanceof Error ? error.message : String(error))
    }
  }

  async #repairFailed(record, error) {
    if (this.stopping) return
    const index = Math.min(Math.max(0, record.repairAttempts - 1), this.retryDelays.length - 1)
    const delay = this.retryDelays[index] ?? 600_000
    await this.journal.update(record.id, {
      state: 'failed',
      repairState: 'idle',
      repairAttempts: record.repairAttempts,
      lastRepairError: String(error).slice(0, 4_096),
      nextActionAt: timestampAfter(delay),
    })
    this.#schedule(record.id, delay)
  }
}
