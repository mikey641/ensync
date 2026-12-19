import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { commandInvocation, runProcess, spawnCommand } from './command.mjs'
import { probeCodexAppServer } from './codex-app-server.mjs'
import { displayCommand, windowsTerminalScript } from './terminal.mjs'

const cli = String.raw`C:\Users\O'Brien & Co\AppData\Roaming\npm\codex.CMD`

test('Windows npm shims use one verbatim cmd command for probes and streaming execution', () => {
  const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
  for (const path of [cli, 'tool.bat']) {
    const result = commandInvocation(path, ['login', 'status'], env, 'win32')
    assert.equal(result.executable, env.ComSpec)
    assert.equal(result.windowsVerbatimArguments, true)
    assert.deepEqual(result.args, ['/d', '/v:off', '/s', '/c', `""${path}" "login" "status""`])
  }
  assert.throws(() => commandInvocation(cli, ['login\nstatus'], env, 'win32'), TypeError)
  const native = { executable: 'codex.exe', args: ['--version'] }
  assert.deepEqual(commandInvocation(native.executable, native.args, env, 'win32'), native)
  assert.deepEqual(commandInvocation(cli, [], {}, 'darwin'), { executable: cli, args: [] })
  const call = spawnCommand(cli, ['app-server'], { env, stdio: 'pipe' }, (...values) => values)
  assert.equal(call[2].shell, false)
  assert.equal(call[2].windowsVerbatimArguments, process.platform === 'win32')
  assert.equal(call[2].env, env)
})

test('PowerShell launches the same literal command it displays, including nested host arguments', () => {
  for (const args of [['login'], ['update'], ['-Command', 'echo "שלום"'], ["a'b", '$HOME']]) {
    const script = windowsTerminalScript(cli, args)
    const encoded = script.match(/^Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile -NoExit -EncodedCommand (\S+)' -ErrorAction Stop$/)
    assert.ok(encoded)
    assert.equal(Buffer.from(encoded[1], 'base64').toString('utf16le'), displayCommand(cli, args, 'win32'))
  }
  assert.equal(displayCommand(cli, ['login'], 'win32'), `& '${cli.replaceAll("'", "''")}' 'login'`)
})

test('real Windows .CMD handles status, quoted arguments and Codex JSON-RPC', { skip: process.platform !== 'win32' }, async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "Ensync & O'Brien "))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const shim = join(dir, 'codex.CMD')
  await writeFile(shim, '@echo off\r\n@"%ENSYNC_TEST_NODE%" "%~dp0stub.cjs" %*\r\n')
  await writeFile(join(dir, 'stub.cjs'), `
    const args = process.argv.slice(2)
    if (args.join(' ') === 'login status') console.error('Logged in using ChatGPT')
    else if (args[0] === 'app-server') {
      require('node:readline').createInterface({input: process.stdin}).on('line', line => {
        const { id, method } = JSON.parse(line)
        if (id != null) console.log(JSON.stringify({ id, result: { method } }))
      })
    } else console.log(JSON.stringify(args))
  `)
  const options = { env: { ...process.env, ENSYNC_TEST_NODE: process.execPath }, timeoutMs: 20_000 }
  const status = await runProcess(shim, ['login', 'status'], options)
  assert.equal(status.exitCode, 0, status.stderr)
  assert.equal(status.stderr, 'Logged in using ChatGPT')
  const args = ['-c', 'model_reasoning_effort="high"', 'x y', 'a & b', 'hello!', '', 'dir\\']
  const result = await runProcess(shim, args, options)
  assert.deepEqual(JSON.parse(result.stdout), args)
  const server = await probeCodexAppServer(shim, options)
  assert.equal(server.timedOut, false)
  assert.equal(server.responses[1]?.result?.method, 'account/read')
  assert.equal(server.responses[2]?.result?.method, 'account/rateLimits/read')
  assert.equal(server.responses[3]?.result?.method, 'model/list')
})
