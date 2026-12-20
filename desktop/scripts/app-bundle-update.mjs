/**
 * Shared incremental-update logic for the installed /Applications/Ensync.app.
 *
 * Copies changed host backend files and rebuilt UI assets directly into the
 * existing app bundle. Extracted from update-app.mjs so both the manual
 * one-shot updater and the continuous-update service can call it without
 * duplicating the file-copy, hash-compare, kill, or launch logic.
 *
 * The update never touches native binaries, code-signing, or notarization:
 * it overlays only interpreted source (host .mjs files and built UI assets)
 * into the Resources directory of an already-installed signed app. The
 * public release path (signed tags → release feed) stays completely separate.
 */
import { execFile as execFileCallback, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, rm, mkdir, copyFile, access, symlink, utimes } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { writeHostCodeVersion } from './host-code-refresh.mjs'
import {
  ASAR_BACKUP_DIRECTORY,
  installAppAsar,
  loadAsarModule,
  prepareAppAsar,
} from './app-asar-update.mjs'

const execFile = promisify(execFileCallback)

export const APP_BUNDLE = '/Applications/Ensync.app'
export const RESOURCES = join(APP_BUNDLE, 'Contents', 'Resources')
export const HOST_DEST = join(RESOURCES, 'host')
export const UI_DEST = join(RESOURCES, 'ui')
export const APP_ASAR = join(RESOURCES, 'app.asar')
export const LANDING_JOURNAL = join(homedir(), 'Library', 'Application Support', 'Ensync', 'landing-journal.json')
export const HOST_JOB_JOURNAL = join(homedir(), 'Library', 'Application Support', 'Ensync', 'ensync-host-jobs-v1.json')
export const HOST_DAEMON_DESCRIPTOR = join(homedir(), 'Library', 'Application Support', 'Ensync', 'ensync-host-daemon-v1.json')

const scriptDir = dirname(fileURLToPath(import.meta.url))
export const DESKTOP_ROOT = resolve(scriptDir, '..')
export const REPO_ROOT = resolve(DESKTOP_ROOT, '..')
export const HOST_SRC = join(REPO_ROOT, 'host')
export const DIST_SRC = join(REPO_ROOT, 'dist')

const TERMINAL_CHAT_JOB_STATES = new Set(['completed', 'failed', 'cancelled'])

export async function pathExists(path) {
  try { await access(path); return true } catch { return false }
}

function journalPayload(document) {
  return typeof document?.payload === 'string'
    ? JSON.parse(document.payload)
    : document?.payload
}

/**
 * A continuous update may restart the installed shell only when no landing
 * train is queued or integrating. Retry records are durable and terminal for
 * the current attempt, so they do not keep an update waiting indefinitely.
 * An existing unreadable journal fails closed because idle cannot be proven.
 */
export async function hasActiveLanding({ journalPath = LANDING_JOURNAL } = {}) {
  try {
    const payload = journalPayload(JSON.parse(await readFile(journalPath, 'utf8')))
    if (!Array.isArray(payload?.items)) return true
    return payload.items.some((item) => item?.state === 'queued' || item?.state === 'integrating')
  } catch (error) {
    return error?.code !== 'ENOENT'
  }
}

/**
 * A running chat job keeps the detached Host alive on the code it loaded, so
 * installing then would pair a newer UI with an older Host. Like the landing
 * guard, an existing unreadable journal fails closed.
 */
export async function hasRunningChatJobs({ journalPath = HOST_JOB_JOURNAL } = {}) {
  try {
    const payload = journalPayload(JSON.parse(await readFile(journalPath, 'utf8')))
    if (!Array.isArray(payload?.jobs)) return true
    return payload.jobs.some((job) => !TERMINAL_CHAT_JOB_STATES.has(job?.state))
  } catch (error) {
    return error?.code !== 'ENOENT'
  }
}

