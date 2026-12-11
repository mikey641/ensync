/**
 * Installs the Electron main process (app.asar: main.mjs, preload.cjs and the
 * other desktop/src modules listed in desktop/package.json build.files) into
 * an already-installed Ensync.app.
 *
 * The incremental updater used to copy only host/ and ui/ into Resources, so
 * every desktop/ change stayed in the app.asar of the last full package. A new
 * renderer then ran against an old preload (for example without the durable
 * workspace snapshot bridge) and silently took its fallback paths.
 *
 * Steps, none of which touch the installed bundle until the last two:
 *   1. prepare: stage exactly the build.files of the exported commit, compare
 *      them file by file with the installed archive, and pack + verify
 *      `app.asar.next` beside it only when something differs;
 *   2. install: back up the current app.asar (and Info.plist when it carries
 *      an ElectronAsarIntegrity hash) to ~/.ensync/app-asar-backups/<time>/,
 *      update the integrity hash, atomically rename the new archive into
 *      place, and verify it; any failure restores the backup;
 *   3. rollback: restore a backup, used when the relaunched app does not stay
 *      up.
 *
 * The bundle is never re-signed: like the host/ui overlay, this changes only
 * Resources and keeps the shell's code identity (and its privacy grants).
 */
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

import { stageAsarSources } from '../../scripts/install-app.mjs'

const execFile = promisify(execFileCallback)

export const ASAR_BACKUP_DIRECTORY = join(homedir(), '.ensync', 'app-asar-backups')
export const ASAR_BACKUPS_KEPT = 3
const INTEGRITY_KEY_PATH = 'ElectronAsarIntegrity.Resources/app\\.asar.hash'

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

async function sha256File(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** @electron/asar from a desktop checkout that has its devDependencies installed. */
export function loadAsarModule(desktopRoot) {
  return createRequire(join(desktopRoot, 'package.json'))('@electron/asar')
}

async function stagedFiles(root, directory = root) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await stagedFiles(root, path))
    else if (entry.isFile()) files.push(relative(root, path).split(sep).join('/'))
  }
  return files.sort()
}

/** Regular files inside an archive, as posix paths without a leading slash. */
export function archiveFiles(asar, archive) {
  asar.uncache?.(archive)
  const files = []
  const walk = (node, prefix) => {
    for (const [name, child] of Object.entries(node?.files ?? {})) {
      const path = prefix ? `${prefix}/${name}` : name
      if (child && typeof child === 'object' && child.files) walk(child, path)
      else if (child && typeof child === 'object' && !child.link) files.push(path)
    }
  }
  walk(asar.getRawHeader(archive).header, '')
  return files.sort()
}

function archiveFile(asar, archive, path) {
  try {
    return asar.extractFile(archive, path)
  } catch {
    return null
  }
}

async function differences(asar, archive, stagingPath, files) {
  const installed = (await exists(archive)) ? new Set(archiveFiles(asar, archive)) : new Set()
  const changed = []
  for (const file of files) {
    const current = installed.has(file) ? archiveFile(asar, archive, file) : null
    if (!current || !current.equals(await readFile(join(stagingPath, file)))) changed.push(file)
  }
  for (const file of installed) if (!files.includes(file)) changed.push(file)
  return changed.sort()
}

/**
 * Packs the commit's app.asar beside the installed one when its contents
 * differ. Returns `{ changedFiles, nextAsar }`; `nextAsar` is null when the
 * installed archive already matches. Nothing installed is modified.
 */
export async function prepareAppAsar({ repoRoot, appAsar, asar }) {
  const stagingPath = await mkdtemp(join(tmpdir(), 'ensync-asar-stage-'))
  try {
    await stageAsarSources({ repoRoot, stagingPath })
    const files = await stagedFiles(stagingPath)
    if (!files.includes('package.json')) throw new Error('The staged app.asar has no package.json.')
    const changedFiles = await differences(asar, appAsar, stagingPath, files)
    if (changedFiles.length === 0) return { changedFiles, nextAsar: null }

    const nextAsar = `${appAsar}.next`
    await rm(nextAsar, { force: true })
    await asar.createPackage(stagingPath, nextAsar)
    const mismatch = await differences(asar, nextAsar, stagingPath, files)
    if (mismatch.length > 0) {
      await rm(nextAsar, { force: true })
      throw new Error(`The packed app.asar does not match its sources (${mismatch.join(', ')}).`)
    }
    return { changedFiles, nextAsar }
  } finally {
    await rm(stagingPath, { recursive: true, force: true }).catch(() => {})
  }
}

