#!/usr/bin/env node
/**
 * Installs the CURRENT CHECKOUT into /Applications/Ensync.app.
 *
 * This manual developer utility installs only a clean baseline checkout.
 * Conversations never invoke it from their protected worktrees, so an
 * unfinished chat cannot replace the installed app with unlanded code.
 *
 * Refuses to install anything unverified: the checkout must be clean and must
 * be the repository's baseline branch. It ships the renderer bundle, the host
 * modules, the daemon bootstrap (both copies — the bundle keeps its own copy
 * of host-bootstrap.mjs) and the Electron main process in app.asar, re-signs,
 * and stops there. It never restarts anything: the running daemon retires
 * itself when its source changes, and app windows pick the renderer up on
 * their next launch.
 *
 * app.asar matters as much as the rest: it holds main.mjs and preload.cjs, so
 * skipping it lets a freshly installed renderer call native bridge methods the
 * installed preload has never defined. That failure surfaces as a window
 * telling someone to quit and reopen the app, which cannot possibly fix a
 * bundle that is simply older than the UI beside it.
 */
import { execFile as execFileCallback } from 'node:child_process'
import { access, cp, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { stageAgentWorktree } from './stage-agent-worktree.mjs'

const execFile = promisify(execFileCallback)
const APP_PATH = process.env.ENSYNC_APP_PATH ?? '/Applications/Ensync.app'
const BUILD_TIMEOUT_MS = 10 * 60 * 1_000

async function run(command, args, options = {}) {
  return execFile(command, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: BUILD_TIMEOUT_MS,
    ...options,
  })
}

async function git(args, cwd) {
  const { stdout } = await run('git', args, { cwd })
  return stdout.trim()
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Copies the exact set of files electron-builder packs into app.asar, taken
 * from desktop/package.json's `build.files`, into a staging directory laid out
 * the way the bundle expects. Reading the manifest instead of globbing src/
 * keeps a hand-run install identical to a real build, and keeps this honest
 * when someone adds a module to the bundle.
 */
export async function stageAsarSources({ repoRoot, stagingPath }) {
  const desktopRoot = join(repoRoot, 'desktop')
  const manifest = JSON.parse(await readFile(join(desktopRoot, 'package.json'), 'utf8'))
  const entries = manifest?.build?.files
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('desktop/package.json has no build.files manifest; refusing to guess what app.asar should contain.')
  }
  const files = []
  for (const entry of entries) {
    for (const relative of await expandBuildFileEntry(desktopRoot, entry)) {
      const source = join(desktopRoot, relative)
      const destination = join(stagingPath, relative)
      await mkdir(dirname(destination), { recursive: true })
      await cp(source, destination, { recursive: true })
      files.push(relative)
    }
  }
  return files
}

/**
 * build.files entries are paths or a `dir/*.ext`-style wildcard in the last
 * segment (e.g. `src/update/*.mjs`). Both must match something: silently
 * packing a short bundle is how a missing preload method ships.
 */