export async function hashFile(path) {
  try {
    const data = await readFile(path)
    return createHash('sha256').update(data).digest('hex')
  } catch { return null }
}

export async function copyIfChanged(src, dest) {
  const [srcHash, destHash] = await Promise.all([hashFile(src), hashFile(dest)])
  if (srcHash && destHash && srcHash === destHash) return false
  await mkdir(dirname(dest), { recursive: true })
  await copyFile(src, dest)
  return true
}

/**
 * Copy every non-test .mjs host file, skipping dev.mjs and *.test.mjs.
 * Returns the list of changed file names.
 */
export async function updateHostFiles({ src = HOST_SRC, dest = HOST_DEST } = {}) {
  const entries = await readdir(src, { withFileTypes: true })
  const hostFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.mjs'))
    .filter((e) => !e.name.endsWith('.test.mjs'))
    .filter((e) => e.name !== 'dev.mjs')
    .map((e) => e.name)

  const changed = []
  for (const name of hostFiles) {
    if (await copyIfChanged(join(src, name), join(dest, name))) {
      changed.push(`host/${name}`)
    }
  }
  return changed
}

/**
 * Files outside host/ and ui/ that the installed app also loads from
 * Resources: the detached Host's entry point and the bundled Sync service.
 * Skipping them pairs new Host code with an old bootstrap (no phone-sync state
 * path) and an old Sync service (no phone-link routes).
 */
export async function updateRuntimeFiles({ repoRoot = REPO_ROOT, resources = RESOURCES } = {}) {
  const pairs = [
    ['desktop/src/host-bootstrap.mjs', 'desktop-host-bootstrap.mjs'],
    ['sync-service/server.mjs', 'sync-service/server.mjs'],
  ]
  const changed = []
  for (const [from, to] of pairs) {
    if (!await pathExists(join(repoRoot, from))) continue
    if (await copyIfChanged(join(repoRoot, from), join(resources, to))) changed.push(to)
  }
  return changed
}

/** The bundled Sync service outlives app relaunches; stop it so the relaunched shell starts the new code. */
export async function stopBundledSyncService(appBundle = APP_BUNDLE) {
  try {
    await execFile('pkill', ['-f', `${join(appBundle, 'Contents', 'Resources', 'sync-service', 'server.mjs')}$`], { stdio: 'ignore' })
    await new Promise((r) => setTimeout(r, 1000))
  } catch { /* not running */ }
}

/** Build the renderer in `repoRoot`, which may be an exported commit. */
export async function buildUi({ repoRoot = REPO_ROOT } = {}) {
  await execFile('npm', ['run', 'build'], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 })
}

/**
 * Rebuild UI from source, then copy dist/ into the app bundle.
 * Returns the list of changed file names.
 */
