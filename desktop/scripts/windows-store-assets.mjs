import { open } from 'node:fs/promises'
import { join } from 'node:path'

// electron-builder copies these from `<buildResources>/appx/`; any missing file
// silently falls back to the default Electron artwork, which Microsoft Store
// certification rejects (policy 10.1.1.11).
export const WINDOWS_STORE_ASSETS = Object.freeze([
  Object.freeze({ file: 'StoreLogo.png', width: 50, height: 50 }),
  Object.freeze({ file: 'Square44x44Logo.png', width: 44, height: 44 }),
  Object.freeze({ file: 'Square150x150Logo.png', width: 150, height: 150 }),
  Object.freeze({ file: 'Wide310x150Logo.png', width: 310, height: 150 }),
  Object.freeze({ file: 'LargeTile.png', width: 310, height: 310 }),
  Object.freeze({ file: 'SmallTile.png', width: 71, height: 71 }),
])

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export async function readPngDimensions(path) {
  const handle = await open(path, 'r')
  try {
    const header = Buffer.alloc(24)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    if (bytesRead < header.length || !header.subarray(0, 8).equals(PNG_SIGNATURE)
      || header.toString('latin1', 12, 16) !== 'IHDR') {
      throw new Error('not a PNG image')
    }
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
  } finally {
    await handle.close()
  }
}

export async function verifyWindowsStoreAssets(appxDirectory) {
  const problems = []
  for (const { file, width, height } of WINDOWS_STORE_ASSETS) {
    try {
      const actual = await readPngDimensions(join(appxDirectory, file))
      if (actual.width !== width || actual.height !== height) {
        problems.push(`${file} is ${actual.width}x${actual.height}, expected ${width}x${height}`)
      }
    } catch (error) {
      problems.push(error?.code === 'ENOENT' ? `${file} is missing` : `${file} is unreadable (${error.message})`)
    }
  }
  if (problems.length) {
    throw new Error(
      `Windows Store packaging requires branded AppX assets in ${appxDirectory}: ${problems.join('; ')}. `
      + 'Without them the package ships the default Electron tiles and fails Store policy 10.1.1.11.',
    )
  }
}
