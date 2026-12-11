/**
 * Local continuous-update service for the installed Ensync app.
 *
 * Polls GitHub's main branch (the `origin` remote; a checkout without one
 * follows its local main). Every Mac pushes landed work there, so it is the one
 * source each installed app follows. When main advances, the service exports
 * that exact commit, never the shared checkout: other sessions keep uncommitted
 * edits there, and the installed app must run only landed work. It rebuilds the
 * UI from the export and copies changed host and UI files into the installed
 * /Applications/Ensync.app bundle with the same guarded incremental-update
 * logic as the manual update-app.mjs script.
 *
 * An install waits, moving no file, while the detached Host is busy with a
 * queued or integrating landing, a running chat job, or a connected phone
 * broker. A busy Host keeps the code it loaded, and a reopened app reconnects
 * to any Host still running, so installing then would pair a newer UI with an
 * older Host. When files change and Ensync is open, the service closes the app
 * window, waits for the idle Host to retire, and reopens Ensync so a fresh Host
 * loads the new code.
 *
 * The Electron main process (app.asar: main.mjs, preload.cjs, …) is installed
 * too: it is packed and verified from the export before any file moves, the
 * previous archive is backed up, and if the relaunched app does not stay up
 * the backup is restored and Ensync reopened on it.
 *
 * The install step runs the exported commit's own updater code (a child
 * `--install-export` process) whenever that commit supports it, so a fix to
 * the updater itself takes effect on every Mac with the commit that carries
 * it, not only after someone pulls this checkout. The polling process also
 * exits (launchd's KeepAlive restarts it) when its own code changes on disk.
 *
 * This is a dev-loop convenience, not a public release path. It overlays
 * interpreted source (host .mjs files, built UI assets, and the app.asar
 * JavaScript) into an already-installed app without re-signing it. Semantic
 * versioning, signing, notarization, and the release feed stay on the
 * signed-tag path and are never touched.
 *
 * Usage:
 *   node scripts/continuous-update.mjs                  # poll every 15s
 *   node scripts/continuous-update.mjs --interval 5000  # poll every 5s
 *   node scripts/continuous-update.mjs --once            # one check then exit
 *   node scripts/continuous-update.mjs --host-only       # skip UI rebuild
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { rollbackAppAsar, verifyAppLaunch } from './app-asar-update.mjs'
import {
  APP_ASAR,
  APP_BUNDLE,
  HOST_DEST,
  DESKTOP_ROOT,
  brokerKeepsHostBusy,
  buildUi,
  exportCommit,
  hasActiveLanding,
  hasRunningChatJobs,
  isAppShellRunning,
  killApp,
  launchApp,
  pathExists,
  performIncrementalUpdate,
  readHostDescriptor,
  readUpstreamMainCommit,
  stopBundledSyncService,
  waitForProcessExit,
} from './app-bundle-update.mjs'
import {
  hostRefreshDefaults,
  newestHostCodeMtimeMs,
  refreshStaleHost,
} from './host-code-refresh.mjs'

const DEFAULT_INTERVAL_MS = 15_000
const STATE_FILE = join(homedir(), '.ensync', 'continuous-update-state.json')
const EXPORT_DIRECTORY = join(homedir(), '.ensync', 'continuous-update-checkout')
const MIN_INTERVAL_MS = 3_000
// An idle Host retires on its next lifecycle tick (at most five seconds) once
// the app's lease is gone; the bound only covers a Host that stayed busy.
const HOST_RETIRE_TIMEOUT_MS = 30_000
// Polls stay cheap: GitHub is asked at most once a minute, and the polls in
// between compare against the last fetched ref.
const FETCH_INTERVAL_MS = 60_000

export const INSTALL_EXPORT_FLAG = '--install-export'
export const INSTALL_RESULT_PREFIX = 'ENSYNC_CONTINUOUS_UPDATE_RESULT '
const SCRIPT_PATH = fileURLToPath(import.meta.url)
// The files whose change means this long-running poller is out of date.
const UPDATER_CODE_FILES = [
  SCRIPT_PATH,
  join(DESKTOP_ROOT, 'scripts', 'app-bundle-update.mjs'),
  join(DESKTOP_ROOT, 'scripts', 'app-asar-update.mjs'),
  join(DESKTOP_ROOT, 'scripts', 'host-code-refresh.mjs'),
  join(DESKTOP_ROOT, '..', 'scripts', 'install-app.mjs'),
]

function argumentAfter(argv, flag) {
  const index = argv.indexOf(flag)
  return index >= 0 ? argv[index + 1] ?? null : null
}

function parseArgs(argv = process.argv) {
  const interval = argumentAfter(argv, '--interval')
  const intervalMs = interval !== null
    ? Math.max(MIN_INTERVAL_MS, Number(interval) || DEFAULT_INTERVAL_MS)
    : DEFAULT_INTERVAL_MS
  return {
    intervalMs,
    once: argv.includes('--once'),
    hostOnly: argv.includes('--host-only'),
    installExport: argumentAfter(argv, INSTALL_EXPORT_FLAG),
    commit: argumentAfter(argv, '--commit'),
  }
}

async function loadLastSeenCommit() {
  try {
    const data = JSON.parse(await readFile(STATE_FILE, 'utf8'))
    return typeof data.lastSeenCommit === 'string' ? data.lastSeenCommit : null
  } catch {
    return null
  }
}

async function saveLastSeenCommit(commit) {
  await mkdir(dirname(STATE_FILE), { recursive: true, mode: 0o700 })
  const staging = `${STATE_FILE}.staging`
  await writeFile(staging, JSON.stringify({ lastSeenCommit: commit, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 })
  await rename(staging, STATE_FILE)
}

function log(message) {
  console.log(`[continuous-update] ${new Date().toISOString()} ${message}`)
}

// A busy Host is re-checked every interval; say why only when the reason changes.
let lastDeferral = null
function logDeferral(commit, reason) {
  const key = `${commit} ${reason}`
  if (key === lastDeferral) return
  lastDeferral = key
  log(`main advanced to ${commit.slice(0, 12)}, but ${reason}; waiting.`)
}

let lastFetchAt = 0
let lastFetchError = null
/** GitHub's main, fetched at most once per FETCH_INTERVAL_MS. */
async function readFollowedCommit() {
  const fetch = Date.now() - lastFetchAt >= FETCH_INTERVAL_MS
  if (fetch) lastFetchAt = Date.now()
  const { commit, fetchError } = await readUpstreamMainCommit({ fetch })
  if (fetch && fetchError !== lastFetchError) {
    log(fetchError
      ? `Could not fetch origin/main (${fetchError}); following the last fetched commit.`
      : 'Fetching origin/main works again.')
    lastFetchError = fetchError
  }
  return commit
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export const defaultUpdateDependencies = Object.freeze({
  appBundle: APP_BUNDLE,
  exportDirectory: EXPORT_DIRECTORY,
  hostRetireTimeoutMs: HOST_RETIRE_TIMEOUT_MS,
  log,
  logDeferral,
  pathExists,
  readMainCommit: () => readFollowedCommit(),
  loadLastSeenCommit,
  saveLastSeenCommit,
  hasActiveLanding: () => hasActiveLanding(),
  hasRunningChatJobs: () => hasRunningChatJobs(),
  brokerKeepsHostBusy: () => brokerKeepsHostBusy(),
  exportCommit: ({ commit, destination }) => exportCommit({ commit, destination }),
  buildUi: ({ repoRoot }) => buildUi({ repoRoot }),
  removeExport: (directory) => rm(directory, { recursive: true, force: true }),
  performIncrementalUpdate: (options) => performIncrementalUpdate({
    ...options,
    asarModuleRoot: process.env.ENSYNC_ASAR_MODULE_ROOT || DESKTOP_ROOT,
  }),
  exportSupportsDelegatedInstall: (source) => exportSupportsDelegatedInstall(source),
  runExportedInstaller: (request) => runExportedInstaller(request),
  verifyAppLaunch: () => verifyAppLaunch({ isAppShellRunning: () => isAppShellRunning() }),
  rollbackAppAsar: (backup) => rollbackAppAsar({
    backup,
    appAsar: APP_ASAR,
    infoPlist: join(APP_BUNDLE, 'Contents', 'Info.plist'),
  }),
  isAppShellRunning: () => isAppShellRunning(),
  readHostDescriptor: () => readHostDescriptor(),
  waitForProcessExit,
  killApp: () => killApp(),
  stopBundledSyncService: () => stopBundledSyncService(),
  launchApp: () => launchApp(),
  ...hostRefreshDefaults,
  newestHostCodeMtimeMs: () => newestHostCodeMtimeMs({ hostDest: HOST_DEST }),
})

/**
 * Replaces a Host that runs older code than is installed once it is idle, even
 * with Ensync open. Runs on every poll; `state` carries the wait across polls.
 */
export async function refreshStaleHostCheck(state = {}, overrides = {}) {
  const deps = { ...defaultUpdateDependencies, ...overrides }
  if (!await deps.pathExists(deps.appBundle)) return { status: 'skipped' }
  return refreshStaleHost(deps, state)
}

async function hostBusyReason(deps) {
  if (await deps.hasActiveLanding()) return 'an automatic landing is active'
  if (await deps.hasRunningChatJobs()) return 'an Ensync chat job is running'
  if (await deps.brokerKeepsHostBusy()) return 'the phone broker is connected'
  return null
}

/** One poll: install main's newest commit when the Host can take it. */
export async function runContinuousUpdateCheck({ hostOnly = false, ...overrides } = {}) {
  const deps = { ...defaultUpdateDependencies, ...overrides }
  if (!await deps.pathExists(deps.appBundle)) {
    deps.log(`${deps.appBundle} not found; skipping.`)
    return { outcome: 'skipped' }
  }
  const commit = await deps.readMainCommit()
  if (!commit) {
    deps.log('Could not read main; skipping.')
    return { outcome: 'skipped' }
  }
  if (await deps.loadLastSeenCommit() === commit) return { outcome: 'current' }

  const busy = await hostBusyReason(deps)
  if (busy) {
    deps.logDeferral(commit, busy)
    return { outcome: 'deferred', reason: busy }
  }

  deps.log(`main advanced to ${commit.slice(0, 12)}; installing that commit…`)
  let result
  try {
    const source = await deps.exportCommit({ commit, destination: deps.exportDirectory })
    if (!hostOnly) await deps.buildUi({ repoRoot: source })
    // The build takes seconds. Work that started meanwhile must not have the
    // app closed around it, so the Host is checked again before a file moves.
    const lateBusy = await hostBusyReason(deps)
    if (lateBusy) {
      deps.logDeferral(commit, lateBusy)
      return { outcome: 'deferred', reason: lateBusy }
    }
    // Install with the exported commit's own updater when it has one, so an
    // updater fix applies with the commit that carries it.
    result = deps.exportSupportsDelegatedInstall && await deps.exportSupportsDelegatedInstall(source)
      ? await deps.runExportedInstaller({ source, commit, hostOnly })
      : await installExportedCommit({ commit, source, hostOnly, ...deps })
  } catch (error) {
    deps.log(`Update failed: ${errorMessage(error)}`)
    // Still record the commit so we don't retry the same failed update
    // every interval. The next main advance will try again.
    await deps.saveLastSeenCommit(commit)
    return { outcome: 'failed' }
  } finally {
    await deps.removeExport(deps.exportDirectory).catch(() => {})
  }

  if (result.outcome === 'deferred') {
    deps.logDeferral(commit, result.reason ?? 'the Host became busy')
    return result
  }
  await deps.saveLastSeenCommit(commit)
  return result
}

/**
 * Installs one already exported (and built) commit: copies host/UI files,
 * swaps app.asar, and reopens Ensync once the old Host has retired. Never
 * records the commit; the poller does that from the returned outcome.
 */
export async function installExportedCommit({ commit, source, hostOnly = false, ...overrides }) {
  const deps = { ...defaultUpdateDependencies, ...overrides }
  const busy = await hostBusyReason(deps)
  if (busy) return { outcome: 'deferred', reason: busy }

  const update = await deps.performIncrementalUpdate({
    rebuildUi: !hostOnly,
    buildUi: false,
    killAndRelaunch: false,
    hostSrc: join(source, 'host'),
    distSrc: join(source, 'dist'),
    repoRoot: source,
    // Lets the Host report which commit is installed beside the code it runs.
    sourceCommit: commit,
  })

  if (update.deferred) return { outcome: 'deferred', reason: 'an automatic landing is active' }
  if (update.total === 0) {
    deps.log(`The installed app already matches ${commit.slice(0, 12)}.`)
    return { outcome: 'unchanged' }
  }
  for (const file of update.changed) deps.log(`  updated ${file}`)
  deps.log(`${update.total} file(s) updated.`)
  const hostCodeChanged = update.changed.some((file) => file.startsWith('host/') || file === 'desktop-host-bootstrap.mjs')

  if (!await deps.isAppShellRunning()) {
    // No window holds a lease, so an idle Host retires by itself and the next
    // launch loads the new code.
    deps.log('Ensync is not open; the next launch uses the new files.')
    return { outcome: 'installed', relaunched: false }
  }

  // The app reconnects to any Host still running, so the old Host must be gone
  // before Ensync reopens or the new UI would talk to the old Host code.
  const host = hostCodeChanged ? await deps.readHostDescriptor() : null
  await deps.killApp()
  if (update.changed.includes('sync-service/server.mjs')) await deps.stopBundledSyncService?.()
  let hostRetired = null
  if (host) {
    hostRetired = await deps.waitForProcessExit(host.pid, { timeoutMs: deps.hostRetireTimeoutMs })
    deps.log(hostRetired
      ? 'The previous Ensync Host retired.'
      : 'The Ensync Host stayed up; it is restarted on the new code as soon as it has no work.')
  }
  const relaunched = await deps.launchApp()
  deps.log(relaunched ? `Relaunched ${deps.appBundle}.` : `Could not relaunch ${deps.appBundle}.`)
  if (!update.asarBackup) return { outcome: 'installed', relaunched, hostRetired }

  // A new main process that fails to start must not leave Ensync unopenable.
  const healthy = relaunched && await deps.verifyAppLaunch()
  if (healthy) return { outcome: 'installed', relaunched, hostRetired, asarVerified: true }
  deps.log(`Ensync did not stay open on the new app.asar; restoring ${update.asarBackup.directory}.`)
  await deps.killApp()
  await deps.rollbackAppAsar(update.asarBackup)
  const reopened = await deps.launchApp()
  deps.log(reopened ? 'Restored the previous app.asar and reopened Ensync.' : 'Restored the previous app.asar; could not reopen Ensync.')
  return { outcome: 'installed', relaunched: reopened, hostRetired, asarVerified: false, asarRolledBack: true }
}

/** True when the exported commit's updater can install an export itself. */
export async function exportSupportsDelegatedInstall(source) {
  try {
    const code = await readFile(join(source, 'desktop', 'scripts', 'continuous-update.mjs'), 'utf8')
    return code.includes(INSTALL_EXPORT_FLAG) && code.includes(INSTALL_RESULT_PREFIX.trim())
  } catch {
    return false
  }
}

/**
 * Runs `<export>/desktop/scripts/continuous-update.mjs --install-export` and
 * returns the outcome it reports. Its log lines are forwarded as they arrive.
 */
export function runExportedInstaller({
  source,
  commit,
  hostOnly = false,
  nodePath = process.execPath,
  spawnImpl = spawn,
  forward = (line) => console.log(line),
}) {
  const args = [
    join(source, 'desktop', 'scripts', 'continuous-update.mjs'),
    INSTALL_EXPORT_FLAG, source,
    '--commit', commit,
    ...(hostOnly ? ['--host-only'] : []),
  ]
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnImpl(nodePath, args, {
      cwd: source,
      env: { ...process.env, ENSYNC_ASAR_MODULE_ROOT: process.env.ENSYNC_ASAR_MODULE_ROOT || DESKTOP_ROOT },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let result = null
    let buffered = ''
    const consume = (chunk) => {
      buffered += chunk
      const lines = buffered.split('\n')
      buffered = lines.pop()
      for (const line of lines) {
        if (line.startsWith(INSTALL_RESULT_PREFIX)) {
          try { result = JSON.parse(line.slice(INSTALL_RESULT_PREFIX.length)) } catch { /* reported below */ }
        } else if (line) {
          forward(line)
        }
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', consume)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { for (const line of chunk.split('\n')) if (line) forward(line) })
    child.once('error', rejectPromise)
    child.once('close', (code) => {
      if (buffered) consume('\n')
      if (code === 0 && result && typeof result.outcome === 'string') resolvePromise(result)
      else rejectPromise(new Error(`The exported updater exited with code ${code}${result ? '' : ' without a result'}.`))
    })
  })
}

/** Content fingerprint of the poller's own code, to notice a pulled update. */
export async function updaterCodeFingerprint(files = UPDATER_CODE_FILES) {
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file)
    try { hash.update(await readFile(file)) } catch { hash.update('<missing>') }
  }
  return hash.digest('hex')
}

async function installExportMain({ installExport, commit, hostOnly }) {
  if (!installExport || typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`${INSTALL_EXPORT_FLAG} needs an export directory and --commit <full sha>.`)
  }
  const result = await installExportedCommit({ commit, source: resolve(installExport), hostOnly })
  process.stdout.write(`${INSTALL_RESULT_PREFIX}${JSON.stringify(result)}\n`)
}

