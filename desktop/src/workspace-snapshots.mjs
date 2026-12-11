import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

/**
 * Durable, main-process copy of every native window's workspace snapshot.
 *
 * Renderer localStorage has one 50 MiB quota per origin, and a single large
 * window kept as primary + backup (+ staging during a commit) can exhaust it.
 * Each window's snapshot therefore lives in its own file under userData:
 * `workspaces-v1/<workspaceId>.json` (the canonical window: `canonical.json`).
 * The file holds the renderer's exact checksummed envelope, written with a
 * temp file + fsync + rename and one `.bak` of the previous commit. Evicted
 * localStorage copies are archived under `workspaces-v1/archive/` first.
 *
 * All operations are synchronous so the renderer can commit through
 * ipcRenderer.sendSync from pagehide/beforeunload: when the call returns the
 * bytes are fsynced and renamed into place.
 */

export const WORKSPACE_SNAPSHOTS_DIRECTORY = 'workspaces-v1'
export const WORKSPACE_SNAPSHOT_LIST_CHANNEL = 'ensync:workspace-snapshot:list'
export const WORKSPACE_SNAPSHOT_READ_CHANNEL = 'ensync:workspace-snapshot:read'
export const WORKSPACE_SNAPSHOT_WRITE_CHANNEL = 'ensync:workspace-snapshot:write'
export const WORKSPACE_SNAPSHOT_ARCHIVE_CHANNEL = 'ensync:workspace-snapshot:archive'
export const CANONICAL_WORKSPACE_SNAPSHOT_TARGET = 'canonical'
/** Characters; the renderer envelope is a JS string. */
export const MAX_WORKSPACE_SNAPSHOT_CHARACTERS = 128 * 1024 * 1024

const WORKSPACE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SNAPSHOT_FORMAT = 'ensync-workspace'
const SNAPSHOT_VERSION = 3

/** Same FNV-1a over UTF-16 code units as src/lib/workspacePersistence.mjs. */
function envelopeChecksum(value) {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** Validates a renderer workspace envelope without parsing its payload. */
export function decodeWorkspaceSnapshotEnvelope(encoded) {
  if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length > MAX_WORKSPACE_SNAPSHOT_CHARACTERS) return null
  try {
    const envelope = JSON.parse(encoded)
    if (!envelope || typeof envelope !== 'object'
      || envelope.format !== SNAPSHOT_FORMAT
      || envelope.version !== SNAPSHOT_VERSION
      || !Number.isSafeInteger(envelope.revision)
      || envelope.revision < 1
      || typeof envelope.committedAt !== 'string'
      || typeof envelope.payload !== 'string'
      || envelopeChecksum(envelope.payload) !== envelope.checksum) return null
    return { revision: envelope.revision, committedAt: envelope.committedAt, checksum: envelope.checksum }
  } catch {
    return null
  }
}

export function normalizeWorkspaceSnapshotTarget(target) {
  if (target === CANONICAL_WORKSPACE_SNAPSHOT_TARGET) return target
  return typeof target === 'string' && WORKSPACE_ID_PATTERN.test(target) ? target.toLowerCase() : null
}

/** The target a native window identity may commit to without onlyIfNewer. */
export function workspaceSnapshotTargetForIdentity(identity) {
  if (!identity || typeof identity !== 'object') return null
  if (identity.kind === 'canonical') return CANONICAL_WORKSPACE_SNAPSHOT_TARGET
  return identity.kind === 'isolated' ? normalizeWorkspaceSnapshotTarget(identity.id) : null
}

const defaultFs = {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeSync,
}

