import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ProviderStatusService, parseCodexAuthentication, probeClaudeAuthentication, probeCodexAuthentication,
} from './providers.mjs'
import { loginCheckFailure, providerLoginLabel, providerLoginSummary } from '../src/lib/providerLoginText.mjs'

function status(provider, generation) {
  return { id: provider.id, generation }
}

test('provider status service coalesces simultaneous reads and serves its shared cache', async () => {
  let calls = 0
  const service = new ProviderStatusService({
    definitions: [{ id: 'codex' }],
    cacheDurationMs: 60_000,
    inspectProvider: async (provider) => status(provider, ++calls),
  })

  const [first, second, third] = await Promise.all([
    service.list(),
    service.list(),
    service.list(),
  ])

  assert.equal(calls, 1)
  assert.deepEqual(first, [{ id: 'codex', generation: 1 }])
  assert.deepEqual(second, first)
  assert.deepEqual(third, first)
  assert.deepEqual(await service.list(), first)
  assert.equal(calls, 1)
})

test('manual force bypasses a valid cache but still shares an active probe', async () => {
  let calls = 0
  const service = new ProviderStatusService({
    definitions: [{ id: 'codex' }],
    cacheDurationMs: 60_000,
    inspectProvider: async (provider) => status(provider, ++calls),
  })

  await service.list()
  const [forced, coalesced] = await Promise.all([
    service.list({ refresh: true }),
    service.list(),
  ])

  assert.equal(calls, 2)
  assert.deepEqual(forced, [{ id: 'codex', generation: 2 }])
  assert.deepEqual(coalesced, forced)
})

function verified(usedPercent, checkedAt = '2026-08-10T18:00:00.000Z') {
  return {
    id: 'claude',
    installed: true,
    authentication: { state: 'authenticated' },
    usage: {
      availability: 'partial',
      source: 'cli',
      kind: 'subscription_quota',
      plan: 'max',
      model: null,
      usedPercent,
      remainingPercent: 100 - usedPercent,
      resetAt: null,
      resetLabel: 'Aug 16 at 1am (Asia/Jerusalem)',
      resetWindow: 'Week (all models)',
      checkedAt,
      details: [{ label: 'Week (all models)', value: `${usedPercent}% used` }],
      reason: `Claude Code /usage reported exact ${usedPercent}% usage.`,
    },
  }
}

function blanked(overrides = {}) {
  return {
    id: 'claude',
    installed: true,
    authentication: { state: 'authenticated' },
    ...overrides,
    usage: {
      availability: 'unavailable',
      source: 'unavailable',
      kind: 'subscription_quota',
      plan: null,
      model: null,
      usedPercent: null,
      remainingPercent: null,
      resetAt: null,
      checkedAt: '2026-08-10T18:01:00.000Z',
      details: [],
      reason: 'No verified non-consuming quota probe.',
      ...(overrides.usage ?? {}),
    },
  }
}

test('a failed probe keeps the last verified percentage instead of blanking the card', async () => {
  const readings = [verified(74), blanked(), blanked()]
  let call = 0
  const service = new ProviderStatusService({
    definitions: [{ id: 'claude' }],
    cacheDurationMs: 0,
    inspectProvider: async () => readings[call++],
  })

  const [first] = await service.list({ refresh: true })
  assert.equal(first.usage.usedPercent, 74)
  assert.notEqual(first.usage.stale, true)

  const [second] = await service.list({ refresh: true })
  assert.equal(second.usage.usedPercent, 74, 'a killed probe must not erase a verified reading')
  assert.equal(second.usage.stale, true)
  assert.equal(second.usage.source, 'cli')
  assert.equal(second.usage.checkedAt, '2026-08-10T18:00:00.000Z', 'the retained reading keeps its own measurement time')
  assert.match(second.usage.reason, /last verified/i)

  const [third] = await service.list({ refresh: true })
  assert.equal(third.usage.usedPercent, 74)
})

test('a fresh verified reading replaces the retained one', async () => {
  const readings = [verified(74), blanked(), verified(81, '2026-08-10T18:02:00.000Z'), blanked()]
  let call = 0
  const service = new ProviderStatusService({
    definitions: [{ id: 'claude' }],
    cacheDurationMs: 0,
    inspectProvider: async () => readings[call++],
  })

  await service.list({ refresh: true })
  await service.list({ refresh: true })
  const [fresh] = await service.list({ refresh: true })
  assert.equal(fresh.usage.usedPercent, 81)
  assert.notEqual(fresh.usage.stale, true)

  const [retained] = await service.list({ refresh: true })
  assert.equal(retained.usage.usedPercent, 81)
  assert.equal(retained.usage.checkedAt, '2026-08-10T18:02:00.000Z')
})

