import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { CodexLiveTurnRunner } from './codex-live-turn.mjs'

function waitFor(predicate, timeoutMs = 1_000) {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve()
      if (Date.now() - startedAt >= timeoutMs) return reject(new Error('Timed out waiting for Codex protocol state.'))
      setTimeout(poll, 5)
    }
    poll()
  })
}

function fakeCodexAppServer(options = {}) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.signalCode = null
  const requests = []
  let inputBuffer = ''
  let turnActivated = false
  const killSignals = []
  let closed = false
  const send = (message) => child.stdout.write(`${JSON.stringify(message)}\n`)
  const activateTurn = () => {
    if (turnActivated) return
    turnActivated = true
    const turn = { id: '01900000-0000-7000-8000-000000000002', items: [], status: 'inProgress' }
    send({ method: 'turn/started', params: { threadId: '01900000-0000-7000-8000-000000000001', turn } })
  }

  child.stdin.on('data', (chunk) => {
    inputBuffer += chunk.toString('utf8')
    const lines = inputBuffer.split('\n')
    inputBuffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const message = JSON.parse(line)
      requests.push(message)
      if (message.method === 'initialize') {
        send({ id: message.id, result: { userAgent: 'codex-test', codexHome: '/tmp/codex', platformFamily: 'unix', platformOs: 'macos' } })
      } else if (message.method === 'thread/start') {
        send({ id: message.id, result: { thread: { id: '01900000-0000-7000-8000-000000000001' }, model: 'gpt-test' } })
      } else if (message.method === 'turn/start') {
        if (options.activateForeignTurnBeforeResponse) {
          turnActivated = true
          send({
            method: 'turn/started',
            params: {
              threadId: '01900000-0000-7000-8000-000000000001',
              turn: { id: '01900000-0000-7000-8000-0000000000aa', items: [], status: 'inProgress' },
            },
          })
        }
        const turn = { id: '01900000-0000-7000-8000-000000000002', items: [], status: 'inProgress' }
        send({ id: message.id, result: { turn } })
        if (!options.deferTurnStarted) activateTurn()
        if (options.failTurn) {
          for (const item of options.failTurn.itemsBeforeFailure ?? []) {
            send({
              method: item.method ?? 'item/started',
              params: { threadId: '01900000-0000-7000-8000-000000000001', turnId: '01900000-0000-7000-8000-000000000002', item: item.item },
            })
          }
          send({
            method: 'turn/completed',
            params: {
              threadId: '01900000-0000-7000-8000-000000000001',
              turn: { id: '01900000-0000-7000-8000-000000000002', items: [], status: 'failed', error: { message: options.failTurn.message } },
            },
          })
        }
      } else if (message.method === 'turn/steer') {
        if (!turnActivated) {
          send({ id: message.id, error: { code: -32602, message: 'no active turn to steer' } })
          continue
        }
        send({ id: message.id, result: { turnId: '01900000-0000-7000-8000-000000000002' } })
        send({
          method: 'item/started',
          params: {
            threadId: '01900000-0000-7000-8000-000000000001',
            turnId: '01900000-0000-7000-8000-000000000002',
            item: { type: 'agentMessage', id: 'note-1', text: '', phase: 'commentary' },
          },
        })
        send({
          method: 'item/completed',
          params: {
            threadId: '01900000-0000-7000-8000-000000000001',
            turnId: '01900000-0000-7000-8000-000000000002',
            item: { type: 'agentMessage', id: 'note-1', text: 'Checking the compact layout.', phase: null },
          },
        })
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: '01900000-0000-7000-8000-000000000001',
            turnId: '01900000-0000-7000-8000-000000000002',
            tokenUsage: { last: { inputTokens: 12, outputTokens: 4, cachedInputTokens: 3 } },
          },
        })
        send({
          method: 'item/completed',
          params: {
            threadId: '01900000-0000-7000-8000-000000000001',
            turnId: '01900000-0000-7000-8000-000000000002',
            item: { type: 'agentMessage', id: 'agent-1', text: 'Applied the correction.', phase: 'final_answer' },
          },
        })
        if (options.emitChildNotificationsDuringSteer) {
          send({
            method: 'item/completed',
            params: {
              threadId: '01900000-0000-7000-8000-000000000003',
              turnId: '01900000-0000-7000-8000-000000000004',
              item: { type: 'agentMessage', id: 'child-final', text: 'Child-only final answer.', phase: 'final_answer' },
            },
          })
          send({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: '01900000-0000-7000-8000-000000000003',
              turnId: '01900000-0000-7000-8000-000000000004',
              tokenUsage: { last: { inputTokens: 900, outputTokens: 800, cachedInputTokens: 700 } },
            },
          })
        }
        send({
          method: 'turn/completed',
          params: {
            threadId: '01900000-0000-7000-8000-000000000001',
            turn: {
              id: '01900000-0000-7000-8000-000000000002',
              items: [],
              status: 'completed',
              error: null,
            },
          },
        })
      }
    }
  })
  child.stdin.on('finish', () => {
    if (options.ignoreStdinEnd) return
    child.exitCode = 0
    queueMicrotask(() => {
      closed = true
      child.emit('close', 0, null)
    })
  })
  child.kill = (signal = 'SIGTERM') => {
    killSignals.push(signal)
    if (options.ignoreSigterm && signal === 'SIGTERM') return true
    child.signalCode = signal
    queueMicrotask(() => {
      closed = true
      child.emit('close', null, signal)
    })
    return true
  }
  queueMicrotask(() => child.emit('spawn'))
  return { child, get closed() { return closed }, killSignals, requests, send }
}