/** sha256 of the archive header, as Electron's asar integrity check computes it. */
export function asarHeaderHash(asar, archive) {
  asar.uncache?.(archive)
  return createHash('sha256').update(asar.getRawHeader(archive).headerString).digest('hex')
}

async function plistHasAsarIntegrity(infoPlist, run) {
  if (!infoPlist || !await exists(infoPlist)) return false
  try {
    await run('plutil', ['-extract', INTEGRITY_KEY_PATH, 'raw', '-o', '-', infoPlist])
    return true
  } catch {
    return false
  }
}

async function pruneBackups(backupDirectory, keep) {
  let names
  try { names = (await readdir(backupDirectory)).sort() } catch { return }
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    await rm(join(backupDirectory, name), { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Restores app.asar (and Info.plist, when it was backed up) from a backup
 * made by installAppAsar, then verifies the restored archive's bytes.
 */
export async function rollbackAppAsar({ backup, appAsar, infoPlist }) {
  if (!backup?.asar) throw new Error('No app.asar backup to restore.')
  const restoring = `${appAsar}.rollback`
  await copyFile(backup.asar, restoring)
  await rename(restoring, appAsar)
  if (backup.plist && infoPlist) await copyFile(backup.plist, infoPlist)
  if (await sha256File(appAsar) !== backup.sha256) {
    throw new Error('The restored app.asar does not match its backup.')
  }
}

/**
 * Swaps a prepared archive into place. Returns the backup record, or null
 * when nothing was prepared. On any failure the previous archive is restored
 * and the error is rethrown.
 */
export async function installAppAsar({
  prepared,
  appAsar,
  infoPlist,
  asar,
  backupDirectory = ASAR_BACKUP_DIRECTORY,
  keepBackups = ASAR_BACKUPS_KEPT,
  now = () => new Date().toISOString(),
  run = (command, args) => execFile(command, args, { encoding: 'utf8' }),
}) {
  if (!prepared?.nextAsar) return null
  const directory = join(backupDirectory, now().replace(/[:.]/g, '-'))
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const backup = {
    directory,
    asar: join(directory, 'app.asar'),
    plist: null,
    sha256: await sha256File(appAsar),
  }
  await copyFile(appAsar, backup.asar)
  if (await sha256File(backup.asar) !== backup.sha256) throw new Error('The app.asar backup could not be verified.')
  const integrity = await plistHasAsarIntegrity(infoPlist, run)
  if (integrity) {
    backup.plist = join(directory, 'Info.plist')
    await copyFile(infoPlist, backup.plist)
  }

  try {
    const expected = await sha256File(prepared.nextAsar)
    if (integrity) {
      // Electron refuses an archive whose header no longer matches this hash
      // when the embedded asar integrity fuse is on; keep them in step.
      await run('plutil', ['-replace', INTEGRITY_KEY_PATH, '-string', asarHeaderHash(asar, prepared.nextAsar), infoPlist])
    }
    await rename(prepared.nextAsar, appAsar)
    asar.uncache?.(appAsar)
    if (await sha256File(appAsar) !== expected) throw new Error('The installed app.asar does not match the prepared archive.')
  } catch (error) {
    await rollbackAppAsar({ backup, appAsar, infoPlist }).catch(() => {})
    await rm(prepared.nextAsar, { force: true }).catch(() => {})
    throw error
  }
  await pruneBackups(backupDirectory, keepBackups)
  return backup
}

/**
 * After a relaunch, the shell must still be running a few seconds later. A
 * main process that throws on start exits at once.
 */
export async function verifyAppLaunch({
  isAppShellRunning,
  settleMs = 8_000,
  checks = 3,
  intervalMs = 2_000,
  wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}) {
  await wait(settleMs)
  for (let check = 0; check < checks; check += 1) {
    if (!await isAppShellRunning()) return false
    if (check < checks - 1) await wait(intervalMs)
  }
  return true
}
