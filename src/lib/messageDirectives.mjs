import { directiveFromMarkdown } from 'mdast-util-directive'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { directive } from 'micromark-extension-directive'

// Codex also emits a leaf (::name) in the middle of prose. Let micromark
// recognize its second colon as a text directive, then include both in the
// source range. Keep the standard leaf tokenizer for standalone lines.
const syntax = directive()
const colon = ':'.charCodeAt(0)
syntax.text[colon] = { ...syntax.text[colon], previous: undefined }
const options = { extensions: [syntax], mdastExtensions: [directiveFromMarkdown()] }

function displayNode(name, attributes, isLeaf) {
  if (name === 'codex-file-citation') {
    let path = attributes.path
    // Only local paths can reach the existing file viewer. Never turn a
    // directive's arbitrary attributes into HTML, navigation or commands.
    if (!/^(?:\/(?![\\/])|~\/|[a-z]:[\\/])/i.test(path) || /[\u0000-\u001f]/.test(path)) return null
    const windows = /^[a-z]:/i.test(path)
    if (windows) path = path.replaceAll('\\\\', '\\')
    const file = path.split(windows ? /[\\/]/ : '/').at(-1)
    if (!file) return null
    const page = attributes.page_number
    const label = /^[1-9]\d*$/.test(page) ? `${file} · p. ${page}` : file
    return { type: 'citation', path, label }
  }

  // New titled status directives can degrade to plain, inert text without
  // needing a provider-specific component or exposing their other metadata.
  const text = (attributes.title || attributes.display_name)?.trim()
  if (text && (isLeaf || name === 'browser-complete' || name.startsWith('codex-'))) {
    return { type: 'text', text }
  }
  return null
}

/** Offsets are into the original source, so existing Markdown and copy stay intact. */
export function messageDirectives(text) {
  if (!/:[a-z][\w-]*(?:\[[^\]\n]*\])?\{/.test(text)) return []
  const ranges = []
  // Some agents use JSON-style escaped quotes. Markdown attributes expect
  // character references. Map the parser's offsets back to the original text.
  const quotes = []
  const source = text.replace(/\\"/g, (_, offset) => {
    quotes.push(offset + quotes.length * 4)
    return '&quot;'
  })
  let consumed = 0
  function originalOffset(position) {
    while (quotes[consumed] < position) consumed++
    return position - consumed * 4
  }
  function visit(node) {
    if (node.type === 'textDirective' || node.type === 'leafDirective') {
      let start = originalOffset(node.position.start.offset)
      let end = originalOffset(node.position.end.offset)
      while (end > start && /[ \t]/.test(text[end - 1])) end--
      if (node.type === 'textDirective' && text[start - 1] === ':') start--
      if (text[start - 1] === '\\' || text[start - 1] === ':' || text[end - 1] !== '}') return
      const display = displayNode(node.name, node.attributes, text.startsWith('::', start))
      // Preserve unsupported directives literally without autolinking their attributes.
      ranges.push({ start, end, node: display ?? { type: 'text', text: text.slice(start, end) } })
      return
    }
    if (node.type === 'link' || node.type === 'linkReference' || node.type === 'containerDirective') return
    for (const child of node.children ?? []) visit(child)
  }
  visit(fromMarkdown(source, options))
  return ranges
}

export function directiveText(text) {
  let result = ''
  let offset = 0
  for (const { start, end, node } of messageDirectives(text)) {
    result += text.slice(offset, start) + (node.label ?? node.text)
    offset = end
  }
  return result + text.slice(offset)
}
