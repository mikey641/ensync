import { Worker } from 'node:worker_threads'
import { findExecutable, runProcess, subscriptionEnvironment } from './command.mjs'
import { parseCodexAppServerProbe, probeCodexAppServer } from './codex-app-server.mjs'
import { probeClaudeUsage } from './claude-usage.mjs'
import { probeCopilotAuthentication } from './copilot-auth.mjs'
import { probeCopilotUsage } from './copilot-usage.mjs'
import { probeAmpAccount } from './amp-usage.mjs'
import { probeAntigravityStatus } from './antigravity-usage.mjs'
import { probeDroidAuthentication } from './droid-auth.mjs'
import { probeDroidLimits } from './droid-limits.mjs'
import { probeJunieUsage } from './junie-usage.mjs'
import { getInstallCommand, hasInstallCommand } from './provider-install.mjs'
import { probeMcpConfig } from './provider-mcp.mjs'
import { probeOllamaRuntime } from './ollama-runtime.mjs'
import { probeOzWhoami } from './oz-whoami.mjs'
import { probeQoderStatus } from './qoder-status.mjs'
import { rankProvidersByAvailability } from './provider-availability.mjs'

// Tie-breaker only. Live provider lists are ordered by real availability (see
// provider-availability.mjs); this order decides what happens when two
// providers are equally available, and what the list looks like before any
// usage has been probed. Broadly recognized subscription coding agents appear
// first, followed by progressively more specialist discovery candidates. Ollama
// stays last because it is a separate local runtime, not a subscription.
const providerNavigationOrder = [
  'droid',
  'codex',
  'claude',
  'copilot',
  'cursor',
  'antigravity',
  'jules',
  'kimi',
  'kiro',
  'junie',
  'gitlab_duo',
  'oz',
  'amp',
  'auggie',
  'qoder',
  'codebuddy',
  'ollama',
]

const providerDefinitions = [
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    versionArgs: ['--version'],
    loginArgs: ['auth', 'login'],
    updateArgs: ['update'],
    authentication: probeClaudeAuthentication,
    usageKind: 'subscription_quota',
    usageReason:
      'Claude Code did not return verified zero-cost subscription usage data.',
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    versionArgs: ['--version'],
    loginArgs: ['login'],
    updateArgs: ['update'],
    authentication: probeCodexAuthentication,
    usageKind: 'subscription_quota',
    usageReason:
      'Codex app-server did not return ChatGPT rate-limit data for this account.',
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    command: 'kimi',
    versionArgs: ['--version'],
    loginArgs: ['login'],
    updateArgs: ['upgrade'],
    authentication: unsupportedAuthentication(
      'Kimi Code documents OAuth subscription login, but not a non-interactive account authentication-status command. Ensync will not inspect its credential files.',
    ),
    usageKind: 'subscription_quota',
    usageReason:
      'Kimi Code exposes subscription windows in its interactive usage view, but Ensync has not yet connected a verified non-consuming quota probe.',
  },
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    command: 'agy',
    versionArgs: ['--version'],
    loginArgs: [],
    updateStrategy: 'provider_automatic',
    authentication: async (executable, checkedAt) =>
      (await probeAntigravityStatus(executable, checkedAt)).authentication,
    usageKind: 'subscription_quota',
    usageReason:
      'Antigravity did not render its Models & Quota view, so no weekly model-group quota could be read.',
  },
  {
    id: 'jules',
    name: 'Google Jules',
    command: 'jules',
    versionArgs: ['version'],
    loginArgs: ['login'],
    authentication: unsupportedAuthentication(
      'Jules documents Google account login, but not a non-interactive authentication-status command.',
    ),
    usageKind: 'subscription_quota',
    usageReason:
      'Jules publishes daily task and concurrency limits by plan, but Ensync has no verified machine-readable account-usage command.',
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    command: 'copilot',
    versionArgs: ['version'],
    loginArgs: [],
    updateArgs: ['update'],
    authentication: probeCopilotAuthentication,
    usageKind: 'subscription_quota',
    usageReason:
      'Copilot account quota did not return a chat AI-credit snapshot through account.getQuota.',
  },
  {
    id: 'cursor',
    name: 'Cursor Agent',
    command: 'agent',
    commandAliases: ['cursor-agent'],
    versionArgs: ['--version'],
    loginArgs: ['login'],
    updateArgs: ['update'],
    authentication: probeCursorAuthentication,
    usageKind: 'unavailable',
    usageReason:
      'Cursor Agent status and about report the signed-in account and subscription tier, but no usage percentage or reset time.',
  },
  {
    id: 'kiro',
    name: 'Kiro CLI',
    command: 'kiro-cli',
    versionArgs: ['--version'],
    loginArgs: ['login'],
    updateStrategy: 'provider_automatic',
    authentication: probeKiroAuthentication,
    usageKind: 'unavailable',
    usageReason:
      'Kiro CLI whoami reports account identity and session status, not a subscription-credit percentage or reset time.',
  },
  {
    id: 'qoder',
    name: 'Qoder CLI',
    command: 'qodercli',
    versionArgs: ['--version'],
    loginArgs: ['login'],
    updateArgs: ['update'],
    authentication: async (executable, checkedAt) =>
      probeQoderStatus(executable, checkedAt),
    usageKind: 'unavailable',
    usageReason:
      'Qoder status reports the signed-in account but no credit percentage or reset time, so quota stays unavailable.',
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy Code',
    command: 'codebuddy',
    commandAliases: ['cbc'],
    versionArgs: ['--version'],
    loginArgs: [],
    updateArgs: ['update'],
    authentication: unsupportedAuthentication(
      'CodeBuddy uses browser account sign-in during first-run onboarding, but does not document a non-interactive authentication-status command.',
    ),
    usageKind: 'unavailable',
    usageReason:
      'CodeBuddy subscription credits are available in its account Usage dashboard, not through a supported machine-readable CLI quota command.',
  },
  {
    id: 'droid',
    name: 'Factory Droid',
    command: 'droid',
    versionArgs: ['--version'],
    loginArgs: [],
    updateArgs: ['update'],
    authentication: probeDroidAuthentication,
    usageKind: 'subscription_quota',
    usageReason:
      'Factory Droid reports Standard usage only in its interactive /limits view. Ensync drives that view in a disposable PTY and strictly parses the panel; the capture could not be completed and verified on this machine, so remaining capacity is unknown.',
  },
  {
    id: 'auggie',
    name: 'Augment Auggie',
    command: 'auggie',
    versionArgs: ['--version'],
    loginArgs: ['login'],
    updateArgs: ['upgrade'],
    authentication: probeAuggieAuthentication,
    usageKind: 'subscription_quota',
    usageReason:
      'Auggie reports account billing through `auggie account status --json`. Its signed-out state is verified (the CLI prints that it is not logged in), but the signed-in billing JSON has not been captured yet, so Ensync shows no balance until a login verifies the shape.',
  },
  {
    id: 'amp',
    name: 'Amp',
    command: 'amp',
    versionArgs: ['--version'],
    loginArgs: ['login'],
    updateArgs: ['update'],
    authentication: async (executable, checkedAt) =>
      (await probeAmpAccount(executable, checkedAt)).authentication,
    usageKind: 'subscription_quota',
    usageReason:
      'Amp usage reports the individual credit balance (for example "$0 remaining") but no included-allowance total or reset schedule, so Ensync shows the balance without a percentage.',
  },
  {
    id: 'gitlab_duo',
    name: 'GitLab Duo CLI',
    command: 'duo',
    versionArgs: ['--version'],
    loginArgs: [],
    authentication: unsupportedAuthentication(
      'GitLab Duo signs in by saving a GitLab Personal Access Token (api scope) into duo config during first-run setup. Ensync opens that setup but never reads, collects, or stores the token.',
    ),
    usageKind: 'unavailable',
    usageReason:
      'GitLab Credits are available in the GitLab usage dashboard, not through a supported local Duo quota-percentage command.',
  },
  {
    id: 'oz',
    name: 'Warp Oz',
    command: 'oz',
    versionArgs: ['--version'],
    loginArgs: ['login'],
    authentication: async (executable, checkedAt) =>
      probeOzWhoami(executable, checkedAt),
    usageKind: 'subscription_quota',
    usageReason:
      'Oz whoami reports the signed-in account but no plan-credit percentage or reset time, so quota stays unavailable.',
  },
  {
    id: 'junie',
    name: 'Junie CLI',
    command: 'junie',
    versionArgs: ['--version'],
    loginArgs: [],
    updateStrategy: 'provider_automatic',
    authentication: unsupportedAuthentication(
      'Junie documents JetBrains Account sign-in inside its interactive welcome screen, but no non-interactive account status command.',
    ),
    usageKind: 'subscription_quota',
    usageReason:
      "Junie did not render its /stats License & quota tab, so no license or credit balance could be read.",
  },
  {
    id: 'ollama',
    name: 'Ollama (local)',
    command: 'ollama',
    versionArgs: ['-v'],
    loginArgs: null,
    authentication: localRuntimeAuthentication,
    usageKind: 'local_runtime',
    usageReason:
      'Local Ollama models have no vendor subscription usage window. Ensync does not estimate hardware capacity or local model availability.',
  },
]