export async function updateUiFiles({
  build = true,
  src = DIST_SRC,
  dest = UI_DEST,
  repoRoot = REPO_ROOT,
} = {}) {
  if (build) await buildUi({ repoRoot })

  const destAssets = join(dest, 'assets')
  await mkdir(destAssets, { recursive: true })
  const assetNames = (await readdir(join(src, 'assets'), { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)

  // New assets land before index.html points at them, and only assets the new
  // build no longer ships are removed. Unchanged files are left in place, so an
  // identical build reports nothing and never restarts the app.
  const changed = []
  for (const name of assetNames) {
    if (await copyIfChanged(join(src, 'assets', name), join(destAssets, name))) {
      changed.push(`ui/assets/${name}`)
    }
  }

  if (await copyIfChanged(join(src, 'index.html'), join(dest, 'index.html'))) {
    changed.push('ui/index.html')
  }

  const shipped = new Set(assetNames)
  for (const entry of await readdir(destAssets, { withFileTypes: true })) {
    if (shipped.has(entry.name)) continue
    await rm(join(destAssets, entry.name), { recursive: true, force: true })
    changed.push(`ui/assets/${entry.name}`)
  }

  return changed
}

export function appShellProcessPattern(appBundle = APP_BUNDLE) {
  const executable = join(appBundle, 'Contents', 'MacOS', 'Ensync')
  return `^${executable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
}

export async function isAppShellRunning(appBundle = APP_BUNDLE) {
  try {
    await execFile('pgrep', ['-f', appShellProcessPattern(appBundle)])
    return true
  } catch {
    return false
  }
}

export async function killApp(appBundle = APP_BUNDLE) {
  try {
    // The detached Host uses the same executable with the bootstrap path as an
    // argument. Match only the argument-free Electron shell so a UI relaunch
    // can never terminate an in-flight Host job or landing resolver.
    await execFile('pkill', ['-f', appShellProcessPattern(appBundle)], { stdio: 'ignore' })
    await new Promise((r) => setTimeout(r, 1500))
  } catch { /* not running */ }
}

export async function launchApp(appBundle = APP_BUNDLE) {
  try {
    await execFile('open', [appBundle])
    return true
  } catch {
    return false
  }
}

export async function readHostDescriptor({ descriptorPath = HOST_DAEMON_DESCRIPTOR } = {}) {
  try {
    const descriptor = JSON.parse(await readFile(descriptorPath, 'utf8'))
    if (!Number.isInteger(descriptor?.pid) || !Number.isInteger(descriptor?.port)) return null
    if (typeof descriptor.token !== 'string' || !descriptor.token) return null
    return descriptor
  } catch {
    return null
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Resolves true once `pid` has exited, or false if it is still alive at the deadline. */
export async function waitForProcessExit(pid, { timeoutMs = 30_000, intervalMs = 250, isAlive = processIsAlive } = {}) {
  const deadline = Date.now() + timeoutMs
  while (isAlive(pid)) {
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return true
}

/**
 * A phone broker that is running a brokered job keeps the detached Host busy,
 * so the Host could not switch to new code mid-job. An idle connected broker does not. Its status sits behind a
 * shell lease: the updater claims a lease of its own and releases it at once,
 * which never evicts the app's lease. A Host that is not answering, that
 * predates the broker, or that has no signed-in account (the broker cannot run
 * without one) has nothing to wait for.
 */
export async function brokerKeepsHostBusy({ descriptorPath = HOST_DAEMON_DESCRIPTOR, fetchImpl = globalThis.fetch } = {}) {
  const descriptor = await readHostDescriptor({ descriptorPath })
  if (!descriptor) return false
  const base = `http://127.0.0.1:${descriptor.port}`
  const authorization = `Bearer ${descriptor.token}`
  const ownerId = `continuous_update_${randomUUID().replaceAll('-', '')}`
  const lease = (path) => fetchImpl(`${base}${path}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ ownerId }),
    signal: AbortSignal.timeout(5_000),
  })

  try {
    if (!(await lease('/api/daemon/claim')).ok) return false
  } catch {
    return false
  }
  try {
    const response = await fetchImpl(`${base}/api/remote/broker/status`, {
      headers: { authorization, 'x-ensync-owner': ownerId },
      signal: AbortSignal.timeout(5_000),
    })
    if (response.status === 404) return false
    if (response.status === 401) {
      const refusal = await response.json().catch(() => null)
      return refusal?.code !== 'sync_login_required'
    }
    if (!response.ok) return true
    // A linked phone keeps the broker connected all the time, and the Host
    // resumes it after a restart, so only a brokered job that is actually
    // running is worth waiting for.
    const status = await response.json()
    return status?.running === true && Number(status?.activeJobs ?? 1) > 0
  } catch {
    return true
  } finally {
    await lease('/api/daemon/release').catch(() => {})
  }
}

/**
 * Read the current HEAD commit of the repository's main branch.
 * Returns null if main does not exist or git is unavailable.
 */
export async function readMainCommit({ repoRoot = REPO_ROOT } = {}) {
  try {
    const { stdout } = await execFile('git', ['rev-parse', 'main'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    })
    return stdout.trim() || null
  } catch {
    return null
  }
}

/**
 * The commit every machine should run: the remote's main, not this checkout's
 * local branch. Each Mac lands work and pushes it to GitHub, so following the
 * local branch meant one Mac never saw what another pushed until someone pulled
 * by hand. The fetch moves only the remote-tracking ref; the shared checkout's
 * branch, index and working tree are never touched, because other sessions keep
 * uncommitted edits there. A failed fetch (offline, auth) falls back to the
 * last fetched remote ref and reports the error. A checkout without the remote
 * follows its local main, as before.
 */
export async function readUpstreamMainCommit({
  repoRoot = REPO_ROOT,
  remote = 'origin',
  branch = 'main',
  fetch = true,
} = {}) {
  const git = (args, timeout = 10_000) => execFile('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  try {
    await git(['remote', 'get-url', remote])
  } catch {
    return { commit: await readMainCommit({ repoRoot }), source: 'local', fetchError: null }
  }
  let fetchError = null
  if (fetch) {
    try {
      await git(['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], 60_000)
    } catch (error) {
      fetchError = (error?.stderr || error?.message || String(error)).trim().split('\n')[0]
    }
  }
  try {
    const { stdout } = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}^{commit}`])
    return { commit: stdout.trim() || null, source: 'remote', fetchError }
  } catch {
    return { commit: null, source: 'remote', fetchError }
  }
}

