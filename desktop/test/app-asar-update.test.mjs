import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import {
  archiveFiles,
  asarHeaderHash,
  installAppAsar,
  loadAsarModule,
  prepareAppAsar,
  rollbackAppAsar,
  verifyAppLaunch,
} from '../scripts/app-asar-update.mjs'
import { hostSourceStamp } from '../../host/daemon-lifecycle.mjs'
import { performIncrementalUpdate } from '../scripts/app-bundle-update.mjs'
import {
  exportSupportsDelegatedInstall,
  runContinuousUpdateCheck,
  runExportedInstaller,
  updaterCodeFingerprint,
} from '../scripts/continuous-update.mjs'

const DESKTOP_ROOT = join(import.meta.dirname, '..')
const asar = loadAsarModule(DESKTOP_ROOT)
const onMac = process.platform === 'darwin'

async function tempDir(context, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  context.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function writeFiles(root, files) {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), contents)
  }
}

/** A repository export whose desktop/package.json packs main + preload + src/update/*.mjs. */
async function fixtureRepo(context, sources) {
  const repoRoot = await tempDir(context, 'ensync-asar-repo-')
  await writeFiles(join(repoRoot, 'desktop'), {
    'package.json': JSON.stringify({
      name: 'ensync-desktop',
      main: 'src/main.mjs',
      build: { files: ['src/main.mjs', 'src/preload.cjs', 'src/update/*.mjs', 'package.json'] },
    }),
    ...sources,
  })
  return repoRoot
}

/** An installed Resources/app.asar packed from `files`. */
async function installedAsar(context, files) {
  const resources = await tempDir(context, 'ensync-asar-resources-')
  const source = await tempDir(context, 'ensync-asar-installed-')
  await writeFiles(source, files)
  const appAsar = join(resources, 'app.asar')
  await asar.createPackage(source, appAsar)
  return { resources, appAsar }
}

const OLD = {
  'package.json': '{"name":"ensync-desktop","main":"src/main.mjs"}',
  'src/main.mjs': 'export const version = "old"\n',
  'src/preload.cjs': 'module.exports = "old preload"\n',
  'src/update/feed.mjs': 'export const feed = 1\n',
  'src/retired.mjs': 'export const gone = true\n',
}
const NEW_SOURCES = {
  'src/main.mjs': 'export const version = "new"\n',
  'src/preload.cjs': 'module.exports = "new preload with workspaceSnapshots"\n',
  'src/update/feed.mjs': 'export const feed = 1\n',
}

