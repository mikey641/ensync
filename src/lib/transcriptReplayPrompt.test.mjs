import test from 'node:test'
import assert from 'node:assert/strict'
import { AUTO_CONTEXT_PROMPT_LIMIT, buildTranscriptReplayPrompt } from './autoContextPrompt.mjs'

test('short chats replay the whole transcript', () => {
  assert.equal(buildTranscriptReplayPrompt('User: hi\n\nAgent: hello', 'next'), 'User: hi\n\nAgent: hello\n\nUser: next')
  assert.equal(buildTranscriptReplayPrompt('', 'next'), 'next')
})

test('long chats drop the oldest turns and stay under the host limit', () => {
  const turns = Array.from({ length: 400 }, (_, i) => `User: question ${i} ${'x'.repeat(300)}\n\nAgent: answer ${i} ${'y'.repeat(300)}`).join('\n\n')
  const out = buildTranscriptReplayPrompt(turns, 'latest request')
  assert.ok(out.length <= AUTO_CONTEXT_PROMPT_LIMIT, `length ${out.length}`)
  assert.ok(out.startsWith('['))
  assert.match(out, /characters from the oldest conversation turns were omitted/)
  assert.ok(out.endsWith('\n\nUser: latest request'))
  assert.match(out, /answer 399 /)
  assert.doesNotMatch(out, /question 0 /)
})