export function createWorkspaceSnapshotStore({ directory, fs = defaultFs } = {}) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('A workspace snapshot directory is required.')
  const archiveDirectory = join(directory, 'archive')
  // Revision this store last wrote per target. This process is the only
  // writer, so a commit need not re-parse a multi-megabyte file to compare.
  const writtenRevisions = new Map()

  const paths = (target) => {
    const name = normalizeWorkspaceSnapshotTarget(target)
    if (!name) throw new TypeError('A valid workspace snapshot target is required.')
    const file = join(directory, `${name}.json`)
    return { name, file, tmp: `${file}.tmp`, bak: `${file}.bak` }
  }

  const readCandidate = (path, source) => {
    let encoded
    try { encoded = fs.readFileSync(path, 'utf8') } catch { return null }
    const decoded = decodeWorkspaceSnapshotEnvelope(encoded)
    return decoded ? { ...decoded, encoded, source } : null
  }

  const fsyncDirectory = (path) => {
    // Persist the rename itself. Directories cannot be opened on Windows,
    // where NTFS metadata journaling already covers the rename.
    let descriptor = null
    try {
      descriptor = fs.openSync(path, 'r')
      fs.fsyncSync(descriptor)
    } catch {
      // best effort
    } finally {
      if (descriptor !== null) try { fs.closeSync(descriptor) } catch { /* ignore */ }
    }
  }

  const writeDurably = (path, encoded) => {
    const descriptor = fs.openSync(path, 'w', 0o600)
    try {
      fs.writeSync(descriptor, encoded, null, 'utf8')
      fs.fsyncSync(descriptor)
    } finally {
      fs.closeSync(descriptor)
    }
  }

  const read = (target) => {
    const { file, tmp, bak } = paths(target)
    const candidates = [readCandidate(file, 'file'), readCandidate(tmp, 'tmp'), readCandidate(bak, 'bak')]
      .filter(Boolean)
      .sort((left, right) => right.revision - left.revision)
    return candidates[0] ?? null
  }

  const write = (target, encoded, { onlyIfNewer = false } = {}) => {
    const decoded = decodeWorkspaceSnapshotEnvelope(encoded)
    if (!decoded) throw new Error('The workspace snapshot failed envelope or checksum validation.')
    const { name, file, tmp, bak } = paths(target)
    fs.mkdirSync(directory, { recursive: true })

    const known = writtenRevisions.get(name)
    const current = known !== undefined && known < decoded.revision && fs.existsSync(file)
      ? { revision: known, source: 'file' }
      : read(target)
    if (current && current.revision >= decoded.revision) {
      if (current.encoded === encoded || onlyIfNewer) {
        return { ok: true, written: false, revision: current.revision }
      }
      return { ok: false, error: 'stale', revision: current.revision }
    }
    // A crash between the two renames can leave the newest commit only in
    // tmp. Promote it before tmp is reused so it remains the .bak below.
    if (current?.source === 'tmp' && !fs.existsSync(file)) fs.renameSync(tmp, file)

    writeDurably(tmp, encoded)
    if (fs.existsSync(file)) fs.renameSync(file, bak)
    fs.renameSync(tmp, file)
    fsyncDirectory(directory)
    if (fs.readFileSync(file, 'utf8') !== encoded) {
      writtenRevisions.delete(name)
      throw new Error('The workspace snapshot could not be verified after writing.')
    }
    writtenRevisions.set(name, decoded.revision)
    return { ok: true, written: true, revision: decoded.revision }
  }

  const archive = (target, encoded) => {
    const decoded = decodeWorkspaceSnapshotEnvelope(encoded)
    if (!decoded) throw new Error('The archived workspace snapshot failed envelope or checksum validation.')
    const { name } = paths(target)
    const digest = createHash('sha256').update(encoded).digest('hex').slice(0, 16)
    const path = join(archiveDirectory, `${name}-r${decoded.revision}-${digest}.json`)
    fs.mkdirSync(archiveDirectory, { recursive: true })
    let existing = null
    try { existing = fs.readFileSync(path, 'utf8') } catch { /* not archived yet */ }
    if (existing !== encoded) {
      writeDurably(`${path}.tmp`, encoded)
      fs.renameSync(`${path}.tmp`, path)
      fsyncDirectory(archiveDirectory)
      if (fs.readFileSync(path, 'utf8') !== encoded) {
        throw new Error('The archived workspace snapshot could not be verified after writing.')
      }
    }
    return { ok: true, path, revision: decoded.revision }
  }

  const list = () => {
    let entries
    try { entries = fs.readdirSync(directory) } catch { return [] }
    const targets = new Set()
    for (const entry of entries) {
      const match = /^(.+)\.json(?:\.tmp|\.bak)?$/.exec(entry)
      const target = match ? normalizeWorkspaceSnapshotTarget(match[1]) : null
      if (target) targets.add(target)
    }
    return [...targets].sort()
  }

  return { directory, read, write, archive, list }
}

/**
 * Synchronous IPC handlers (ipcMain.on + event.returnValue). Every path sets
 * returnValue, so a renderer blocked in sendSync is always released. A plain
 * commit may target only the sender's own workspace; any window may migrate
 * (onlyIfNewer) or archive another workspace's checksummed snapshot.
 */
export function createWorkspaceSnapshotIpcHandlers({ isAuthorized, identityForWebContents, store }) {
  if (typeof isAuthorized !== 'function' || typeof identityForWebContents !== 'function'
    || typeof store !== 'function') {
    throw new TypeError('Workspace snapshot IPC requires authorization, identity, and a store accessor.')
  }
  const respond = (event, compute) => {
    try {
      if (!isAuthorized(event)) {
        event.returnValue = { ok: false, error: 'unauthorized' }
        return
      }
      event.returnValue = compute()
    } catch (error) {
      event.returnValue = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  return {
    list: (event) => respond(event, () => ({ ok: true, targets: store().list() })),
    read: (event, target) => respond(event, () => {
      const snapshot = store().read(target)
      return { ok: true, encoded: snapshot?.encoded ?? null, revision: snapshot?.revision ?? null }
    }),
    write: (event, request) => respond(event, () => {
      const target = normalizeWorkspaceSnapshotTarget(request?.target)
      if (!target) return { ok: false, error: 'invalid_target' }
      const onlyIfNewer = request?.onlyIfNewer === true
      if (!onlyIfNewer && target !== workspaceSnapshotTargetForIdentity(identityForWebContents(event.sender))) {
        return { ok: false, error: 'foreign_target' }
      }
      return store().write(target, request?.encoded, { onlyIfNewer })
    }),
    archive: (event, request) => respond(event, () => {
      const target = normalizeWorkspaceSnapshotTarget(request?.target)
      if (!target) return { ok: false, error: 'invalid_target' }
      return store().archive(target, request?.encoded)
    }),
  }
}