async function expandBuildFileEntry(desktopRoot, entry) {
  if (typeof entry !== 'string' || !entry || entry.startsWith('!')) {
    throw new Error(`desktop/package.json build.files has an unsupported entry ${JSON.stringify(entry)}; refusing to guess what app.asar should contain.`)
  }
  const pattern = basename(entry)
  if (!pattern.includes('*')) {
    if (!(await exists(join(desktopRoot, entry)))) {
      throw new Error(`desktop/package.json build.files lists ${entry}, which does not exist; refusing to pack an incomplete app.asar.`)
    }
    return [entry]
  }
  const directory = dirname(entry)
  if (directory.includes('*')) {
    throw new Error(`desktop/package.json build.files entry ${entry} uses a wildcard outside its last segment; refusing to guess what app.asar should contain.`)
  }
  const matcher = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`)
  let names = []
  try {
    names = (await readdir(join(desktopRoot, directory), { withFileTypes: true }))
      .filter((item) => item.isFile() && matcher.test(item.name))
      .map((item) => item.name)
      .sort()
  } catch {
    names = []
  }
  if (names.length === 0) {
    throw new Error(`desktop/package.json build.files entry ${entry} matches no file; refusing to pack an incomplete app.asar.`)
  }
  return names.map((name) => (directory === '.' ? name : `${directory}/${name}`))
}

async function packAsar({ repoRoot, resources, log }) {
  const staging = await mkdtemp(join(tmpdir(), 'ensync-asar-'))
  try {
    const files = await stageAsarSources({ repoRoot, stagingPath: staging })
    // @electron/asar is a desktop devDependency, so resolve it from there
    // rather than from the repository root.
    const require = createRequire(join(repoRoot, 'desktop', 'package.json'))
    const { createPackage } = require('@electron/asar')
    await createPackage(staging, join(resources, 'app.asar'))
    log(`[install] Repacked app.asar from ${files.length} bundled files.`)
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

export async function installApp({ repoRoot, appPath = APP_PATH, log = console.log } = {}) {
  if (!(await exists(appPath))) {
    log(`[install] ${appPath} is not installed; skipping.`)
    return { installed: false, reason: 'app_not_installed' }
  }

  const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], repoRoot)
  if (status.split('\0').filter(Boolean).length > 0) {
    log('[install] Checkout is dirty; refusing to install unverified files.')
    return { installed: false, reason: 'checkout_dirty' }
  }
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot)
  if (branch !== 'main') {
    log(`[install] On ${branch}, not main; refusing to install from a conversation branch.`)
    return { installed: false, reason: 'not_baseline_branch' }
  }

  log('[install] Building renderer...')
  await run('npm', ['run', 'build'], { cwd: repoRoot })

  const stagedTools = join(repoRoot, 'desktop', 'build', 'tools')
  await rm(stagedTools, { recursive: true, force: true })
  await stageAgentWorktree({ repoRoot, toolsDirectory: stagedTools })

  const resources = join(appPath, 'Contents', 'Resources')
  const backup = await mkdtemp(join(tmpdir(), 'ensync-app-backup-'))
  await cp(join(resources, 'ui'), join(backup, 'ui'), { recursive: true })
  await cp(join(resources, 'host'), join(backup, 'host'), { recursive: true })
  await cp(join(resources, 'app.asar'), join(backup, 'app.asar'))
  const toolsExisted = await exists(join(resources, 'tools'))
  if (toolsExisted) await cp(join(resources, 'tools'), join(backup, 'tools'), { recursive: true })
  log(`[install] Previous bundle backed up to ${backup}`)

  try {
    await run('rsync', ['-a', '--delete', `${join(repoRoot, 'dist')}/`, `${join(resources, 'ui')}/`])
    await run('rsync', ['-a', '--delete', '--exclude=*.test.mjs', `${join(repoRoot, 'host')}/`, `${join(resources, 'host')}/`])
    await run('rsync', ['-a', '--delete', `${stagedTools}/`, `${join(resources, 'tools')}/`])
    // electron-builder maps desktop/src/host-bootstrap.mjs to this top-level
    // copy; syncing only host/ leaves the daemon entry point behind.
    await run('cp', [join(repoRoot, 'desktop', 'src', 'host-bootstrap.mjs'), join(resources, 'desktop-host-bootstrap.mjs')])
    await packAsar({ repoRoot, resources, log })
    await run('codesign', ['--force', '--deep', '--sign', '-', appPath])
    await run('codesign', ['--verify', '--strict', appPath])
  } catch (error) {
    log(`[install] FAILED (${error.message}); restoring the previous bundle.`)
    await run('rsync', ['-a', '--delete', `${join(backup, 'ui')}/`, `${join(resources, 'ui')}/`])
    await run('rsync', ['-a', '--delete', `${join(backup, 'host')}/`, `${join(resources, 'host')}/`])
    if (toolsExisted) {
      await run('rsync', ['-a', '--delete', `${join(backup, 'tools')}/`, `${join(resources, 'tools')}/`])
    } else {
      await rm(join(resources, 'tools'), { recursive: true, force: true }).catch(() => {})
    }
    await cp(join(backup, 'app.asar'), join(resources, 'app.asar')).catch(() => {})
    await run('codesign', ['--force', '--deep', '--sign', '-', appPath]).catch(() => {})
    return { installed: false, reason: 'install_failed', backup }
  }

  await rm(backup, { recursive: true, force: true }).catch(() => {})
  log('[install] Installed and signed. The daemon retires itself; app windows update on next launch.')
  return { installed: true }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const repoRoot = await git(['rev-parse', '--show-toplevel'], process.cwd())
  const result = await installApp({ repoRoot })
  if (!result.installed && result.reason === 'install_failed') process.exit(1)
}
