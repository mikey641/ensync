import { createServer } from 'node:http'
import { createWorktreeJanitor } from './worktree-janitor.mjs'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AccountSyncError, AccountSyncService } from './account-sync.mjs'
import { AgentConnectorError, AgentConnectorService, userDataDirectory } from './agent-connector.mjs'
import { AgentWorktreeClient, resolveAgentWorktreeExecutable } from './agent-worktree-client.mjs'
import {
  ChatAttachmentStore,
  MAX_STORED_ATTACHMENT_BYTES,
  probeAttachmentPaths,
} from './chat-attachments.mjs'
import { ChatImageError, ChatImageService } from './chat-images.mjs'
import { ChatRunError, ChatRunService, isHomeDirectory, redactTerminalText } from './chat.mjs'
import { ChatJobError, ChatJobService, DELIVERY_REPAIR_WORKSPACE_PREFIX } from './chat-jobs.mjs'
import { ChatJobJournal } from './chat-job-journal.mjs'
import { DaemonLeaseError } from './daemon-lifecycle.mjs'
import { GitWorkflowError, GitWorkflowService, runGit } from './git.mjs'
import { selectHostFallbackProvider, DEFAULT_FALLBACK_PROVIDER_ORDER } from './automatic-routing.mjs'
import { anchorLandingSnapshot, LandingCoordinator } from './landing-coordinator.mjs'
import { LandingIntegrator } from './landing-integrator.mjs'
import { LandingJournal } from './landing-journal.mjs'
import { DeliveryCoordinator, deliveryTurnIdentityFromCommitMessage } from './delivery-coordinator.mjs'
import { DeliveryJournal } from './delivery-journal.mjs'
import { VercelDeploymentAdapter } from './deployment-adapters.mjs'
import { readLocalFileForDisplay } from './local-file.mjs'
import { getProviderDefinition, isProviderId, ProviderStatusService } from './providers.mjs'
import { ProjectIsolationService } from './project-isolation.mjs'
import { ProjectInspectionService } from './projects.mjs'
import {
  SupportRepairError,
  SupportRepairService,
  supportRepairErrorPayload,
} from './support-repair.mjs'
import {
  remoteChatAdmissionCoordinate,
  RemoteSshError,
  RemoteSshService,
} from './remote-ssh.mjs'
import { SupportService, SupportValidationError } from './support.mjs'
import {
  ScheduledTaskService,
  defaultScheduledTaskConfigPath,
  runConnectorPlanWithRepair,
} from './scheduled-task.mjs'
import { SystemSpeechService } from './system-speech.mjs'
import { SyncBrokerHostWorker } from './sync-broker-host.mjs'
import { ConversationReplyWriter, outcomeFromTerminalEvent } from './conversation-reply-writer.mjs'
import { HostSecretStore } from './host-secret-store.mjs'
import { PhoneSyncService } from './phone-sync.mjs'
import { TelegramBridgeError, TelegramBridgeService } from './telegram.mjs'
import { TelegramChatRouter } from './telegram-router.mjs'
import { displayCommand, launchTerminalCommand } from './terminal.mjs'
import { getInstallCommand, hasInstallCommand } from './provider-install.mjs'
import { McpRegistryError, McpRegistryService } from './mcp-registry.mjs'
import { VirtualBoxError, VirtualBoxService } from './virtualbox.mjs'

const DEFAULT_PORT = 43_121
const LOOPBACK_HOST = '127.0.0.1'
const MAX_BODY_BYTES = 128 * 1024
const MAX_SYNC_BODY_BYTES = 9 * 1024 * 1024
const AUTOMATIC_UPDATE_DEDUPE_MS = 5 * 60 * 1_000

function selectRepairProvider(providers, priority, attempted = []) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  const used = new Set(attempted)
  const candidates = priority.map((id) => byId.get(id)).filter((provider) => (
    provider
    && !used.has(provider.id)
    && provider.installed === true
    && provider.connectionState === 'ready'
    && provider.routeKind === 'subscription'
    && provider.chatExecution === 'supported'
    && provider.authentication?.state === 'authenticated'
  ))
  return candidates.find((provider) => {
    const usedPercent = provider.usage?.usedPercent
    return typeof usedPercent === 'number' && usedPercent < 100
  }) ?? candidates.find((provider) => typeof provider.usage?.usedPercent !== 'number') ?? null
}

function isAllowedOrigin(origin) {
  if (!origin) return true
  try {
    const url = new URL(origin)
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

function bearerAuthorized(header, expected) {
  if (!expected) return true
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice(7), 'utf8')
  const wanted = Buffer.from(expected, 'utf8')
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

/**
 * Push a branch to origin with a no-force policy. If the remote has diverged
 * (non-fast-forward rejection), fetch the remote, merge its changes into the
 * local branch, and retry the push. If the merge conflicts, abort and throw
 * so the landing coordinator logs the failure — never force-push.
 */
async function autoPushToOrigin(repositoryPath, targetBranch, gitExecutable) {
  const pushArgs = ['push', '--no-verify', 'origin', targetBranch]
  const pushOpts = { cwd: repositoryPath, gitExecutable, timeoutMs: 60_000 }
  let result = await runGit(pushArgs, pushOpts)
  if (result.exitCode !== 0) {
    const stderr = result.stderr?.trim() || ''
    if (/(?:fetch first|non-fast-forward|rejected)/.test(stderr)) {
    await runGit(['fetch', 'origin', targetBranch], {
      cwd: repositoryPath, gitExecutable, timeoutMs: 60_000,
    })
    const mergeResult = await runGit(['merge', '--no-edit', `origin/${targetBranch}`], {
      cwd: repositoryPath, gitExecutable, timeoutMs: 60_000,
    })
    if (mergeResult.exitCode !== 0) {
      await runGit(['merge', '--abort'], {
        cwd: repositoryPath, gitExecutable, timeoutMs: 10_000,
      })
      throw new Error(`Could not auto-push: origin/${targetBranch} diverged and the merge had conflicts. ${mergeResult.stderr?.trim() || ''}`)
    }
      result = await runGit(pushArgs, pushOpts)
    }
  }
  if (result.exitCode !== 0) {
    throw new Error(result.stderr?.trim() || result.stdout?.trim() || `git push origin ${targetBranch} failed.`)
  }
  const head = await runGit(['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`], {
    cwd: repositoryPath, gitExecutable, timeoutMs: 10_000,
  })
  const sha = head.stdout?.trim()?.toLowerCase()
  if (head.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha ?? '')) {
    throw new Error('The pushed production branch head could not be verified.')
  }
  return sha
}

function responseHeaders(origin) {
  const headers = {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  }
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers.Vary = 'Origin'
  }
  return headers
}

function sendJson(response, statusCode, payload, origin) {
  if (response.destroyed || response.writableEnded) return
  response.writeHead(statusCode, responseHeaders(origin))
  response.end(JSON.stringify(payload))
}

function sendImage(response, image, origin) {
  if (response.destroyed || response.writableEnded) return
  const headers = {
    'Cache-Control': 'no-store',
    'Content-Length': String(image.size),
    'Content-Type': image.contentType,
    'X-Content-Type-Options': 'nosniff',
  }
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers.Vary = 'Origin'
  }
  response.writeHead(200, headers)
  const stream = createReadStream(image.path)
  const stop = () => stream.destroy()
  response.once('close', stop)
  stream.once('error', () => {
    response.removeListener('close', stop)
    if (!response.destroyed) response.destroy()
  })
  stream.once('end', () => response.removeListener('close', stop))
  stream.pipe(response)
}

function streamHeaders(origin) {
  return {
    ...responseHeaders(origin),
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  }
}

function sendStreamEvent(response, event) {
  if (!response.destroyed && !response.writableEnded) response.write(`${JSON.stringify(event)}\n`)
}

function chatJobErrorPayload(error) {
  if (error instanceof ChatRunError || error instanceof RemoteSshError) {
    return {
      message: error.message,
      code: error.code,
      status: error.status,
      safeToRetry: error.safeToRetry,
    }
  }
  return {
    message: error instanceof Error ? error.message : 'Unexpected Ensync Host error.',
    code: 'unexpected_host_error',
    status: 500,
    safeToRetry: false,
  }
}

function requestCancellation(request, response) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const abortOnClose = () => {
    if (!response.writableEnded) abort()
  }
  request.once('aborted', abort)
  response.once('close', abortOnClose)
  return {
    signal: controller.signal,
    dispose() {
      request.removeListener('aborted', abort)
      response.removeListener('close', abortOnClose)
    },
  }
}

function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      body += chunk
      if (body.length > maxBytes) {
        reject(new Error('Request body is too large.'))
        request.destroy()
      }
    })
    request.on('end', () => {
      if (!body) return resolve({})
      try {
        resolve(JSON.parse(body))
      } catch {
        reject(new Error('Request body must be valid JSON.'))
      }
    })
    request.on('error', reject)
  })
}

function readBinaryBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let received = 0
    request.on('data', (chunk) => {
      received += chunk.length
      if (received > maxBytes) {
        reject(new ChatRunError(
          'invalid_attachment',
          `Attachment uploads must stay under ${Math.floor(maxBytes / (1024 * 1024))} MB.`,
          413,
        ))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

function refreshRequested(url) {
  return ['1', 'true'].includes(url.searchParams.get('refresh')?.toLowerCase())
}

async function readGlobalRecentProjects(recentProjectsPath) {
  try {
    const raw = await readFile(recentProjectsPath, 'utf8')
    const parsed = JSON.parse(raw)
    const payload = typeof parsed.payload === 'string' ? JSON.parse(parsed.payload) : parsed.payload
    return Array.isArray(payload?.projects) ? payload.projects : []
  } catch {
    return []
  }
}

function boundedSshOwner(owner = {}) {
  return {
    jobId: typeof owner.jobId === 'string' && owner.jobId.length <= 128 ? owner.jobId : null,
    provider: typeof owner.provider === 'string' && owner.provider.length <= 128 ? owner.provider : null,
    targetKind: 'ssh',
    startedAt: typeof owner.startedAt === 'string' && owner.startedAt.length <= 64 ? owner.startedAt : null,
    providerProcessStarted: owner.providerProcessStarted === true,
    // SSH admission never grants local-native View or live Push authority.
    steerable: false,
    nativeWorkspaceId: null,
  }
}

function createSshChatAdmissions() {
  const retained = new Map()
  return async (request, owner) => {
    const coordinate = await remoteChatAdmissionCoordinate(request)
    const occupied = retained.get(coordinate)
    if (occupied) {
      return { disposition: 'occupied', owner: { ...occupied.owner } }
    }

    const token = Symbol('ssh-chat-admission')
    const record = { token, owner: boundedSshOwner(owner) }
    retained.set(coordinate, record)
    return {
      disposition: 'acquired',
      lease: {
        async updateOwner(patch = {}) {
          const current = retained.get(coordinate)
          if (current?.token !== token) return false
          current.owner = boundedSshOwner({ ...current.owner, ...patch })
          return true
        },
        async release() {
          const current = retained.get(coordinate)
          if (current?.token !== token) return false
          retained.delete(coordinate)
          return true
        },
      },
    }
  }
}

export function createEnsyncHost(options = {}) {
  const accountSync = options.accountSyncService ?? new AccountSyncService({
    baseUrl: options.accountSyncServiceUrl ?? process.env.ENSYNC_SYNC_SERVICE_URL ?? null,
  })
  const statuses = options.statusService ?? new ProviderStatusService()
  const recentProjectsPath = options.recentProjectsPath
    ?? join(userDataDirectory(), 'global-recent-projects-v1.json')
  let remoteClientDeviceId = null
  let remoteHostDeviceId = null
  const agentConnector = options.agentConnectorService ?? new AgentConnectorService({
    statusService: statuses,
    preferencesPath: options.connectorPreferencesPath,
  })
  const terminalLauncher = options.terminalLauncher ?? launchTerminalCommand
  const manualTerminal = process.platform === 'win32' ? 'PowerShell' : 'a terminal'
  const automaticUpdateLaunches = new Map()
  const providerUpdateLaunches = new Map()
  const projectIsolation = options.projectIsolationService ?? new ProjectIsolationService({
    rootPath: options.projectIsolationRoot,
    autoInitializeGit: options.autoInitializeGitRepositories
      ?? process.env.ENSYNC_AUTO_INIT_GIT !== '0',
  })
  const chatImages = options.chatImageService ?? new ChatImageService({
    workspaceRoot: options.projectIsolationRoot,
  })
  const landingStateRoot = options.landingStateRoot
    ?? (options.chatJobJournalPath ? dirname(options.chatJobJournalPath) : join(homedir(), '.ensync', 'landing-v1'))
  const landingJournal = options.landingJournal ?? new LandingJournal({
    filePath: options.landingJournalPath ?? join(landingStateRoot, 'landing-journal.json'),
  })
  // Hourly, retires conversation worktrees whose work landed and that were
  // idle for 12 h; started only by startEnsyncHost (the real Host).
  const worktreeJanitor = options.worktreeJanitor ?? createWorktreeJanitor({
    isolation: projectIsolation,
    journal: landingJournal,
  })
  let chats
  let deliveryCoordinator = null
  let landingIntegratorPromise = null
  const resolveLandingIntegrator = () => {
    if (options.landingIntegrator) return Promise.resolve(options.landingIntegrator)
    landingIntegratorPromise ??= (async () => {
      const client = options.agentWorktreeClient ?? new AgentWorktreeClient({
        executable: await resolveAgentWorktreeExecutable(),
        storagePath: options.agentWorktreeStoragePath ?? join(landingStateRoot, 'agent-worktree'),
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Ensync Agent',
          GIT_AUTHOR_EMAIL: 'agent@ensync.local',
          GIT_COMMITTER_NAME: 'Ensync Agent',
          GIT_COMMITTER_EMAIL: 'agent@ensync.local',
          GIT_EDITOR: 'true',
          GIT_MERGE_AUTOEDIT: 'no',
        },
      })
      return new LandingIntegrator({ client })
    })()
    return landingIntegratorPromise
  }
  const landingCoordinator = options.landingCoordinator ?? (options.chatService ? null : new LandingCoordinator({
    journal: landingJournal,
    anchorSnapshot: (input) => anchorLandingSnapshot(input),
    integrate: async (train, runtime = {}) => {
      const integrator = await resolveLandingIntegrator()
      return integrator.integrate(train, {
        signal: runtime.signal,
        resolveConflict: (details) => chats.resolveLandingConflict(details),
      })
    },
    onEvent: (event) => {
      deliveryCoordinator?.handleLandingEvent?.(event)
      if (event.type === 'landed') {
        console.log(`Ensync automatically landed ${event.item.branch} (FIFO ${event.item.completionSequence}).`)
      } else if (event.type === 'retry') {
        console.error(`Ensync will retry automatic landing for ${event.item.branch}: ${event.error}`)
      } else if (event.type === 'pushed') {
        console.log(`Ensync automatically pushed ${event.repositoryPath} to origin.`)
      } else if (event.type === 'push-failed') {
        console.error(`Ensync could not auto-push ${event.repositoryPath} to origin: ${event.error}`)
      }
    },
    push: async ({ repositoryPath, targetBranch }) => {
      return autoPushToOrigin(repositoryPath, targetBranch, options.gitExecutable)
    },
  }))

  // Periodic auto-push safety net: every 30s, check repositories that have
  // local commits ahead of their origin branch and push them. This catches
  // direct commits to main that bypass the landing queue (e.g. agent sessions
  // that commit on the worktree directly) and ensures origin never falls behind
  // local state.
  const autoPushInterval = setInterval(async () => {
    if (server.ensyncServices?.landingCoordinator?.hasActiveWork?.()) return
    const repos = new Set()
    for (const state of server.ensyncServices?.landingCoordinator?.repositories?.values?.() ?? []) {
      if (state.repositoryPath) repos.add(state.repositoryPath)
    }
    // Also check the default project path, all allowed project roots, and recent projects
    if (options.defaultProjectPath) repos.add(options.defaultProjectPath)
    for (const root of options.allowedProjectRoots ?? []) repos.add(root)
    try {
      const recentPath = join(homedir(), 'Library', 'Application Support', 'Ensync', 'global-recent-projects-v1.json')
      const raw = await readFile(recentPath, 'utf8')
      const parsed = JSON.parse(raw)
      const payload = typeof parsed.payload === 'string' ? JSON.parse(parsed.payload) : parsed.payload
      for (const project of payload?.projects ?? []) {
        if (project.path) repos.add(project.path)
      }
    } catch { /* file may not exist */ }
    for (const repoPath of repos) {
      try {
        const branchResult = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 5_000,
        })
        const branch = branchResult.stdout?.trim()
        if (!branch || branch === 'HEAD') continue // detached
        const aheadResult = await runGit(
          ['rev-list', '--count', `origin/${branch}..HEAD`],
          { cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 5_000 },
        )
        const ahead = Number(aheadResult.stdout?.trim() ?? '0')
        if (ahead > 0) {
          await autoPushToOrigin(repoPath, branch, options.gitExecutable)
          console.log(`Ensync auto-push safety net pushed ${ahead} commit(s) on ${branch} for ${repoPath}.`)
        }
      } catch {
        // Non-fatal: origin may not exist, branch may not be tracking, etc.
      }
    }
  }, 30_000)

  // Periodic stranded-branch recovery: every 60s, scan known repositories for
  // ensync/chat-* branches that have commits ahead of main but are not in the
  // landing journal. This catches branches where the enqueue at job-completion
  // failed (Host wasn't running, journal write error, etc.) so they don't sit
  // stranded forever waiting for a manual land.
  const strandedRecoveryInterval = setInterval(async () => {
    const coordinator = server.ensyncServices?.landingCoordinator
    if (!coordinator?.enqueue || typeof coordinator.enqueue !== 'function') return
    const journal = coordinator.journal
    const journalBranches = new Set()
    try {
      const items = await journal.load()
      for (const item of items) {
        if (item.state !== 'landed') journalBranches.add(item.branch)
      }
    } catch { return }

    const repos = new Set()
    if (options.defaultProjectPath) repos.add(options.defaultProjectPath)
    for (const root of options.allowedProjectRoots ?? []) repos.add(root)
    // Discover project paths from the Ensync recent-projects file
    try {
      const recentPath = join(homedir(), 'Library', 'Application Support', 'Ensync', 'global-recent-projects-v1.json')
      const raw = await readFile(recentPath, 'utf8')
      const parsed = JSON.parse(raw)
      const payload = typeof parsed.payload === 'string' ? JSON.parse(parsed.payload) : parsed.payload
      for (const project of payload?.projects ?? []) {
        if (project.path) repos.add(project.path)
      }
    } catch { /* file may not exist */ }

    for (const repoPath of repos) {
      try {
        // List all ensync/chat-* branches
        const branchList = await runGit(
          ['branch', '--list', 'ensync/chat-*', '--format=%(refname:short)'],
          { cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 10_000 },
        )
        const branches = (branchList.stdout ?? '').split('\n').map((b) => b.trim()).filter(Boolean)
        if (branches.length === 0) continue

        // Determine the target branch (usually main)
        const targetResult = await runGit(['symbolic-ref', '--short', 'HEAD'], {
          cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 5_000,
        })
        const targetBranch = targetResult.stdout?.trim() || 'main'
        if (targetBranch === 'HEAD') continue

        // Get target base SHA
        const targetBaseResult = await runGit(
          ['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`],
          { cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 5_000 },
        )
        const targetBaseSha = targetBaseResult.stdout?.trim()
        if (!targetBaseSha) continue

        // Get common git directory
        const commonResult = await runGit(
          ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          { cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 5_000 },
        )
        const commonValue = commonResult.stdout?.trim() || ''
        const commonGitDirectory = await import('node:path').then((p) =>
          import('node:url').then(() => p.isAbsolute(commonValue) ? commonValue : p.resolve(repoPath, commonValue))
        ).then((p) => import('node:fs/promises').then((fs) => fs.realpath(p)))

        for (const branch of branches) {
          if (journalBranches.has(branch)) continue
          // Check if branch has commits ahead of target
          const aheadResult = await runGit(
            ['rev-list', '--count', `${targetBranch}..${branch}`],
            { cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 5_000 },
          )
          const ahead = Number(aheadResult.stdout?.trim() ?? '0')
          if (ahead === 0) continue

          // Get saved SHA
          const savedResult = await runGit(
            ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
            { cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 5_000 },
          )
          const savedSha = savedResult.stdout?.trim()
          if (!savedSha) continue

          // Find worktree path for this branch
          const worktreesResult = await runGit(['worktree', 'list', '--porcelain'], {
            cwd: repoPath, gitExecutable: options.gitExecutable, timeoutMs: 5_000,
          })
          let workspacePath = repoPath
          for (const line of (worktreesResult.stdout ?? '').split('\n')) {
            if (line.startsWith('worktree ')) {
              const wtPath = line.slice('worktree '.length).trim()
              // Check if this worktree has the branch checked out
              const headResult = await runGit(['symbolic-ref', '--short', 'HEAD'], {
                cwd: wtPath, gitExecutable: options.gitExecutable, timeoutMs: 3_000,
              }).catch(() => ({ stdout: '' }))
              if (headResult.stdout?.trim() === branch) {
                workspacePath = wtPath
                break
              }
            }
          }

          try {
            await coordinator.enqueue({
              repositoryPath: repoPath,
              commonGitDirectory,
              projectPath: repoPath,
              workspacePath,
              branch,
              savedSha,
              targetBranch,
              targetBaseSha,
            })
            console.log(`Ensync stranded-branch recovery enqueued ${branch} (${ahead} commit(s) ahead of ${targetBranch}).`)
          } catch (error) {
            console.error(`Ensync stranded-branch recovery failed for ${branch}: ${error instanceof Error ? error.message : error}`)
          }
        }
      } catch {
        // Non-fatal: repo may not exist, git may not be available, etc.
      }
    }
  }, 60_000)
  chats = options.chatService ?? new ChatRunService({
    statusService: statuses,
    allowedRoots: options.allowedProjectRoots,
    projectIsolation,
    landingCoordinator,
  })
  const chatAttachments = options.chatAttachmentStore ?? new ChatAttachmentStore({
    rootPath: options.chatAttachmentsRoot,
  })
  const projects = options.projectService ?? new ProjectInspectionService({
    allowedRoots: options.allowedProjectRoots,
    defaultProjectPath: options.defaultProjectPath,
    homePath: options.homePath,
    // The shell-owned registry is the only record of folders this user actually
    // works in, so it is what the Host falls back to before reporting none.
    listRecentProjects: () => readGlobalRecentProjects(recentProjectsPath),
  })
  // Reported with every project so clients know which path is the home
  // directory: it is never a project to focus or to keep in recent projects,
  // and only this Host can say what home is on this machine.
  const hostHomeDirectory = () => (typeof projects.homeDirectory === 'function'
    ? projects.homeDirectory()
    : null)
  const supportRepairs = options.supportRepairService ?? new SupportRepairService({
    projectService: projects,
    chatService: chats,
  })
  const support = options.supportService ?? new SupportService({
    statusService: statuses,
    projectService: projects,
    githubIssuesUrl: options.githubIssuesUrl ?? process.env.ENSYNC_GITHUB_ISSUES_URL,
    appVersion: options.appVersion ?? process.env.npm_package_version ?? null,
    buildChannel: options.buildChannel ?? process.env.ENSYNC_BUILD_CHANNEL ?? null,
  })
  const git = options.gitService ?? new GitWorkflowService({
    allowedRoots: options.allowedProjectRoots,
    landingCoordinator,
  })
  const remoteSsh = options.remoteSshService ?? new RemoteSshService()
  const admitSshChat = createSshChatAdmissions()
  const chatJobJournal = options.chatJobJournal ?? (options.chatJobJournalPath
    ? new ChatJobJournal({
        filePath: options.chatJobJournalPath,
        writer: options.instanceId ? { instanceId: options.instanceId, pid: process.pid } : null,
      })
    : null)
  const chatJobs = options.chatJobService ?? new ChatJobService({
    runLocal: (request, runOptions) => chats.run(request, runOptions),
    runRemote: (request, runOptions) => remoteSsh.runChat(request, runOptions),
    admit: (input, owner, runtime = {}) => input.kind === 'local'
      ? projectIsolation.tryAcquireOrDescribe(input.request.projectPath, input.request.workspaceKey, {
          owner,
          signal: runtime.signal,
        })
      : admitSshChat(input.request, owner),
    steerLocal: (jobId, input) => chats.steer(jobId, input),
    canSteerLocal: (jobId) => chats.canSteer(jobId),
    answerLocal: (jobId, input) => chats.answerQuestion(jobId, input),
    pendingQuestionsLocal: (jobId) => chats.pendingQuestions(jobId),
    normalizeError: chatJobErrorPayload,
    checkWorktreeClean: (request) => projectIsolation.isWorktreeClean(request.projectPath, request.workspaceKey),
    selectFallbackProvider: async (attemptedProviderIds) => {
      try {
        const providers = await statuses.list()
        // Host statuses are mapped to the renderer's routing shape and ranked by
        // the same saved priority the app uses, so a Host-side continuation
        // lands where the window would have sent the turn.
        const order = (await agentConnector.preferences().catch(() => null))?.order ?? DEFAULT_FALLBACK_PROVIDER_ORDER
        const selected = selectHostFallbackProvider(providers, attemptedProviderIds, order)
        return selected?.id ?? null
      } catch {
        return null
      }
    },
    journal: chatJobJournal,
  })
  const deliveryJournal = options.deliveryJournal ?? new DeliveryJournal({
    filePath: options.deliveryJournalPath ?? join(landingStateRoot, 'delivery-journal.json'),
  })
  deliveryCoordinator = options.deliveryCoordinator ?? new DeliveryCoordinator({
    journal: deliveryJournal,
    adapters: options.deploymentAdapters ?? [new VercelDeploymentAdapter()],
    findActiveChat: (projectPath) => chatJobs.runningForProject?.(projectPath) ?? null,
    isAncestor: async (repositoryPath, older, newer) => {
      if (!older || !newer) return false
      const result = await runGit(['merge-base', '--is-ancestor', older, newer], {
        cwd: repositoryPath, gitExecutable: options.gitExecutable, timeoutMs: 10_000,
      })
      return result.exitCode === 0
    },
    resolvePushedHead: async (repositoryPath, targetBranch) => {
      const result = await runGit(['rev-parse', '--verify', `refs/heads/${targetBranch}^{commit}`], {
        cwd: repositoryPath, gitExecutable: options.gitExecutable, timeoutMs: 10_000,
      })
      const sha = result.stdout?.trim()?.toLowerCase()
      return result.exitCode === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha ?? '') ? sha : null
    },
    describeCommit: async (repositoryPath, commitSha) => {
      const result = await runGit(['show', '-s', '--format=%s', commitSha], {
        cwd: repositoryPath, gitExecutable: options.gitExecutable, timeoutMs: 10_000,
      })
      const description = result.stdout?.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
      return result.exitCode === 0 && description ? description.slice(0, 240) : null
    },
    resolveTurnId: async (record) => {
      const landingItems = await landingJournal.load()
      const landingItem = landingItems.find((item) => (
        record.landingIds.includes(item.id)
        && item.savedSha === record.savedSha
        && record.sourceBranches.includes(item.branch)
      ))
      if (!landingItem) return null
      if (landingItem.turnId) {
        const proof = landingItem.turnIdentityProof ?? 'captured'
        const repaired = await landingJournal.setTurnIdentity(
          landingItem.id,
          landingItem.savedSha,
          landingItem.turnId,
          proof,
        )
        return repaired ? { turnId: repaired.turnId, proof: repaired.turnIdentityProof } : null
      }
      const result = await runGit(['show', '-s', '--format=%B', record.savedSha], {
        cwd: record.repositoryPath, gitExecutable: options.gitExecutable, timeoutMs: 10_000,
      })
      if (result.exitCode !== 0) return null
      const identity = deliveryTurnIdentityFromCommitMessage(result.stdout, {
        provider: landingItem.provider,
        branch: landingItem.branch,
      })
      if (!identity) return null
      const repaired = await landingJournal.setTurnIdentity(
        landingItem.id,
        landingItem.savedSha,
        identity.turnId,
        identity.proof,
      )
      return repaired ? { turnId: repaired.turnId, proof: repaired.turnIdentityProof } : null
    },
    listLandingItems: () => landingJournal.load(),
    redact: (value) => redactTerminalText(value).text,
    startRepair: async (record) => {
      const providers = await statuses.list()
      const preferred = [...new Set([...record.sourceProviders, ...DEFAULT_FALLBACK_PROVIDER_ORDER])]
      let selected = selectRepairProvider(providers, preferred, record.attemptedProviders)
      if (!selected) selected = selectRepairProvider(providers, preferred, [])
      if (!selected) throw new Error('No authenticated subscription provider is currently available for automatic repair.')
      const attempt = record.repairAttempts
      const jobId = `deliveryrepair-${record.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 72)}-${attempt}`
      const failure = [record.failureMessage, record.failureLog].filter(Boolean).join('\n\n').slice(0, 18_000)
      const prompt = [
        'Ensync detected that the exact pushed production commit failed to deploy. Repair the underlying issue completely.',
        `Failed production commit: ${record.replacementCommitSha ?? record.productionCommitSha}`,
        `Deployment provider: ${record.deploymentProvider ?? 'unknown'}`,
        failure ? `Verified failure output:\n${failure}` : null,
        'Inspect the repository and its instructions, implement the deepest safe fix, run the relevant verification, and leave the repair committed for Ensync automatic landing.',
        'Do not bypass build, schema, security, or deployment safeguards. Do not claim production success; Ensync will independently verify the exact replacement commit.',
      ].filter(Boolean).join('\n\n')
      const admission = await chatJobs.start({
        jobId,
        kind: 'local',
        request: {
          provider: selected.id,
          projectPath: record.projectPath,
          workspaceKey: `${DELIVERY_REPAIR_WORKSPACE_PREFIX}${record.id}`,
          prompt,
          sessionId: null,
          model: null,
          effort: 'max',
        },
      })
      let terminalError = null
      const completion = new Promise((resolve) => {
        chatJobs.subscribe(jobId, {
          afterSequence: 0,
          onEvent: (event) => {
            if (event.type === 'error') terminalError = event.error ?? event.message ?? 'Automatic repair failed.'
          },
          onEnd: () => resolve({ state: chatJobs.get(jobId).state, error: terminalError }),
        })
      })
      return { jobId: admission.job.id, provider: selected.id, completion }
    },
  })
  const conversationReplies = options.conversationReplyWriter ?? new ConversationReplyWriter({
    accountSyncService: accountSync,
    retryDelaysMs: options.conversationReplyRetryDelaysMs,
    log: (message) => console.error('[ensync-phone-sync]', message),
  })
  const syncBrokerHost = options.syncBrokerHostService ?? new SyncBrokerHostWorker({
    accountSyncService: accountSync,
    chatJobService: chatJobs,
    pollIntervalMs: options.syncBrokerPollIntervalMs,
    onConversationJobFinished: ({ jobId, conversationId, messageId, request, terminalEvent, notes, neverStarted, transferredTo }) => conversationReplies.enqueue({
      jobId,
      conversationId,
      messageId,
      request,
      notes,
      neverStarted,
      transferredTo,
      outcome: outcomeFromTerminalEvent(terminalEvent),
    }),
    onConversationJobProgress: (progress) => conversationReplies.publishProgress?.(progress),
    onConversationQueueChanged: (queue) => conversationReplies.publishQueue?.(queue),
    // A paired phone reads the same delivery status the desktop panel shows.
    deliveryStatus: (projectPath, branch) => deliveryCoordinator
      ? deliveryCoordinator.status(projectPath, branch)
      : null,
  })
  // Capabilities refresh every provider status, which can take a while; the
  // phone-link flow publishes them in the background through this helper.
  const publishBrokerCapabilities = async () => {
    const providers = (await statuses.list({ refresh: true }))
      .filter((provider) => provider.chatExecution === 'supported')
      .slice(0, 100)
      .map((provider) => ({
        id: provider.id,
        name: provider.name,
        available: provider.installed === true && provider.connectionState !== 'unavailable',
      }))
    const recentProjects = []
    // A phone cannot open a folder chooser, so it must never be offered a
    // path this Host would refuse to run in.
    const homePath = await hostHomeDirectory()
    for (const project of await readGlobalRecentProjects(recentProjectsPath)) {
      const path = typeof project.path === 'string' ? project.path.trim() : ''
      if (!path || path.length > 1024) continue
      if (homePath && await isHomeDirectory(path, homePath)) continue
      const name = typeof project.name === 'string' ? project.name.trim() : ''
      recentProjects.push(name && name.length <= 256 ? { path, name } : { path })
      if (recentProjects.length >= 200) break
    }
    const capabilities = { providers, recentProjects }
    await accountSync.publishBrokerCapabilities(capabilities)
    return capabilities
  }
  // Without an explicit state path (tests, ad-hoc hosts) phone sync keeps no
  // durable state and has no secret storage, so it can never touch the
  // user's real keychain or resume a real account.
  const phoneSync = options.phoneSyncService ?? new PhoneSyncService({
    accountSyncService: accountSync,
    syncBrokerHost,
    secretStore: options.hostSecretStore ?? new HostSecretStore(options.phoneSyncStatePath
      ? { filePath: join(dirname(options.phoneSyncStatePath), 'ensync-host-secrets-v1.json') }
      : { backend: null }),
    statePath: options.phoneSyncStatePath ?? null,
    mobileUrl: options.mobilePwaUrl ?? process.env.ENSYNC_MOBILE_PWA_URL ?? undefined,
    publishCapabilities: publishBrokerCapabilities,
    log: (message) => console.error('[ensync-phone-sync]', message),
  })
  const daemonLeases = options.daemonLeaseService ?? null
  const hostLifecycle = options.hostLifecycle ?? null
  const systemSpeech = options.systemSpeechService ?? new SystemSpeechService()
  const authToken = typeof options.authToken === 'string' && options.authToken.length >= 32
    ? options.authToken
    : null
  const telegramRouter = options.telegramChatRunner ?? new TelegramChatRouter({
    chatService: chats,
    statusService: statuses,
    remoteSshService: remoteSsh,
  })
  const telegram = options.telegramService ?? new TelegramBridgeService({
    chatRunner: telegramRouter,
  })
  const allowVirtualBoxMutation = options.allowVirtualBoxMutation
    ?? process.env.ENSYNC_ALLOW_VIRTUALBOX_MUTATION !== '0'
  const virtualBox = options.virtualBoxService ?? new VirtualBoxService({
    allowMutation: allowVirtualBoxMutation,
  })
  // One MCP server list for every provider. Provider files are only edited
  // while no Host-owned agent run is active, for the same reason CLI updates
  // wait: a CLI mid-turn may rewrite its own config file underneath us.
  const mcpRegistry = options.mcpRegistryService ?? new McpRegistryService({
    registryPath: options.mcpRegistryPath,
    statusService: statuses,
    isBusy: () => chatJobs.hasRunningJobs() || chats.hasRunningRuns?.() === true,
  })
  // Recurring scheduled task. The shared connector runner already walks the
  // fallback sequence when quota runs out; `runConnectorPlanWithRepair` adds
  // the after-failure repair hop so a stop or error is handed to an available
  // provider instead of leaving the job stopped.
  const scheduledTask = options.scheduledTaskService ?? new ScheduledTaskService({
    configPath: options.scheduledTaskConfigPath ?? defaultScheduledTaskConfigPath(),
    planner: agentConnector,
    run: runConnectorPlanWithRepair,
    log: options.log ?? null,
  })

  const server = createServer(async (request, response) => {
    const origin = request.headers.origin
    if (!isAllowedOrigin(origin)) {
      return sendJson(response, 403, { error: 'Origin is not allowed.' })
    }

    if (!bearerAuthorized(request.headers.authorization, authToken)) {
      return sendJson(response, 401, { error: 'Ensync Host authentication failed.', code: 'host_authentication_failed' })
    }

    if (request.method === 'OPTIONS') {
      const headers = responseHeaders(origin)
      headers['Access-Control-Allow-Headers'] = 'Content-Type'
      headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, OPTIONS'
      response.writeHead(204, headers)
      return response.end()
    }

    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)

    try {
      if (request.method === 'GET' && url.pathname === '/api/health') {
        return sendJson(response, 200, {
          ok: true,
          service: 'ensync-host',
          apiVersion: 1,
          instanceId: options.instanceId ?? null,
          detachedJobs: Boolean(chatJobJournal),
          capabilities: {
            deliveryTargets: ['production', 'protected_branch'],
            deliveryPromptIdentity: true,
            deliveryLandingSubstates: true,
            nativeSpeechNotifications: true,
            scheduledTask: scheduledTask.status(),
            retireIfIdle: typeof hostLifecycle?.retireIfIdle === 'function',
          },
          // The code this process loaded and whether newer host code is
          // installed, so the window and the updater can see a stale Host.
          code: await hostCodeHealth(hostLifecycle),
          work: hostWorkHealth(hostLifecycle),
          now: new Date().toISOString(),
        }, origin)
      }

      // Connector reads sit above the native-shell lease gate on purpose: an
      // outside agent (a watchdog, a chat bot, a cron repair) has no window and
      // can hold no lease, and asking "where would Auto send this turn?" changes
      // nothing on this machine. Writing the ranking still requires the lease
      // below, so only the app can reorder routing.
      if (request.method === 'GET' && url.pathname === '/api/agent-connector/preferences') {
        return sendJson(response, 200, await agentConnector.preferences(), origin)
      }

      // The scheduled task's routing plan is a read above the lease gate just
      // like a connector plan; it names the same bounded fields and never runs
      // the task.
      if (request.method === 'GET' && url.pathname === '/api/scheduled-task/status') {
        return sendJson(response, 200, scheduledTask.status(), origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/agent-connector/plan') {
        const attempted = (url.searchParams.get('attempted') ?? '')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
        const plan = await agentConnector.plan({
          refresh: refreshRequested(url),
          attempted,
          toolLevel: url.searchParams.get('tools') ?? 'workspace-write',
          sizeTier: url.searchParams.get('size'),
          cwd: url.searchParams.get('cwd'),
        })
        return sendJson(response, 200, plan, origin)
      }

      // Bearer-authenticated like the lease routes. The Host decides
      // atomically whether it is idle; a busy or current Host stays up.
      if (request.method === 'POST' && url.pathname === '/api/daemon/retire-if-idle'
        && typeof hostLifecycle?.retireIfIdle === 'function') {
        const body = await readJsonBody(request)
        const result = await hostLifecycle.retireIfIdle({ instanceId: body?.instanceId })
        return sendJson(response, result?.retired ? 202 : 409, result ?? { retired: false }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/daemon/claim' && daemonLeases) {
        const body = await readJsonBody(request)
        return sendJson(response, 200, { lease: daemonLeases.claim(body.ownerId) }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/daemon/heartbeat' && daemonLeases) {
        const body = await readJsonBody(request)
        return sendJson(response, 200, { lease: daemonLeases.heartbeat(body.ownerId) }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/daemon/release' && daemonLeases) {
        const body = await readJsonBody(request)
        return sendJson(response, 200, { lease: daemonLeases.release(body.ownerId) }, origin)
      }

      if (daemonLeases && !daemonLeases.has(request.headers['x-ensync-owner'])) {
        return sendJson(response, 403, {
          error: 'The native shell lease is missing or expired.',
          code: 'daemon_owner_expired',
        }, origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/account-sync/status') {
        return sendJson(response, 200, { ...accountSync.status(), phoneSync: phoneSync.status() }, origin)
      }

      // One-shot "Connect your phone": account, Host role, and a QR link whose
      // secrets live only in the URL fragment.
      if (request.method === 'POST' && url.pathname === '/api/account-sync/phone-link') {
        const body = await readJsonBody(request)
        const link = await phoneSync.createLink({
          syncUrl: typeof body.syncUrl === 'string' ? body.syncUrl : null,
          label: typeof body.label === 'string' ? body.label : null,
        })
        return sendJson(response, 200, link, origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/account-sync/phones') {
        return sendJson(response, 200, await phoneSync.listPhones(), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/phones/revoke') {
        const body = await readJsonBody(request)
        return sendJson(response, 200, await phoneSync.revokePhone(body.pairingId), origin)
      }

      // Long-poll for a newer workspace revision. The Host holds the account
      // key; the renderer pulls the decrypted document once this reports a change.
      if (request.method === 'GET' && url.pathname === '/api/account-sync/workspace/wait') {
        const controller = new AbortController()
        const abort = () => controller.abort()
        response.on('close', abort)
        try {
          const result = await accountSync.waitWorkspace(
            Number(url.searchParams.get('after') ?? 0),
            Number(url.searchParams.get('timeout') ?? 25),
            controller.signal,
          )
          return sendJson(response, 200, result, origin)
        } finally {
          response.off('close', abort)
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/notifications/speech') {
        const body = await readJsonBody(request)
        return sendJson(response, 200, await systemSpeech.speak({
          text: body.text,
          voiceId: body.voiceId,
        }), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/register') {
        const body = await readJsonBody(request)
        const status = await accountSync.register({
          username: body.username,
          password: body.password,
          ...(typeof body.email === 'string' && body.email.trim() ? { email: body.email.trim() } : {}),
        })
        return sendJson(response, 201, status, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/login') {
        const body = await readJsonBody(request)
        const result = await accountSync.login({ username: body.username, password: body.password })
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/verify') {
        const body = await readJsonBody(request)
        const status = await accountSync.verifySecondFactor({
          challengeId: body.challengeId,
          code: body.code,
          recoveryCode: body.recoveryCode,
        })
        return sendJson(response, 200, status, origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/account-sync/account') {
        return sendJson(response, 200, await accountSync.account(), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/totp/start') {
        return sendJson(response, 200, await accountSync.startTotp(), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/totp/confirm') {
        const body = await readJsonBody(request)
        return sendJson(response, 200, await accountSync.confirmTotp({ challengeId: body.challengeId, code: body.code }), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/totp/disable') {
        const body = await readJsonBody(request)
        return sendJson(response, 200, await accountSync.disableTotp({ code: body.code, recoveryCode: body.recoveryCode }), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/email') {
        const body = await readJsonBody(request)
        return sendJson(response, 200, await accountSync.setEmail(body.email), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/account-sync/logout') {
        // Signing out stops sharing and keeps it off after a restart. A saved
        // automatic account stays in the keychain so the next QR reuses it.
        await syncBrokerHost.stop()
        await phoneSync.disable()
        return sendJson(response, 200, await accountSync.logout(), origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/account-sync/workspace') {
        return sendJson(response, 200, await accountSync.pull(), origin)
      }

      if (request.method === 'PUT' && url.pathname === '/api/account-sync/workspace') {
        const body = await readJsonBody(request, MAX_SYNC_BODY_BYTES)
        return sendJson(response, 200, await accountSync.push(body.state, body.baseRevision), origin)
      }

      // Remote broker execution. Every route below requires the same signed-in
      // account session; account-sync keeps all job payloads end-to-end
      // encrypted, and these routes never mint or return new secrets.
      if (url.pathname.startsWith('/api/remote/broker/')) {
        if (!accountSync.status().authenticated) {
          return sendJson(response, 401, {
            error: 'Sign in to use remote execution.',
            code: 'sync_login_required',
          }, origin)
        }

        if (request.method === 'GET' && url.pathname === '/api/remote/broker/status') {
          const brokerDevice = accountSync.brokerDevice()
          return sendJson(response, 200, {
            ...syncBrokerHost.status(),
            brokerDevice: brokerDevice ? { id: brokerDevice.id, role: brokerDevice.role } : null,
          }, origin)
        }

        if (request.method === 'POST' && url.pathname === '/api/remote/broker/start') {
          const body = await readJsonBody(request)
          const label = typeof body.label === 'string' && body.label.trim()
            ? body.label.trim()
            : hostname()
          const deviceId = remoteHostDeviceId ??= (await phoneSync.hostDeviceId()) ?? `host_${randomUUID()}`
          return sendJson(response, 200, await syncBrokerHost.connect({ label, deviceId }), origin)
        }

        if (request.method === 'POST' && url.pathname === '/api/remote/broker/pairing') {
          return sendJson(response, 200, await syncBrokerHost.createPairing(), origin)
        }

        if (request.method === 'POST' && url.pathname === '/api/remote/broker/stop') {
          const body = await readJsonBody(request)
          await phoneSync.disable()
          return sendJson(response, 200, await syncBrokerHost.disconnect({ revoke: body.revoke === true }), origin)
        }

        if (request.method === 'POST' && url.pathname === '/api/remote/broker/capabilities') {
          return sendJson(response, 200, { capabilities: await publishBrokerCapabilities() }, origin)
        }

        if (request.method === 'POST' && url.pathname === '/api/remote/broker/client/register') {
          const body = await readJsonBody(request)
          const existing = accountSync.brokerDevice()
          const deviceId = existing?.role === 'client'
            ? existing.id
            : (remoteClientDeviceId ??= `client_${randomUUID()}`)
          const label = typeof body.label === 'string' && body.label.trim()
            ? body.label.trim()
            : hostname()
          const device = await accountSync.registerBrokerDevice({ deviceId, role: 'client', label })
          return sendJson(response, 200, { device }, origin)
        }

        if (request.method === 'POST' && url.pathname === '/api/remote/broker/client/claim') {
          const body = await readJsonBody(request)
          return sendJson(response, 200, { pairing: await accountSync.claimBrokerPairing(body.code) }, origin)
        }

        if (request.method === 'GET' && url.pathname === '/api/remote/broker/client/hosts') {
          return sendJson(response, 200, { hosts: await accountSync.listBrokerHosts() }, origin)
        }

        if (request.method === 'POST' && url.pathname === '/api/remote/broker/client/job') {
          const body = await readJsonBody(request)
          const device = accountSync.brokerDevice()
          if (!device || device.role !== 'client') {
            return sendJson(response, 409, {
              error: 'Register this device as a remote client first.',
              code: 'sync_broker_device_required',
            }, origin)
          }
          const jobId = `job_${randomUUID()}`
          const job = await accountSync.submitBrokerJob({
            hostId: body.hostId,
            jobId,
            kind: 'local',
            request: {
              provider: body.provider,
              projectPath: body.projectPath,
              prompt: body.prompt,
              workspaceKey: `sync:${device.id}:${jobId}`,
            },
          })
          return sendJson(response, 202, { job }, origin)
        }

        if (request.method === 'GET' && url.pathname === '/api/remote/broker/client/job') {
          const job = await accountSync.brokerJob(
            url.searchParams.get('jobId'),
            Number(url.searchParams.get('after') ?? 0),
          )
          return sendJson(response, 200, { job }, origin)
        }

        if (request.method === 'POST' && url.pathname === '/api/remote/broker/client/command') {
          const body = await readJsonBody(request)
          const job = await accountSync.brokerJob(body.jobId)
          const command = await accountSync.sendBrokerCommand(job, body.type, body.payload ?? {})
          return sendJson(response, 202, { command }, origin)
        }
      }

      // The ranking a person chose in Settings lives in the renderer's
      // device-wide store, which a headless daemon cannot read. The app mirrors
      // it here on every change so a bot routed by this Host follows the same
      // order even while no window is open.
      if (request.method === 'PUT' && url.pathname === '/api/agent-connector/preferences') {
        const body = await readJsonBody(request)
        return sendJson(response, 200, await agentConnector.savePreferences(body.order), origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/mcp/servers') {
        return sendJson(response, 200, await mcpRegistry.autoAdopt(), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/mcp/servers') {
        const body = await readJsonBody(request)
        return sendJson(response, 201, await mcpRegistry.add(body.server ?? body), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/mcp/servers/import') {
        const body = await readJsonBody(request)
        return sendJson(response, 201, await mcpRegistry.importJson(body.json), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/mcp/sync') {
        return sendJson(response, 200, await mcpRegistry.sync({ trigger: 'manual' }), origin)
      }

      const mcpServerMatch = url.pathname.match(/^\/api\/mcp\/servers\/([^/]+)$/)
      if (mcpServerMatch && (request.method === 'PUT' || request.method === 'PATCH')) {
        const id = decodeURIComponent(mcpServerMatch[1])
        const body = await readJsonBody(request)
        if (request.method === 'PATCH' && typeof body.enabled === 'boolean' && Object.keys(body).length === 1) {
          return sendJson(response, 200, await mcpRegistry.setEnabled(id, body.enabled), origin)
        }
        return sendJson(response, 200, await mcpRegistry.update(id, body.server ?? body), origin)
      }
      if (mcpServerMatch && request.method === 'DELETE') {
        const id = decodeURIComponent(mcpServerMatch[1])
        return sendJson(response, 200, await mcpRegistry.remove(id), origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/providers') {
        const providers = await statuses.list({ refresh: refreshRequested(url) })
        return sendJson(response, 200, { providers, checkedAt: new Date().toISOString() }, origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/usage') {
        const providers = await statuses.list({ refresh: refreshRequested(url) })
        return sendJson(response, 200, {
          providers: providers.map(({ id, name, installed, connectionState, usage }) => ({
            id,
            name,
            installed,
            connectionState,
            ...usage,
          })),
          checkedAt: new Date().toISOString(),
        }, origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/projects/current') {
        // A `null` project is a real answer: no folder is focused yet, and the
        // interface must ask for one instead of assuming a project.
        const [project, homePath] = await Promise.all([projects.current(), hostHomeDirectory()])
        return sendJson(response, 200, { project, homePath }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/projects/inspect') {
        const body = await readJsonBody(request)
        const [project, homePath] = await Promise.all([projects.inspect(body.path), hostHomeDirectory()])
        return sendJson(response, 200, { project, homePath }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/local-file') {
        const body = await readJsonBody(request)
        const file = await readLocalFileForDisplay(body.path)
        return sendJson(response, 200, { file }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/clone') {
        const body = await readJsonBody(request)
        const result = await git.clone(body)
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/status') {
        const body = await readJsonBody(request)
        const status = await git.status(body.projectPath)
        return sendJson(response, 200, { git: status }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/delivery/status') {
        const body = await readJsonBody(request)
        if (typeof body.projectPath !== 'string' || !body.projectPath) {
          return sendJson(response, 400, { error: 'A project path is required.', code: 'invalid_project_path' }, origin)
        }
        if (body.sourceBranch !== undefined
          && (typeof body.sourceBranch !== 'string'
            || !body.sourceBranch.trim()
            || body.sourceBranch.length > 512)) {
          return sendJson(response, 400, { error: 'A valid source branch is required.', code: 'invalid_source_branch' }, origin)
        }
        return sendJson(response, 200, {
          delivery: await deliveryCoordinator.status(body.projectPath, body.sourceBranch?.trim() ?? null),
        }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/init') {
        const body = await readJsonBody(request)
        const result = await git.initialize(body.projectPath)
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/verify-remote') {
        const body = await readJsonBody(request)
        const connection = await git.verifyRemote(body)
        return sendJson(response, 200, { connection }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/push') {
        const body = await readJsonBody(request)
        const result = await git.push(body)
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/unlanded') {
        const body = await readJsonBody(request)
        const unlanded = await git.unlanded(body.projectPath)
        return sendJson(response, 200, { unlanded }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/land') {
        const body = await readJsonBody(request)
        const result = await git.land(body)
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/commit') {
        const body = await readJsonBody(request)
        const git = await git.commitAll(body.projectPath, body.message)
        return sendJson(response, 200, { git }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/git/stash') {
        const body = await readJsonBody(request)
        const git = await git.stashAll(body.projectPath)
        return sendJson(response, 200, { git }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/chat/attachments/probe') {
        const body = await readJsonBody(request)
        return sendJson(response, 200, await probeAttachmentPaths(body.paths), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/chat/attachments') {
        const bytes = await readBinaryBody(request, MAX_STORED_ATTACHMENT_BYTES)
        const attachment = await chatAttachments.store({ name: url.searchParams.get('name'), bytes })
        return sendJson(response, 201, { attachment }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/chat/run') {
        const cancellation = requestCancellation(request, response)
        try {
          const body = await readJsonBody(request)
          const result = await chats.run(body, { signal: cancellation.signal })
          return sendJson(response, 200, result, origin)
        } finally {
          cancellation.dispose()
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/chat/image') {
        const image = await chatImages.open({
          workspacePath: url.searchParams.get('workspacePath'),
          imagePath: url.searchParams.get('path'),
        })
        return sendImage(response, image, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/chat/jobs') {
        const body = await readJsonBody(request)
        // Only this authenticated desktop route can supply a live grant. A
        // provider request, phone job or recovered journal cannot mint one.
        let codexGrant = null
        if (body?.navigation?.codexAutoApprove === true) {
          const ownerId = request.headers['x-ensync-owner']
          const { nativeWorkspaceId, projectId, chatId, turnId } = body.navigation
          const key = body.request?.workspaceKey
          if (!authToken || !daemonLeases || !ownerId || !daemonLeases.has(ownerId)
            || body.kind !== 'local' || body.request?.provider !== 'codex'
            || ![nativeWorkspaceId, projectId, chatId, turnId, body.request.projectPath]
              .every((value) => typeof value === 'string' && value.trim())
            || (key !== `conversation:${chatId}` && key !== `[object Object]:${chatId}`)) {
            throw new ChatJobError('invalid_codex_approval_scope', 'Auto-approval requires a local Codex chat in the desktop app.', 403)
          }
          codexGrant = { ownerId, active: () => daemonLeases.has(ownerId) }
        }
        const admission = await chatJobs.start(body, codexGrant)
        return sendJson(response, admission.disposition === 'started' ? 202 : 200, admission, origin)
      }

      const chatJobStreamMatch = url.pathname.match(/^\/api\/chat\/jobs\/([^/]+)\/stream$/)
      if (request.method === 'GET' && chatJobStreamMatch) {
        const jobId = decodeURIComponent(chatJobStreamMatch[1])
        chatJobs.get(jobId)
        response.writeHead(200, streamHeaders(origin))
        let dispose = () => false
        const disposeOnClose = () => { dispose() }
        response.once('close', disposeOnClose)
        dispose = chatJobs.subscribe(jobId, {
          afterSequence: Number(url.searchParams.get('after') ?? 0),
          onEvent: (event) => sendStreamEvent(response, event),
          onEnd: () => {
            response.removeListener('close', disposeOnClose)
            if (!response.destroyed && !response.writableEnded) response.end()
          },
        })
        return
      }

      const chatJobCancelMatch = url.pathname.match(/^\/api\/chat\/jobs\/([^/]+)\/cancel$/)
      if (request.method === 'POST' && chatJobCancelMatch) {
        const job = chatJobs.cancel(decodeURIComponent(chatJobCancelMatch[1]))
        return sendJson(response, 200, { job }, origin)
      }

      const chatJobSteerMatch = url.pathname.match(/^\/api\/chat\/jobs\/([^/]+)\/steer$/)
      if (request.method === 'POST' && chatJobSteerMatch) {
        const jobId = decodeURIComponent(chatJobSteerMatch[1])
        const body = await readJsonBody(request)
        const delivery = await chatJobs.steer(jobId, body, request.headers['x-ensync-owner'])
        return sendJson(response, 200, { job: chatJobs.get(jobId), delivery }, origin)
      }

      const chatJobAnswerMatch = url.pathname.match(/^\/api\/chat\/jobs\/([^/]+)\/answer$/)
      if (request.method === 'POST' && chatJobAnswerMatch) {
        const jobId = decodeURIComponent(chatJobAnswerMatch[1])
        const body = await readJsonBody(request)
        const answer = chatJobs.answer(jobId, body)
        return sendJson(response, 200, { job: chatJobs.get(jobId), answer }, origin)
      }

      const chatJobMatch = url.pathname.match(/^\/api\/chat\/jobs\/([^/]+)$/)
      if (request.method === 'GET' && chatJobMatch) {
        const job = chatJobs.get(decodeURIComponent(chatJobMatch[1]))
        return sendJson(response, 200, { job }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/chat/run/stream') {
        const cancellation = requestCancellation(request, response)
        try {
          const body = await readJsonBody(request)
          response.writeHead(200, streamHeaders(origin))
          try {
            const result = await chats.run(body, {
              signal: cancellation.signal,
              onEvent: (event) => sendStreamEvent(response, event),
            })
            sendStreamEvent(response, { type: 'completed', result, at: new Date().toISOString() })
          } catch (error) {
            const known = error instanceof ChatRunError
            const cancelled = known && error.code === 'run_cancelled'
            sendStreamEvent(response, cancelled ? {
              type: 'cancelled',
              message: error.message,
              code: error.code,
              status: error.status,
              safeToRetry: false,
              at: new Date().toISOString(),
            } : {
              type: 'error',
              error: known ? error.message : error instanceof Error ? error.message : 'Unexpected Ensync Host error.',
              code: known ? error.code : 'unexpected_host_error',
              status: known ? error.status : 500,
              safeToRetry: known && error.safeToRetry,
              at: new Date().toISOString(),
            })
          }
          return response.end()
        } finally {
          cancellation.dispose()
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/support/repair') {
        const body = await readJsonBody(request)
        const result = await supportRepairs.run(body)
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/support/status') {
        return sendJson(response, 200, support.status(), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/support/preview') {
        const body = await readJsonBody(request)
        const result = await support.preview(body)
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/support/github-issue') {
        const body = await readJsonBody(request)
        const result = support.prepareGitHubIssue(body)
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/remote/ssh/probe') {
        const body = await readJsonBody(request)
        const probe = await remoteSsh.probe(body)
        return sendJson(response, 200, { probe }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/remote/ssh/chat') {
        const cancellation = requestCancellation(request, response)
        try {
          const body = await readJsonBody(request)
          const result = await remoteSsh.runChat(body, { signal: cancellation.signal })
          return sendJson(response, 200, result, origin)
        } finally {
          cancellation.dispose()
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/telegram/status') {
        return sendJson(response, 200, telegram.status(), origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/telegram/pair') {
        const body = await readJsonBody(request)
        const pairing = await telegram.startPairing(body.botToken)
        return sendJson(response, 200, pairing, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/telegram/context') {
        const body = await readJsonBody(request)
        const context = telegram.setTaskContext(body)
        return sendJson(response, 200, context, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/telegram/disconnect') {
        const status = await telegram.disconnect()
        return sendJson(response, 200, status, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/telegram/send') {
        const body = await readJsonBody(request)
        const delivery = await telegram.sendMessage(body.text)
        return sendJson(response, 200, delivery, origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/virtualbox/status') {
        const status = await virtualBox.status()
        return sendJson(response, 200, {
          ...status,
          mutationEnabled: allowVirtualBoxMutation,
        }, origin)
      }

      if (request.method === 'GET' && url.pathname === '/api/virtualbox/vms') {
        const machines = await virtualBox.list()
        return sendJson(response, 200, { machines }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/virtualbox/inspect') {
        const body = await readJsonBody(request)
        const machine = await virtualBox.inspect(body)
        return sendJson(response, 200, { machine }, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/virtualbox/preview') {
        const body = await readJsonBody(request)
        const plan = await virtualBox.preview(body)
        return sendJson(response, 200, plan, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/virtualbox/provision') {
        const body = await readJsonBody(request)
        const result = await virtualBox.provision(body)
        return sendJson(response, 200, result, origin)
      }

      if (request.method === 'POST' && url.pathname === '/api/virtualbox/start') {
        const body = await readJsonBody(request)
        const result = await virtualBox.start(body)
        return sendJson(response, 200, result, origin)
      }

      const statusMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/status$/)
      if (request.method === 'GET' && statusMatch) {
        const id = decodeURIComponent(statusMatch[1])
        if (!isProviderId(id)) {
          return sendJson(response, 404, { error: 'Unknown provider.' }, origin)
        }
        const provider = await statuses.get(id, { refresh: refreshRequested(url) })
        return sendJson(response, 200, { provider }, origin)
      }

      const connectMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/connect$/)
      if (request.method === 'POST' && connectMatch) {
        const id = decodeURIComponent(connectMatch[1])
        const definition = getProviderDefinition(id)
        if (!definition) {
          return sendJson(response, 404, { error: 'Unknown provider.' }, origin)
        }

        const body = await readJsonBody(request)
        const provider = await statuses.get(id, { refresh: true })
        if (!provider?.installed || !provider.executable) {
          return sendJson(response, 409, {
            error: `${definition.name} is not installed or is not available on PATH.`,
            provider,
          }, origin)
        }
        if (!Array.isArray(definition.loginArgs)) {
          return sendJson(response, 409, {
            error: provider.connectReason,
            provider,
          }, origin)
        }

        const command = {
          executable: provider.executable,
          args: definition.loginArgs,
          display: displayCommand(provider.executable, definition.loginArgs),
        }
        if (body.launch === false) {
          return sendJson(response, 200, {
            started: false,
            launchMode: 'manual',
            command,
            message: `Run this command in ${manualTerminal}, then refresh provider status.`,
          }, origin)
        }

        const launch = await terminalLauncher(provider.executable, definition.loginArgs)
        if (launch.started) statuses.invalidate()
        const connectMessages = {
          copilot(started) {
            return started
              ? 'Copilot opened. Sign in only if prompted, then check again in Ensync.'
              : 'Automatic launch was unavailable. Run the shown command, sign in if needed, then check again.'
          },
          gitlab_duo(started) {
            return started
              ? 'GitLab Duo setup opened. Enter your GitLab instance URL and a Personal Access Token with api scope, then check again in Ensync.'
              : 'Automatic launch was unavailable. Run the shown command to open GitLab Duo setup.'
          },
          junie(started) {
            return started
              ? 'Junie onboarding opened. Choose Continue with JetBrains account or paste a Junie API key from junie.jetbrains.com/cli, then check again in Ensync.'
              : 'Automatic launch was unavailable. Run the shown command to open Junie onboarding.'
          },
        }
        const connectMessage = connectMessages[id] ?? ((started) => started
          ? 'Login opened in a terminal. Complete it there, then Ensync can refresh the status.'
          : `Automatic launch was unavailable. Run the shown command in ${manualTerminal}.`)
        return sendJson(response, 200, {
          ...launch,
          command,
          message: connectMessage(launch.started),
        }, origin)
      }

      const updateMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/update$/)
      if (request.method === 'POST' && updateMatch) {
        const id = decodeURIComponent(updateMatch[1])
        const definition = getProviderDefinition(id)
        if (!definition) {
          return sendJson(response, 404, { error: 'Unknown provider.' }, origin)
        }

        const body = await readJsonBody(request)
        if (body.launch !== true && body.launch !== false) {
          return sendJson(response, 400, {
            error: 'Provider update requests require an explicit launch boolean.',
            code: 'invalid_provider_update_request',
          }, origin)
        }
        const trigger = body.trigger ?? 'manual'
        if (!['manual', 'automatic'].includes(trigger) || (trigger === 'automatic' && body.launch !== true)) {
          return sendJson(response, 400, {
            error: 'Provider update trigger must be manual, or automatic with launch enabled.',
            code: 'invalid_provider_update_request',
          }, origin)
        }
        const provider = await statuses.get(id, { refresh: true })
        if (!provider?.installed || !provider.executable) {
          return sendJson(response, 409, {
            error: `${definition.name} is not installed or is not available on PATH.`,
            provider,
          }, origin)
        }
        if (!Array.isArray(definition.updateArgs)) {
          return sendJson(response, 409, {
            error: provider.updateReason,
            provider,
          }, origin)
        }

        const command = {
          executable: provider.executable,
          args: definition.updateArgs,
          display: displayCommand(provider.executable, definition.updateArgs),
        }
        if (body.launch === false) {
          return sendJson(response, 200, {
            started: false,
            launchMode: 'manual',
            command,
            previousVersion: provider.version,
            message: `Run this official self-update command in ${manualTerminal}, then refresh provider status.`,
          }, origin)
        }
        if (chatJobs.hasRunningJobs() || chats.hasRunningRuns?.()) {
          return sendJson(response, 409, {
            error: 'Wait for active agent runs to finish before updating an installed CLI.',
            code: 'provider_update_busy',
            provider,
          }, origin)
        }

        const recentAutomaticLaunch = automaticUpdateLaunches.get(id)
        if (trigger === 'automatic'
          && Number.isFinite(recentAutomaticLaunch)
          && Date.now() - recentAutomaticLaunch < AUTOMATIC_UPDATE_DEDUPE_MS) {
          return sendJson(response, 200, {
            started: false,
            deduplicated: true,
            launchMode: 'terminal',
            command,
            previousVersion: provider.version,
            message: 'This automatic update was already opened by another Ensync window.',
          }, origin)
        }
        if (providerUpdateLaunches.has(id)) {
          return sendJson(response, 409, {
            error: `${definition.name} already has an update launch in progress.`,
            code: 'provider_update_in_progress',
            provider,
          }, origin)
        }

        const launchPromise = terminalLauncher(provider.executable, definition.updateArgs)
        providerUpdateLaunches.set(id, launchPromise)
        let launch
        try {
          launch = await launchPromise
        } finally {
          if (providerUpdateLaunches.get(id) === launchPromise) providerUpdateLaunches.delete(id)
        }
        if (launch.started && trigger === 'automatic') automaticUpdateLaunches.set(id, Date.now())
        if (launch.started) statuses.invalidate()
        return sendJson(response, 200, {
          ...launch,
          command,
          previousVersion: provider.version,
          message: launch.started
            ? 'Update opened in a terminal. Let it finish, then check again so Ensync can read the installed version.'
            : `Automatic launch was unavailable. Run the shown official self-update command in ${manualTerminal}.`,
        }, origin)
      }

      const installMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/install$/)
      if (request.method === 'POST' && installMatch) {
        const id = decodeURIComponent(installMatch[1])
        const definition = getProviderDefinition(id)
        if (!definition) {
          return sendJson(response, 404, { error: 'Unknown provider.' }, origin)
        }
        if (!hasInstallCommand(id)) {
          return sendJson(response, 409, {
            error: `${definition.name} does not have a verified curl install command.`,
            code: 'provider_install_unavailable',
          }, origin)
        }
        const body = await readJsonBody(request)
        if (body.launch !== true && body.launch !== false) {
          return sendJson(response, 400, {
            error: 'Provider install requests require an explicit launch boolean.',
            code: 'invalid_provider_install_request',
          }, origin)
        }
        const installInfo = getInstallCommand(id)
        const command = {
          command: installInfo.command,
          source: installInfo.source,
        }
        if (body.launch === false) {
          return sendJson(response, 200, {
            started: false,
            launchMode: 'manual',
            command,
            message: 'Run this install command in a terminal, then refresh provider status.',
          }, origin)
        }
        if (chatJobs.hasRunningJobs() || chats.hasRunningRuns?.()) {
          return sendJson(response, 409, {
            error: 'Wait for active agent runs to finish before installing a CLI.',
            code: 'provider_install_busy',
          }, origin)
        }
        // Launch the curl install command in a terminal. The terminal launcher
        // runs the command through the OS shell (osascript on macOS, PowerShell
        // on Windows), so we pass the full curl pipeline as a single shell
        // command string rather than splitting it into executable + args.
        const platform = process.platform
        const shellExecutable = platform === 'win32' ? 'powershell.exe' : '/bin/sh'
        const shellArgs = platform === 'win32'
          ? ['-NoProfile', '-Command', installInfo.command]
          : ['-c', installInfo.command]
        const launch = await terminalLauncher(shellExecutable, shellArgs)
        if (launch.started) statuses.invalidate()
        return sendJson(response, 200, {
          ...launch,
          command,
          message: launch.started
            ? 'Install opened in a terminal. Let it finish, then refresh so Ensync can detect the CLI.'
            : 'Automatic launch was unavailable. Run the shown install command in a terminal.',
        }, origin)
      }

      return sendJson(response, 404, { error: 'Not found.' }, origin)
    } catch (error) {
      if (error instanceof ChatRunError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
          safeToRetry: error.safeToRetry,
        }, origin)
      }
      if (error instanceof AccountSyncError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
        }, origin)
      }
      if (error instanceof ChatJobError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
          safeToRetry: error.safeToRetry,
        }, origin)
      }
      if (error instanceof DaemonLeaseError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
        }, origin)
      }
      if (error instanceof AgentConnectorError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
        }, origin)
      }
      if (error instanceof McpRegistryError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
        }, origin)
      }
      if (error instanceof ChatImageError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
        }, origin)
      }
      if (error instanceof SupportRepairError) {
        return sendJson(response, error.status, supportRepairErrorPayload(error), origin)
      }
      if (error instanceof SupportValidationError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
        }, origin)
      }
      if (error instanceof GitWorkflowError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
        }, origin)
      }
      if (error instanceof TelegramBridgeError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
        }, origin)
      }
      if (error instanceof RemoteSshError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
          safeToRetry: error.safeToRetry,
        }, origin)
      }
      if (error instanceof VirtualBoxError) {
        return sendJson(response, error.status, {
          error: error.message,
          code: error.code,
          partialState: error.partialState,
        }, origin)
      }
      const message = error instanceof Error ? error.message : 'Unexpected Ensync Host error.'
      return sendJson(response, 500, { error: message }, origin)
    }
  })
  server.once('close', () => {
    mcpRegistry.close()
    clearInterval(autoPushInterval)
    clearInterval(strandedRecoveryInterval)
    void scheduledTask.stop()
    void telegram.stopPolling?.()
    void syncBrokerHost.stop?.()
    conversationReplies.stop?.()
    worktreeJanitor.stop?.()
  })
  server.ensyncServices = {
    accountSync,
    chatImages,
    chatJobs,
    daemonLeases,
    deliveryCoordinator,
    landingCoordinator,
    mcpRegistry,
    projectIsolation,
    scheduledTask,
    systemSpeech,
    worktreeJanitor,
    syncBrokerHost,
    phoneSync,
    conversationReplies,
  }
  return server
}

async function hostCodeHealth(lifecycle) {
  if (typeof lifecycle?.codeStatus !== 'function') return null
  try {
    return await lifecycle.codeStatus()
  } catch {
    return null
  }
}

function hostWorkHealth(lifecycle) {
  if (typeof lifecycle?.workBusy !== 'function') return null
  try {
    const busy = lifecycle.workBusy()
    return Array.isArray(busy) ? { busy: busy.length > 0, reasons: busy } : null
  } catch {
    return null
  }
}

export function startEnsyncHost(options = {}) {
  const host = options.host ?? LOOPBACK_HOST
  const port = options.port ?? Number(process.env.ENSYNC_HOST_PORT || process.env.RELAY_HOST_PORT || DEFAULT_PORT)
  const server = createEnsyncHost(options)
  server.listen(port, host, () => {
    const address = server.address()
    const resolvedPort = typeof address === 'object' && address ? address.port : port
    console.log(`Ensync Host listening on http://${host}:${resolvedPort}`)
    server.ensyncServices?.landingCoordinator?.start?.().catch((error) => {
      console.error('Ensync automatic-landing recovery failed:', error instanceof Error ? error.message : error)
    })
    server.ensyncServices?.deliveryCoordinator?.start?.().catch((error) => {
      console.error('Ensync production-delivery recovery failed:', error instanceof Error ? error.message : error)
    })
    server.ensyncServices?.mcpRegistry?.startupSync?.().catch((error) => {
      console.error('Ensync MCP sync failed:', error instanceof Error ? error.message : error)
    })
    server.ensyncServices?.worktreeJanitor?.start?.()
    server.ensyncServices?.scheduledTask?.start?.().catch((error) => {
      console.error('Ensync scheduled task failed to start:', error instanceof Error ? error.message : error)
    })
    // A phone linked before this restart keeps working without the user
    // opening Settings.
    server.ensyncServices?.phoneSync?.restore?.().catch((error) => {
      console.error('Ensync phone sync failed to resume:', error instanceof Error ? error.message : error)
    })
  })
  return server
}



const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) startEnsyncHost()
