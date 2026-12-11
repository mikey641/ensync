/**
 * Retires conversation worktrees whose work has landed, so the managed
 * agent-workspace pool does not grow by one checkout per chat forever. It only
 * ever calls ProjectIsolationService.retireLandedWorkspaces, which keeps the
 * branch and refuses dirty, unlanded, pending or in-use worktrees; the next
 * message in a retired chat restores its worktree from the branch.
 */
const DEFAULT_INTERVAL_MS = 60 * 60_000
const DEFAULT_FIRST_RUN_MS = 10 * 60_000
const DEFAULT_IDLE_MS = 12 * 60 * 60_000

export function landingPendingFor(items) {
  const pending = new Set(
    (Array.isArray(items) ? items : [])
      .filter((item) => item && item.state !== 'landed' && typeof item.branch === 'string')
      .map((item) => item.branch),
  )
  return (branch) => pending.has(branch)
}

export function createWorktreeJanitor({
  isolation,
  journal,
  intervalMs = DEFAULT_INTERVAL_MS,
  firstRunMs = DEFAULT_FIRST_RUN_MS,
  idleMs = DEFAULT_IDLE_MS,
  log = (message) => console.log(message),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let timer = null
  let running = null
  let stopped = false

  async function runOnce() {
    if (running) return running
    running = (async () => {
      const items = await journal.load()
      const repositories = [...new Set(items.map((item) => item?.repositoryPath).filter((path) => typeof path === 'string'))]
      const summary = []
      for (const repositoryPath of repositories) {
        if (stopped) break
        // Re-read per repository: a landing queued meanwhile must count.
        const landingPending = landingPendingFor(await journal.load())
        const results = await isolation.retireLandedWorkspaces({ repositoryPath, idleMs, landingPending })
        const removed = results.filter((result) => result.removed)
        if (removed.length > 0) {
          log(`Ensync retired ${removed.length} landed conversation worktree(s) in ${repositoryPath}; their branches are kept.`)
        }
        summary.push({ repositoryPath, results })
      }
      return summary
    })()
    try {
      return await running
    } finally {
      running = null
    }
  }

  function schedule(delayMs) {
    if (stopped) return
    timer = setTimer(async () => {
      try {
        await runOnce()
      } catch (error) {
        log(`Ensync worktree cleanup failed: ${error instanceof Error ? error.message : error}`)
      }
      schedule(intervalMs)
    }, delayMs)
    timer?.unref?.()
  }

  return {
    start() {
      stopped = false
      if (!timer) schedule(firstRunMs)
    },
    stop() {
      stopped = true
      if (timer) clearTimer(timer)
      timer = null
    },
    runOnce,
  }
}
