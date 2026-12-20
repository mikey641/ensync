import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  createLaunchdHostLaunch,
  exitedHostLabels,
  HOST_LAUNCH_FILE_ENV,
  launchAgentPlist,
  LAUNCHD_HOST_LABEL_PREFIX,
} from '../src/host-launch.mjs'
import { HostProcessController } from '../src/runtime.mjs'

const desktopRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const repositoryRoot = resolve(desktopRoot, '..')

function processIsAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function plistStrings(plist, key) {
  const match = plist.match(new RegExp(`<key>${key}</key><(array|dict)>(.*?)</\\1>`, 's'))
  return match ? [...match[2].matchAll(/<(?:key|string)>(.*?)<\/(?:key|string)>/g)].map((entry) => entry[1]) : []
}

test('only exited Ensync Host LaunchAgent jobs are cleaned up', () => {
  const output = [
    'PID\tStatus\tLabel',
    `-\t0\t${LAUNCHD_HOST_LABEL_PREFIX}old-exited`,
    `4242\t0\t${LAUNCHD_HOST_LABEL_PREFIX}still-running`,
    '-\t0\tcom.example.unrelated',
    '',
  ].join('\n')
  assert.deepEqual(exitedHostLabels(output), [`${LAUNCHD_HOST_LABEL_PREFIX}old-exited`])
})

test('the LaunchAgent plist escapes values and never respawns the Host', () => {
  const plist = launchAgentPlist({
    label: 'app.ensync.desktop.host.x',
    programArguments: ['/Applications/Ensync.app/Contents/MacOS/Ensync', '/tmp/a&b <c>.mjs'],
    environment: { ELECTRON_RUN_AS_NODE: '1' },
    workingDirectory: '/Users/someone',
  })
  assert.match(plist, /<string>\/tmp\/a&amp;b &lt;c&gt;\.mjs<\/string>/)
  assert.match(plist, /<key>KeepAlive<\/key><false\/>/)
  assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/)
})

test('the launchd strategy keeps secrets out of argv and the plist and removes the plist once loaded', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-launchd-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const calls = []
  let loadedPlist = null
  const launch = createLaunchdHostLaunch({
    uid: 501,
    run: async (file, args) => {
      calls.push([file, ...args])
      if (args[0] === 'list') return `-\t0\t${LAUNCHD_HOST_LABEL_PREFIX}stale\n77\t0\t${LAUNCHD_HOST_LABEL_PREFIX}live\n`
      if (args[0] === 'bootstrap') loadedPlist = await readFile(args[2], 'utf8')
      return ''
    },
  })

  const result = await launch({
    executable: '/Applications/Ensync.app/Contents/MacOS/Ensync',
    bootstrapPath: '/Applications/Ensync.app/Contents/Resources/desktop-host-bootstrap.mjs',
    cwd: '/Users/someone',
    env: { ELECTRON_RUN_AS_NODE: '1', ENSYNC_HOST_AUTH_TOKEN: 'secret-token', PATH: '/usr/bin' },
    stateFilePath: join(directory, 'daemon.json'),
  })

  assert.equal(result.child, null)
  assert.deepEqual(calls[1], ['/bin/launchctl', 'bootout', `gui/501/${LAUNCHD_HOST_LABEL_PREFIX}stale`])
  assert.ok(!calls.some((call) => call.includes(`gui/501/${LAUNCHD_HOST_LABEL_PREFIX}live`)))
  const bootstrapCall = calls.find((call) => call[1] === 'bootstrap')
  assert.equal(bootstrapCall[2], 'gui/501')
  await assert.rejects(access(bootstrapCall[3]), { code: 'ENOENT' })

  assert.doesNotMatch(loadedPlist, /secret-token/)
  assert.match(loadedPlist, /<key>ProcessType<\/key><string>Interactive<\/string>/,
    'the desktop waits on local HTTP, so launchd must schedule the Host as interactive')
  assert.deepEqual(plistStrings(loadedPlist, 'ProgramArguments'), [
    '/Applications/Ensync.app/Contents/MacOS/Ensync',
    '/Applications/Ensync.app/Contents/Resources/desktop-host-bootstrap.mjs',
  ])
  const environment = plistStrings(loadedPlist, 'EnvironmentVariables')
  assert.equal(environment[0], 'ELECTRON_RUN_AS_NODE')
  assert.equal(environment[2], HOST_LAUNCH_FILE_ENV)
  const launchFile = environment[3]
  assert.equal((await stat(launchFile)).mode & 0o777, 0o600)
  const carried = JSON.parse(await readFile(launchFile, 'utf8'))
  assert.equal(carried.env.ENSYNC_HOST_AUTH_TOKEN, 'secret-token')
  assert.equal(carried.env.ELECTRON_RUN_AS_NODE, undefined)

  await result.stop()
  assert.deepEqual(calls.at(-1), ['/bin/launchctl', 'bootout', `gui/501/${result.label}`])
  await assert.rejects(access(launchFile), { code: 'ENOENT' })
})

