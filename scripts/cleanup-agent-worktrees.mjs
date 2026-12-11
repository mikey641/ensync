#!/usr/bin/env node
/**
 * One-time cleanup of the conversation worktree backlog under Ensync's
 * agent-workspace pool. DRY RUN by default: it only reports. With `--apply`
 * it removes the worktrees that are clean and fully landed, keeping every
 * branch, so a chat that gets a new message restores its worktree.
 *
 *   node scripts/cleanup-agent-worktrees.mjs [--root <pool>] [--json] [--apply]
 *
 * A worktree is "safe" only when: no Host job for its chat is running or
 * queued, no landing for its branch is pending, `git status` is empty, no
 * merge/rebase is in progress, and its branch tip is contained in the
 * branch it lands into. Everything else is reported and left alone.
 */
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runGit } from '../host/git.mjs'
import { conversationBranchName, ProjectIsolationService } from '../host/project-isolation.mjs'

const ENSYNC_STATE = join(homedir(), 'Library', 'Application Support', 'Ensync')
const DEFAULT_ROOT = join(ENSYNC_STATE, 'agent-workspaces-v1')
const JOB_JOURNAL = join(ENSYNC_STATE, 'ensync-host-jobs-v1.json')
const LANDING_JOURNAL = join(ENSYNC_STATE, 'landing-journal.json')
const TERMINAL_JOB_STATES = new Set(['completed', 'failed', 'cancelled'])
const CONVERSATION_BRANCH = /^ensync\/chat-[a-f0-9]{24}$/

export const CATEGORIES = Object.freeze({
  safe: 'clean and landed (safe to remove)',
  unlanded: 'clean, but has commits not in its target branch',
  dirty: 'uncommitted changes (or a merge/rebase in progress)',
  running: 'belongs to a chat with a running or queued job',
  landingPending: 'a landing for its branch is still pending',
  missing: 'registered, but the directory is gone',
  other: 'could not be classified (see reason)',
})

function journalPayload(document) {
  return typeof document?.payload === 'string' ? JSON.parse(document.payload) : document?.payload
}

/** Branches of chats whose Host job is not terminal. Unreadable fails closed. */
export async function busyConversationBranches(journalPath = JOB_JOURNAL) {
  let payload
  try {
    payload = journalPayload(JSON.parse(await readFile(journalPath, 'utf8')))
  } catch (error) {
    if (error?.code === 'ENOENT') return { branches: new Set(), unknown: false }
    return { branches: new Set(), unknown: true }
  }
  if (!Array.isArray(payload?.jobs)) return { branches: new Set(), unknown: true }
  const branches = new Set()
  for (const job of payload.jobs) {
    if (TERMINAL_JOB_STATES.has(job?.state)) continue
    const key = job?.workspaceKey ?? job?.request?.workspaceKey
    try {
      branches.add(conversationBranchName(key))
    } catch {
      // A job without a usable key cannot be matched; it blocks nothing.
    }
  }
  return { branches, unknown: false }
}

export async function pendingLandingBranches(journalPath = LANDING_JOURNAL) {
  try {
    const payload = journalPayload(JSON.parse(await readFile(journalPath, 'utf8')))
    return new Set((payload?.items ?? [])
      .filter((item) => item?.state !== 'landed' && typeof item?.branch === 'string')
      .map((item) => item.branch))
  } catch (error) {
    if (error?.code === 'ENOENT') return new Set()
    return null
  }
}

/** The main repositories that own worktrees in the pool. */
export async function poolRepositories(root) {
  const workspaces = join(root, 'workspaces')
  const repositories = new Map()
  let projects = []
  try {
    projects = await readdir(workspaces)
  } catch {
    return []
  }
  for (const project of projects.sort()) {
    const projectDirectory = join(workspaces, project)
    const candidates = []
    for (const level of ['ensync', '.']) {
      try {
        for (const name of await readdir(join(projectDirectory, level))) {
          if (!name.endsWith('.toml')) candidates.push(join(projectDirectory, level, name))
        }
      } catch {
        // Not every pool level exists.
      }
    }
    for (const candidate of candidates) {
      try {
        if (!(await stat(candidate)).isDirectory()) continue
      } catch {
        continue
      }
      const common = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: candidate,
        allowFailure: true,
      })
      const commonDirectory = common.stdout.trim()
      if (common.exitCode !== 0 || !isAbsolute(commonDirectory)) continue
      const repositoryPath = basename(commonDirectory) === '.git' ? dirname(commonDirectory) : null
      if (repositoryPath) repositories.set(await realpath(repositoryPath).catch(() => repositoryPath), project)
      break
    }
  }
  return [...repositories].map(([repositoryPath, project]) => ({ repositoryPath, project }))
}

function parseWorktrees(value) {
  const worktrees = []
  let current = null
  for (const line of String(value ?? '').split(/\r?\n/)) {
    if (!line) {
      if (current) worktrees.push(current)
      current = null
      continue
    }
    const separator = line.indexOf(' ')
    const field = separator === -1 ? line : line.slice(0, separator)
    const fieldValue = separator === -1 ? true : line.slice(separator + 1)
    if (field === 'worktree') {
      if (current) worktrees.push(current)
      current = { path: fieldValue, branch: null, prunable: false }
    } else if (current && field === 'branch') current.branch = String(fieldValue).replace(/^refs\/heads\//, '')
    else if (current && field === 'prunable') current.prunable = true
  }
  if (current) worktrees.push(current)
  return worktrees
}

function categoryFor(reason) {
  switch (reason) {
    case 'landed': return 'safe'
    case 'unlanded_commits': return 'unlanded'
    case 'dirty':
    case 'operation_in_progress': return 'dirty'
    case 'job_running': return 'running'
    case 'landing_pending': return 'landingPending'
    case 'worktree_missing': return 'missing'
    default: return 'other'
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index], index)
    }
  }))
  return results
}

