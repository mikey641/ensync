import assert from 'node:assert/strict'
import test from 'node:test'
import { createClaudeQuestionChannel } from './claude-questions.mjs'

test('a live message is written into the running Claude turn and keeps stdin open for a follow-up turn', async () => {
  const writes = []
  let ended = 0
  const channel = createClaudeQuestionChannel({
    write: (chunk) => writes.push(chunk),
    endInput: () => { ended += 1 },
    onEvent: () => {},
    steerSettleMs: 20,
  })
  assert.equal(channel.canSteer(), true)
  assert.equal(channel.steer('also add BANANA'), true)
  assert.equal(JSON.parse(writes.at(-1)).message.content[0].text, 'also add BANANA')

  // The turn ends; Claude opens a follow-up turn for the message.
  channel.handleLine(JSON.stringify({ type: 'result', result: 'story' }))
  assert.equal(ended, 0)
  channel.handleLine(JSON.stringify({ type: 'system', subtype: 'init' }))
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(ended, 0)
  channel.handleLine(JSON.stringify({ type: 'result', result: 'BANANA' }))
  assert.equal(ended, 1)
  assert.equal(channel.canSteer(), false)
  assert.equal(channel.steer('too late'), false)
})

test('a live message folded into the same turn closes stdin after the short wait', async () => {
  let ended = 0
  const channel = createClaudeQuestionChannel({
    write: () => {},
    endInput: () => { ended += 1 },
    onEvent: () => {},
    steerSettleMs: 20,
  })
  channel.steer('add BANANA')
  channel.handleLine(JSON.stringify({ type: 'result', result: 'done BANANA' }))
  assert.equal(ended, 0)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(ended, 1)
})
