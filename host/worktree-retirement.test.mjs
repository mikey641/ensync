import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { ProjectIsolationService } from './project-isolation.mjs'
import { createWorktreeJanitor, landingPendingFor } from './worktree-janitor.mjs'
import { busyConversationBranches, surveyRepository } from '../scripts/cleanup-agent-worktrees.mjs'

const execFileAsync = promisify(execFile)

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' },
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout.trim()
}

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), 'ensync-worktree-retire-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repository = join(root, 'repository')
  const workspaceRoot = join(root, 'pool')
  await mkdir(repository)
  await git(repository, ['init', '-b', 'main'])
  await git(repository, ['config', 'user.name', 'Ensync Test'])
  await git(repository, ['config', 'user.email', 'ensync-test@example.invalid'])
  await writeFile(join(repository, 'README.md'), '# project\n')
  await writeFile(join(repository, '.gitignore'), 'node_modules/\n')
  await git(repository, ['add', '.'])
  await git(repository, ['commit', '-m', 'initial'])
  return { root, repository, workspaceRoot, isolation: new ProjectIsolationService({ rootPath: workspaceRoot }) }
}

/** One chat turn that commits a file, then lands it into main. */
async function landedChat(current, key, file = 'feature.txt') {
  const lease = await current.isolation.acquire(current.repository, key)
  await writeFile(join(lease.workspace.projectPath, file), `${key}\n`)
  await current.isolation.commitAgentWork(lease.workspace, { outcome: 'completed' })
  await lease.release()
  await git(current.repository, ['merge', '--no-ff', '-m', `land ${key}`, lease.workspace.branch])
  return lease.workspace
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

test('a landed, clean, idle chat worktree is retired with its branch kept, and the next message restores it', async (context) => {
  const current = await fixture(context)
  const workspace = await landedChat(current, 'chat:landed')
  // Ignored build output does not count as unsaved work.
  await mkdir(join(workspace.repositoryPath, 'node_modules'))
  await writeFile(join(workspace.repositoryPath, 'node_modules', 'cache.js'), '//\n')

  const retired = await current.isolation.retireLandedWorkspace({ repositoryPath: current.repository, branch: workspace.branch })
  assert.equal(retired.removed, true)
  assert.equal(await exists(workspace.repositoryPath), false)
  assert.equal(await git(current.repository, ['rev-parse', '--verify', workspace.branch]).then(Boolean), true)
  assert.doesNotMatch(await git(current.repository, ['worktree', 'list', '--porcelain']), new RegExp(workspace.branch))

  const resumed = await current.isolation.acquire(current.repository, 'chat:landed')
  assert.equal(resumed.workspace.reused, true)
  assert.equal(resumed.workspace.branch, workspace.branch)
  assert.equal(resumed.workspace.repositoryPath, workspace.repositoryPath)
  assert.equal(await readFile(join(resumed.workspace.projectPath, 'feature.txt'), 'utf8'), 'chat:landed\n')
  assert.equal(await git(resumed.workspace.repositoryPath, ['symbolic-ref', 'HEAD']), `refs/heads/${workspace.branch}`)
  // The restored chat keeps landing into main.
  await writeFile(join(resumed.workspace.projectPath, 'more.txt'), 'second turn\n')
  const snapshot = await current.isolation.commitAgentWork(resumed.workspace, { outcome: 'completed' })
  assert.equal(snapshot.committed, true)
  await resumed.release()
  await git(current.repository, ['merge', '--no-ff', '-m', 'land again', workspace.branch])
  assert.equal(await readFile(join(current.repository, 'more.txt'), 'utf8'), 'second turn\n')
})

test('a restored chat picks up target commits that landed while it had no worktree', async (context) => {
  const current = await fixture(context)
  const workspace = await landedChat(current, 'chat:behind')
  await current.isolation.retireLandedWorkspace({ repositoryPath: current.repository, branch: workspace.branch })
  await writeFile(join(current.repository, 'later.txt'), 'landed by another chat\n')
  await git(current.repository, ['add', 'later.txt'])
  await git(current.repository, ['commit', '-m', 'later'])

  const resumed = await current.isolation.acquire(current.repository, 'chat:behind')
  assert.equal(await readFile(join(resumed.workspace.projectPath, 'later.txt'), 'utf8'), 'landed by another chat\n')
  await resumed.release()
})

test('a worktree directory deleted by hand is restored from its branch', async (context) => {
  const current = await fixture(context)
  const workspace = await landedChat(current, 'chat:deleted')
  await rm(workspace.repositoryPath, { recursive: true, force: true })

  const resumed = await current.isolation.acquire(current.repository, 'chat:deleted')
  assert.equal(resumed.workspace.reused, true)
  assert.equal(await readFile(join(resumed.workspace.projectPath, 'feature.txt'), 'utf8'), 'chat:deleted\n')
  await resumed.release()
})

test('dirty, unlanded, in-use and landing-pending worktrees are never retired', async (context) => {
  const current = await fixture(context)

  const dirty = await landedChat(current, 'chat:dirty', 'dirty.txt')
  await writeFile(join(dirty.projectPath, 'scratch.txt'), 'unsaved\n')
  assert.deepEqual(
    await current.isolation.retireLandedWorkspace({ repositoryPath: current.repository, branch: dirty.branch }),
    { removed: false, reason: 'dirty' },
  )

  const lease = await current.isolation.acquire(current.repository, 'chat:unlanded')
  await writeFile(join(lease.workspace.projectPath, 'unlanded.txt'), 'not merged\n')
  await current.isolation.commitAgentWork(lease.workspace, { outcome: 'completed' })
  assert.equal(
    (await current.isolation.retireLandedWorkspace({ repositoryPath: current.repository, branch: lease.workspace.branch })).reason,
    'job_running',
  )
  await lease.release()
  assert.equal(
    (await current.isolation.retireLandedWorkspace({ repositoryPath: current.repository, branch: lease.workspace.branch })).reason,
    'unlanded_commits',
  )

  const pending = await landedChat(current, 'chat:pending', 'pending.txt')
  assert.equal(
    (await current.isolation.retireLandedWorkspace({
      repositoryPath: current.repository,
      branch: pending.branch,
      landingPending: async (branch) => branch === pending.branch,
    })).reason,
    'landing_pending',
  )

  for (const workspace of [dirty, lease.workspace, pending]) assert.equal(await exists(workspace.repositoryPath), true)
  assert.equal(
    (await current.isolation.retireLandedWorkspace({ repositoryPath: current.repository, branch: 'main' })).reason,
    'not_a_conversation_branch',
  )
})

test('the sweep keeps recently active chats and retires idle landed ones', async (context) => {
  const current = await fixture(context)
  const workspace = await landedChat(current, 'chat:sweep')

  const fresh = await current.isolation.retireLandedWorkspaces({ repositoryPath: current.repository })
  assert.deepEqual(fresh, [{ branch: workspace.branch, removed: false, reason: 'recently_active' }])
  assert.equal(await exists(workspace.repositoryPath), true)

  const idle = await current.isolation.retireLandedWorkspaces({ repositoryPath: current.repository, idleMs: 0 })
  assert.equal(idle[0].removed, true)
  assert.equal(await exists(workspace.repositoryPath), false)
})

test('the janitor sweeps every repository in the landing journal and honours pending landings', async () => {
  const calls = []
  const logs = []
  const items = [
    { repositoryPath: '/repo/a', branch: 'ensync/chat-a', state: 'landed' },
    { repositoryPath: '/repo/a', branch: 'ensync/chat-b', state: 'queued' },
    { repositoryPath: '/repo/b', branch: 'ensync/chat-c', state: 'retry' },
  ]
  const janitor = createWorktreeJanitor({
    journal: { load: async () => items },
    isolation: {
      retireLandedWorkspaces: async ({ repositoryPath, landingPending }) => {
        calls.push([repositoryPath, landingPending('ensync/chat-a'), landingPending('ensync/chat-b')])
        return repositoryPath === '/repo/a' ? [{ branch: 'ensync/chat-a', removed: true }] : []
      },
    },
    log: (line) => logs.push(line),
  })
  await janitor.runOnce()
  assert.deepEqual(calls, [['/repo/a', false, true], ['/repo/b', false, true]])
  assert.equal(logs.length, 1)
  assert.equal(landingPendingFor(items)('ensync/chat-c'), true)
})

test('backlog survey classifies worktrees and removes only safe ones when applied', async (context) => {
  const current = await fixture(context)
  const safe = await landedChat(current, 'chat:safe')
  const dirty = await landedChat(current, 'chat:survey-dirty', 'd.txt')
  await writeFile(join(dirty.projectPath, 'wip.txt'), 'wip\n')
  const unlanded = await current.isolation.acquire(current.repository, 'chat:survey-unlanded')
  await writeFile(join(unlanded.workspace.projectPath, 'u.txt'), 'u\n')
  await current.isolation.commitAgentWork(unlanded.workspace, { outcome: 'completed' })
  await unlanded.release()
  const running = await landedChat(current, 'chat:survey-running', 'r.txt')
  const scriptIsolation = new ProjectIsolationService({ rootPath: current.workspaceRoot, autoInitializeGit: false })

  const options = {
    repositoryPath: await git(current.repository, ['rev-parse', '--show-toplevel']),
    root: current.workspaceRoot,
    isolation: scriptIsolation,
    busyBranches: new Set([running.branch]),
    landingBranches: new Set(),
  }
  const dryRun = await surveyRepository(options)
  assert.deepEqual(
    Object.fromEntries(Object.entries(dryRun.counts).filter(([, count]) => count > 0)),
    { safe: 1, unlanded: 1, dirty: 1, running: 1 },
  )
  assert.equal(dryRun.removed, 0)
  for (const workspace of [safe, dirty, unlanded.workspace, running]) assert.equal(await exists(workspace.repositoryPath), true)

  // A job that starts between the survey and the removal blocks it.
  const blocked = await surveyRepository({ ...options, apply: true, recheckBusy: async () => new Set([safe.branch]) })
  assert.equal(blocked.removed, 0)
  assert.equal(await exists(safe.repositoryPath), true)

  const applied = await surveyRepository({ ...options, apply: true })
  assert.equal(applied.removed, 1)
  assert.equal(await exists(safe.repositoryPath), false)
  for (const workspace of [dirty, unlanded.workspace, running]) assert.equal(await exists(workspace.repositoryPath), true)
})

test('running-job branches come from non-terminal Host jobs; an unreadable journal is reported', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ensync-job-journal-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const journal = join(root, 'jobs.json')
  await writeFile(journal, JSON.stringify({ version: 1, payload: { jobs: [
    { state: 'running', workspaceKey: 'chat:busy' },
    { state: 'completed', workspaceKey: 'chat:done' },
  ] } }))
  const busy = await busyConversationBranches(journal)
  assert.equal(busy.unknown, false)
  assert.equal(busy.branches.size, 1)
  await writeFile(journal, '{not json')
  assert.equal((await busyConversationBranches(journal)).unknown, true)
})

