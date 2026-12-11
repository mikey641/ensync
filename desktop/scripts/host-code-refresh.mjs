import { readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Node caches the modules a Host imported, so copying new host/*.mjs files into
 * the app only takes effect once that Host process is replaced. A window keeps
 * a lease on the Host and a linked phone keeps its broker connected, so the
 * Host's own idle retirement never runs while Ensync is open. This module lets
 * the continuous updater replace a Host that runs older code than is
 * installed, as soon as it has no work, while the window stays open: the
 * window's heartbeat reconnects to (and if needed respawns) a new Host.
 */

export const HOST_CODE_VERSION_FILE = 'code-version.json'
const DEFAULT_SETTLE_MS = 3_000
const DEFAULT_RETIRE_TIMEOUT_MS = 30_000
// The window's lease heartbeat runs every 15 s and respawns a missing Host.
const DEFAULT_RESPAWN_TIMEOUT_MS = 60_000
const DEFAULT_RESPAWN_POLL_MS = 1_000

/** Records which commit the installed host files came from. */
export async function writeHostCodeVersion({ hostDest, commit, now = () => new Date() }) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/.test(commit)) return false
  await writeFile(join(hostDest, HOST_CODE_VERSION_FILE), `${JSON.stringify({
    schemaVersion: 1,
    sourceCommit: commit,
    installedAt: now().toISOString(),
  }, null, 2)}\n`, 'utf8')
  return true
}

/**
 * Newest modification time of the files a running Host imported. Hosts that
 * predate the `code` health field are judged by it: any file newer than the
 * Host's start means the Host runs older code.
 */
export async function newestHostCodeMtimeMs({ hostDest }) {
  let newest = 0
  const names = await readdir(hostDest)
  for (const name of names) {
    if (!name.endsWith('.mjs') || name.endsWith('.test.mjs')) continue
    newest = Math.max(newest, (await stat(join(hostDest, name))).mtimeMs)
  }
  try {
    newest = Math.max(newest, (await stat(join(dirname(hostDest), 'desktop-host-bootstrap.mjs'))).mtimeMs)
  } catch {
    // A source checkout has no bundled bootstrap beside host/.
  }
  return newest
}

export async function fetchHostHealth(descriptor, { fetchImpl = globalThis.fetch } = {}) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${descriptor.port}/api/health`, {
      headers: { authorization: `Bearer ${descriptor.token}` },
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) return null
    const health = await response.json()
    if (health?.ok !== true || health.instanceId !== descriptor.instanceId) return null
    return health
  } catch {
    return null
  }
}

/** Asks a Host that supports it to retire only if it is idle and stale. */
export async function requestHostRetire(descriptor, { fetchImpl = globalThis.fetch } = {}) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${descriptor.port}/api/daemon/retire-if-idle`, {
      method: 'POST',
      headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ instanceId: descriptor.instanceId }),
      signal: AbortSignal.timeout(10_000),
    })
    const body = await response.json().catch(() => null)
    return { retired: response.status === 202 && body?.retired === true, ...body }
  } catch (error) {
    // The Host may close the socket while retiring; the exit wait decides.
    return { retired: null, reason: 'no_response', error: String(error?.message ?? error) }
  }
}

function sendSigterm(pid) {
  try {
    process.kill(pid, 'SIGTERM')
    return true
  } catch {
    return false
  }
}

const BUSY_LABELS = {
  chat_job: 'an Ensync chat job is running',
  landing: 'an automatic landing is active',
  delivery: 'a delivery is active',
  scheduled_task: 'a scheduled task is running',
  phone_broker: 'a phone job is running',
}

async function busyReason(deps, health) {
  if (await deps.hasActiveLanding()) return BUSY_LABELS.landing
  if (await deps.hasRunningChatJobs()) return BUSY_LABELS.chat_job
  if (await deps.brokerKeepsHostBusy()) return BUSY_LABELS.phone_broker
  const reasons = health?.work?.busy === true && Array.isArray(health.work.reasons) ? health.work.reasons : []
  if (reasons.length > 0) return BUSY_LABELS[reasons[0]] ?? `the Host reports ${reasons[0]}`
  return null
}

async function staleness(deps, descriptor, health) {
  if (health?.code && typeof health.code === 'object') {
    return {
      stale: health.code.stale === true,
      running: health.code.sourceCommit ?? health.code.version?.slice(0, 12) ?? 'unknown',
      installed: health.code.installedSourceCommit ?? health.code.installedVersion?.slice(0, 12) ?? 'unknown',
    }
  }
  // An older Host does not report its code; compare file times with its start.
  const startedAtMs = Date.parse(descriptor.startedAt ?? '')
  if (!Number.isFinite(startedAtMs)) return { stale: false }
  const newest = await deps.newestHostCodeMtimeMs()
  return {
    stale: newest > startedAtMs,
    running: `started ${descriptor.startedAt}`,
    installed: `files from ${new Date(newest).toISOString()}`,
  }
}

function short(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value.slice(0, 12) : value
}

/**
 * One reconciliation pass, run on every updater poll. Returns a status:
 * no_host | unreachable | current | waiting | aborted | retire_refused |
 * retire_timeout | restarted.
 *
 * `state` persists between polls so a long wait is logged once, not every
 * fifteen seconds.
 */