async function plistWithIntegrity(context, hash) {
  const directory = await tempDir(context, 'ensync-plist-')
  const infoPlist = join(directory, 'Info.plist')
  await writeFile(infoPlist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Ensync</string>
<key>ElectronAsarIntegrity</key><dict><key>Resources/app.asar</key><dict>
<key>algorithm</key><string>SHA256</string><key>hash</key><string>${hash}</string>
</dict></dict>
</dict></plist>
`)
  return infoPlist
}

function plistHash(infoPlist) {
  return execFileSync('plutil', ['-extract', 'ElectronAsarIntegrity.Resources/app\\.asar.hash', 'raw', '-o', '-', infoPlist], { encoding: 'utf8' }).trim()
}

test('prepare packs app.asar.next only when the commit differs, without touching the installed archive', async (context) => {
  const { appAsar } = await installedAsar(context, OLD)
  const before = await readFile(appAsar)
  const repoRoot = await fixtureRepo(context, NEW_SOURCES)

  const prepared = await prepareAppAsar({ repoRoot, appAsar, asar })
  assert.deepEqual(prepared.changedFiles, ['package.json', 'src/main.mjs', 'src/preload.cjs', 'src/retired.mjs'])
  assert.equal(prepared.nextAsar, `${appAsar}.next`)
  assert.deepEqual(archiveFiles(asar, prepared.nextAsar), ['package.json', 'src/main.mjs', 'src/preload.cjs', 'src/update/feed.mjs'])
  assert.equal(asar.extractFile(prepared.nextAsar, 'src/preload.cjs').toString(), NEW_SOURCES['src/preload.cjs'])
  assert.deepEqual(await readFile(appAsar), before, 'the installed archive is untouched')

  // Once installed, the same commit prepares nothing.
  await installAppAsar({ prepared, appAsar, infoPlist: null, asar, backupDirectory: await tempDir(context, 'ensync-asar-backups-') })
  assert.deepEqual(await prepareAppAsar({ repoRoot, appAsar, asar }), { changedFiles: [], nextAsar: null })
})

test('a commit whose build.files names a missing module fails before anything is packed', async (context) => {
  const { appAsar } = await installedAsar(context, OLD)
  const repoRoot = await fixtureRepo(context, { 'src/main.mjs': 'x\n', 'src/update/feed.mjs': 'y\n' })
  await assert.rejects(() => prepareAppAsar({ repoRoot, appAsar, asar }), /preload\.cjs/)
  await assert.rejects(() => readFile(`${appAsar}.next`))
})

test('install backs up, swaps, verifies, keeps the integrity hash in step, and prunes old backups', { skip: !onMac && 'plutil is macOS only' }, async (context) => {
  const { appAsar } = await installedAsar(context, OLD)
  const original = await readFile(appAsar)
  const infoPlist = await plistWithIntegrity(context, asarHeaderHash(asar, appAsar))
  const backupDirectory = await tempDir(context, 'ensync-asar-backups-')
  for (const old of ['2026-01-01', '2026-01-02', '2026-01-03']) await mkdir(join(backupDirectory, old))
  const repoRoot = await fixtureRepo(context, NEW_SOURCES)
  const prepared = await prepareAppAsar({ repoRoot, appAsar, asar })

  const backup = await installAppAsar({
    prepared, appAsar, infoPlist, asar, backupDirectory, now: () => '2026-12-11T19:00:00.000Z',
  })
  assert.deepEqual(await readFile(backup.asar), original)
  assert.ok(backup.plist)
  assert.equal(asar.extractFile(appAsar, 'src/preload.cjs').toString(), NEW_SOURCES['src/preload.cjs'])
  assert.equal(plistHash(infoPlist), asarHeaderHash(asar, appAsar))
  assert.deepEqual((await readdir(backupDirectory)).sort(), ['2026-01-02', '2026-01-03', '2026-12-11T19-00-00-000Z'])

  // Rollback restores both the archive and the plist.
  await rollbackAppAsar({ backup, appAsar, infoPlist })
  assert.deepEqual(await readFile(appAsar), original)
  assert.equal(plistHash(infoPlist), asarHeaderHash(asar, appAsar))
})

test('a failed swap restores the previous archive and reports the error', async (context) => {
  const { appAsar } = await installedAsar(context, OLD)
  const original = await readFile(appAsar)
  const backupDirectory = await tempDir(context, 'ensync-asar-backups-')
  await assert.rejects(() => installAppAsar({
    prepared: { changedFiles: ['src/main.mjs'], nextAsar: `${appAsar}.vanished` },
    appAsar,
    infoPlist: null,
    asar,
    backupDirectory,
  }))
  assert.deepEqual(await readFile(appAsar), original)
})

test('performIncrementalUpdate installs app.asar from the exported commit alongside host files', async (context) => {
  const { resources, appAsar } = await installedAsar(context, OLD)
  const appBundle = await tempDir(context, 'ensync-bundle-')
  const hostDest = join(resources, 'host')
  await mkdir(hostDest, { recursive: true })
  const repoRoot = await fixtureRepo(context, NEW_SOURCES)
  await writeFiles(repoRoot, { 'host/server.mjs': 'export const host = 2\n' })

  const update = await performIncrementalUpdate({
    rebuildUi: false,
    killAndRelaunch: false,
    appBundle,
    hostSrc: join(repoRoot, 'host'),
    hostDest,
    repoRoot,
    landingJournalPath: join(appBundle, 'no-landing-journal.json'),
    infoPlist: join(appBundle, 'Contents', 'Info.plist'),
    asarBackupDirectory: await tempDir(context, 'ensync-asar-backups-'),
    asarModuleRoot: DESKTOP_ROOT,
  })
  assert.ok(update.changed.includes('host/server.mjs'))
  assert.ok(update.changed.includes('app.asar::src/preload.cjs'))
  assert.ok(update.asarBackup?.asar)
  assert.equal(asar.extractFile(appAsar, 'src/main.mjs').toString(), NEW_SOURCES['src/main.mjs'])
})

test('a launcher-only update makes a running Host stale exactly once', async (context) => {
  const repoRoot = await fixtureRepo(context, NEW_SOURCES)
  const desktop = join(repoRoot, 'desktop')
  const manifest = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'))
  manifest.build.files.push('src/host-launch.mjs')
  const files = { ...NEW_SOURCES, 'package.json': JSON.stringify(manifest) }
  await writeFiles(desktop, { ...files, 'src/host-launch.mjs': 'export const policy = "Interactive"\n' })
  const { resources } = await installedAsar(context, {
    ...files, 'src/host-launch.mjs': 'export const policy = "Standard"\n',
  })
  const hostDest = join(resources, 'host')
  const hostSrc = join(repoRoot, 'host')
  const server = { 'server.mjs': 'export const host = 1\n' }
  await writeFiles(hostDest, server)
  await writeFiles(hostSrc, server)
  const install = () => performIncrementalUpdate({
    rebuildUi: false, killAndRelaunch: false, appBundle: resources, hostSrc, hostDest, repoRoot,
    landingJournalPath: join(resources, 'absent.json'), sourceCommit: NEW_COMMIT,
    infoPlist: join(resources, 'Info.plist'), asarBackupDirectory: join(resources, 'backup'),
  })

  const before = await hostSourceStamp(hostDest)
  const update = await install()
  assert.ok(update.changed.includes('app.asar::src/host-launch.mjs'))
  assert.ok(update.changed.some((file) => file.startsWith('host/')), 'idle updater must check Host retirement')
  const after = await hostSourceStamp(hostDest)
  assert.ok(after)
  assert.notEqual(after, before)
  assert.equal(await readFile(join(hostDest, 'server.mjs'), 'utf8'), server['server.mjs'])
  assert.equal(JSON.parse(await readFile(join(hostDest, 'code-version.json'), 'utf8')).sourceCommit, NEW_COMMIT)
  assert.equal((await install()).total, 0)
  assert.equal(await hostSourceStamp(hostDest), after)

  await writeFiles(desktop, { 'src/preload.cjs': 'module.exports = "another preload"\n' })
  assert.deepEqual((await install()).changed, ['app.asar::src/preload.cjs'])
  assert.equal(await hostSourceStamp(hostDest), after, 'a preload edit does not retire the Host')

  await writeFiles(desktop, { 'src/host-bootstrap.mjs': 'export const bootstrap = 2\n' })
  assert.ok((await install()).changed.includes('desktop-host-bootstrap.mjs'))
  assert.notEqual(await hostSourceStamp(hostDest), after)
})

test('verifyAppLaunch requires the shell to stay running', async () => {
  const wait = async () => {}
  assert.equal(await verifyAppLaunch({ isAppShellRunning: async () => true, wait }), true)
  let checks = 0
  assert.equal(await verifyAppLaunch({ isAppShellRunning: async () => (checks += 1) < 2, wait }), false)
})

const INSTALLED_COMMIT = 'a'.repeat(40)
const NEW_COMMIT = 'b'.repeat(40)

function fakeUpdater(overrides = {}) {
  const calls = []
  const state = { lastSeen: INSTALLED_COMMIT }
  const record = (name, value) => async (...args) => {
    calls.push([name, ...args])
    return typeof value === 'function' ? value(...args) : value
  }
  const deps = {
    appBundle: '/Applications/Ensync.app',
    exportDirectory: '/tmp/ensync-export',
    hostRetireTimeoutMs: 30_000,
    log: () => {},
    logDeferral: (_commit, reason) => calls.push(['deferred', reason]),
    pathExists: async () => true,
    readMainCommit: async () => NEW_COMMIT,
    loadLastSeenCommit: async () => state.lastSeen,
    saveLastSeenCommit: async (commit) => { calls.push(['saveLastSeenCommit', commit]); state.lastSeen = commit },
    hasActiveLanding: async () => false,
    hasRunningChatJobs: async () => false,
    brokerKeepsHostBusy: async () => false,
    exportCommit: record('exportCommit', ({ destination }) => destination),
    buildUi: record('buildUi'),
    removeExport: record('removeExport'),
    exportSupportsDelegatedInstall: async () => false,
    performIncrementalUpdate: record('performIncrementalUpdate', {
      changed: ['app.asar::src/preload.cjs'],
      total: 1,
      relaunched: false,
      deferred: false,
      asarBackup: { directory: '/backups/1', asar: '/backups/1/app.asar' },
    }),
    isAppShellRunning: async () => true,
    readHostDescriptor: async () => null,
    waitForProcessExit: record('waitForProcessExit', true),
    killApp: record('killApp'),
    launchApp: record('launchApp', true),
    verifyAppLaunch: record('verifyAppLaunch', true),
    rollbackAppAsar: record('rollbackAppAsar'),
    ...overrides,
  }
  return { deps, calls, state }
}

test('a desktop change reopens Ensync and keeps the new app.asar once the app stays up', async () => {
  const { deps, calls, state } = fakeUpdater()
  const result = await runContinuousUpdateCheck(deps)
  assert.deepEqual(result, { outcome: 'installed', relaunched: true, hostRetired: null, asarVerified: true })
  assert.equal(calls.some(([name]) => name === 'rollbackAppAsar'), false)
  assert.equal(state.lastSeen, NEW_COMMIT)
})

test('a new app.asar that does not stay up is rolled back and Ensync reopened', async () => {
  const { deps, calls } = fakeUpdater({ verifyAppLaunch: async () => false })
  const result = await runContinuousUpdateCheck(deps)
  assert.equal(result.asarRolledBack, true)
  assert.equal(result.relaunched, true)
  const names = calls.map(([name]) => name)
  assert.deepEqual(names.slice(names.indexOf('launchApp')), ['launchApp', 'killApp', 'rollbackAppAsar', 'launchApp', 'removeExport', 'saveLastSeenCommit'])
  assert.deepEqual(calls.find(([name]) => name === 'rollbackAppAsar')[1], { directory: '/backups/1', asar: '/backups/1/app.asar' })
})

test('a busy Host still holds a desktop install before any file moves', async () => {
  const { deps, calls, state } = fakeUpdater({ hasRunningChatJobs: async () => true })
  assert.equal((await runContinuousUpdateCheck(deps)).outcome, 'deferred')
  assert.deepEqual(calls.map(([name]) => name), ['deferred'])
  assert.equal(state.lastSeen, INSTALLED_COMMIT)
})

test('an export that carries its own installer is installed by that code', async () => {
  const delegated = []
  const { deps, calls, state } = fakeUpdater({
    exportSupportsDelegatedInstall: async () => true,
    runExportedInstaller: async (request) => {
      delegated.push(request)
      return { outcome: 'installed', relaunched: true, hostRetired: null, asarVerified: true }
    },
  })
  assert.equal((await runContinuousUpdateCheck(deps)).asarVerified, true)
  assert.deepEqual(delegated, [{ source: '/tmp/ensync-export', commit: NEW_COMMIT, hostOnly: false }])
  assert.equal(calls.some(([name]) => name === 'performIncrementalUpdate'), false, 'the poller did not install in-process')
  assert.equal(state.lastSeen, NEW_COMMIT)

  const deferred = fakeUpdater({
    exportSupportsDelegatedInstall: async () => true,
    runExportedInstaller: async () => ({ outcome: 'deferred', reason: 'an Ensync chat job is running' }),
  })
  assert.equal((await runContinuousUpdateCheck(deferred.deps)).outcome, 'deferred')
  assert.equal(deferred.state.lastSeen, INSTALLED_COMMIT, 'a deferred delegated install is retried')

  const failing = fakeUpdater({
    exportSupportsDelegatedInstall: async () => true,
    runExportedInstaller: async () => { throw new Error('child crashed') },
  })
  assert.equal((await runContinuousUpdateCheck(failing.deps)).outcome, 'failed')
})

test('the exported installer runs as a child and reports its outcome', async (context) => {
  const source = await tempDir(context, 'ensync-export-')
  await writeFiles(source, {
    'desktop/scripts/continuous-update.mjs': `
const index = process.argv.indexOf('--install-export')
console.log('[continuous-update] child installing ' + process.argv[process.argv.indexOf('--commit') + 1].slice(0, 6))
console.error('a warning')
console.log('ENSYNC_CONTINUOUS_UPDATE_RESULT ' + JSON.stringify({ outcome: 'installed', source: process.argv[index + 1], asarRoot: process.env.ENSYNC_ASAR_MODULE_ROOT }))
`,
  })
  assert.equal(await exportSupportsDelegatedInstall(source), true)
  assert.equal(await exportSupportsDelegatedInstall(await tempDir(context, 'ensync-old-export-')), false)

  const forwarded = []
  const result = await runExportedInstaller({ source, commit: NEW_COMMIT, forward: (line) => forwarded.push(line) })
  assert.equal(result.outcome, 'installed')
  assert.equal(result.source, source)
  assert.ok(result.asarRoot, 'the poller passes its own @electron/asar location')
  assert.deepEqual(forwarded.sort(), ['[continuous-update] child installing bbbbbb', 'a warning'].sort())

  await writeFile(join(source, 'desktop', 'scripts', 'continuous-update.mjs'), 'process.exit(3)\n')
  await assert.rejects(() => runExportedInstaller({ source, commit: NEW_COMMIT, forward: () => {} }), /code 3/)
})

test('a child that exits without a result is a failure', async () => {
  const spawnImpl = () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    setImmediate(() => {
      child.stdout.end('only logs\n')
      child.stderr.end()
      child.emit('close', 0)
    })
    return child
  }
  await assert.rejects(
    () => runExportedInstaller({ source: '/x', commit: NEW_COMMIT, spawnImpl, forward: () => {} }),
    /without a result/,
  )
})

test('the poller notices when its own code changes on disk', async (context) => {
  const directory = await tempDir(context, 'ensync-updater-code-')
  const file = join(directory, 'continuous-update.mjs')
  await writeFile(file, 'v1')
  const before = await updaterCodeFingerprint([file])
  assert.equal(await updaterCodeFingerprint([file]), before)
  await writeFile(file, 'v2')
  assert.notEqual(await updaterCodeFingerprint([file]), before)
})