const providerNavigationRank = new Map(
  providerNavigationOrder.map((providerId, index) => [providerId, index]),
)
providerDefinitions.sort((left, right) =>
  (providerNavigationRank.get(left.id) ?? Number.MAX_SAFE_INTEGER)
    - (providerNavigationRank.get(right.id) ?? Number.MAX_SAFE_INTEGER),
)

const providerCatalog = {
  claude: {
    routeKind: 'subscription',
    chatExecution: 'supported',
    setupKind: 'login_command',
    documentationUrl: 'https://code.claude.com/docs/en/installation',
    catalogReason: 'Ensync Host has a tested structured Claude Code runner.',
  },
  codex: {
    routeKind: 'subscription',
    chatExecution: 'supported',
    setupKind: 'login_command',
    documentationUrl: 'https://developers.openai.com/codex/cli/',
    catalogReason: 'Ensync Host has a tested structured Codex runner.',
  },
  kimi: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'login_command',
    documentationUrl: 'https://www.kimi.com/help/kimi-code/cli-getting-started',
    catalogReason: 'Discovery and OAuth login are wired, but Ensync will not run Kimi until its ACP runner, quota probe, and paid Extra Usage guard are tested.',
  },
  antigravity: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'interactive_onboarding',
    documentationUrl: 'https://antigravity.google/docs/cli/install',
    catalogReason: 'Google account onboarding is wired, but Ensync does not yet have a tested Antigravity event runner or machine-readable quota adapter.',
  },
  jules: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'login_command',
    documentationUrl: 'https://jules.google/docs/cli/reference/',
    catalogReason: 'Jules uses Google AI plan cloud sessions rather than the local worktree subprocess contract; execution and usage routing are not enabled.',
  },
  copilot: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'interactive_onboarding',
    documentationUrl: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
    catalogReason: 'Account verification and its agent-credit quota are wired through the Copilot SDK (auth.getStatus and account.getQuota). Ensync task execution and automatic fallback are not enabled yet.',
  },
  cursor: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'login_command',
    documentationUrl: 'https://docs.cursor.com/en/cli/installation',
    catalogReason: 'The structured runner and OS sandbox are implemented, but Cursor login does not prove paid Additional Usage is disabled. Execution remains off until the CLI exposes a machine-verifiable per-run no-overage boundary.',
  },
  kiro: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'login_command',
    documentationUrl: 'https://kiro.dev/docs/cli/installation/',
    catalogReason: 'Discovery and account status are wired, but Ensync Host does not yet have a tested Kiro event runner.',
  },
  qoder: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'login_command',
    documentationUrl: 'https://docs.qoder.com/en/cli/quick-start',
    catalogReason: 'Account verification is wired through qodercli status (logged_in and email). Ensync does not yet have a tested Qoder event runner or CLI quota adapter.',
  },
  codebuddy: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'interactive_onboarding',
    documentationUrl: 'https://www.codebuddy.ai/docs/cli/quickstart',
    catalogReason: 'Ensync has a complete CodeBuddy runner (stdin prompt, stream-json result event, permission mode and cwd verified from the session init echo before the prompt is sent), but CodeBuddy is not signed in on this machine, so no authenticated turn has been verified — in particular whether a headless permission request is denied rather than left waiting. Chat stays gated until it is. No CLI quota adapter exists; credits live in the web dashboard.',
  },
  droid: {
    routeKind: 'subscription',
    chatExecution: 'supported',
    setupKind: 'interactive_onboarding',
    documentationUrl: 'https://docs.factory.ai/cli/getting-started/quickstart',
    catalogReason: 'Ensync Host has a tested structured Factory Droid runner with Standard quota telemetry.',
  },
  auggie: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'login_command',
    documentationUrl: 'https://docs.augmentcode.com/cli/setup-auggie/install-auggie-cli',
    catalogReason: 'Ensync has a complete Auggie runner (prompt on stdin in --print mode, a single terminal type:"result" object, and per-tool deny rules pinned with --permission), but Auggie is not signed in on this machine, so no authenticated turn has been verified — in particular whether a denied tool in a headless run is refused and reported rather than left waiting. Chat stays gated until it is. No provider-wide quota adapter exists; credits live in auggie account status and per-session stats.',
  },
  amp: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'login_command',
    documentationUrl: 'https://ampcode.com/manual',
    catalogReason: 'Account verification and the credit balance are wired through amp usage (Signed in as …, Individual credits: $… remaining). Amp stays discovery-only because its headless agent run blocks indefinitely on this machine, so no runner could be verified, and there is no paid-credit guard.',
  },
  gitlab_duo: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'interactive_onboarding',
    documentationUrl: 'https://docs.gitlab.com/user/gitlab_duo_cli/set_up/',
    catalogReason: 'Ensync can open GitLab Duo first-run setup, which asks for the GitLab instance URL and a Personal Access Token with api scope. The token can instead be supplied through the --gitlab-auth-token flag or the GITLAB_TOKEN environment variable. Setup still requires a GitLab namespace with an active Duo plan, and no chat or quota adapter is enabled.',
  },
  oz: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'login_command',
    documentationUrl: 'https://docs.warp.dev/reference/cli',
    catalogReason: 'Account verification is wired through oz whoami (email and display name). Oz can still only take a prompt as a command-line argument or a server-stored prompt ID, publishes no terminal event for its ndjson stream, and expresses agent permissions only as Warp-synced execution profiles that no run flag can pin — so Ensync has no runner, quota adapter, or paid-credit guard.',
  },
  junie: {
    routeKind: 'subscription',
    chatExecution: 'discovery_only',
    setupKind: 'interactive_onboarding',
    documentationUrl: 'https://junie.jetbrains.com/docs/junie-cli.html',
    catalogReason: 'Ensync can open Junie onboarding, where the welcome screen offers Continue with JetBrains account or signing in with a Junie API key from junie.jetbrains.com/cli. Setup remains usage-based, and Ensync cannot verify account status or execute Junie chats yet.',
  },
  ollama: {
    routeKind: 'local',
    chatExecution: 'discovery_only',
    setupKind: 'none',
    documentationUrl: 'https://ollama.com/download',
    catalogReason: 'Ensync detects the local runtime and reports server reachability plus installed models. Ollama is an inference server rather than a coding agent — it cannot read or write files, run commands, or hold a session — so it is not a chat provider and is not gated pending work; local model discovery is the whole supported surface.',
  },
}

