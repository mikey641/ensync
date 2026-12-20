import { directiveText } from './messageDirectives.mjs'

// A provisional label while the first reply is in flight, and an offline
// fallback for older chats which predate the title field in the handoff.
const preamble = /^(?:please\s+)?(?:first[,:]?\s+)?(?:read|review|open|load|check|see|follow)\s+.*(?:\.md\b|~\/|instructions\b)/i
const boilerplate = /^(?:\[image\s*#?\d+\]|\[ENSYNC |provider status and usage|auto context$|project context$|claude code note$|collapse message$|copy$)/i
const intent = /^(?:#{1,4}\s*)?(?:task|objective|goal(?: order)?|request|subject|what i want|your task|משימה|מטרה|בקשה|נושא)\s*[:–-]\s*/i
const polite = /^(?:(?:hi|hey|hello)[,!]?\s+|please\s+|(?:could|can|would) you (?:please )?|i (?:want|need)(?: you)? to |help me (?:to )?|בבקשה |אני רוצה ש|תוכל בבקשה )+/i
const generic = /^(?:hi|hey|hello|ok(?:ay)?|yes|continue|do it|fix (?:it|this)|thanks|תמשיך|כן|היי|שלום|תטפל בזה)[!.?]*$/i

function clean(text) {
  return text.replace(/\[([^\]\n]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|[-*•]|\(?\d+[.)])\s*/, '')
    .replace(/[*`]/g, '').replace(/\s+/g, ' ').trim()
}

function shortPhrase(text) {
  const words = clean(text).replace(polite, '').replace(/^(?:that |all the )/i, '')
    .split(/(?:[.!?]\s+|[,;]\s+(?:then |and |\(\d)|\s+(?:so that|in order to)\s+)/i)[0]
    .replace(/\b(?:all the|all of the)\s+/ig, '').split(/\s+/u)
  const chosen = []
  for (const word of words) {
    if (chosen.length >= 8 || [...chosen, word].join(' ').length > 58) break
    chosen.push(word)
  }
  while (chosen.length > 1 && /^(?:and|or|a|an|the|of|for|with|to|in|on|from|that|into|את|של|עם|על|או|כדי|[-–])$/i.test(chosen.at(-1))) chosen.pop()
  const phrase = chosen.join(' ').replace(/[,:;.!?–-]+$/u, '')
  return phrase.replace(/^[a-z]/, c => c.toUpperCase())
}

export function promptTitle(prompt) {
  const lines = directiveText(prompt.slice(0, 12000)).split(/\n+/).map(s => s.trim()).filter(s => s && !boilerplate.test(s))
  const goalAt = lines.findIndex(line => intent.test(line))
  const goal = goalAt >= 0 ? lines[goalAt].replace(intent, '') || lines[goalAt + 1] : null
  const request = lines.find(line => !preamble.test(line) && !generic.test(line) && !/^([\[{]|https?:|~?\/)/i.test(line))
  const source = goal || request
  if (source) {
    const phrase = shortPhrase(source.replace(/(?:~?\/|[A-Za-z]:\\)[^\s]+[\/]([^\s/]+)/g, '$1'))
    if (phrase) return phrase
  }
  const file = lines[0]?.match(/(?:^|[/\\])([^/\\\s]+\.\w{1,10})\b/)?.[1]
  return file ? shortPhrase('Review ' + file) : shortPhrase(lines[0] ?? '') || 'New conversation'
}

// An explicit subject correction takes precedence over a long common setup
// pasted into multiple chats. Only inspect short user turns for assignments.
function assignedSubject(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'user' || message.content.length > 240) continue
    const match = message.content.trim().match(/(?:\b(?:you are|you're|this chat is) (?:only )?for |\bfocus (?:only )?on |הצ׳אט הזה (?:רק )?ל|תתמקד (?:רק )?ב)([\p{L}\p{N}._-]+(?: [\p{L}\p{N}._-]+){0,3})[.!?]*$/iu)
    if (match) return shortPhrase(match[1])
  }
  return null
}

export function conversationTitle(chat, summary = chat.continuation?.semanticSummary) {
  if (chat.importSource) return chat.title
  const first = chat.messages.find(message => message.role === 'user')
  if (!first) return chat.title
  const provisional = promptTitle(first.content)
  const automatic = !chat.title || chat.title === 'New conversation'
    || chat.title === first.content.slice(0, 36) || chat.title === provisional
  if (!automatic) return chat.title
  // Never expose arbitrary continuation text. Accept only a short, named
  // title on its own line, from the existing private continuation section.
  const supplied = typeof summary === 'string' && summary.match(/^\s*(?:-\s*)?(?:\*\*)?Chat title:(?:\*\*)?[ \t]*([^\r\n]{2,72})[ \t]*$/im)?.[1]?.trim()
  if (supplied && supplied.split(/\s+/).length <= 10 && !/[<>\u202a-\u202e\u2066-\u2069]|https?:|[\\/]|@|\d{8,}/i.test(supplied) && !generic.test(supplied)) {
    return clean(supplied).replace(/^["“]|["”]$/g, '') || provisional
  }
  const subject = assignedSubject(chat.messages)
  if (subject && !provisional.toLowerCase().includes(subject.toLowerCase())) {
    return shortPhrase(subject + ' – ' + provisional)
  }
  if (generic.test(first.content.trim()) || provisional === 'New conversation') {
    const specific = chat.messages.find(m => m.role === 'user' && m.content.trim() && !generic.test(m.content.trim()))
    if (specific) return promptTitle(specific.content)
  }
  return provisional
}

// Request one small piece of metadata in the ordinary reply. No additional
// CLI invocation, background account access or paid API is needed.
export const titleInstruction = 'Write one line starting with "Chat title: " and a specific 3–7 word title for the user’s main goal in their language. Distinguish the actual subject from setup instructions. Exclude paths, secrets, contact details, and status updates.'

export function requestFirstTitle(prompt) {
  if (/^\s*\/[\w-]+(?:\s|$)/.test(prompt)) return prompt
  const suffix = '\n\nAfter the answer, add a final private section headed "## Ensync continuation". ' + titleInstruction + ' Ensync removes this section from the visible reply. Skip it if the user requires an exact output format.'
  return prompt.length + suffix.length <= 100000 ? prompt + suffix : prompt
}
