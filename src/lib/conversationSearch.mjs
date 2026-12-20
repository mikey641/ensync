import { directiveText } from './messageDirectives.mjs'

// Input is the selected project's chats. Never traverse other workspaces,
// hidden continuation metadata, arbitrary file contents or CLI event logs.
const folded = new WeakMap()
const normalize = value => value.normalize('NFC').toLowerCase()

function searchable(message) {
  const cached = folded.get(message)
  if (cached) return cached
  const text = [message.content, ...(message.attachments ?? []).map(file => file.name),
    ...(message.notes ?? []).filter(note => !note.redacted).map(note => note.text)]
    .filter(Boolean).map(directiveText).join('\n').normalize('NFC')
  const record = { text, lower: normalize(text) }
  folded.set(message, record)
  return record
}

function excerpt(text, index, term) {
  const left = text.slice(Math.max(0, index - 15), index).replace(/\s+/g, ' ')
  const right = text.slice(index + term.length, index + term.length + 65).replace(/\s+/g, ' ')
  return {
    before: (index > 15 ? '…' : '') + left,
    hit: text.slice(index, index + term.length),
    after: right + (index + term.length + 65 < text.length ? '…' : ''),
  }
}

// All keywords must match, but they can occur in different turns. Prefer
// an excerpt covering the full phrase, then the most specific matching turn.
export function searchConversations(chats, query) {
  const phrase = normalize(query.trim()).replace(/\s+/g, ' ')
  const terms = [...new Set(phrase.split(' '))]
  const results = []
  for (const chat of chats) {
    const title = normalize(chat.title)
    if (!phrase || title.includes(phrase)) {
      results.push({ chat, match: null })
      continue
    }
    const missing = new Set(terms.filter(term => !title.includes(term)))
    let best = 0
    let match = null
    for (const message of chat.messages) {
      const { text, lower } = searchable(message)
      const exact = lower.indexOf(phrase)
      const found = exact < 0 ? terms.filter(term => lower.includes(term)) : terms
      for (const term of found) missing.delete(term)
      if (exact < 0 && found.length <= best) continue
      const term = exact >= 0 ? phrase : found[0]
      const index = exact >= 0 ? exact : lower.indexOf(term)
      match = { messageId: message.id, ...excerpt(text, index, term) }
      if (exact >= 0) break
      best = found.length
    }
    if (!missing.size) results.push({ chat, match })
  }
  return results
}