// Conflict resolution is a separate provider capability from ordinary chat.
// Every catalog entry receives an explicit state so adding a provider cannot
// silently make it eligible for background Git mutation. Supported resolvers
// keep the account/provider-selected model (model catalogs and entitlements
// differ by account) and use the deepest reasoning level verified across each
// runner's current CLI contract.
const landingResolutionProfiles = new Map([
  ['codex', {
    state: 'supported',
    modelPolicy: 'provider_default',
    model: null,
    effort: 'max',
    reason: 'Codex has a contained subscription runner and a verified maximum reasoning-effort flag.',
  }],
  ['claude', {
    state: 'supported',
    modelPolicy: 'provider_default',
    model: null,
    effort: 'max',
    reason: 'Claude Code has a contained subscription runner and a verified maximum session effort.',
  }],
  ['droid', {
    state: 'supported',
    modelPolicy: 'provider_default',
    model: null,
    effort: 'max',
    reason: 'Factory Droid has a contained subscription runner and a verified maximum reasoning-effort setting.',
  }],
])

const providerIds = new Set(providerDefinitions.map((provider) => provider.id))

function providerCatalogEntry(id) {
  const catalog = providerCatalog[id]
  const landingResolution = landingResolutionProfiles.get(id) ?? {
    state: catalog.chatExecution === 'discovery_only' ? 'discovery_only' : 'unavailable',
    modelPolicy: null,
    model: null,
    effort: null,
    reason: catalog.catalogReason,
  }
  return { ...catalog, landingResolution: { ...landingResolution } }
}

