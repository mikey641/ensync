import { createHash, randomUUID } from 'node:crypto'
import {
  access,
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Keep this bootstrap dependency-free: packaged builds copy it beside the bundled
// host rather than into the Electron asar.
const HOST_READY_PREFIX = 'ENSYNC_HOST_READY:'

// A Host started by launchd (packaged macOS) receives its environment,
// including the auth token, through a user-only file instead of argv or the
// LaunchAgent plist. Read it once and delete it before anything else runs.
const launchFile = process.env.ENSYNC_HOST_LAUNCH_FILE
if (launchFile) {
  if (!isAbsolute(launchFile)) throw new Error('ENSYNC_HOST_LAUNCH_FILE must be absolute.')
  let launch
  try {
    launch = JSON.parse(await readFile(launchFile, 'utf8'))
  } finally {
    await rm(launchFile, { force: true })
  }
  if (launch?.version !== 1 || !launch.env || typeof launch.env !== 'object') {
    throw new Error('ENSYNC_HOST_LAUNCH_FILE is invalid.')
  }
  for (const [key, value] of Object.entries(launch.env)) {
    if (typeof value === 'string') process.env[key] = value
  }
  delete process.env.ENSYNC_HOST_LAUNCH_FILE
}

const token = process.env.ENSYNC_HOST_AUTH_TOKEN
const stateFile = process.env.ENSYNC_HOST_STATE_FILE
const journalFile = process.env.ENSYNC_HOST_JOB_JOURNAL_FILE
const projectIsolationRoot = process.env.ENSYNC_HOST_PROJECT_ISOLATION_ROOT
const syncConfigFile = process.env.ENSYNC_HOST_SYNC_CONFIG_FILE
// Ensync offers Claude Code and Codex: the Host offers, probes and runs only
// those two unless the operator explicitly lists other providers.
process.env.ENSYNC_PROVIDERS ||= 'claude,codex'
const phoneSyncStateFile = process.env.ENSYNC_HOST_PHONE_SYNC_STATE_FILE
  || (stateFile && isAbsolute(stateFile) ? join(dirname(stateFile), 'ensync-phone-sync-v1.json') : null)
const idleShutdownMs = Number(process.env.ENSYNC_HOST_IDLE_SHUTDOWN_MS || 60_000)
const detachedMode = Boolean(token && stateFile && journalFile)

const hostEntry = process.env.ENSYNC_HOST_ENTRY
if (!hostEntry || !isAbsolute(hostEntry)) {
  throw new Error('ENSYNC_HOST_ENTRY must point to the bundled host/server.mjs file.')
}
if ([token, stateFile, journalFile].some(Boolean) && !detachedMode) {
  throw new Error('Detached Ensync Host authentication, state, and journal settings must be provided together.')
}
if (detachedMode && token.length < 32) throw new Error('ENSYNC_HOST_AUTH_TOKEN is invalid.')
if (detachedMode && !isAbsolute(stateFile)) throw new Error('ENSYNC_HOST_STATE_FILE must be absolute.')
if (detachedMode && !isAbsolute(journalFile)) throw new Error('ENSYNC_HOST_JOB_JOURNAL_FILE must be absolute.')
if (projectIsolationRoot && !isAbsolute(projectIsolationRoot)) {
  throw new Error('ENSYNC_HOST_PROJECT_ISOLATION_ROOT must be absolute.')
}
await access(hostEntry)

const [{ startEnsyncHost }, {
  combineRuntimeStamps,
  createHostCodeStatus,
  DaemonLeaseService,
  hostSourceStamp,
  hostWorkBusyReasons,
  readHostCodeCommit,
  shouldKeepDaemonAlive,
  shouldRetireForStaleSource,
}] = await Promise.all([
  import(pathToFileURL(hostEntry).href),
  // Source and packaged builds both keep the daemon module beside server.mjs.
  import(new URL('./daemon-lifecycle.mjs', pathToFileURL(hostEntry)).href),
])
if (typeof startEnsyncHost !== 'function') {
  throw new Error('The bundled Ensync Host does not export startEnsyncHost().')
}

// Node caches these modules for the life of the process, so stamp the directory
// they were just imported from: a later build shipped over it will not match.
const hostDirectory = dirname(hostEntry)

/**
 * The desktop shell writes a one-field configuration file beside the device
 * preferences whenever the account-sync URL changes. Hashing that file here
 * makes the detached Host retire (only when idle) after the operator points
 * Ensync at a different shared service, so the change applies on relaunch
 * instead of being swallowed by descriptor reuse.
 */
async function syncConfigStamp() {
  if (!syncConfigFile) return 'unset'
  try {
    const contents = await readFile(syncConfigFile)
    return createHash('sha256').update(contents).digest('hex')
  } catch {
    return null
  }
}

const loadedSourceStamp = detachedMode ? await hostSourceStamp(hostDirectory) : null
const loadedRuntimeStamp = combineRuntimeStamps(loadedSourceStamp, await syncConfigStamp())

// The code version this process runs, reported on /api/health so the window
// and the continuous updater can tell when newer host code is installed.
const hostCodeStatus = createHostCodeStatus({
  hostDirectory,
  loadedStamp: loadedSourceStamp ?? await hostSourceStamp(hostDirectory),
  loadedCommit: await readHostCodeCommit(hostDirectory),
})

const daemonLeaseService = detachedMode ? new DaemonLeaseService() : null
const instanceId = randomUUID()
const server = startEnsyncHost({
  host: '127.0.0.1',
  port: 0,
  // The desktop shell starts the Host from the user's home directory, which is
  // never a project. Without an explicitly configured default the Host resolves
  // the focused project from the shell's recent projects instead.
  defaultProjectPath: process.env.ENSYNC_DEFAULT_PROJECT_PATH || null,
  authToken: detachedMode ? token : null,
  instanceId: detachedMode ? instanceId : null,
  chatJobJournalPath: detachedMode ? journalFile : null,
  projectIsolationRoot: projectIsolationRoot || undefined,
  daemonLeaseService,
  // The detached Host keeps phone-sync state beside its rendezvous file and
  // the account credential in the OS keychain / DPAPI, so a linked phone keeps
  // working after Ensync restarts.
  phoneSyncStatePath: phoneSyncStateFile || undefined,
  hostLifecycle: {
    codeStatus: () => hostCodeStatus(),
    workBusy: () => workBusyReasons(),
    retireIfIdle: detachedMode ? (request) => retireIfIdleAndStale(request) : null,
  },
})

async function writeDescriptor(port) {
  const staging = `${stateFile}.${process.pid}.staging`
  const backup = `${stateFile}.backup`
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
  await writeFile(staging, JSON.stringify({
    version: 1,
    apiVersion: 1,
    instanceId,
    pid: process.pid,
    port,
    token,
    syncServiceUrl: process.env.ENSYNC_SYNC_SERVICE_URL || null,
    startedAt: new Date().toISOString(),
  }), { encoding: 'utf8', mode: 0o600 })
  try { await chmod(staging, 0o600) } catch { /* Windows ACLs remain user-scoped. */ }
  try {
    const current = await readFile(stateFile, 'utf8')
    await writeFile(backup, current, { encoding: 'utf8', mode: 0o600 })
    try { await chmod(backup, 0o600) } catch { /* Windows ACLs remain user-scoped. */ }
  } catch {
    // First startup has no descriptor to preserve.
  }
  try {
    // POSIX rename replaces atomically, so readers never observe a missing
    // rendezvous file. Windows falls back while the backup remains usable.
    await rename(staging, stateFile)
  } catch (error) {
    if (!['EEXIST', 'EPERM'].includes(error?.code)) throw error
    await rm(stateFile, { force: true })
    await rename(staging, stateFile)
  }
}

async function removeOwnDescriptor() {
  try {
    const descriptor = JSON.parse(await readFile(stateFile, 'utf8'))
    if (descriptor?.instanceId === instanceId) await rm(stateFile, { force: true })
  } catch {
    // Missing/corrupt rendezvous state cannot authorize deleting another file.
  }
}

server.once('listening', async () => {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Ensync Host did not bind a TCP port.')
  if (detachedMode) await writeDescriptor(address.port)
  // Attached test mode can still observe readiness; detached production uses
  // the user-only rendezvous file and has no inherited stdio.
  if (process.stdout.writable) {
    process.stdout.write(`${HOST_READY_PREFIX}${JSON.stringify({ port: address.port })}\n`)
  }
})

let stopping = false
async function stop(exitCode = 0) {
  if (stopping) return
  stopping = true
  if (cleanupTimer) clearInterval(cleanupTimer)
  const forceExit = setTimeout(() => process.exit(1), 6_000)
  forceExit.unref?.()
  await server.ensyncServices.chatJobs.shutdown()
  await server.ensyncServices.deliveryCoordinator?.shutdown?.()
  await server.ensyncServices.landingCoordinator?.shutdown?.()
  await new Promise((resolve) => server.close(resolve))
  if (detachedMode) await removeOwnDescriptor()
  clearTimeout(forceExit)
  process.exit(exitCode)
}

function daemonBusy() {
  const brokerConnected = server.ensyncServices.syncBrokerHost?.status?.().running === true
  const landingActive = server.ensyncServices.landingCoordinator?.hasActiveWork?.() === true
  const deliveryActive = server.ensyncServices.deliveryCoordinator?.hasActiveWork?.() === true
  const scheduledActive = server.ensyncServices.scheduledTask?.hasActiveWork?.() === true
  return brokerConnected || landingActive || deliveryActive || scheduledActive || shouldKeepDaemonAlive(
    daemonLeaseService.activeCount(),
    server.ensyncServices.chatJobs.hasRunningJobs(),
  )
}

function workBusyReasons() {
  const services = server.ensyncServices
  return hostWorkBusyReasons({
    chatJobsRunning: services.chatJobs.hasRunningJobs(),
    landingActive: services.landingCoordinator?.hasActiveWork?.() === true,
    deliveryActive: services.deliveryCoordinator?.hasActiveWork?.() === true,
    scheduledActive: services.scheduledTask?.hasActiveWork?.() === true,
    brokerActiveJobs: services.syncBrokerHost?.status?.().activeJobs ?? 0,
  })
}

/**
 * The continuous updater asks a Host running older code to step aside once no
 * chat job, landing, delivery, scheduled task or brokered phone job is active,
 * even while a window holds a lease: the window reconnects to a respawned Host.
 * The busy check runs synchronously right before stop() marks the job service
 * as shutting down, so no job can be admitted in between.
 */
async function retireIfIdleAndStale({ instanceId: expected } = {}) {
  if (expected !== instanceId) return { retired: false, reason: 'instance_mismatch' }
  if (stopping) return { retired: true, reason: 'already_stopping' }
  const code = await hostCodeStatus({ fresh: true })
  if (!code.stale) return { retired: false, reason: 'current', code }
  const busy = workBusyReasons()
  if (busy.length > 0) return { retired: false, reason: 'busy', busy, code }
  if (stopping) return { retired: true, reason: 'already_stopping' }
  if (process.stderr.writable) {
    process.stderr.write('[ensync-host] retiring on request: newer host code is installed and no work is active\n')
  }
  // Let the HTTP response go out before the server closes.
  void stop(0)
  return { retired: true, reason: 'stale_code', code }
}

// Retiring is checked while idle instead of waiting out the idle timeout, so a
// freshly shipped build takes over on the app's next request. Re-reading the
// busy state after the stamp resolves keeps work that started meanwhile safe.
let retireCheckRunning = false
async function retireIfSourceChanged() {
  if (retireCheckRunning || stopping || !loadedRuntimeStamp) return
  retireCheckRunning = true
  try {
    const currentStamp = combineRuntimeStamps(await hostSourceStamp(hostDirectory), await syncConfigStamp())
    if (!shouldRetireForStaleSource(loadedRuntimeStamp, currentStamp, daemonBusy())) return
    if (process.stderr.writable) {
      process.stderr.write('[ensync-host] retiring: bundled host code or account-sync configuration changed\n')
    }
    await stop(0)
  } finally {
    retireCheckRunning = false
  }
}

let idleSince = null
const cleanupTimer = detachedMode ? setInterval(() => {
  server.ensyncServices.chatJobs.sweep()
  if (daemonBusy()) {
    idleSince = null
    return
  }
  void retireIfSourceChanged()
  idleSince ??= Date.now()
  if (Date.now() - idleSince >= idleShutdownMs) void stop(0)
}, Math.min(5_000, Math.max(100, Math.floor(idleShutdownMs / 4)))) : null
cleanupTimer?.unref?.()

process.on('SIGINT', () => void stop(0))
process.on('SIGTERM', () => void stop(0))
if (!detachedMode) process.on('disconnect', () => void stop(0))
