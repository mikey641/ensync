import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  readPngDimensions,
  verifyWindowsStoreAssets,
  WINDOWS_STORE_ASSETS,
} from '../scripts/windows-store-assets.mjs'

const desktopRoot = resolve(import.meta.dirname, '..')
const appxDirectory = join(desktopRoot, 'build', 'appx')

async function stagedAssets(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-appx-assets-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (const { file } of WINDOWS_STORE_ASSETS) await copyFile(join(appxDirectory, file), join(directory, file))
  return directory
}

test('the committed AppX assets cover every Store tile at its exact size', async () => {
  assert.deepEqual(WINDOWS_STORE_ASSETS.map(({ file }) => file).sort(), [
    'LargeTile.png',
    'SmallTile.png',
    'Square150x150Logo.png',
    'Square44x44Logo.png',
    'StoreLogo.png',
    'Wide310x150Logo.png',
  ])
  for (const { file, width, height } of WINDOWS_STORE_ASSETS) {
    assert.deepEqual(await readPngDimensions(join(appxDirectory, file)), { width, height }, file)
  }
  await verifyWindowsStoreAssets(appxDirectory)
})

test('Store packaging pre-flight rejects a missing AppX asset', async (t) => {
  const directory = await stagedAssets(t)
  await verifyWindowsStoreAssets(directory)
  await unlink(join(directory, 'Wide310x150Logo.png'))
  await assert.rejects(verifyWindowsStoreAssets(directory), /Wide310x150Logo\.png is missing.*10\.1\.1\.11/)
})

test('Store packaging pre-flight rejects wrongly sized or non-PNG assets', async (t) => {
  const directory = await stagedAssets(t)
  await copyFile(join(appxDirectory, 'LargeTile.png'), join(directory, 'SmallTile.png'))
  await writeFile(join(directory, 'StoreLogo.png'), 'not an image')
  await assert.rejects(
    verifyWindowsStoreAssets(directory),
    (error) => /SmallTile\.png is 310x310, expected 71x71/.test(error.message)
      && /StoreLogo\.png is unreadable/.test(error.message),
  )
})

test('windows-store packaging runs the asset pre-flight before electron-builder', async () => {
  const source = await readFile(join(desktopRoot, 'scripts', 'package-native.mjs'), 'utf8')
  const preflight = source.indexOf('await verifyWindowsStoreAssets(')
  assert.ok(preflight > 0, 'package-native.mjs must call verifyWindowsStoreAssets')
  assert.match(source.slice(source.lastIndexOf('if (windowsStore)', preflight), preflight), /if \(windowsStore\) \{\s*$/)
  assert.ok(preflight < source.indexOf('spawn(process.execPath'), 'pre-flight must run before electron-builder')
})

test('Windows builds use the branded icon and a matching AppX tile background', async () => {
  const { build } = JSON.parse(await readFile(join(desktopRoot, 'package.json'), 'utf8'))
  assert.equal(build.directories.buildResources, 'build')
  assert.equal(build.win.icon, 'build/icon.ico')
  assert.equal(build.appx.backgroundColor, '#202123')
  const ico = await readFile(join(desktopRoot, 'build', 'icon.ico'))
  assert.equal(ico.readUInt16LE(2), 1, 'icon.ico must be an icon resource')
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, index) => ico[6 + index * 16] || 256)
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256])
})