test('a retained percentage is dropped once it is older than the retention window', async () => {
  const readings = [verified(74), blanked()]
  let call = 0
  let clock = 1_000
  const service = new ProviderStatusService({
    definitions: [{ id: 'claude' }],
    cacheDurationMs: 0,
    verifiedUsageRetentionMs: 30_000,
    now: () => clock,
    inspectProvider: async () => readings[call++],
  })

  await service.list({ refresh: true })
  clock += 30_001
  const [aged] = await service.list({ refresh: true })
  assert.equal(aged.usage.usedPercent, null, 'a stale reading must expire rather than freeze forever')
  assert.equal(aged.usage.availability, 'unavailable')
})

test('a retained percentage is dropped when the provider stops being authenticated', async () => {
  const readings = [
    verified(74),
    blanked({ authentication: { state: 'not_authenticated' } }),
    blanked({ installed: false }),
  ]
  let call = 0
  const service = new ProviderStatusService({
    definitions: [{ id: 'claude' }],
    cacheDurationMs: 0,
    inspectProvider: async () => readings[call++],
  })

  await service.list({ refresh: true })
  const [loggedOut] = await service.list({ refresh: true })
  assert.equal(loggedOut.usage.usedPercent, null, 'a logged-out provider must not show an old quota')

  const [uninstalled] = await service.list({ refresh: true })
  assert.equal(uninstalled.usage.usedPercent, null)
})

test('a login timeout retains a dated meter without restoring login or routing', async () => {
  for (const [id, probe, expectedArgs] of [
    ['codex', probeCodexAuthentication, ['login', 'status']],
    ['claude', probeClaudeAuthentication, ['auth', 'status', '--json']],
  ]) {
    const authentication = await probe(id, '2026-08-10T18:01:00.000Z', {
      runProcess: async (command, args, options) => {
        assert.equal(command, id)
        assert.deepEqual(args, expectedArgs)
        assert.equal(options.timeoutMs, 20_000)
        return { timedOut: true, exitCode: null }
      },
    })
    assert.equal(authentication.state, 'unavailable')
    assert.equal(authentication.timedOut, true)
    const timeout = blanked({ id, authentication, connectionState: 'checking_failed' })
    const readings = [{ ...verified(23), id }, timeout, timeout]
    let clock = 0
    const service = new ProviderStatusService({
      definitions: [{ id }],
      inspectProvider: async () => readings.shift(),
      now: () => clock,
    })
    const [initial] = await service.list()
    clock += 15 * 60_000
    const stale = await service.get(id, { refresh: true })
    assert.equal(stale.usage.usedPercent, 23)
    assert.equal(stale.usage.stale, true)
    assert.equal(stale.usage.checkedAt, initial.usage.checkedAt)
    assert.equal(stale.connectionState, 'checking_failed')
    assert.equal(stale.authentication.state, 'unavailable')
    clock += 16 * 60_000
    const [expired] = await service.list({ refresh: true })
    assert.equal(expired.usage.usedPercent, null)
  }
})

test('a timeout cannot supply a reading after logout, CLI removal, plan change or an invalid reply', async () => {
  const signedOut = parseCodexAuthentication({ exitCode: 0, stdout: 'Not logged in' })
  assert.equal(signedOut.state, 'not_authenticated')
  const timeout = blanked({ authentication: { state: 'unavailable', timedOut: true } })
  for (const change of [
    { authentication: signedOut },
    { installed: false, authentication: timeout.authentication },
    { authentication: { state: 'authenticated', exactPlan: 'pro' } },
    { authentication: { state: 'unavailable' } },
  ]) {
    const readings = [timeout, verified(23), timeout, blanked(change), timeout]
    const service = new ProviderStatusService({
      definitions: [{ id: 'claude' }],
      inspectProvider: async () => readings.shift(),
    })
    for (const expected of [null, 23, 23, null, null]) {
      const [p] = await service.list({ refresh: true })
      assert.equal(p.usage.usedPercent, expected)
    }
  }
})