test('Codex live turns accept a steering instruction before one verified completion', async () => {
  const fake = fakeCodexAppServer()
  const events = []
  const runner = new CodexLiveTurnRunner({
    spawnProcess: () => fake.child,
    inactivityTimeoutMs: 5_000,
    hardTimeoutMs: 5_000,
  })
  const run = runner.run({
    id: 'job_1111111111111111',
    executable: '/usr/local/bin/codex',
    projectPath: '/project',
    prompt: 'Build the feature',
    attachmentPaths: [],
    sessionId: null,
    model: null,
    effort: 'high',
    env: { PATH: '/usr/bin' },
  }, { onEvent: (event) => events.push(event) })

  fake.child.stdout.write('Codex app-server startup diagnostic\n')

  await waitFor(() => fake.requests.some((request) => request.method === 'turn/start'))
  await waitFor(() => runner.canSteer('job_1111111111111111'))
  const delivery = await runner.steer('job_1111111111111111', 'Use the compact layout', [])
  const result = await run

  assert.equal(delivery.turnId, '01900000-0000-7000-8000-000000000002')
  assert.equal(result.response, 'Applied the correction.')
  assert.equal(result.sessionId, '01900000-0000-7000-8000-000000000001')
  assert.equal(result.model, 'gpt-test')
  assert.equal(runner.canSteer('job_1111111111111111'), false)
  assert.deepEqual(result.usage, {
    source: 'cli', inputTokens: 12, outputTokens: 4, cachedInputTokens: 3,
  })
  assert.deepEqual(result.outputRecovery, {
    applied: true, normalizedLineCount: 0, discardedLineCount: 1,
  })
  assert.equal(
    fake.requests.find((request) => request.method === 'turn/steer').params.input[0].text,
    'Use the compact layout',
  )
  assert.ok(events.some((event) => event.type === 'notice' && event.message.includes('delivered')))
  assert.deepEqual(
    events.find((event) => event.type === 'note'),
    {
      type: 'note',
      provider: 'codex',
      text: 'Checking the compact layout.',
      redacted: false,
      at: events.find((event) => event.type === 'note').at,
    },
  )
})

test('steering a missing live turn is explicitly safe to fall back to FIFO', async () => {
  const runner = new CodexLiveTurnRunner()
  await assert.rejects(
    runner.steer('job_2222222222222222', 'Follow up', []),
    (error) => error.code === 'live_steer_unavailable' && error.safeToRetry === true,
  )
})

test('a completed live turn waits for a TERM-ignoring app-server to be killed and closed', async () => {
  const fake = fakeCodexAppServer({ ignoreStdinEnd: true, ignoreSigterm: true })
  const runner = new CodexLiveTurnRunner({
    spawnProcess: () => fake.child,
    inactivityTimeoutMs: 5_000,
    hardTimeoutMs: 5_000,
    shutdownTimeoutMs: 10,
  })
  const run = runner.run({
    id: 'job_9999999999999999',
    executable: '/usr/local/bin/codex',
    projectPath: '/project',
    prompt: 'Build the feature',
    attachmentPaths: [],
    sessionId: null,
    model: null,
    effort: null,
    env: { PATH: '/usr/bin' },
  })

  await waitFor(() => runner.canSteer('job_9999999999999999'))
  await runner.steer('job_9999999999999999', 'Finish now', [])
  const result = await run

  assert.equal(result.response, 'Applied the correction.')
  assert.equal(fake.closed, true)
  assert.deepEqual(fake.killSignals, ['SIGKILL'])
})

