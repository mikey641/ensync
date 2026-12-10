/**
 * Install (or reinstall) the continuous-update LaunchAgent on this Mac.
 *
 * Every Mac that runs Ensync should follow the same source: GitHub's main.
 * This writes the user LaunchAgent `app.ensync.continuous-update` for this
 * checkout and this Node, then (re)loads it, so a second machine is set up with
 * one command instead of a hand-copied plist.
 *
 * Usage:
 *   npm --prefix desktop run continuous-update:install
 *   npm --prefix desktop run continuous-update:install -- --dry-run   # print the plist only
 */
import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { APP_BUNDLE, DESKTOP_ROOT, REPO_ROOT, pathExists } from './app-bundle-update.mjs'

const execFile = promisify(execFileCallback)
export const LABEL = 'app.ensync.continuous-update'

const xml = (value) => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')

/** The LaunchAgent property list for one checkout and one Node binary. */
export function launchAgentPlist({ node, repoRoot, logFile, path }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(join(repoRoot, 'desktop', 'scripts', 'continuous-update.mjs'))}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(path)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logFile)}</string>
  <key>WorkingDirectory</key>
  <string>${xml(repoRoot)}</string>
</dict>
</plist>
`
}

/**
 * Homebrew runs Node from a versioned Cellar directory that the next
 * `brew upgrade` deletes; its `opt/<formula>` link survives upgrades.
 */
export async function stableNodePath(execPath, exists = pathExists) {
  const match = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath)
  if (!match) return execPath
  const linked = `${match[1]}/opt/${match[2]}/bin/node`
  return await exists(linked) ? linked : execPath
}

async function main() {
  if (process.platform !== 'darwin') {
    console.error('The continuous-update LaunchAgent is macOS only.')
    process.exit(1)
  }
  const dryRun = process.argv.includes('--dry-run')
  const home = homedir()
  const node = await stableNodePath(process.execPath)
  const logFile = join(home, '.ensync', 'continuous-update.log')
  const path = [...new Set([
    dirname(node),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ])].join(':')
  const plist = launchAgentPlist({ node, repoRoot: REPO_ROOT, logFile, path })

  if (dryRun) {
    process.stdout.write(plist)
    return
  }

  try {
    const { stdout } = await execFile('git', ['remote', 'get-url', 'origin'], { cwd: REPO_ROOT, encoding: 'utf8' })
    console.log(`Following ${stdout.trim()} main.`)
  } catch {
    console.warn('This checkout has no `origin` remote, so the service will follow its local main only.')
  }
  if (!await pathExists(join(REPO_ROOT, 'node_modules')) || !await pathExists(join(DESKTOP_ROOT, 'node_modules'))) {
    console.warn('Dependencies are missing; run `npm install` and `npm --prefix desktop install` first.')
  }
  if (!await pathExists(APP_BUNDLE)) {
    console.warn(`${APP_BUNDLE} is not installed yet; the service waits until it is.`)
  }

  const agents = join(home, 'Library', 'LaunchAgents')
  const plistPath = join(agents, `${LABEL}.plist`)
  await mkdir(agents, { recursive: true })
  await mkdir(dirname(logFile), { recursive: true, mode: 0o700 })
  await writeFile(plistPath, plist)

  const domain = `gui/${userInfo().uid}`
  await execFile('launchctl', ['bootout', `${domain}/${LABEL}`]).catch(() => {})
  // `bootout` returns before the old job is gone; bootstrapping it meanwhile
  // fails with "5: Input/output error", so wait for the unload and retry.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await execFile('launchctl', ['bootstrap', domain, plistPath])
      break
    } catch (error) {
      if (attempt >= 20) throw error
      await new Promise((settle) => setTimeout(settle, 500))
    }
  }
  console.log(`Installed and started ${LABEL} (${plistPath}).`)
  console.log(`Log: ${logFile}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