export async function surveyRepository({
  repositoryPath,
  root,
  isolation,
  busyBranches,
  landingBranches,
  apply = false,
  recheckBusy = async () => new Set(),
  concurrency = 6,
}) {
  const managedRoot = await realpath(root).catch(() => resolve(root))
  const list = await runGit(['worktree', 'list', '--porcelain'], { cwd: repositoryPath })
  const all = parseWorktrees(list.stdout)
  const pool = all.filter((worktree) => String(worktree.path).startsWith(`${managedRoot}/`) || String(worktree.path).startsWith(`${resolve(root)}/`))
  const conversations = pool.filter((worktree) => CONVERSATION_BRANCH.test(worktree.branch ?? ''))
  const entries = await mapLimit(conversations, concurrency, async (worktree) => {
    const base = { branch: worktree.branch, path: worktree.path }
    if (busyBranches.has(worktree.branch)) return { ...base, category: 'running', reason: 'job_running' }
    if (worktree.prunable) return { ...base, category: 'missing', reason: 'worktree_missing' }
    let verdict
    try {
      verdict = await isolation.describeLandedWorkspace({
        repositoryPath,
        branch: worktree.branch,
        landingPending: (branch) => landingBranches === null || landingBranches.has(branch),
      })
    } catch (error) {
      return { ...base, category: 'other', reason: error instanceof Error ? error.message : String(error) }
    }
    return { ...base, category: categoryFor(verdict.reason), reason: verdict.reason, target: verdict.target ?? null }
  })

  if (apply) {
    for (const entry of entries.filter((candidate) => candidate.category === 'safe')) {
      // A chat may have started since the survey: look again right before.
      if ((await recheckBusy()).has(entry.branch)) {
        entry.category = 'running'
        entry.reason = 'job_running'
        continue
      }
      const result = await isolation.retireLandedWorkspace({
        repositoryPath,
        branch: entry.branch,
        landingPending: (branch) => landingBranches === null || landingBranches.has(branch),
      })
      entry.removed = result.removed
      if (!result.removed) entry.reason = result.reason
    }
  }

  const counts = Object.fromEntries(Object.keys(CATEGORIES).map((key) => [key, 0]))
  for (const entry of entries) counts[entry.category] += 1
  return {
    repositoryPath,
    registeredWorktrees: all.length,
    poolWorktrees: pool.length,
    conversationWorktrees: conversations.length,
    nonConversationPoolWorktrees: pool.length - conversations.length,
    counts,
    removed: entries.filter((entry) => entry.removed).length,
    entries,
  }
}

function parseArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : null
  }
  return {
    root: resolve(value('--root') ?? DEFAULT_ROOT),
    apply: argv.includes('--apply'),
    json: argv.includes('--json'),
    repository: value('--repository'),
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const busy = await busyConversationBranches()
  if (busy.unknown && args.apply) {
    throw new Error('The Host job journal could not be read, so running chats cannot be excluded. Nothing was removed.')
  }
  const landingBranches = await pendingLandingBranches()
  if (landingBranches === null && args.apply) {
    throw new Error('The landing journal could not be read, so pending landings cannot be excluded. Nothing was removed.')
  }
  const isolation = new ProjectIsolationService({ rootPath: args.root, autoInitializeGit: false })
  let repositories = await poolRepositories(args.root)
  if (args.repository) {
    const wanted = await realpath(args.repository)
    repositories = repositories.filter((repository) => repository.repositoryPath === wanted)
  }
  const reports = []
  for (const { repositoryPath, project } of repositories) {
    const report = await surveyRepository({
      repositoryPath,
      root: args.root,
      isolation,
      busyBranches: busy.branches,
      landingBranches,
      apply: args.apply,
      recheckBusy: async () => {
        const again = await busyConversationBranches()
        if (again.unknown) throw new Error('The Host job journal became unreadable; stopping before removing more.')
        return again.branches
      },
    })
    reports.push({ project, ...report })
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ mode: args.apply ? 'apply' : 'dry-run', root: args.root, reports }, null, 2)}\n`)
    return
  }
  console.log(`${args.apply ? 'APPLY' : 'DRY RUN (nothing removed)'} — pool ${args.root}`)
  const totals = Object.fromEntries(Object.keys(CATEGORIES).map((key) => [key, 0]))
  for (const report of reports) {
    console.log(`\n${report.project}  (${report.repositoryPath})`)
    console.log(`  conversation worktrees: ${report.conversationWorktrees} (pool total ${report.poolWorktrees}, repository total ${report.registeredWorktrees})`)
    for (const [key, label] of Object.entries(CATEGORIES)) {
      if (report.counts[key] > 0) console.log(`  ${String(report.counts[key]).padStart(5)}  ${label}`)
      totals[key] += report.counts[key]
    }
    if (args.apply) console.log(`  removed: ${report.removed}`)
  }
  console.log('\nAll projects:')
  for (const [key, label] of Object.entries(CATEGORIES)) console.log(`  ${String(totals[key]).padStart(5)}  ${label}`)
  if (!args.apply) console.log('\nRe-run with --apply to remove only the "safe" worktrees (branches are kept).')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[cleanup-agent-worktrees] ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  })
}