async function sameFileContents(left, right) {
  try {
    const [a, b] = await Promise.all([readFile(left), readFile(right)])
    return a.equals(b)
  } catch {
    return false
  }
}

function exited(child, name) {
  return new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('close', (code, signal) => {
      if (code === 0) resolveExit()
      else rejectExit(new Error(`${name} exited with ${signal ?? `code ${code}`}.`))
    })
  })
}

/**
 * Materialize one exact commit for installation. The shared checkout is never
 * the source: other sessions keep uncommitted edits there, and the installed
 * app must run only landed work. The export borrows the checkout's
 * node_modules so the UI can be built from it.
 */
export async function exportCommit({ repoRoot = REPO_ROOT, commit, destination }) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error('exportCommit needs a full commit SHA.')
  }
  await rm(destination, { recursive: true, force: true })
  await mkdir(destination, { recursive: true })
  const archive = spawn('git', ['archive', '--format=tar', commit], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'inherit'] })
  const extract = spawn('tar', ['-x', '-f', '-', '-C', destination], { stdio: ['pipe', 'ignore', 'inherit'] })
  extract.stdin.on('error', () => { /* tar's exit status reports the failure */ })
  archive.stdout.pipe(extract.stdin)
  await Promise.all([exited(archive, 'git archive'), exited(extract, 'tar')])
  if (await pathExists(join(repoRoot, 'node_modules'))) {
    // Reuse the checkout's dependencies only when the commit declares the same
    // ones. A commit pushed from another machine may add or bump a package the
    // checkout never installed, so it gets a clean install of its own lockfile.
    const lockfile = join(destination, 'package-lock.json')
    if (!await pathExists(lockfile) || await sameFileContents(join(repoRoot, 'package-lock.json'), lockfile)) {
      await symlink(join(repoRoot, 'node_modules'), join(destination, 'node_modules'), 'dir')
    } else {
      await execFile('npm', ['ci', '--no-audit', '--no-fund'], {
        cwd: destination,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 10 * 60_000,
        windowsHide: true,
      })
    }
  }
  return destination
}

/**
 * Run one full incremental update cycle: rebuild UI, copy changed host and UI
 * files and the Electron main process (app.asar) into the installed app
 * bundle, optionally kill and relaunch.
 *
 * app.asar is packed and verified before any installed file moves, so a
 * commit whose desktop/ sources cannot be packed changes nothing. Its swap
 * keeps a backup (returned as `asarBackup`) for a rollback after relaunch.
 *
 * Returns { changed: string[], total: number, relaunched: boolean, deferred: boolean, asarBackup }.
 */
