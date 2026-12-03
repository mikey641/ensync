import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createResolvePathsHandler,
  longestExistingPathPrefix,
} from '../src/bare-path-resolution.mjs'

const home = '/Users/tester'

function existing(...paths) {
  const known = new Set(paths)
  return (path) => known.has(path)
}

test('a bare path with spaces resolves to its longest existing prefix', async () => {
  const folder = '~/Downloads/שפרינצק 11-13 - פנטהאוז/v15 - סרטון - לאישור/'
  const candidate = `${folder}, כולל README וסקריפטים לבנייה מחדש`
  const exists = existing(
    '/Users/tester/Downloads',
    '/Users/tester/Downloads/שפרינצק 11-13 - פנטהאוז/v15 - סרטון - לאישור/',
  )

  assert.equal(await longestExistingPathPrefix(candidate, { exists, home }), folder.length)
})

test('sentence punctuation and a line suffix after the path are tolerated', async () => {
  const exists = existing('/repo/src/app.ts')

  assert.equal(await longestExistingPathPrefix('/repo/src/app.ts.', { exists, home }), '/repo/src/app.ts'.length)
  assert.equal(await longestExistingPathPrefix('/repo/src/app.ts:12 fails', { exists, home }), '/repo/src/app.ts:12'.length)
  assert.equal(await longestExistingPathPrefix('/repo/src/app.ts:12:4)', { exists, home }), '/repo/src/app.ts:12:4'.length)
})

test('text that names nothing on disk resolves to nothing', async () => {
  const exists = existing('/repo')

  assert.equal(await longestExistingPathPrefix('/repo/missing file.txt', { exists, home }), 0)
  assert.equal(await longestExistingPathPrefix('relative/path.txt', { exists: () => true, home }), 0)
  assert.equal(await longestExistingPathPrefix(`/${'a'.repeat(500)}`, { exists: () => true, home }), 0)
  assert.equal(await longestExistingPathPrefix(null, { exists: () => true, home }), 0)
})

test('the resolve-paths handler answers only authorized windows, one length per candidate', async () => {
  const exists = existing('/Users/tester/notes/a b.md')
  const handler = createResolvePathsHandler({ isAuthorized: (event) => event.trusted, exists, home })

  assert.deepEqual(await handler({ trusted: false }, { candidates: ['~/notes/a b.md'] }), { lengths: [] })
  assert.deepEqual(
    await handler({ trusted: true }, { candidates: ['~/notes/a b.md and more', '~/nope'] }),
    { lengths: ['~/notes/a b.md'.length, 0] },
  )
  assert.deepEqual(await handler({ trusted: true }, { candidates: 'nope' }), { lengths: [] })
})
