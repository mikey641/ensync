import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  CLAUDE_CONTINUE_PROMPT,
  CLAUDE_RESUME_NOTICE,
  ChatRunError,
  ChatRunService,
  claudeStartupFailureIsSafe,
  claudeStoppedTurnSummary,
  parseClaudeChatResult,
} from './chat.mjs'
import { ChatJobService } from './chat-jobs.mjs'
import { createClaudeQuestionChannel, isClaudeNotificationResult } from './claude-questions.mjs'
import { sessionForStoppedTurn, stoppedTurnResume } from '../src/lib/stoppedTurn.mjs'

const SESSION = '4c2047ed-49a5-4152-8c58-d0f4b467fed5'
const lines = (frames) => `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`

// Frames claude 2.1.346 wrote (measured 2026-12-12) when resuming a session
// whose previous process exited while a background shell was still running.
const STALE_NOTIFICATION = { type: 'system', subtype: 'task_notification', task_id: 'bfsg4r7li', status: 'stopped', reason: 'unfinished_at_resume', summary: "Background shell command didn't finish before the previous session ended", session_id: SESSION }
const INIT = { type: 'system', subtype: 'init', session_id: SESSION, claude_code_version: '2.1.346' }
const NOTIFICATION_RESULT = { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, duration_api_ms: 0, origin: { kind: 'task-notification' }, session_id: SESSION }
const PERMISSION_STATUS = { type: 'system', subtype: 'permission_check_status', status: 'checking', tool_use_id: 'toolu_1', session_id: SESSION }
const answer = (text) => ({ type: 'result', subtype: 'success', is_error: false, result: text, num_turns: 3, session_id: SESSION })
const toolUse = (name, id = 'msg_1') => ({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${name}`, name, input: {} }] } })
const note = (text, id = 'msg_0') => ({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text }] } })

function channel() {
  const state = { ended: 0 }
  const instance = createClaudeQuestionChannel({
    write: () => {},
    endInput: () => { state.ended += 1 },
    onEvent: () => {},
  })
  return { channel: instance, state }
}

test('a stale task-notification turn at resume does not end the prompt turn early', () => {
  const { channel: claude, state } = channel()
  for (const frame of [STALE_NOTIFICATION, INIT, NOTIFICATION_RESULT, INIT, PERMISSION_STATUS, toolUse('Read')]) {
    claude.handleLine(JSON.stringify(frame))
  }
  assert.equal(state.ended, 0, 'stdin must stay open while the prompt turn runs')
  assert.equal(claude.canSteer(), true)
  claude.handleLine(JSON.stringify(answer('DONE')))
  assert.equal(state.ended, 1)
  assert.equal(isClaudeNotificationResult(NOTIFICATION_RESULT), true)
  assert.equal(isClaudeNotificationResult(answer('DONE')), false)
})

test('unknown system subtypes such as permission_check_status change nothing in the channel', () => {
  const { channel: claude, state } = channel()
  assert.equal(claude.handleLine(JSON.stringify(PERMISSION_STATUS)), false)
  assert.equal(claude.handleLine(JSON.stringify({ type: 'system', subtype: 'some_future_status', value: 1 })), false)
  assert.equal(state.ended, 0)
  claude.handleLine(JSON.stringify(answer('ok')))
  assert.equal(state.ended, 1)
})

test('the parsed answer skips the notification turn and tolerates new system frames', () => {
  const stdout = lines([STALE_NOTIFICATION, INIT, NOTIFICATION_RESULT, INIT, PERMISSION_STATUS, note('Working'), answer('DONE')])
  const parsed = parseClaudeChatResult(stdout)
  assert.equal(parsed.response, 'DONE')
  assert.equal(parsed.sessionId, SESSION)

  // Only the notification result: the prompt's own turn was cut off.
  assert.throws(
    () => parseClaudeChatResult(lines([STALE_NOTIFICATION, INIT, NOTIFICATION_RESULT, INIT, toolUse('Read')])),
    (error) => error instanceof ChatRunError && error.code === 'empty_cli_response',
  )
})

test('startup-safety treats new CLI status frames as no activity, but task and tool hooks as activity', () => {
  assert.equal(claudeStartupFailureIsSafe(lines([INIT, PERMISSION_STATUS]), '', false), true)
  assert.equal(claudeStartupFailureIsSafe(lines([INIT, { type: 'system', subtype: 'hook_started', hook_event: 'PreToolUse' }]), '', false), false)
  assert.equal(claudeStartupFailureIsSafe(lines([INIT, { type: 'system', subtype: 'task_started', task_id: 'a' }]), '', false), false)
})

test('a stopped turn summary names the session, its steps and whether they were read-only', () => {
  const readOnly = claudeStoppedTurnSummary(lines([INIT, note('Looking first.'), toolUse('ToolSearch'), toolUse('Read', 'msg_2')]))
  assert.equal(readOnly.sessionId, SESSION)
  assert.equal(readOnly.cliVersion, '2.1.346')
  assert.deepEqual(readOnly.tools, ['ToolSearch', 'Read'])
  assert.deepEqual(readOnly.notes, ['Looking first.'])
  assert.equal(readOnly.readOnly, true)

  const browser = claudeStoppedTurnSummary(lines([INIT, toolUse('mcp__claude-in-chrome__navigate'), toolUse('mcp__claude-in-chrome__javascript_tool', 'msg_2')]))
  assert.equal(browser.readOnly, false)
  assert.equal(claudeStoppedTurnSummary(lines([note('no init')])), null)
})

function claudeService(stdout, captured) {
  return new ChatRunService({
    statusService: {
      async get() {
        return {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          executable: '/test/bin/claude',
          authentication: { state: 'authenticated', method: 'claude.ai OAuth', reason: 'logged in' },
        }
      },
    },
    environment: { PATH: '/test/bin' },
    processRunner: async (_executable, args, options) => {
      captured.args = args
      captured.input = options.input
      options.onSession?.({ write: () => true, endInput: () => true, holdInactivity: () => {}, releaseInactivity: () => {} })
      options.onStdout?.(stdout)
      return { exitCode: 0, error: null, timedOut: false, aborted: false, stderr: '', stdout }
    },
  })
}

test('a Claude turn cut off before its answer fails with what it did and the session to continue', async (context) => {
  const projectPath = await mkdtemp(join(tmpdir(), 'ensync-stopped-turn-'))
  context.after(() => rm(projectPath, { recursive: true, force: true }))
  const captured = {}
  const stdout = lines([STALE_NOTIFICATION, INIT, NOTIFICATION_RESULT, INIT, note('Taking a snapshot first.'), toolUse('mcp__claude-in-chrome__javascript_tool')])
  const service = claudeService(stdout, captured)

  await assert.rejects(
    service.run({ provider: 'claude', projectPath, prompt: 'Fix the board', sessionId: SESSION }, { liveTurnId: 'job-stopped-turn-0001', onEvent: () => {} }),
    (error) => {
      assert.equal(error.code, 'empty_cli_response')
      assert.match(error.message, /javascript_tool/)
      assert.match(error.message, /Taking a snapshot first/)
      assert.equal(error.resume.sessionId, SESSION)
      assert.equal(error.resume.readOnly, false)
      return true
    },
  )
  // The resumed prompt tells Claude the stale background task is gone.
  const sent = JSON.parse(captured.input).message.content[0].text
  assert.ok(sent.startsWith(CLAUDE_RESUME_NOTICE))
  assert.ok(sent.includes('Fix the board'))
  assert.ok(captured.args.includes('--resume'))
})

test('a fresh Claude session gets no resume notice', async (context) => {
  const projectPath = await mkdtemp(join(tmpdir(), 'ensync-stopped-turn-'))
  context.after(() => rm(projectPath, { recursive: true, force: true }))
  const captured = {}
  const service = claudeService(lines([INIT, answer('hi')]), captured)
  await service.run({ provider: 'claude', projectPath, prompt: 'Say hi' }, { liveTurnId: 'job-stopped-turn-0002', onEvent: () => {} })
  assert.equal(JSON.parse(captured.input).message.content[0].text.includes('[ENSYNC RESUMED SESSION]'), false)
})

function waitFor(predicate, timeoutMs = 1_000) {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve()
      if (Date.now() - startedAt >= timeoutMs) return reject(new Error('Timed out waiting for chat job state.'))
      setTimeout(poll, 5)
    }
    poll()
  })
}

function stoppedError(readOnly) {
  const error = new ChatRunError('empty_cli_response', 'Claude Code ended its turn before writing a final answer.', 502)
  error.resume = { sessionId: SESSION, readOnly, tools: readOnly ? ['Read'] : ['Edit'], notes: ['Checking.'] }
  return error
}

function jobEvents(service, jobId) {
  const events = []
  service.subscribe(jobId, { onEvent: (event) => events.push(event), onEnd() {} })
  return events
}

test('a read-only stopped turn with a clean worktree is continued once in the same session', async () => {
  const requests = []
  const service = new ChatJobService({
    runLocal: async (request) => {
      requests.push(request)
      if (requests.length === 1) throw stoppedError(true)
      return { provider: 'claude', response: 'finished', completedAt: '2026-12-12T10:34:00.000Z' }
    },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => true,
  })
  await service.start({ jobId: 'job_aaaaaaaaaaaaaaaa', kind: 'local', request: { provider: 'claude', prompt: 'Check it', sessionId: null } })
  await waitFor(() => service.get('job_aaaaaaaaaaaaaaaa').state === 'completed')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].sessionId, SESSION)
  assert.equal(requests[1].prompt, CLAUDE_CONTINUE_PROMPT)
  assert.ok(jobEvents(service, 'job_aaaaaaaaaaaaaaaa').some((event) => event.code === 'auto_continuation'))
})

test('a stopped turn is continued automatically at most once', async () => {
  let attempts = 0
  const service = new ChatJobService({
    runLocal: async () => { attempts += 1; throw stoppedError(true) },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => true,
  })
  await service.start({ jobId: 'job_bbbbbbbbbbbbbbbb', kind: 'local', request: { provider: 'claude', prompt: 'Check it' } })
  await waitFor(() => service.get('job_bbbbbbbbbbbbbbbb').state === 'failed')
  assert.equal(attempts, 2)
  assert.equal(jobEvents(service, 'job_bbbbbbbbbbbbbbbb').at(-1).resume.sessionId, SESSION)
})

test('a stopped turn that used mutating tools is not continued automatically and offers its session', async () => {
  let attempts = 0
  const service = new ChatJobService({
    runLocal: async () => { attempts += 1; throw stoppedError(false) },
    runRemote: async () => { throw new Error('not used') },
    checkWorktreeClean: async () => true,
  })
  await service.start({ jobId: 'job_cccccccccccccccc', kind: 'local', request: { provider: 'claude', prompt: 'Edit it' } })
  await waitFor(() => service.get('job_cccccccccccccccc').state === 'failed')
  assert.equal(attempts, 1)
  const failure = jobEvents(service, 'job_cccccccccccccccc').at(-1)
  assert.equal(failure.code, 'empty_cli_response')
  assert.deepEqual(failure.resume, { sessionId: SESSION, provider: 'claude', readOnly: false, tools: ['Edit'], notes: ['Checking.'] })
})

test('the window keeps a stopped turn\'s Claude session so Continue resumes it', () => {
  const failure = { payload: { code: 'empty_cli_response', resume: { provider: 'claude', sessionId: SESSION, readOnly: false, tools: ['Edit'], notes: [] } } }
  const resume = stoppedTurnResume(failure)
  assert.equal(resume.sessionId, SESSION)
  assert.deepEqual(sessionForStoppedTurn(resume, { targetKey: 'local', messageCount: 5 }), {
    provider: 'claude', sessionId: SESSION, targetKey: 'local', syncedMessageCount: 5,
  })
  assert.equal(stoppedTurnResume({ payload: { code: 'cli_failed', resume: failure.payload.resume } }), null)
  assert.equal(stoppedTurnResume({ payload: { code: 'empty_cli_response' } }), null)
  assert.equal(stoppedTurnResume({ payload: { code: 'empty_cli_response', resume: { provider: 'claude', sessionId: '../../x' } } }), null)
})

test('a report written after the subagent returns replaces the "waiting" reply as the answer', () => {
  // The prompt's turn ends while a background agent still works; Claude then
  // reopens a turn on the agent's task-notification and writes the real report.
  const waiting = answer("I'm waiting for the books agent to finish; I'll report once it's back.")
  const report = { ...answer('I went through both pages and fixed what was wrong.'), origin: { kind: 'task-notification' } }
  assert.equal(parseClaudeChatResult(lines([INIT, note('Working'), waiting, INIT, report])).response, report.result)

  // An empty trailing notification turn does not wipe out the answer.
  assert.equal(parseClaudeChatResult(lines([INIT, waiting, INIT, report, NOTIFICATION_RESULT])).response, report.result)
  assert.equal(parseClaudeChatResult(lines([INIT, answer('DONE'), NOTIFICATION_RESULT])).response, 'DONE')
})