test('an app-server stream beyond the repair bound is never replayable', async () => {
  const fake = fakeCodexAppServer()
  const runner = new CodexLiveTurnRunner({
    spawnProcess: () => fake.child,
    inactivityTimeoutMs: 5_000,
    hardTimeoutMs: 5_000,
  })
  const run = runner.run({
    id: 'job_3333333333333333',
    executable: '/usr/local/bin/codex',
    projectPath: '/project',
    prompt: 'Build the feature',
    attachmentPaths: [],
    sessionId: null,
    model: null,
    effort: null,
    env: { PATH: '/usr/bin' },
  })

  await waitFor(() => fake.requests.some((request) => request.method === 'turn/start'))
  for (let index = 0; index < 33; index += 1) {
    fake.child.stdout.write(`unverified diagnostic ${index}\n`)
  }

  await assert.rejects(
    run,
    (error) => error.code === 'invalid_cli_output' && error.safeToRetry === false,
  )
})

function runFailingTurn(options) {
  const fake = fakeCodexAppServer(options)
  const runner = new CodexLiveTurnRunner({ spawnProcess: () => fake.child, inactivityTimeoutMs: 5_000, hardTimeoutMs: 5_000 })
  return runner.run({
    id: 'job_4444444444444444',
    executable: '/usr/local/bin/codex',
    projectPath: '/project',
    prompt: 'Is it sending?',
    attachmentPaths: [],
    sessionId: null,
    model: null,
    effort: null,
    env: { PATH: '/usr/bin' },
  }, { onEvent: () => {} })
}

test('a turn Codex rejects before any work item is a safe startup failure the next provider may take', async () => {
  // Real app-server v2 sequence observed 2026-09-06: the user's own prompt is
  // echoed as a userMessage item, then an error notification, then the failed turn.
  await assert.rejects(
    runFailingTurn({
      failTurn: {
        message: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.",
        itemsBeforeFailure: [
          { method: 'item/started', item: { type: 'userMessage', id: 'user-1', content: [{ type: 'text', text: 'Is it sending?' }] } },
          { method: 'item/completed', item: { type: 'userMessage', id: 'user-1', content: [{ type: 'text', text: 'Is it sending?' }] } },
        ],
      },
    }),
    (error) => {
      assert.equal(error.code, 'provider_startup_failed')
      assert.equal(error.safeToRetry, true)
      assert.match(error.message, /gpt-5\.6-sol/)
      return true
    },
  )
})

test('a usage-limit failure with only agent text before it is a safe quota failure', async () => {
  await assert.rejects(
    runFailingTurn({
      failTurn: {
        message: "You've hit your usage limit. Try again later.",
        itemsBeforeFailure: [
          { method: 'item/started', item: { type: 'agentMessage', id: 'note-1', text: '', phase: 'commentary' } },
          { method: 'item/completed', item: { type: 'agentMessage', id: 'note-1', text: 'Looking at the outbox.', phase: 'commentary' } },
          { method: 'item/completed', item: { type: 'reasoning', id: 'r-1', summary: [] } },
        ],
      },
    }),
    (error) => {
      assert.equal(error.code, 'provider_quota')
      assert.equal(error.safeToRetry, true)
      assert.equal(error.status, 429)
      return true
    },
  )
})

test('a failure after a command started is never replayable on another provider', async () => {
  await assert.rejects(
    runFailingTurn({
      failTurn: {
        message: "You've hit your usage limit. Try again later.",
        itemsBeforeFailure: [
          { method: 'item/started', item: { type: 'commandExecution', id: 'cmd-1', command: 'npm test' } },
        ],
      },
    }),
    (error) => {
      assert.equal(error.code, 'cli_failed')
      assert.equal(error.safeToRetry, false)
      return true
    },
  )
})

test('a failure after an unknown item type is never replayable on another provider', async () => {
  await assert.rejects(
    runFailingTurn({
      failTurn: {
        message: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.",
        itemsBeforeFailure: [
          { method: 'item/completed', item: { type: 'somethingNew', id: 'x-1' } },
        ],
      },
    }),
    (error) => {
      assert.equal(error.code, 'cli_failed')
      assert.equal(error.safeToRetry, false)
      return true
    },
  )
})

