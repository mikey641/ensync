import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

/**
 * How the native shell starts the long-lived detached Host.
 *
 * A launch strategy is `async ({ executable, bootstrapPath, cwd, env,
 * stateFilePath, spawnImpl }) => ({ child, stop })`: `child` is a ChildProcess
 * when the shell owns the Host process directly (or null), and `stop()`
 * terminates a launch that never became healthy.
 */

export const LAUNCHD_HOST_LABEL_PREFIX = 'app.ensync.desktop.host.'
export const HOST_LAUNCH_FILE_ENV = 'ENSYNC_HOST_LAUNCH_FILE'

/** Default strategy: a detached child of the native shell (dev, tests, Windows). */
export async function spawnHostLaunch({ executable, bootstrapPath, cwd, env, spawnImpl = spawn }) {
  const child = spawnImpl(executable, [bootstrapPath], {
    cwd,
    env,
    detached: true,
    shell: false,
    stdio: 'ignore',
    windowsHide: true,
  })
  return { child }
}

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function launchAgentPlist({ label, programArguments, environment, workingDirectory }) {
  const strings = (values) => values.map((value) => `<string>${xmlEscape(value)}</string>`).join('')
  const env = Object.entries(environment)
    .map(([key, value]) => `<key>${xmlEscape(key)}</key><string>${xmlEscape(value)}</string>`)
    .join('')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${xmlEscape(label)}</string>`,
    `<key>ProgramArguments</key><array>${strings(programArguments)}</array>`,
    `<key>EnvironmentVariables</key><dict>${env}</dict>`,
    workingDirectory ? `<key>WorkingDirectory</key><string>${xmlEscape(workingDirectory)}</string>` : '',
    '<key>RunAtLoad</key><true/>',
    '<key>KeepAlive</key><false/>',
    // Chat runs the Host spawned must not be killed with its process group.
    '<key>AbandonProcessGroup</key><true/>',
    // The desktop waits on loopback HTTP, so XPC cannot promote this job on demand.
    // Standard throttles disk I/O under load, including the CLI login checks.
    '<key>ProcessType</key><string>Interactive</string>',
    '</dict></plist>',
    '',
  ].join('\n')
}

function runFile(file, args) {
  return new Promise((resolveRun, rejectRun) => {
    execFile(file, args, { timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) {
        error.message = `${file} ${args.join(' ')} failed: ${String(stderr || error.message).trim()}`
        rejectRun(error)
      } else {
        resolveRun(String(stdout))
      }
    })
  })
}

/** Labels of earlier Host jobs that launchd still lists but whose process has exited. */
export function exitedHostLabels(launchctlListOutput, prefix = LAUNCHD_HOST_LABEL_PREFIX) {
  return launchctlListOutput.split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length >= 3 && fields[0] === '-' && fields[2].startsWith(prefix))
    .map((fields) => fields[2])
}

/**
 * macOS packaged strategy: submit the Host as a one-shot per-user LaunchAgent so
 * launchd is its parent and TCC treats it (and every CLI run it spawns) as its
 * own responsible process, i.e. Ensync.app itself. A child of the window
 * instead stays attributed to that window: once the window quits or reloads,
 * TCC cannot resolve the responsible app and protected folders such as
 * ~/Downloads hang on an invisible prompt. launchd jobs are not registered with
 * LaunchServices, so this ELECTRON_RUN_AS_NODE process shows no Dock icon
 * (`open -n -a Ensync.app` would add a second one).
 *
 * The environment, including the Host auth token, goes through a 0600 file the
 * bootstrap reads and deletes on startup; neither argv nor the plist (also
 * removed once loaded) carries it.
 */
export function createLaunchdHostLaunch(options = {}) {
  const {
    launchctlPath = '/bin/launchctl',
    run = runFile,
    uid = process.getuid?.(),
    labelPrefix = LAUNCHD_HOST_LABEL_PREFIX,
  } = options
  if (!Number.isInteger(uid)) throw new TypeError('The launchd Host strategy requires a POSIX user id.')
  const domain = `gui/${uid}`

  return async function launchdHostLaunch({ executable, bootstrapPath, cwd, env, stateFilePath }) {
    if (!isAbsolute(stateFilePath)) throw new TypeError('Detached Host state path must be absolute.')
    // Best effort: forget earlier one-shot jobs whose Host has already exited.
    // Running jobs are never booted out, since that would stop their Host.
    try {
      for (const label of exitedHostLabels(await run(launchctlPath, ['list']), labelPrefix)) {
        await run(launchctlPath, ['bootout', `${domain}/${label}`]).catch(() => {})
      }
    } catch {
      // A failed listing must not block starting the Host.
    }

    const directory = dirname(stateFilePath)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const id = randomUUID()
    const label = `${labelPrefix}${id}`
    const launchFile = join(directory, `.host-launch-${id}.json`)
    const plistFile = join(directory, `.host-launch-${id}.plist`)
    const { ELECTRON_RUN_AS_NODE: runAsNode = '1', ...carried } = env
    await writeFile(launchFile, JSON.stringify({ version: 1, env: carried }), { encoding: 'utf8', mode: 0o600 })
    await chmod(launchFile, 0o600)
    await writeFile(plistFile, launchAgentPlist({
      label,
      programArguments: [executable, bootstrapPath],
      environment: { ELECTRON_RUN_AS_NODE: runAsNode, [HOST_LAUNCH_FILE_ENV]: launchFile },
      workingDirectory: cwd,
    }), { encoding: 'utf8', mode: 0o600 })

    try {
      await run(launchctlPath, ['bootstrap', domain, plistFile])
    } catch (error) {
      await rm(launchFile, { force: true })
      throw error
    } finally {
      // launchd keeps its own copy of a loaded job.
      await rm(plistFile, { force: true })
    }

    return {
      child: null,
      label,
      async stop() {
        // Booting out the unique job stops exactly the Host this launch started.
        await run(launchctlPath, ['bootout', `${domain}/${label}`]).catch(() => {})
        await rm(launchFile, { force: true })
      },
      async cleanup() {
        // The bootstrap deletes the file as soon as it starts; this covers a
        // Host that never got that far.
        await rm(launchFile, { force: true })
      },
    }
  }
}