export async function refreshStaleHost(deps, state = {}) {
  const descriptor = await deps.readHostDescriptor()
  if (!descriptor) {
    state.waitingReason = null
    return { status: 'no_host' }
  }
  const health = await deps.fetchHostHealth(descriptor)
  if (!health) return { status: 'unreachable' }
  const code = await staleness(deps, descriptor, health)
  if (!code.stale) {
    state.waitingReason = null
    return { status: 'current' }
  }

  const busy = await busyReason(deps, health)
  if (busy) {
    if (state.waitingReason !== busy || state.waitingPid !== descriptor.pid) {
      deps.log(`The Ensync Host (pid ${descriptor.pid}) runs older code (${short(code.running)}; installed ${short(code.installed)}); it restarts once idle — waiting: ${busy}.`)
    }
    state.waitingReason = busy
    state.waitingPid = descriptor.pid
    return { status: 'waiting', reason: busy }
  }

  // Idle once is not enough: a window may be about to start a turn. Look again
  // after a short pause, against the same Host, right before stopping it.
  await deps.sleep(deps.settleMs ?? DEFAULT_SETTLE_MS)
  const again = await deps.readHostDescriptor()
  if (!again || again.instanceId !== descriptor.instanceId || again.pid !== descriptor.pid) {
    return { status: 'aborted', reason: 'the Host changed while waiting' }
  }
  const lateHealth = await deps.fetchHostHealth(descriptor)
  if (!lateHealth) return { status: 'unreachable' }
  const lateBusy = await busyReason(deps, lateHealth)
  if (lateBusy) {
    deps.log(`Work started while the stale Ensync Host was about to restart (${lateBusy}); waiting again.`)
    state.waitingReason = lateBusy
    state.waitingPid = descriptor.pid
    return { status: 'aborted', reason: lateBusy }
  }

  const appOpen = await deps.isAppShellRunning()
  if (lateHealth.capabilities?.retireIfIdle === true) {
    const answer = await deps.requestHostRetire(descriptor)
    if (answer.retired === false) {
      if (answer.reason === 'busy') {
        deps.log(`The Ensync Host refused to retire: ${(answer.busy ?? []).join(', ') || 'busy'}; waiting again.`)
        return { status: 'aborted', reason: 'busy' }
      }
      return { status: 'retire_refused', reason: answer.reason ?? 'unknown' }
    }
  } else if (!deps.sendSigterm(descriptor.pid)) {
    return { status: 'retire_refused', reason: 'signal_failed' }
  }

  const exited = await deps.waitForProcessExit(descriptor.pid, {
    timeoutMs: deps.retireTimeoutMs ?? DEFAULT_RETIRE_TIMEOUT_MS,
  })
  if (!exited) {
    deps.log(`The stale Ensync Host (pid ${descriptor.pid}) did not exit within the timeout; it keeps running.`)
    return { status: 'retire_timeout' }
  }
  state.waitingReason = null
  deps.log(`Restarted the Ensync Host (pid ${descriptor.pid}) to load newer code (${short(code.installed)}).`)

  if (!appOpen && !await deps.isAppShellRunning()) {
    deps.log('Ensync is closed; the next launch starts a Host on the new code.')
    return { status: 'restarted', respawned: false, appOpen: false }
  }

  const respawned = await waitForRespawn(deps, descriptor)
  if (respawned) {
    deps.log(`A new Ensync Host is up (pid ${respawned.descriptor.pid})${respawned.stale ? ', but it still reports older code' : ' on the installed code'}.`)
    return { status: 'restarted', respawned: true, pid: respawned.descriptor.pid, stale: respawned.stale }
  }
  // The window normally respawns the Host on its next heartbeat. If it did
  // not, opening Ensync again makes the shell reconnect and start one.
  deps.log('No new Ensync Host appeared; reopening Ensync to start one.')
  const launched = await deps.launchApp()
  const afterLaunch = launched ? await waitForRespawn(deps, descriptor) : null
  deps.log(afterLaunch
    ? `A new Ensync Host is up (pid ${afterLaunch.descriptor.pid}).`
    : 'A new Ensync Host did not start; it starts with the next request from Ensync.')
  return {
    status: 'restarted',
    respawned: Boolean(afterLaunch),
    launched,
    pid: afterLaunch?.descriptor.pid ?? null,
  }
}

async function waitForRespawn(deps, previous) {
  const deadline = deps.now() + (deps.respawnTimeoutMs ?? DEFAULT_RESPAWN_TIMEOUT_MS)
  while (deps.now() <= deadline) {
    const descriptor = await deps.readHostDescriptor()
    if (descriptor && descriptor.instanceId !== previous.instanceId && descriptor.pid !== previous.pid) {
      const health = await deps.fetchHostHealth(descriptor)
      if (health) return { descriptor, stale: health.code?.stale === true }
    }
    await deps.sleep(deps.respawnPollMs ?? DEFAULT_RESPAWN_POLL_MS)
  }
  return null
}

export const hostRefreshDefaults = Object.freeze({
  fetchHostHealth: (descriptor) => fetchHostHealth(descriptor),
  requestHostRetire: (descriptor) => requestHostRetire(descriptor),
  sendSigterm,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
})