function now() {
  return new Date().toISOString()
}

function unavailableAuthentication(reason, checkedAt, timedOut = false) {
  return {
    state: 'unavailable',
    ...(timedOut ? { timedOut: true } : {}),
    method: null,
    reason,
    source: 'cli',
    checkedAt,
  }
}

function unsupportedAuthentication(reason) {
  return async (_executable, checkedAt) => ({
    state: 'unknown',
    method: null,
    reason,
    source: 'cli',
    checkedAt,
    exactPlan: null,
  })
}

async function localRuntimeAuthentication(_executable, checkedAt) {
  return {
    state: 'not_required',
    method: 'Local runtime',
    reason: 'Ollama is a local runtime and does not require a subscription login.',
    source: 'cli',
    checkedAt,
    exactPlan: null,
  }
}

function combinedOutput(result) {
  return [result.stdout, result.stderr].filter(Boolean).join('\n')
}

function providerLogin(value) {
  if (typeof value !== 'string') return null
  const login = value.trim()
  if (!login || login.length > 120 || /[\u0000-\u001f\u007f]/.test(login)) return null
  return login
}

function providerUpdateStrategy(provider) {
  if (Array.isArray(provider.updateArgs)) return 'ensync_command'
  return provider.updateStrategy ?? 'official_guide'
}

function providerUpdateReason(provider, installed) {
  const strategy = providerUpdateStrategy(provider)
  if (strategy === 'ensync_command') {
    return installed
      ? `${provider.name} provides a verified self-update command. The CLI remains authoritative for its install method, release channel, and result.`
      : `Install ${provider.name} before running its official self-update command.`
  }
  if (strategy === 'provider_automatic') {
    return installed
      ? `${provider.name} checks for and applies CLI updates through its own automatic updater. Ensync includes it in update reviews without starting an agent session.`
      : `Install ${provider.name} to use its provider-managed automatic updater.`
  }
  return installed
    ? `${provider.name} updates depend on its installation method or operating system. Use the official installation and update guide.`
    : `Install ${provider.name} from its official installation and update guide.`
}

function extractJsonObject(value) {
  const start = value.indexOf('{')
  const end = value.lastIndexOf('}')
  if (start === -1 || end <= start) return null

  try {
    return JSON.parse(value.slice(start, end + 1))
  } catch {
    return null
  }
}

export function parseCodexAuthentication(result, checkedAt = now()) {
  const output = combinedOutput(result)
  const lower = output.toLowerCase()

  if (result.timedOut || result.error) {
    return unavailableAuthentication(
      result.timedOut ? 'Codex login status timed out.' : 'Codex login status could not be started.',
      checkedAt,
      result.timedOut,
    )
  }
  const signedOut = lower.includes('not logged in') || lower.includes('not authenticated')
  if (result.exitCode === 0 && !signedOut && /^\s*logged in\b/im.test(output)) {
    return {
      state: 'authenticated',
      method: lower.includes('chatgpt') ? 'ChatGPT login' : 'CLI login',
      reason: 'Codex CLI reports an active login.',
      source: 'cli',
      checkedAt,
      exactPlan: null,
    }
  }
  if (signedOut) {
    return {
      state: 'not_authenticated',
      method: null,
      reason: 'Codex CLI reports that it is not logged in.',
      source: 'cli',
      checkedAt,
      exactPlan: null,
    }
  }
  return unavailableAuthentication('Codex returned no recognized authentication status.', checkedAt)
}

// CLI startup and account reads can exceed the generic process timeout while
// other chats are running. Only the read-only status commands get this budget.
const LOGIN_STATUS_TIMEOUT_MS = 20_000
const CODEX_ACCOUNT_TIMEOUT_MS = 30_000

export async function probeCodexAuthentication(executable, checkedAt, options = {}) {
  const run = options.runProcess ?? runProcess
  return parseCodexAuthentication(
    await run(executable, ['login', 'status'], { timeoutMs: LOGIN_STATUS_TIMEOUT_MS }),
    checkedAt,
  )
}

export function parseClaudeAuthentication(result, checkedAt = now()) {
  if (result.timedOut || result.error) {
    return unavailableAuthentication(
      result.timedOut ? 'Claude auth status timed out.' : 'Claude auth status could not be started.',
      checkedAt,
      result.timedOut,
    )
  }

  const parsed = extractJsonObject(combinedOutput(result))
  if (parsed && typeof parsed.loggedIn === 'boolean') {
    const exactPlan =
      typeof parsed.subscriptionType === 'string' && parsed.subscriptionType.trim()
        ? parsed.subscriptionType.trim()
        : null
    return {
      state: parsed.loggedIn ? 'authenticated' : 'not_authenticated',
      method:
        parsed.loggedIn && typeof parsed.authMethod === 'string' ? parsed.authMethod : null,
      reason: parsed.loggedIn
        ? 'Claude Code reports an active login.'
        : 'Claude Code reports that it is not logged in.',
      source: 'cli',
      checkedAt,
      exactPlan,
    }
  }

  return unavailableAuthentication('Claude Code returned no recognized authentication status.', checkedAt)
}

// Claude Code reads its login from the macOS keychain through a `security`
// subprocess with a 2s timeout and treats a timed-out read as "no credentials".
// Under heavy CPU load that makes `auth status` report `loggedIn: false` for a
// signed-in user, so a negative answer is re-checked before it is believed. A
// real logout still settles within a few fast probes.
export const CLAUDE_NOT_AUTHENTICATED_RECHECKS = 2
const CLAUDE_AUTH_RECHECK_PAUSE_MS = 1_000