export async function performIncrementalUpdate({
  rebuildUi = true,
  buildUi: runUiBuild = true,
  killAndRelaunch = true,
  appBundle = APP_BUNDLE,
  hostSrc = HOST_SRC,
  hostDest = HOST_DEST,
  distSrc = DIST_SRC,
  uiDest = UI_DEST,
  repoRoot = REPO_ROOT,
  landingJournalPath = LANDING_JOURNAL,
  updateAsar = true,
  appAsar = join(dirname(hostDest), 'app.asar'),
  infoPlist = join(appBundle, 'Contents', 'Info.plist'),
  asarBackupDirectory = ASAR_BACKUP_DIRECTORY,
  asarModuleRoot = DESKTOP_ROOT,
  sourceCommit = null,
} = {}) {
  if (!await pathExists(appBundle)) {
    throw new Error(`${appBundle} not found. Build and install the app first.`)
  }
  // Keep the guard in the shared mutation primitive: manual and one-shot
  // update entry points call this function without going through the poller.
  if (await hasActiveLanding({ journalPath: landingJournalPath })) {
    return { changed: [], total: 0, relaunched: false, deferred: true }
  }

  const changed = []

  // A bundle without app.asar (or a tree without desktop/) is left alone.
  let asar = null
  let preparedAsar = null
  if (updateAsar && await pathExists(appAsar) && await pathExists(join(repoRoot, 'desktop', 'package.json'))) {
    asar = loadAsarModule(asarModuleRoot)
    preparedAsar = await prepareAppAsar({ repoRoot, appAsar, asar })
  }

  const hostChanged = await updateHostFiles({ src: hostSrc, dest: hostDest })
  changed.push(...hostChanged)
  if (hostSrc === HOST_SRC || repoRoot !== REPO_ROOT) {
    changed.push(...await updateRuntimeFiles({ repoRoot, resources: dirname(hostDest) }))
  }

  if (rebuildUi) {
    const uiChanged = await updateUiFiles({ build: runUiBuild, src: distSrc, dest: uiDest, repoRoot })
    changed.push(...uiChanged)
  }

  let asarBackup = null
  if (preparedAsar?.nextAsar) {
    asarBackup = await installAppAsar({
      prepared: preparedAsar,
      appAsar,
      infoPlist,
      asar,
      backupDirectory: asarBackupDirectory,
    })
    changed.push(...preparedAsar.changedFiles.map((file) => `app.asar::${file}`))
  }

  // A detached Host keeps the launch policy it started with, even when the
  // shell reloads app.asar. Older Hosts watch only host/*.mjs sizes and mtimes.
  // Refresh the entry point's stamp so the existing idle-only retirement path
  // also picks up a new launcher or bootstrap with otherwise identical modules.
  if (hostChanged.length === 0 && (changed.includes('app.asar::src/host-launch.mjs')
    || changed.includes('desktop-host-bootstrap.mjs'))) {
    const now = new Date()
    await utimes(join(hostDest, 'server.mjs'), now, now)
    changed.push('host/server.mjs')
  }
  if (sourceCommit && changed.some((file) => file.startsWith('host/'))) {
    await writeHostCodeVersion({ hostDest, commit: sourceCommit }).catch(() => {})
  }

  let relaunched = false
  if (killAndRelaunch && changed.length > 0) {
    // Close the build-time race where landing begins after the first check.
    // Cached modules keep the current Host stable; it can retire once idle.
    if (await hasActiveLanding({ journalPath: landingJournalPath })) {
      return { changed, total: changed.length, relaunched: false, deferred: true, asarBackup }
    }
    await killApp(appBundle)
    if (changed.includes('sync-service/server.mjs')) await stopBundledSyncService(appBundle)
    relaunched = await launchApp(appBundle)
  }

  return { changed, total: changed.length, relaunched, deferred: false, asarBackup }
}
