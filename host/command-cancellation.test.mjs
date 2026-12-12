import assert from 'node:assert/strict'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { runProcess } from './command.mjs'

// Every fixture process below exits by itself after 30 s. Several are detached
// or ignore SIGTERM on purpose, so an interrupted run (a killed test runner, a
// timed-out agent command) would otherwise leave them running for weeks.

test('process cancellation is bounded even when the child ignores graceful termination', async () => {
  const controller = new AbortController()
  const startedAt = Date.now()
  const resultPromise = runProcess(
    process.execPath,
    ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);setTimeout(()=>process.exit(0),30000)'],
    {
      signal: controller.signal,
      timeoutMs: 5_000,
      terminationGraceMs: 50,
    },
  )
  setTimeout(() => controller.abort(), 75)

  const result = await resultPromise
  assert.equal(result.aborted, true)
  assert.equal(result.timedOut, false)
  assert.ok(Date.now() - startedAt < 2_000)
  assert.notEqual(result.exitCode, 0)
})

test('isolated process-tree cancellation kills a detached tool descendant before settling', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-process-tree-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const marker = join(directory, 'descendant-survived')
  const descendant = [
    'const fs=require("node:fs");',
    'process.on("SIGTERM",()=>{});',
    `setTimeout(()=>fs.writeFileSync(${JSON.stringify(marker)},"survived"),400);`,
    'setInterval(()=>{},1000);setTimeout(()=>process.exit(0),30000);',
  ].join('')
  const parent = [
    'const {spawn}=require("node:child_process");',
    `spawn(process.execPath,["-e",${JSON.stringify(descendant)}],{detached:true,stdio:"ignore"}).unref();`,
    'process.stdout.write("ready");',
    'setInterval(()=>{},1000);setTimeout(()=>process.exit(0),30000);',
  ].join('')
  const controller = new AbortController()

  const result = await runProcess(process.execPath, ['-e', parent], {
    signal: controller.signal,
    hardTimeoutMs: 5_000,
    terminationGraceMs: 50,
    killProcessTree: true,
    onStdout: () => controller.abort(),
  })

  assert.equal(result.aborted, true)
  await new Promise((resolve) => setTimeout(resolve, 500))
  await assert.rejects(access(marker), (error) => error?.code === 'ENOENT')
})

test('a successful isolated process is quiescent before a detached tool can mutate later', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'ensync-success-tree-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const marker = join(directory, 'late-descendant-write')
  const descendant = [
    'const fs=require("node:fs");',
    `setTimeout(()=>fs.writeFileSync(${JSON.stringify(marker)},"survived"),400);`,
    'setInterval(()=>{},1000);setTimeout(()=>process.exit(0),30000);',
  ].join('')
  const parent = [
    'const {spawn}=require("node:child_process");',
    `spawn(process.execPath,["-e",${JSON.stringify(descendant)}],{detached:true,stdio:"ignore"}).unref();`,
    'process.stdout.write("done");',
    'setTimeout(()=>process.exit(0),150);',
  ].join('')

  const result = await runProcess(process.execPath, ['-e', parent], {
    hardTimeoutMs: 5_000,
    terminationGraceMs: 50,
    killProcessTree: true,
  })

  assert.equal(result.exitCode, 0)
  assert.equal(result.processTreeQuiescent, true)
  await new Promise((resolve) => setTimeout(resolve, 500))
  await assert.rejects(access(marker), (error) => error?.code === 'ENOENT')
})

test('successful Windows resolver cleanup targets surviving children after the parent closes', async () => {
  let snapshots = 0
  const killed = []
  const result = await runProcess(
    process.execPath,
    ['-e', 'process.stdout.write("done")'],
    {
      hardTimeoutMs: 5_000,
      killProcessTree: true,
      processTreePlatform: 'win32',
      windowsProcessSnapshot: (rootPid) => {
        snapshots += 1
        return snapshots === 1
          ? [{ pid: rootPid + 10_000, parentPid: rootPid, identity: '20260903120000.000000+000' }]
          : []
      },
      processTreeTaskkill: async (pid, force) => {
        killed.push({ pid, force })
        return true
      },
    },
  )

  assert.equal(result.exitCode, 0)
  assert.equal(result.processTreeQuiescent, true)
  assert.equal(snapshots, 2)
  assert.equal(killed.length, 1)
  assert.equal(killed[0].force, true)
})

test('process inactivity watchdog refreshes on real stdout and stderr progress', async () => {
  const script = [
    'let count = 0;',
    'process.stdout.write(".");',
    'const timer = setInterval(() => {',
    '  count += 1;',
    '  (count % 2 ? process.stdout : process.stderr).write(".");',
    '  if (count === 24) { clearInterval(timer); process.exit(0); }',
    '}, 100);',
  ].join('')
  const result = await runProcess(process.execPath, ['-e', script], {
    inactivityTimeoutMs: 1_500,
    hardTimeoutMs: 5_000,
  })

  assert.equal(result.exitCode, 0)
  assert.equal(result.timedOut, false)
  assert.equal(result.timeoutReason, null)
  assert.equal(`${result.stdout}${result.stderr}`.length, 25)
})

test('an explicit null hard timeout disables the legacy wall-clock deadline', async () => {
  const result = await runProcess(
    process.execPath,
    ['-e', 'setTimeout(() => process.stdout.write("finished"), 125)'],
    {
      timeoutMs: 25,
      inactivityTimeoutMs: 1_000,
      hardTimeoutMs: null,
    },
  )

  assert.equal(result.exitCode, 0)
  assert.equal(result.timedOut, false)
  assert.equal(result.timeoutReason, null)
  assert.equal(result.stdout, 'finished')
})