export async function probeClaudeAuthentication(executable, checkedAt, options = {}) {
  const run = options.runProcess ?? runProcess
  const pauseMs = options.recheckPauseMs ?? CLAUDE_AUTH_RECHECK_PAUSE_MS
  let authentication = null
  for (let attempt = 0; attempt <= CLAUDE_NOT_AUTHENTICATED_RECHECKS; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs))
    authentication = parseClaudeAuthentication(
      await run(executable, ['auth', 'status', '--json'], { timeoutMs: LOGIN_STATUS_TIMEOUT_MS }),
      checkedAt,
    )
    if (authentication.state !== 'not_authenticated') return authentication
  }
  return authentication
}

export function parseCursorAuthentication(result, checkedAt = now(), account = null) {
  const output = combinedOutput(result)
  if (result.timedOut || result.error) {
    return unavailableAuthentication(
      result.timedOut ? 'Cursor Agent status timed out.' : 'Cursor Agent status could not be started.',
      checkedAt,
    )
  }

  // `agent status --format json` is the structured surface: an explicit
  // `status` value plus a `userInfo.email` that identifies the account. The
  // text heuristics below remain for older `agent status` output.
  const parsed = extractJsonObject(output)
  if (parsed && !Array.isArray(parsed) && typeof parsed.status === 'string') {
    if (parsed.status === 'authenticated' && parsed.isAuthenticated !== false) {
      return {
        state: 'authenticated',
        method: 'Cursor login',
        accountLogin: providerLogin(parsed.userInfo?.email ?? account?.login),
        reason: 'Cursor Agent reports an active login.',
        source: 'cli',
        checkedAt,
        exactPlan: account?.plan ?? null,
      }
    }
    if (parsed.status === 'not_authenticated' || parsed.isAuthenticated === false) {
      return {
        state: 'not_authenticated',
        method: null,
        accountLogin: null,
        reason: 'Cursor Agent reports that it is not logged in.',
        source: 'cli',
        checkedAt,
        exactPlan: null,
      }
    }
  }

  const lower = output.toLowerCase()
  if (lower.includes('not authenticated') || lower.includes('not logged in')) {
    return {
      state: 'not_authenticated',
      method: null,
      reason: 'Cursor Agent reports that it is not logged in.',
      source: 'cli',
      checkedAt,
      exactPlan: null,
    }
  }
  if (result.exitCode === 0 && (lower.includes('authenticated') || lower.includes('logged in'))) {
    return {
      state: 'authenticated',
      method: 'Cursor login',
      reason: 'Cursor Agent reports an active login.',
      source: 'cli',
      checkedAt,
      exactPlan: null,
    }
  }
  return unavailableAuthentication('Cursor Agent returned no recognized authentication status.', checkedAt)
}

/**
 * `agent about --format json` carries the account email and, separately from
 * the status command, the subscription tier. It has no authentication-state
 * field, so it is merged onto the status result rather than trusted on its own.
 */
export function parseCursorAbout(result) {
  if (result?.timedOut || result?.error) return { plan: null, login: null }
  const parsed = extractJsonObject(combinedOutput(result))
  if (!parsed || Array.isArray(parsed)) return { plan: null, login: null }
  const plan = typeof parsed.subscriptionTier === 'string' && parsed.subscriptionTier.trim()
    ? parsed.subscriptionTier.trim()
    : null
  return { plan, login: providerLogin(parsed.userEmail) }
}

async function probeCursorAuthentication(executable, checkedAt) {
  const [statusResult, aboutResult] = await Promise.all([
    runProcess(executable, ['status', '--format', 'json']),
    runProcess(executable, ['about', '--format', 'json']),
  ])
  return parseCursorAuthentication(statusResult, checkedAt, parseCursorAbout(aboutResult))
}

export function parseKiroAuthentication(result, checkedAt = now()) {
  if (result.timedOut || result.error) {
    return unavailableAuthentication(
      result.timedOut ? 'Kiro whoami timed out.' : 'Kiro whoami could not be started.',
      checkedAt,
    )
  }

  const parsed = extractJsonObject(combinedOutput(result))
  if (parsed && !Array.isArray(parsed) && Object.hasOwn(parsed, 'account') && parsed.account === null) {
    return {
      state: 'not_authenticated',
      method: null,
      reason: 'Kiro CLI reports that no account is logged in.',
      source: 'cli',
      checkedAt,
      exactPlan: null,
    }
  }
  if (result.exitCode === 0 && parsed && !Array.isArray(parsed)) {
    return {
      state: 'authenticated',
      method: 'Kiro account login',
      accountLogin: providerLogin(parsed.email),
      reason: 'Kiro CLI whoami returned an authenticated account.',
      source: 'cli',
      checkedAt,
      exactPlan: null,
    }
  }

  const lower = combinedOutput(result).toLowerCase()
  if (lower.includes('not logged in') || lower.includes('not authenticated') || lower.includes('login required')) {
    return {
      state: 'not_authenticated',
      method: null,
      reason: 'Kiro CLI reports that it is not logged in.',
      source: 'cli',
      checkedAt,
      exactPlan: null,
    }
  }
  return unavailableAuthentication('Kiro CLI returned no recognized whoami status.', checkedAt)
}

async function probeKiroAuthentication(executable, checkedAt) {
  return parseKiroAuthentication(
    await runProcess(executable, ['whoami', '--format', 'json']),
    checkedAt,
  )
}

/**
 * `auggie account status --json` doubles as the signed-in signal and the future
 * billing surface. The signed-out text is verified: the CLI prints "You are not
 * currently logged in to Augment." with exit code 0. The signed-in billing JSON
 * has not been captured on a signed-in machine yet, so the parser returns the
 * account state without inventing a balance shape.
 */
