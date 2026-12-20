import assert from 'node:assert/strict'
import test from 'node:test'
import { createHostReachability, runtimeCliCounts } from '../src/lib/hostReachability.mjs'

test('Host health is independent of CLI availability and checks are shared', async () => {
  let reads = 0
  const states = []
  const monitor = createHostReachability(async () => {
    reads += 1
    if (reads === 1) throw new Error('busy')
    return { ok: true, service: 'ensync-host', apiVersion: 1 }
  }, (online) => states.push(online))
  await Promise.all([monitor.check(), monitor.check()])
  assert.equal(reads, 1)
  await monitor.check()
  assert.deepEqual(states, [false, true])
})

test('a late health failure cannot undo a newer verified provider response', async () => {
  const states = []
  const monitor = createHostReachability(async () => ({ ok: true, service: 'other' }), (online) => states.push(online))
  const pending = monitor.check()
  monitor.catalogReceived()
  await pending
  assert.deepEqual(states, [true])
  await monitor.check()
  assert.deepEqual(states, [true, false])
})

test('Remote Runtime reports unknown CLI counts separately from verified zeros', () => {
  const unknown = { installed: null, authenticated: null }
  const signedIn = { installed: true, routeKind: 'subscription', authenticationState: 'authenticated' }
  assert.deepEqual(runtimeCliCounts(false, [signedIn]), unknown)
  assert.deepEqual(runtimeCliCounts(true, [{ installed: null }]), unknown)
  assert.deepEqual(runtimeCliCounts(true, [{ installed: false }]), { installed: 0, authenticated: 0 })
  assert.deepEqual(runtimeCliCounts(true, [signedIn, { ...signedIn, authenticationState: 'unavailable' }]), { installed: 2, authenticated: null })
  assert.deepEqual(runtimeCliCounts(true, [signedIn, { ...signedIn, authenticationState: 'not_authenticated' }]), { installed: 2, authenticated: 1 })
})