test('process reports inactivity separately from its hard ceiling', async () => {
  const inactive = await runProcess(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1_000);setTimeout(() => process.exit(0), 30_000)'],
    {
      inactivityTimeoutMs: 50,
      hardTimeoutMs: 1_000,
      terminationGraceMs: 25,
    },
  )
  assert.equal(inactive.timedOut, true)
  assert.equal(inactive.timeoutReason, 'inactivity')
  assert.equal(inactive.aborted, false)

  const active = await runProcess(
    process.execPath,
    ['-e', 'setInterval(() => process.stdout.write("."), 20)'],
    {
      inactivityTimeoutMs: 1_000,
      hardTimeoutMs: 300,
      terminationGraceMs: 25,
    },
  )
  assert.equal(active.timedOut, true)
  assert.equal(active.timeoutReason, 'hard_limit')
  assert.equal(active.aborted, false)
})

test('an unanswered question stops holding the watchdog once its own bound expires', async () => {
  const result = await runProcess(
    process.execPath,
    ['-e', 'process.stdin.resume();setInterval(() => {}, 1_000);setTimeout(() => process.exit(0), 30_000)'],
    {
      input: '',
      keepStdinOpen: true,
      onSession: (session) => session.holdInactivity(),
      inactivityTimeoutMs: 60_000,
      questionHoldTimeoutMs: 60,
      hardTimeoutMs: 5_000,
      terminationGraceMs: 25,
    },
  )

  assert.equal(result.timedOut, true)
  assert.equal(result.timeoutReason, 'question_unanswered')
  assert.equal(result.aborted, false)
})

test('answering a question inside its bound hands the run back to the inactivity watchdog', async () => {
  const result = await runProcess(
    process.execPath,
    ['-e', 'process.stdin.resume();setTimeout(() => process.stdout.write("done"), 150)'],
    {
      input: '',
      keepStdinOpen: true,
      onSession: (session) => {
        session.holdInactivity()
        setTimeout(() => {
          session.releaseInactivity()
          session.endInput()
        }, 40)
      },
      inactivityTimeoutMs: 2_000,
      questionHoldTimeoutMs: 80,
      hardTimeoutMs: 5_000,
      terminationGraceMs: 25,
    },
  )

  assert.equal(result.timedOut, false)
  assert.equal(result.timeoutReason, null)
  assert.equal(result.stdout, 'done')
})

test('process capture reports when provider output was truncated', async () => {
  const result = await runProcess(
    process.execPath,
    ['-e', 'process.stdout.write("123456789")'],
    { maxCaptureBytes: 5 },
  )

  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, '12345')
  assert.equal(result.outputTruncated, true)
})

test('a process that exits mid-probe takes its runProcess children with it', { skip: process.platform === 'win32' }, async () => {
  const { spawnSync } = await import('node:child_process')
  const commandModule = new URL('./command.mjs', import.meta.url).href
  const script = `
    const { runProcess } = await import(${JSON.stringify(commandModule)})
    void runProcess('/bin/sh', ['-c', 'echo $$; exec /bin/sleep 60'], {
      timeoutMs: 60_000,
      onStdout: (text) => { process.stdout.write(text); process.exit(0) },
    })
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 })
  const pid = Number.parseInt(result.stdout.trim(), 10)
  assert.ok(Number.isInteger(pid) && pid > 0, `expected the probe pid, got ${JSON.stringify(result.stdout)} ${result.stderr}`)
  let alive = true
  for (let attempt = 0; attempt < 40 && alive; attempt += 1) {
    try { process.kill(pid, 0) } catch { alive = false }
    if (alive) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (alive) { try { process.kill(pid, 'SIGKILL') } catch {} }
  assert.equal(alive, false, 'the probe outlived the process that started it')
})

test('a CLI that outlives its exit bound after input ends is stopped, and that is not a timeout', async () => {
  const startedAt = Date.now()
  const result = await runProcess(
    process.execPath,
    // Like Claude waiting on a hung background shell: output is done, the process lingers.
    ['-e', 'process.stdout.write("answer");process.stdin.resume();process.stdin.on("end",()=>{});setInterval(()=>{},1000);setTimeout(()=>process.exit(0),30000)'],
    {
      input: '',
      keepStdinOpen: true,
      onSession: (session) => setTimeout(() => session.endInput({ exitGraceMs: 60 }), 40),
      inactivityTimeoutMs: 5_000,
      hardTimeoutMs: 5_000,
      terminationGraceMs: 25,
    },
  )

  assert.equal(result.terminatedAfterInputEnd, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
  assert.equal(result.stdout, 'answer')
  assert.ok(Date.now() - startedAt < 2_000)
})

test('a CLI that exits inside its exit bound is left alone', async () => {
  const result = await runProcess(
    process.execPath,
    ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.stdout.write("done"))'],
    {
      input: '',
      keepStdinOpen: true,
      onSession: (session) => setTimeout(() => session.endInput({ exitGraceMs: 2_000 }), 20),
      inactivityTimeoutMs: 5_000,
      hardTimeoutMs: 5_000,
    },
  )

  assert.equal(result.terminatedAfterInputEnd, false)
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'done')
})