test('a failed launchctl bootstrap removes the secret launch file', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-launchd-fail-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  let launchFile = null
  const launch = createLaunchdHostLaunch({
    uid: 501,
    run: async (_file, args) => {
      if (args[0] === 'list') return ''
      launchFile = plistStrings(await readFile(args[2], 'utf8'), 'EnvironmentVariables')[3]
      throw new Error('Bootstrap failed: 5: Input/output error')
    },
  })
  await assert.rejects(launch({
    executable: process.execPath,
    bootstrapPath: '/x/bootstrap.mjs',
    cwd: directory,
    env: { ENSYNC_HOST_AUTH_TOKEN: 'secret' },
    stateFilePath: join(directory, 'daemon.json'),
  }), /Input\/output error/)
  await assert.rejects(access(launchFile), { code: 'ENOENT' })
})

test('a childless launch that never becomes healthy is stopped before the launch lock is released', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-childless-failed-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const stateFilePath = join(directory, 'daemon.json')
  const events = []
  const controller = new HostProcessController({
    bootstrapPath: resolve(desktopRoot, 'src', 'host-bootstrap.mjs'),
    hostEntryPath: resolve(repositoryRoot, 'host', 'server.mjs'),
    cwd: repositoryRoot,
    stateFilePath,
    journalFilePath: join(directory, 'jobs.json'),
    startupTimeoutMs: 50,
    launchStrategy: async () => ({
      child: null,
      stop: async () => {
        await access(`${stateFilePath}.launch-lock`)
        events.push('stop')
      },
      cleanup: async () => { events.push('cleanup') },
    }),
  })
  await assert.rejects(controller.start(), /did not become ready before the startup timeout/)
  assert.deepEqual(events, ['stop', 'cleanup'])
  assert.equal(controller.child, null)
  await assert.rejects(access(`${stateFilePath}.launch-lock`), { code: 'ENOENT' })
})

test('the bootstrap starts a real Host from the launchd launch file and deletes it', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-launchd-host-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const stateFilePath = join(directory, 'daemon.json')
  let hostProcess = null
  let launchFile = null
  // Simulate launchd: start exactly the plist's program and environment, with
  // none of the shell's environment inherited.
  const launchStrategy = createLaunchdHostLaunch({
    uid: process.getuid?.() ?? 501,
    run: async (_file, args) => {
      if (args[0] !== 'bootstrap') return ''
      const plist = await readFile(args[2], 'utf8')
      const [executable, ...programArgs] = plistStrings(plist, 'ProgramArguments')
      const pairs = plistStrings(plist, 'EnvironmentVariables')
      const env = {}
      for (let index = 0; index < pairs.length; index += 2) env[pairs[index]] = pairs[index + 1]
      launchFile = env[HOST_LAUNCH_FILE_ENV]
      hostProcess = spawn(executable, programArgs, {
        env, detached: true, stdio: 'ignore',
      })
      hostProcess.unref()
      return ''
    },
  })
  const controller = new HostProcessController({
    bootstrapPath: resolve(desktopRoot, 'src', 'host-bootstrap.mjs'),
    hostEntryPath: resolve(repositoryRoot, 'host', 'server.mjs'),
    cwd: repositoryRoot,
    executable: process.execPath,
    stateFilePath,
    journalFilePath: join(directory, 'jobs.json'),
    env: { ENSYNC_DEFAULT_PROJECT_PATH: repositoryRoot, ENSYNC_HOST_IDLE_SHUTDOWN_MS: '250' },
    launchStrategy,
  })
  context.after(() => { if (hostProcess?.pid && processIsAlive(hostProcess.pid)) process.kill(hostProcess.pid, 'SIGKILL') })

  try {
    const connection = await controller.start()
    assert.equal(connection.reused, false)
    assert.equal(controller.child, null)
    const descriptor = JSON.parse(await readFile(stateFilePath, 'utf8'))
    assert.equal(descriptor.pid, hostProcess.pid)
    await assert.rejects(access(launchFile), { code: 'ENOENT' })
    const response = await fetch(`http://127.0.0.1:${connection.port}/api/health`, {
      headers: { Authorization: `Bearer ${descriptor.token}` },
    })
    assert.equal(response.status, 200)
  } finally {
    await controller.release()
  }
})

test('the bootstrap rejects a malformed launch file and still deletes it', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-launch-file-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const launchFile = join(directory, 'launch.json')
  await writeFile(launchFile, JSON.stringify({ version: 2 }), { mode: 0o600 })
  const exit = await new Promise((resolveExit) => {
    const child = spawn(process.execPath, [resolve(desktopRoot, 'src', 'host-bootstrap.mjs')], {
      env: { PATH: process.env.PATH, [HOST_LAUNCH_FILE_ENV]: launchFile },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('exit', (code) => resolveExit({ code, stderr }))
  })
  assert.notEqual(exit.code, 0)
  assert.match(exit.stderr, /ENSYNC_HOST_LAUNCH_FILE is invalid/)
  await assert.rejects(access(launchFile), { code: 'ENOENT' })
})
