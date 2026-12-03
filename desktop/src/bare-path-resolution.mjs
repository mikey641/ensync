import { isAbsolute, join } from 'node:path'

export const WORKSPACE_RESOLVE_PATHS_CHANNEL = 'ensync:workspace:resolve-paths'

const MAX_CANDIDATES = 64
const MAX_CANDIDATE_LENGTH = 400
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"”’]+$/
const LINE_SUFFIX = /:\d+(?::\d+)?$/

function expandHome(path, home) {
  return path.startsWith('~/') ? join(home, path.slice(2)) : path
}

/**
 * A path written bare in prose may contain spaces, so its end cannot be read
 * from the text alone. Given everything from the path's start to the end of the
 * line, returns the length of the longest prefix that exists on disk, or 0.
 * Prefixes end at word ends; sentence punctuation after the path and a trailing
 * :line[:column] are tolerated.
 */
export async function longestExistingPathPrefix(candidate, { exists, home }) {
  if (typeof candidate !== 'string' || candidate.length > MAX_CANDIDATE_LENGTH) return 0
  if (!candidate.startsWith('~/') && !candidate.startsWith('/')) return 0

  const found = async (prefix) => {
    if (prefix.length < 3) return false
    const absolute = expandHome(prefix, home)
    if (!isAbsolute(absolute)) return false
    if (await exists(absolute)) return true
    const withoutLine = absolute.replace(LINE_SUFFIX, '')
    return withoutLine !== absolute && await exists(withoutLine)
  }

  const wordEnds = Array.from(candidate.matchAll(/\S+/g), (match) => match.index + match[0].length)
  for (const end of wordEnds.reverse()) {
    const full = candidate.slice(0, end)
    if (await found(full)) return full.length
    const trimmed = full.replace(TRAILING_PUNCTUATION, '')
    if (trimmed !== full && await found(trimmed)) return trimmed.length
  }
  return 0
}

export function createResolvePathsHandler({ isAuthorized, exists, home }) {
  return async (event, request) => {
    if (!isAuthorized(event)) return { lengths: [] }
    const candidates = Array.isArray(request?.candidates) ? request.candidates.slice(0, MAX_CANDIDATES) : []
    const lengths = []
    for (const candidate of candidates) {
      lengths.push(await longestExistingPathPrefix(candidate, { exists, home }))
    }
    return { lengths }
  }
}
