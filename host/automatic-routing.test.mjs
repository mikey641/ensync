import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_FALLBACK_PROVIDER_ORDER,
  automaticSendUnavailableReason,
  conversationProviderId,
  normalizeFallbackProviderOrder,
  orderedAutomaticProviders,
  selectAutomaticProvider,
  selectAutomaticProviderAfterRefresh,
} from '../src/lib/automaticRouting.mjs'

function provider(id, options = {}) {
  return {
    id,
    connected: true,
    chatExecution: 'supported',
    usage: 20,
    ...options,
  }
}

test('Auto can use a freshly verified catalog before the renderer has updated', async () => {
  const pending = [provider('codex', { connected: false, usage: null })]
  let calls = 0
  const ready = await selectAutomaticProviderAfterRefresh(pending, ['claude', 'codex'], async () => {
    calls += 1
    return [provider('codex', { usage: 27 }), provider('claude', { usage: null })]
  })
  assert.equal(ready.id, 'codex')
  assert.equal(calls, 1)
  assert.equal(await selectAutomaticProviderAfterRefresh(pending, ['codex'], async () => null), null)
  assert.equal(await selectAutomaticProviderAfterRefresh(pending, ['codex'], async () => [provider('codex', { usage: 100 })]), null)
})

test('Auto distinguishes pending evidence, logout, an exhausted subscription and a missing CLI', () => {
  const cli = provider('codex', { routeKind: 'subscription', installed: true, connected: false })
  const reason = (state) => automaticSendUnavailableReason([{ ...cli, ...state }])
  assert.match(reason({ installed: null }), /could not verify/)
  assert.match(reason({ authenticationState: 'unavailable' }), /could not verify/)
  assert.match(reason({ authenticationState: 'not_authenticated' }), /Sign in/)
  assert.match(reason({ connected: true, usage: 100 }), /100%/)
  assert.match(reason({ installed: false }), /Install/)
  assert.doesNotMatch(reason({ authenticationState: 'authenticated' }), /Sign in|Factory Droid/)
})

test('fallback priority is normalized independently from catalog order', () => {
  assert.deepEqual(DEFAULT_FALLBACK_PROVIDER_ORDER, ['codex', 'claude', 'droid'])
  assert.deepEqual(normalizeFallbackProviderOrder(['claude', 'claude', 'copilot']), ['claude', 'codex', 'droid'])
  assert.deepEqual(
    orderedAutomaticProviders([provider('claude'), provider('codex')], ['codex', 'claude']).map(({ id }) => id),
    ['codex', 'claude'],
  )
})

test('ranking wins when multiple providers have verified available usage', () => {
  const providers = [
    provider('claude', { usage: 5 }),
    provider('codex', { usage: 68 }),
  ]
  assert.equal(selectAutomaticProvider(providers, ['codex', 'claude'])?.id, 'codex')
})

test('disconnected, unsupported, and verified exhausted providers are skipped', () => {
  const providers = [
    provider('codex', { usage: 100 }),
    provider('claude', { usage: 42 }),
    provider('copilot', { usage: 0, chatExecution: 'discovery_only' }),
  ]
  assert.equal(selectAutomaticProvider(providers, ['codex', 'copilot', 'claude'])?.id, 'claude')
  assert.equal(selectAutomaticProvider([
    provider('codex', { connected: false, usage: 1 }),
    provider('claude', { usage: 42 }),
  ], ['codex', 'claude'])?.id, 'claude')
})

test('unknown usage is a last resort and remains ranked within unknown candidates', () => {
  assert.equal(selectAutomaticProvider([
    provider('codex', { usage: null }),
    provider('claude', { usage: 90 }),
  ], ['codex', 'claude'])?.id, 'claude')
  assert.equal(selectAutomaticProvider([
    provider('codex', { usage: null }),
    provider('claude', { usage: null }),
  ], ['claude', 'codex'])?.id, 'claude')
  assert.equal(selectAutomaticProvider([
    provider('codex', { usage: 100 }),
    provider('claude', { usage: null }),
  ], ['codex', 'claude'])?.id, 'claude')
  assert.equal(selectAutomaticProvider([
    provider('codex', { usage: -1 }),
    provider('claude', { usage: 30 }),
  ], ['codex', 'claude'])?.id, 'claude')
})

test('safe fallback uses the same priority and never repeats an attempted provider', () => {
  const providers = [provider('claude', { usage: 10 }), provider('codex', { usage: 60 })]
  const first = selectAutomaticProvider(providers, ['codex', 'claude'])
  const fallback = selectAutomaticProvider(providers, ['codex', 'claude'], [first.id])
  assert.equal(first.id, 'codex')
  assert.equal(fallback?.id, 'claude')
  assert.equal(selectAutomaticProvider(providers, ['codex', 'claude'], ['codex', 'claude']), null)
})

