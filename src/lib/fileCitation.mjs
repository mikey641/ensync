const PREFIX = ':codex-file-citation{'
const ATTRIBUTE = /[ \t]*([a-z_]+)="((?:[^"\\\r\n]|\\[^\r\n])*)"[ \t]*/y

// Parse only at a prose cursor. Returning the end of a rejected directive
// keeps links inside its attributes from being auto-linked independently.
export function fileCitationAt(text, start) {
  if (!text.startsWith(PREFIX, start)) return null
  let index = start + PREFIX.length
  const attributes = new Map()
  while (text[index] !== '}') {
    ATTRIBUTE.lastIndex = index
    const match = ATTRIBUTE.exec(text)
    if (!match || attributes.has(match[1])) return null
    attributes.set(match[1], match[2])
    index = ATTRIBUTE.lastIndex
  }

  const next = index + 1
  const path = attributes.get('path')?.replace(/\\(["\\])/g, '$1') ?? ''
  const purpose = attributes.get('purpose')
  const windows = /^[a-z]:[\\/]/i.test(path)
  const label = path.split(windows ? /[\\/]/ : '/').at(-1)
  if ((purpose !== 'output' && purpose !== 'source') || !label ||
      (!windows && !/^\/(?![\\/])/.test(path)) || path.includes('\0')) {
    return { next, file: null }
  }
  return { next, file: { path, label } }
}
