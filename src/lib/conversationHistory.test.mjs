import test from 'node:test'
import assert from 'node:assert/strict'
import { conversationTitle, promptTitle, requestFirstTitle } from './conversationTitle.mjs'
import { searchConversations } from './conversationSearch.mjs'
import { extractEnsyncContinuation } from './ensyncContinuation.mjs'
import { buildAutoContextPrompt } from './autoContextPrompt.mjs'

const message = (content, role = 'user', id = 'u') => ({ id, role, content })
const chat = (prompt, ...rest) => ({ title: prompt.slice(0, 36), messages: [message(prompt), ...rest] })

test('old tabs sharing a long setup use the specific task and subject, without mutating history', () => {
  const intro = 'Read ~/dev/example/docs/PRINCIPLES.md and ~/dev/example/AGENTS.md first.\nGoal order: (1) import ALL the data, (2) every screen'
  for (const subject of ['Inventory', 'Balances', 'Assets']) {
    const thread = chat(intro, message('Done', 'agent'), message('You are only for ' + subject))
    assert.equal(conversationTitle(thread), subject + ' – Import data')
    assert.equal(thread.title, intro.slice(0, 36))
  }
  assert.equal(promptTitle('Read AGENTS.md first.\n\nTask:\nFix invoice export in Safari.'), 'Fix invoice export in Safari')
  assert.equal(promptTitle('Can you please fix the search bar?'), 'Fix the search bar')
  assert.equal(promptTitle('בבקשה תקן את החיפוש בעברית'), 'תקן את החיפוש בעברית')
  assert.equal(promptTitle('Read ~/project/docs/PRINCIPLES.md'), 'Review PRINCIPLES.md')
})

test('a title is taken from the private reply, never from visible text or hidden handoff details', () => {
  const prompt = 'Please fix the sort order in the invoice list.'
  const thread = chat(prompt)
  thread.title = promptTitle(prompt)
  const reply = extractEnsyncContinuation('Done.\n\n## Ensync continuation\nChat title: Invoice sorting by date\nOutcome: fixed.')
  assert.equal(reply.visibleResponse, 'Done.')
  assert.equal(conversationTitle(thread, reply.semanticSummary), 'Invoice sorting by date')
  for (const invalid of ['Outcome: secret', 'Chat title: https://private.test', 'Chat title: /Users/local/file', 'Chat title: 123456789']) {
    assert.equal(conversationTitle(thread, invalid), thread.title)
  }
  assert.equal(conversationTitle({ ...thread, title: 'My own name' }, reply.semanticSummary), 'My own name')
  assert.equal(conversationTitle({ ...thread, importSource: {} }, reply.semanticSummary), thread.title)
  assert.equal(conversationTitle({ title: 'New conversation', messages: [] }), 'New conversation')
})

test('same-turn metadata is requested in both modes and respects the Host input cap', () => {
  assert.match(requestFirstTitle('do the task'), /Chat title:/)
  assert.equal(requestFirstTitle('/help'), '/help')
  const large = 'a'.repeat(99999)
  assert.equal(requestFirstTitle(large), large)
  const capsule = buildAutoContextPrompt({ chat: { messages: [] }, project: { path: '/demo', name: 'Demo', context: { files: [], instructionAdapters: [], featureFiles: [] } }, target: {kind:'local'}, prompt: 'do the task' })
  assert.match(capsule, /Chat title:/)
})

test('finds English, Hebrew, literal symbols, multiline text and keywords across user and agent turns', () => {
  const thread = { title: 'Travel', messages: [message('Order a ticket for Kyoto'), message('מחלקה ראשונה\nUse C++ [v2] for CAFÉ', 'agent', 'a')] }
  for (const query of ['Kyoto ראשונה', 'c++ [v2]', '  TrAVel  use  ', 'מחלקה ראשונה', 'cafe\u0301']) {
    assert.equal(searchConversations([thread], query).length, 1)
  }
  assert.equal(searchConversations([thread], 'kyoto').at(0).match.messageId, 'u')
  assert.equal(searchConversations([thread], 'ראשונה')[0].match.hit, 'ראשונה')
  assert.equal(searchConversations([thread], 'ראשונה')[0].match.messageId, 'a')
  assert.equal(searchConversations([thread], 'travel')[0].match, null)
  assert.equal(searchConversations([thread], 'missing Kyoto').length, 0)
  assert.equal(searchConversations([thread], '  ')[0].chat, thread)
})

test('search stays inside visible data, includes file names, and has no five-chat cap', () => {
  const thread = { title: 'Test', continuation: { semanticSummary: 'hidden' }, messages: [{
    ...message('valve'), attachments: [{ name: 'manual.pdf', path: '/hidden/manual.pdf' }],
    notes: [{ text: 'calibration', redacted: false }, { text: 'hidden', redacted: true }],
  }] }
  const chats = Array.from({ length: 8 }, (_, i) => ({ ...thread, id: i }))
  assert.equal(searchConversations(chats, 'manual.pdf calibration').length, 8)
  assert.equal(searchConversations(chats, 'hidden').length, 0)
  const updated = { ...thread, messages: [message('replacement')] }
  assert.equal(searchConversations([updated], 'valve').length, 0)
})