test('an executing run owns the displayed provider while usage moves under it', () => {
  const providers = [provider('codex', { usage: 100 }), provider('claude', { usage: 12 })]
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto', continuation: { provider: 'codex' } },
    activeRun: { provider: 'codex' },
    providers,
    priorityOrder: ['codex', 'claude'],
  }), 'codex')
})

test('an idle automatic conversation shows where the next turn would actually run', () => {
  const providers = [provider('codex', { usage: 100 }), provider('claude', { usage: 12 })]
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto', continuation: { provider: 'codex' } },
    activeRun: undefined,
    providers,
    priorityOrder: ['codex', 'claude'],
  }), 'claude')
})

test('a one-turn quota fallback does not pin the idle automatic display to the fallback provider', () => {
  const providers = [
    provider('codex', { usage: 100 }),
    provider('claude', { usage: 70 }),
    provider('droid', { usage: null }),
  ]
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto', continuation: { provider: 'droid' } },
    activeRun: undefined,
    providers,
    priorityOrder: ['codex', 'claude', 'droid'],
  }), 'claude')
})

test('the last verified turn is shown only when automatic routing has no candidate', () => {
  const providers = [provider('codex', { usage: 100 }), provider('claude', { usage: 100 })]
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto', continuation: { provider: 'claude' } },
    activeRun: undefined,
    providers,
    priorityOrder: ['codex', 'claude'],
  }), 'claude')
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto', continuation: { provider: 'droid' } },
    activeRun: undefined,
    providers,
    priorityOrder: ['codex', 'claude'],
  }), null)
})

test('an automatic conversation that has never run shows the current automatic selection', () => {
  const providers = [provider('codex', { usage: 100 }), provider('claude', { usage: 12 })]
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto' },
    activeRun: undefined,
    providers,
    priorityOrder: ['codex', 'claude'],
  }), 'claude')
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto' },
    activeRun: undefined,
    providers: [provider('codex', { usage: 100 }), provider('claude', { usage: 100 })],
    priorityOrder: ['codex', 'claude'],
  }), null)
})

test('a fixed conversation shows its preference, and the real provider during a safe one-turn fallback', () => {
  const providers = [provider('codex'), provider('claude')]
  const chat = { provider: 'codex', providerMode: 'fixed', continuation: { provider: 'claude' } }
  assert.equal(conversationProviderId({
    chat,
    activeRun: undefined,
    providers,
    priorityOrder: ['codex', 'claude'],
  }), 'codex')
  assert.equal(conversationProviderId({
    chat,
    activeRun: { provider: 'claude' },
    providers,
    priorityOrder: ['codex', 'claude'],
  }), 'claude')
})

test('provider ids the current execution target does not expose never pin the display', () => {
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto', continuation: { provider: 'codex' } },
    activeRun: { provider: 'codex' },
    providers: [provider('claude', { usage: 5 })],
    priorityOrder: ['codex', 'claude'],
  }), 'claude')
  assert.equal(conversationProviderId({
    chat: { provider: 'codex', providerMode: 'auto', continuation: { provider: 'copilot' } },
    activeRun: { provider: 'copilot' },
    providers: [provider('codex', { usage: 5 }), provider('claude', { usage: 5 })],
    priorityOrder: ['codex', 'claude'],
  }), 'codex')
})

test('host provider statuses are mapped to the routing shape before automatic fallback selection', async () => {
  const { selectHostFallbackProvider } = await import('./automatic-routing.mjs')
  const status = (id, overrides = {}) => ({
    id,
    name: id,
    routeKind: 'subscription',
    connectionState: 'ready',
    chatExecution: 'supported',
    authentication: { state: 'authenticated' },
    usage: { usedPercent: 0 },
    ...overrides,
  })
  const statuses = [
    status('codex', { usage: { usedPercent: 0 } }),
    status('claude', { usage: { usedPercent: 30 } }),
    status('droid', { usage: { usedPercent: 50 } }),
    status('copilot', { chatExecution: 'discovery_only' }),
  ]
  // Codex already attempted: the next verified provider in saved priority order wins.
  assert.equal(selectHostFallbackProvider(statuses, ['codex'], ['codex', 'claude', 'droid'])?.id, 'claude')
  // Saved priority order is honored, not catalog order.
  assert.equal(selectHostFallbackProvider(statuses, ['codex'], ['droid', 'claude', 'codex'])?.id, 'droid')
  // A provider that is not ready or not subscription-routed is never selected.
  assert.equal(selectHostFallbackProvider([
    status('codex'),
    status('claude', { connectionState: 'unauthenticated' }),
    status('droid', { routeKind: 'api' }),
  ], ['codex'], ['codex', 'claude', 'droid']), null)
  // Raw statuses with no usage percentage are last-resort candidates, like in the renderer.
  assert.equal(selectHostFallbackProvider([
    status('codex'),
    status('claude', { usage: { usedPercent: null } }),
    status('droid', { usage: { usedPercent: 50 } }),
  ], ['codex'], ['codex', 'claude', 'droid'])?.id, 'droid')
})