export function parseAuggieAccountStatus(result, checkedAt = now()) {
  if (result.timedOut || result.error) {
    return unavailableAuthentication(
      result.timedOut ? 'Auggie account status timed out.' : 'Auggie account status could not be started.',
      checkedAt,
    )
  }
  const output = combinedOutput(result)
  if (/not currently logged in/i.test(output)) {
    return {
      state: 'not_authenticated',
      method: null,
      accountLogin: null,
      reason: 'Auggie reports that it is not signed in.',
      source: 'cli',
      checkedAt,
      exactPlan: null,
    }
  }
  const parsed = extractJsonObject(output)
  if (!parsed || Array.isArray(parsed)) {
    return unavailableAuthentication('Auggie returned no recognized account status.', checkedAt)
  }
  const signedIn = parsed.loggedIn !== false && parsed.isAuthenticated !== false
  return {
    state: signedIn ? 'authenticated' : 'not_authenticated',
    method: 'Augment account',
    accountLogin: providerLogin(parsed.email ?? parsed.login ?? parsed.account?.email),
    reason: signedIn
      ? 'Auggie account status returned the account billing record.'
      : 'Auggie reports that it is not signed in.',
    source: 'cli',
    checkedAt,
    exactPlan: null,
  }
}

async function probeAuggieAuthentication(executable, checkedAt) {
  return parseAuggieAccountStatus(
    await runProcess(executable, ['account', 'status', '--json']),
    checkedAt,
  )
}

/**
 * ChatGPT plans the Codex CLI can report that are not a paid subscription.
 * The value comes verbatim from app-server `account/read` (`planType`); Ensync
 * never infers a plan, so only an exact CLI-reported plan can gate Codex.
 */
export const CODEX_INELIGIBLE_PLANS = new Set(['free'])

/**
 * Ensync routes only to paid subscription plans. A Codex account signed in on
 * the ChatGPT Free plan stays installed and authenticated, and its CLI-reported
 * usage stays visible, but it is unavailable for chats, automatic fallback,
 * repairs, and landing resolution until the account reports a paid plan again.
 */
export function codexPlanGate(status) {
  if (!status || status.id !== 'codex' || status.connectionState !== 'ready') return status
  const reportedPlan = typeof status.usage?.plan === 'string' ? status.usage.plan.trim() : ''
  if (!reportedPlan || !CODEX_INELIGIBLE_PLANS.has(reportedPlan.toLowerCase())) return status
  const planLabel = `${reportedPlan.charAt(0).toUpperCase()}${reportedPlan.slice(1)}`
  const reason = `Codex is signed in with a ChatGPT ${planLabel} plan. Ensync routes only to paid subscription plans, so Codex stays unavailable for chats, automatic fallback, and repairs until the account reports a paid plan.`
  return {
    ...status,
    connectionState: 'unavailable',
    authentication: { ...status.authentication, reason },
    connectReason: reason,
  }
}

function connectionState(installed, authentication) {
  if (!installed) return 'unavailable'
  if (authentication.state === 'authenticated' || authentication.state === 'not_required') return 'ready'
  if (authentication.state === 'not_authenticated') return 'needs_authentication'
  if (authentication.state === 'unknown') return 'installed_unverified'
  return 'checking_failed'
}

function usageFor(provider, authentication, checkedAt) {
  const exactPlan = authentication.exactPlan ?? null
  return {
    availability: exactPlan ? 'partial' : 'unavailable',
    source: exactPlan ? 'cli' : 'unavailable',
    kind: provider.usageKind,
    plan: exactPlan,
    model: null,
    usedPercent: null,
    remainingPercent: null,
    resetAt: null,
    checkedAt,
    details: [],
    reason: provider.usageReason,
  }
}

// A busy Host can process an expired timer before it drains already available
// CLI output. Give each desktop provider its own event loop for that one read.
// The Host still owns the cache, invalidation and per-provider single flight.
function inspectProviderStatus(provider) {
  if ((provider.id !== 'codex' && provider.id !== 'claude')
    || provider !== getProviderDefinition(provider.id)) return inspectProvider(provider)

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./provider-inspection-worker.mjs', import.meta.url), {
      workerData: provider.id,
      execArgv: [],
      env: subscriptionEnvironment(),
    })
    const exitedEarly = (code) => {
      reject(new Error(`${provider.name} status worker exited without a result (code ${code}).`))
    }
    worker.once('exit', exitedEarly)
    worker.once('error', reject)
    worker.once('message', (status) => {
      worker.off('exit', exitedEarly)
      resolve(status)
    })
  })
}