test('the usage dashboard separates failed login checks, sign-outs and authenticated accounts', () => {
  const failed = { installed: true, routeKind: 'subscription', authenticationState: 'unavailable', status: 'Claude auth status timed out.' }
  const signedIn = { ...failed, connected: false, authenticationState: 'authenticated' }
  const signedOut = { ...failed, authenticationState: 'not_authenticated' }
  assert.equal(providerLoginSummary([failed, failed]), 'Login checks incomplete')
  assert.equal(providerLoginSummary([signedIn, failed]), '1 authenticated · 1 unverified')
  assert.equal(providerLoginSummary([signedIn, signedIn]), '2 authenticated CLIs')
  assert.equal(providerLoginSummary([signedOut, signedOut]), '0 authenticated CLIs')
  assert.equal(providerLoginSummary([{ ...failed, installed: null }]), 'Checking logins…')
  assert.equal(providerLoginLabel(failed), 'Login unverified')
  assert.equal(loginCheckFailure(failed), failed.status)
  assert.equal(loginCheckFailure(signedOut), null)
  assert.equal(providerLoginLabel(signedOut), 'Not authenticated')
  assert.equal(providerLoginLabel(signedIn), 'Authenticated')
})

test('an invalidation during a probe reruns once before publishing fresh status', async () => {
  let calls = 0
  let releaseFirst
  const firstProbe = new Promise((resolve) => { releaseFirst = resolve })
  const service = new ProviderStatusService({
    definitions: [{ id: 'codex' }],
    cacheDurationMs: 60_000,
    inspectProvider: async (provider) => {
      calls += 1
      if (calls === 1) await firstProbe
      return status(provider, calls)
    },
  })

  const originalRead = service.list()
  await Promise.resolve()
  service.invalidate()
  const readAfterRun = service.list()
  releaseFirst()

  const [original, refreshed] = await Promise.all([originalRead, readAfterRun])
  assert.equal(calls, 2)
  assert.deepEqual(original, [{ id: 'codex', generation: 2 }])
  assert.deepEqual(refreshed, original)
  assert.deepEqual(await service.list(), original)
})

test('a forced single-provider read probes only that provider and updates its cached entry', async () => {
  const calls = []
  const service = new ProviderStatusService({
    definitions: [{ id: 'codex' }, { id: 'claude' }, { id: 'droid' }],
    cacheDurationMs: 60_000,
    inspectProvider: async (provider) => {
      calls.push(provider.id)
      return status(provider, calls.length)
    },
  })

  await service.list()
  assert.deepEqual([...calls].sort(), ['claude', 'codex', 'droid'])
  calls.length = 0

  const claude = await service.get('claude', { refresh: true })
  assert.deepEqual(calls, ['claude'], 'a run must not wait for every other provider CLI')
  assert.deepEqual(claude, { id: 'claude', generation: 1 })
  const cached = await service.list()
  assert.deepEqual(calls, ['claude'], 'the catalog cache stays valid for providers that were not re-probed')
  assert.deepEqual(cached.find((provider) => provider.id === 'claude'), claude)
})

test('a forced single-provider read joins that provider\'s probe inside a catalog refresh', async () => {
  let claudeCalls = 0
  let releaseClaude
  const claudeProbe = new Promise((resolve) => { releaseClaude = resolve })
  const service = new ProviderStatusService({
    definitions: [{ id: 'codex' }, { id: 'claude' }],
    cacheDurationMs: 60_000,
    inspectProvider: async (provider) => {
      if (provider.id !== 'claude') return status(provider, 0)
      claudeCalls += 1
      await claudeProbe
      return status(provider, claudeCalls)
    },
  })

  const catalog = service.list({ refresh: true })
  const single = service.get('claude', { refresh: true })
  releaseClaude()
  const [listed, claude] = await Promise.all([catalog, single])
  assert.equal(claudeCalls, 1)
  assert.deepEqual(claude, { id: 'claude', generation: 1 })
  assert.deepEqual(listed.find((provider) => provider.id === 'claude'), claude)
})

test('an invalidation during a single-provider probe reruns that probe before returning', async () => {
  let calls = 0
  let releaseFirst
  const firstProbe = new Promise((resolve) => { releaseFirst = resolve })
  const service = new ProviderStatusService({
    definitions: [{ id: 'claude' }],
    inspectProvider: async (provider) => {
      calls += 1
      if (calls === 1) await firstProbe
      return status(provider, calls)
    },
  })

  const read = service.get('claude', { refresh: true })
  await Promise.resolve()
  service.invalidate()
  releaseFirst()
  assert.deepEqual(await read, { id: 'claude', generation: 2 })
  assert.equal(calls, 2)
})
