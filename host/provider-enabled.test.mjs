import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { orderedAutomaticProviders } from './automatic-routing.mjs'
import { enabledProviderDefinitions, enabledProviderIds, isProviderEnabled, ProviderStatusService } from './providers.mjs'

test('the desktop picker and legacy Claude-only rankings include both default Host providers', async () => {
  const bootstrap = await readFile(new URL('../desktop/src/host-bootstrap.mjs', import.meta.url), 'utf8')
  const defaults = bootstrap.match(/process\.env\.ENSYNC_PROVIDERS\s*\|\|=\s*['"]([^'"]+)['"]/)
  assert.ok(defaults, 'expected the packaged Host to set default providers')
  const hostIds = enabledProviderDefinitions({ ENSYNC_PROVIDERS: defaults[1] }).map(({ id }) => id).sort()
  assert.deepEqual(hostIds, ['claude', 'codex'])

  const ts = await import('typescript')
  const source = await readFile(new URL('../src/data.ts', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } })
  const { defaultProviders } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
  assert.deepEqual(defaultProviders.map(({ id }) => id).sort(), hostIds)
  const ranked = orderedAutomaticProviders(defaultProviders, ['claude'])
  assert.deepEqual(ranked.map(({ id }) => id), ['claude', 'codex'])
})

test('unset ENSYNC_PROVIDERS keeps every provider', () => {
  assert.equal(enabledProviderIds({}), null)
  assert.ok(enabledProviderDefinitions({}).length > 1)
  assert.equal(isProviderEnabled('codex', {}), true)
})

test('ENSYNC_PROVIDERS=claude offers only Claude Code', () => {
  const env = { ENSYNC_PROVIDERS: 'claude' }
  assert.deepEqual([...enabledProviderIds(env)], ['claude'])
  assert.deepEqual(enabledProviderDefinitions(env).map((provider) => provider.id), ['claude'])
  assert.equal(isProviderEnabled('claude', env), true)
  assert.equal(isProviderEnabled('codex', env), false)
  assert.equal(isProviderEnabled('nope', env), false)
})

test('unknown names are ignored, and a list of only unknown names means all', () => {
  assert.deepEqual([...enabledProviderIds({ ENSYNC_PROVIDERS: 'claude, bogus' })], ['claude'])
  assert.equal(enabledProviderIds({ ENSYNC_PROVIDERS: 'bogus' }), null)
})

test('the status service never probes a disabled provider', async () => {
  const previous = process.env.ENSYNC_PROVIDERS
  process.env.ENSYNC_PROVIDERS = 'claude'
  try {
    const probed = []
    const service = new ProviderStatusService({
      inspectProvider: async (definition) => {
        probed.push(definition.id)
        return { id: definition.id, installed: false, authentication: { state: 'unknown' } }
      },
    })
    const providers = await service.list({ refresh: true })
    assert.deepEqual(probed, ['claude'])
    assert.deepEqual(providers.map((provider) => provider.id), ['claude'])
    assert.equal(await service.get('codex', { refresh: true }), null)
  } finally {
    if (previous === undefined) delete process.env.ENSYNC_PROVIDERS
    else process.env.ENSYNC_PROVIDERS = previous
  }
})