export async function inspectProvider(provider) {
  const checkedAt = now()
  const commandCandidates = [provider.command, ...(provider.commandAliases ?? [])]
  let executable = null
  let detectedCommand = provider.command
  for (const command of commandCandidates) {
    executable = await findExecutable(command)
    if (executable) {
      detectedCommand = command
      break
    }
  }
  const catalog = providerCatalogEntry(provider.id)

  if (!executable) {
    const authentication = unavailableAuthentication(
      `${commandCandidates.join(' or ')} was not found on PATH.`,
      checkedAt,
    )
    const installCommand = hasInstallCommand(provider.id)
      ? getInstallCommand(provider.id)
      : null
    const mcp = await probeMcpConfig(provider.id)
    return {
      id: provider.id,
      name: provider.name,
      command: provider.command,
      installed: false,
      executable: null,
      mcp,
      version: null,
      connectionState: 'unavailable',
      authentication,
      usage: usageFor(provider, authentication, checkedAt),
      availableModels: [],
      canConnect: false,
      connectReason: `Install ${provider.name} and make ${commandCandidates.join(' or ')} available on PATH.`,
      canInstall: hasInstallCommand(provider.id),
      installCommand,
      canUpdate: false,
      updateStrategy: providerUpdateStrategy(provider),
      updateReason: providerUpdateReason(provider, false),
      ...catalog,
      checkedAt,
    }
  }

  // Amp's one `usage` process reports both the signed-in account and the credit
  // balance, so it runs exactly once and serves both the authentication result
  // and the usage detail.
  const ampAccountPromise = provider.id === 'amp'
    ? probeAmpAccount(executable, checkedAt)
    : Promise.resolve(null)
  // Antigravity's one /usage process reports both the signed-in account and the
  // weekly model-group quota, so it runs exactly once and serves both.
  const antigravityAccountPromise = provider.id === 'antigravity'
    ? probeAntigravityStatus(executable, checkedAt)
    : Promise.resolve(null)

  const [versionResult, authentication, ampAccount, antigravityAccount] = await Promise.all([
    runProcess(executable, provider.versionArgs),
    provider.id === 'amp'
      ? ampAccountPromise.then((account) => account.authentication)
      : provider.id === 'antigravity'
        ? antigravityAccountPromise.then((account) => account.authentication)
        : provider.authentication(executable, checkedAt),
    ampAccountPromise,
    antigravityAccountPromise,
  ])
  const ampUsage = provider.id === 'amp' ? (ampAccount?.usage ?? null) : null
  const antigravityUsage = provider.id === 'antigravity' ? (antigravityAccount?.usage ?? null) : null
  const codexAppServerResult = provider.id === 'codex' && authentication.state === 'authenticated'
    ? await probeCodexAppServer(executable, { timeoutMs: CODEX_ACCOUNT_TIMEOUT_MS })
    : null
  const codexProbe = codexAppServerResult
    ? parseCodexAppServerProbe(codexAppServerResult.responses, checkedAt)
    : null
  const claudeUsage = provider.id === 'claude' && authentication.state === 'authenticated'
    ? await probeClaudeUsage(executable, checkedAt, authentication.exactPlan ?? null)
    : null
  const copilotUsage = provider.id === 'copilot' && authentication.state === 'authenticated'
    ? await probeCopilotUsage(executable, checkedAt)
    : null
  const droidLimits = provider.id === 'droid' && authentication.state === 'authenticated'
    ? await probeDroidLimits(executable, checkedAt)
    : null
  const junieUsage = provider.id === 'junie'
    ? await probeJunieUsage(executable, checkedAt)
    : null
  const ollamaProbe = provider.id === 'ollama'
    ? await probeOllamaRuntime(executable, checkedAt)
    : null
  const versionOutput = combinedOutput(versionResult).split('\n')[0]?.trim()
  const version = versionResult.exitCode === 0 && versionOutput ? versionOutput : null
  const mcp = await probeMcpConfig(provider.id)

  return codexPlanGate({
    id: provider.id,
    name: provider.name,
    mcp,
    command: detectedCommand,
    installed: true,
    executable,
    version,
    connectionState: connectionState(true, authentication),
    authentication,
    usage: codexProbe?.usage ?? claudeUsage ?? droidLimits ?? copilotUsage ?? junieUsage ?? ollamaProbe?.usage ?? ampUsage ?? antigravityUsage ?? usageFor(provider, authentication, checkedAt),
    availableModels: codexProbe?.models ?? ollamaProbe?.models ?? [],
    canConnect: Array.isArray(provider.loginArgs),
    connectReason: Array.isArray(provider.loginArgs)
      ? null
      : catalog.setupKind === 'none'
        ? `${provider.name} does not require an account login.`
        : `${provider.name} does not provide a provider-neutral subscription login command.`,
    canInstall: hasInstallCommand(provider.id),
    installCommand: hasInstallCommand(provider.id)
      ? getInstallCommand(provider.id)
      : null,
    canUpdate: Array.isArray(provider.updateArgs),
    updateStrategy: providerUpdateStrategy(provider),
    updateReason: providerUpdateReason(provider, true),
    ...catalog,
    checkedAt,
  })
}

/**
 * The desktop Host defaults ENSYNC_PROVIDERS to claude,codex. When unset
 * in tests or standalone Hosts, every known provider is available for probing.
 */
export function enabledProviderIds(env = process.env) {
  const raw = typeof env.ENSYNC_PROVIDERS === 'string' ? env.ENSYNC_PROVIDERS.trim() : ''
  if (!raw) return null
  const ids = raw.split(',').map((value) => value.trim()).filter((value) => providerIds.has(value))
  return ids.length ? new Set(ids) : null
}

export function isProviderEnabled(id, env = process.env) {
  const enabled = enabledProviderIds(env)
  return isProviderId(id) && (!enabled || enabled.has(id))
}

export function enabledProviderDefinitions(env = process.env) {
  const enabled = enabledProviderIds(env)
  return enabled ? providerDefinitions.filter((provider) => enabled.has(provider.id)) : providerDefinitions
}

export function isProviderId(value) {
  return providerIds.has(value)
}

export function getProviderDefinition(id) {
  return providerDefinitions.find((provider) => provider.id === id) ?? null
}

export function getProviderCatalog() {
  return providerDefinitions.map((provider) => ({
    id: provider.id,
    name: provider.name,
    ...providerCatalogEntry(provider.id),
  }))
}

// A usage probe drives a real CLI, so it can lose a race it has no stake in: a
// busy machine, a manual refresh landing on a scheduled one, a CLI that dies on
// startup. Discarding a percentage the CLI already verified because the *next*
// read failed tells the person their quota is unknown when Ensync knows it, and
// the card visibly flips between a number and "quota unavailable".
//
// A verified reading is therefore kept across a failed refresh, but never
// laundered as fresh: it keeps the checkedAt of the read that produced it, says
// so in its reason, and carries stale: true. It is dropped as soon as it stops
// being evidence — the account logged out, the CLI disappeared, or the reading
// aged past the retention window — because a frozen percentage would be a
// worse lie than an honest blank.
const VERIFIED_USAGE_RETENTION_MS = 30 * 60_000

