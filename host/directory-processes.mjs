import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve, sep } from 'node:path'

const execFile = promisify(execFileCallback)

/**
 * Processes whose current working directory is `directory` or inside it.
 *
 * A chat can leave a dev server or watcher running in its worktree (`npm run
 * dev &`, `next dev`, `tsx serve.ts`). Its parent shell exits, so it is
 * reparented to launchd and no job owns it any more. Removing the worktree
 * underneath it does not stop it: it keeps its port and memory for days.
 * The working directory is the one reliable link back to the chat.
 *
 * POSIX only (lsof). Returns [] when lsof is unavailable or fails, so a
 * missing tool never blocks a retirement.
 */
export async function processesInDirectory(directory, options = {}) {
  if ((options.platform ?? process.platform) === 'win32') return []
  const root = resolve(directory)
  let stdout
  try {
    ({ stdout } = await execFile('lsof', ['-n', '-P', '-w', '-d', 'cwd', '-F', 'pn'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10_000,
    }))
  } catch (error) {
    // lsof exits 1 when some processes could not be inspected but still prints the rest.
    if (typeof error?.stdout !== 'string' || !error.stdout) return []
    stdout = error.stdout
  }
  const excluded = new Set([process.pid, process.ppid, ...(options.excludePids ?? [])])
  const pids = new Set()
  let pid = null
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && Number.isInteger(pid) && pid > 1 && !excluded.has(pid)) {
      const cwd = line.slice(1)
      if (cwd === root || cwd.startsWith(root.endsWith(sep) ? root : root + sep)) pids.add(pid)
    }
  }
  return [...pids]
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Stops every process working inside `directory`: SIGTERM, then SIGKILL for
 * whatever is still alive after `graceMs`. Returns the PIDs it signalled.
 */
export async function stopProcessesInDirectory(directory, options = {}) {
  const find = options.processesInDirectory ?? processesInDirectory
  const pids = await find(directory, options)
  if (pids.length === 0) return []
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
  }
  const deadline = Date.now() + (options.graceMs ?? 3_000)
  while (Date.now() < deadline && pids.some(alive)) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  for (const pid of pids) {
    if (!alive(pid)) continue
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
  return pids
}