test('a branch from an older build without a saved target is judged against the checked-out branch', async (context) => {
  const current = await fixture(context)
  const workspace = await landedChat(current, 'chat:legacy')
  await git(current.repository, ['config', '--unset', `branch.${workspace.branch}.ensyncTargetBranch`])
  const retired = await current.isolation.retireLandedWorkspace({ repositoryPath: current.repository, branch: workspace.branch })
  assert.equal(retired.removed, true)
})

test('retiring a worktree stops a dev server the chat left running inside it', async (context) => {
  const { spawn } = await import('node:child_process')
  const current = await fixture(context)
  const workspace = await landedChat(current, 'chat:server')
  // Detached like `npm run dev &`: no job owns it once its shell exits. It
  // exits on its own after 20 s so a failing run cannot leak it.
  const server = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000);setTimeout(()=>process.exit(0),20000)'], {
    cwd: workspace.repositoryPath,
    detached: true,
    stdio: 'ignore',
  })
  server.unref()
  context.after(() => { try { process.kill(server.pid, 'SIGKILL') } catch {} })
  const exited = new Promise((resolveExit) => server.once('exit', resolveExit))

  const retired = await current.isolation.retireLandedWorkspace({ repositoryPath: current.repository, branch: workspace.branch })
  assert.equal(retired.removed, true)
  assert.ok(retired.stoppedPids.includes(server.pid))
  await exited
  assert.throws(() => process.kill(server.pid, 0))
})