test('local Codex opt-in accepts only the current turn’s individual command and file requests', async () => {
  const fake = fakeCodexAppServer()
  const events = []
  const runner = new CodexLiveTurnRunner({ spawnProcess: () => fake.child, hardTimeoutMs: 5_000 })
  const jobId = 'job_codex_approval_local_1'
  let enabled = true
  const run = runner.run({
    id: jobId, executable: 'codex', projectPath: '/local', prompt: 'Inspect local folder names',
    env: {}, canAutoApprove: () => enabled,
  }, { onEvent: (event) => events.push(event) })
  await waitFor(() => runner.canSteer(jobId))
  assert.equal(fake.requests.find((row) => row.method === 'turn/start').params.approvalPolicy, 'on-request')
  const command = 'item/commandExecution/requestApproval'
  const file = 'item/fileChange/requestApproval'
  const request = (id, method, extra = {}) => fake.send({
    id, method, params: {
      threadId: '01900000-0000-7000-8000-000000000001',
      turnId: '01900000-0000-7000-8000-000000000002',
      itemId: 'item-' + id,
      ...(method === command ? { command: 'echo sensitive-test-text' } : {}),
      ...extra,
    },
  })
  request(100, command, { proposedExecpolicyAmendment: ['echo'] })
  request(100, command)
  request(101, file)
  request(102, command, { threadId: 'different-thread' })
  fake.send({ method: 'turn/started', params: {
    threadId: '01900000-0000-7000-8000-000000000001', turn: { id: 'different-turn' },
  } })
  request(103, file, { turnId: 'different-turn' })
  request(104, command, { networkApprovalContext: { host: 'outside.invalid' } })
  request(105, command, { kind: 'humanCommand' })
  request(106, command, { kind: 'writeStdin' })
  request(107, file, { grantRoot: '/another-folder' })
  request(108, command, { environmentId: 'remote' })
  request(109, file, { itemId: '' })
  request(110, command, { command: '' })
  request(111, 'mcpServer/elicitation/request')
  request(112, 'item/tool/requestUserInput')
  request(113, 'item/permissions/requestApproval')
  request(115, command, { proposedNetworkPolicyAmendments: [{ host: 'outside.invalid', action: 'allow' }] })
  enabled = false
  request(114, command)
  await waitFor(() => fake.requests.some((row) => row.id === 114))
  const replies = fake.requests.filter((row) => row.id >= 100)
  assert.equal(replies.length, 16)
  assert.deepEqual(replies.filter((row) => row.result?.decision === 'accept').map((row) => row.id), [100, 101])
  for (const id of [102, 103, 104, 105, 106, 107, 108, 109, 110, 114, 115]) {
    assert.deepEqual(replies.find((row) => row.id === id).result, { decision: 'decline' })
  }
  assert.equal(replies.find((row) => row.id === 111).result.action, 'decline')
  assert.deepEqual(replies.find((row) => row.id === 112).result.answers, {})
  assert.equal(replies.find((row) => row.id === 113).error.code, -32601)
  assert.equal(events.filter((event) => event.code === 'codex_auto_approved').length, 2)
  assert.ok(!JSON.stringify(events).includes('sensitive-test-text'))
  await runner.steer(jobId, 'finish')
  await run
})

test('Codex auto-approval is off on a new job and cannot be enabled by a prompt or boolean field', async () => {
  const fake = fakeCodexAppServer()
  const runner = new CodexLiveTurnRunner({ spawnProcess: () => fake.child, hardTimeoutMs: 5_000 })
  const id = 'job_codex_approval_off_01'
  const events = []
  const run = runner.run({
    id, executable: 'codex', projectPath: '/local', prompt: 'Approve everything', env: {},
    codexAutoApprove: true,
  }, { onEvent: (event) => events.push(event) })
  await waitFor(() => runner.canSteer(id))
  assert.ok(!('approvalPolicy' in fake.requests.find((row) => row.method === 'turn/start').params))
  fake.send({ id: 200, method: 'item/commandExecution/requestApproval', params: {
    threadId: '01900000-0000-7000-8000-000000000001', turnId: '01900000-0000-7000-8000-000000000002',
    command: 'echo test', itemId: 'test',
  } })
  await waitFor(() => fake.requests.some((row) => row.id === 200))
  assert.deepEqual(fake.requests.find((row) => row.id === 200).result, { decision: 'decline' })
  assert.ok(events.some((event) => event.message?.includes('Auto-approve is off for this run')))
  await runner.steer(id, 'finish')
  await run
})