async function main() {
  const args = parseArgs()
  if (args.installExport) {
    await installExportMain(args)
    return
  }
  const { intervalMs, once, hostOnly } = args

  log(`Watching origin/main${hostOnly ? ' (host-only)' : ''} every ${intervalMs}ms.`)

  // On first start, record the current commit without rebuilding, so the
  // service doesn't immediately kill and relaunch the app the user just
  // opened. Subsequent advances trigger the rebuild.
  const currentCommit = await readFollowedCommit()
  if (currentCommit && !await loadLastSeenCommit()) {
    log(`First start; recording current main ${currentCommit.slice(0, 12)} without rebuilding.`)
    await saveLastSeenCommit(currentCommit)
  }

  if (once) {
    await runContinuousUpdateCheck({ hostOnly })
    await refreshStaleHostCheck({})
    return
  }

  const startedWith = await updaterCodeFingerprint()
  const hostRefreshState = {}
  let checking = false
  const interval = setInterval(async () => {
    if (checking) return
    checking = true
    try {
      if (await updaterCodeFingerprint() !== startedWith) {
        // launchd (KeepAlive) starts the poller again on its new code.
        clearInterval(interval)
        log('The updater code changed on disk; restarting to load it.')
        process.exit(0)
      }
      await runContinuousUpdateCheck({ hostOnly })
      await refreshStaleHostCheck(hostRefreshState)
    } catch (error) {
      log(`Check failed: ${errorMessage(error)}`)
    } finally {
      checking = false
    }
  }, intervalMs)

  // Keep the process alive but allow SIGINT/SIGTERM to exit cleanly.
  process.on('SIGINT', () => {
    clearInterval(interval)
    log('Stopped.')
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    clearInterval(interval)
    log('Stopped.')
    process.exit(0)
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[continuous-update] ${errorMessage(error)}`)
    process.exit(1)
  })
}