function isVerifiedUsage(usage) {
  return usage?.source === 'cli' && typeof usage.usedPercent === 'number'
}

// Only the state that made the old reading true. A percentage captured while
// authenticated says nothing about a provider that has since logged out.
function usageEvidenceKey(provider) {
  return `${provider?.installed === true ? 'installed' : 'absent'}:${provider?.authentication?.state ?? 'unknown'}`
}

function retainedUsage(usage) {
  return {
    ...usage,
    stale: true,
    reason: `${usage.reason} This check returned no new quota. The last verified reading was measured at ${usage.checkedAt}.`,
  }
}

export class ProviderStatusService {
  #cache = null
  #cacheDurationMs
  #definitions
  #inspect
  #inFlight = null
  #inspecting = new Map()
  #generation = 0
  #invalidatedWhileRefreshing = false
  #verifiedUsage = new Map()
  #verifiedUsageRetentionMs
  #now

  constructor(options = {}) {
    this.#cacheDurationMs = options.cacheDurationMs ?? 60_000
    // Disabled providers are never probed, so their CLIs are never spawned.
    this.#definitions = options.definitions ?? enabledProviderDefinitions()
    this.#inspect = options.inspectProvider ?? inspectProviderStatus
    this.#verifiedUsageRetentionMs = options.verifiedUsageRetentionMs ?? VERIFIED_USAGE_RETENTION_MS
    this.#now = options.now ?? (() => Date.now())
  }

  #keepVerifiedUsage(providers) {
    const currentMs = this.#now()
    return providers.map((provider) => {
      const evidenceKey = usageEvidenceKey(provider)
      if (isVerifiedUsage(provider?.usage)) {
        this.#verifiedUsage.set(provider.id, { usage: provider.usage, evidenceKey, capturedAtMs: currentMs })
        return provider
      }
      const retained = this.#verifiedUsage.get(provider?.id)
      if (!retained) return provider
      // A timed-out login check supplies no new account evidence. Keep only
      // the dated meter, never a successful login or routing eligibility.
      const loginTimedOut = provider.installed && provider.authentication?.state === 'unavailable'
        && provider.authentication.timedOut === true && retained.evidenceKey === 'installed:authenticated'
      const plan = provider.authentication?.exactPlan ?? provider.usage?.plan
      const planChanged = plan && retained.usage.plan && plan !== retained.usage.plan
      if ((!loginTimedOut && retained.evidenceKey !== evidenceKey) || planChanged
        || currentMs - retained.capturedAtMs > this.#verifiedUsageRetentionMs) {
        this.#verifiedUsage.delete(provider.id)
        return provider
      }
      return { ...provider, usage: retainedUsage(retained.usage) }
    })
  }

  async list(options = {}) {
    const cacheValid =
      this.#cache && Date.now() - this.#cache.createdAt < this.#cacheDurationMs

    if (this.#inFlight) return this.#inFlight
    if (!options.refresh && cacheValid) return this.#cache.providers

    this.#inFlight = this.#refreshUntilCurrent()
    try {
      return await this.#inFlight
    } finally {
      this.#inFlight = null
    }
  }

  async #refreshUntilCurrent() {
    let providers
    do {
      this.#invalidatedWhileRefreshing = false
      providers = await Promise.all(this.#definitions.map((provider) => this.#inspectShared(provider)))
    } while (this.#invalidatedWhileRefreshing)

    // Retention runs before ranking so a provider whose probe lost a race keeps
    // its place in the list instead of sinking to "capacity unknown".
    const ranked = rankProvidersByAvailability(this.#keepVerifiedUsage(providers), providerNavigationOrder)
    this.#cache = { createdAt: Date.now(), providers: ranked }
    return ranked
  }

  /** One live CLI probe per provider, shared by overlapping catalog and single-provider refreshes. */
  #inspectShared(definition) {
    const active = this.#inspecting.get(definition.id)
    if (active) return active
    const probe = new Promise((resolve) => resolve(this.#inspect(definition)))
      .finally(() => {
        if (this.#inspecting.get(definition.id) === probe) this.#inspecting.delete(definition.id)
      })
    this.#inspecting.set(definition.id, probe)
    return probe
  }

  async get(id, options = {}) {
    if (!isProviderId(id) || !this.#definitions.some((provider) => provider.id === id)) return null
    if (!options.refresh) {
      const providers = await this.list(options)
      return providers.find((provider) => provider.id === id) ?? null
    }

    // A forced read for one provider probes only that provider. Refreshing the
    // whole catalog here drove every installed CLI before each chat run and
    // held the run for most of a minute before its own provider could start.
    const definition = this.#definitions.find((provider) => provider.id === id)
    if (!definition) return null
    let inspected
    let generation
    do {
      generation = this.#generation
      inspected = await this.#inspectShared(definition)
    } while (generation !== this.#generation)

    const [provider] = this.#keepVerifiedUsage([inspected])
    if (this.#cache?.providers.some((cached) => cached.id === id)) {
      // Keep the catalog's createdAt: the other providers were not re-probed.
      this.#cache = {
        ...this.#cache,
        providers: rankProvidersByAvailability(
          this.#cache.providers.map((cached) => cached.id === id ? provider : cached),
          providerNavigationOrder,
        ),
      }
    }
    return provider
  }

  invalidate() {
    this.#cache = null
    this.#generation += 1
    // A probe that started before the invalidation must not satisfy a later read.
    this.#inspecting.clear()
    if (this.#inFlight) this.#invalidatedWhileRefreshing = true
  }
}
