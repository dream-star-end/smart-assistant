import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { PiRpcProcess, type PiRpcProcessCallbacks } from '../engine/piRpcProcess.js'

// Only the CLI is a fixture. Use real pipes, including a command barrier between
// halves of a multibyte character, and EOF without a trailing newline.
const cli = String.raw`#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin })
const send = record => process.stdout.write(JSON.stringify(record) + '\n')
const reply = (id, data) => send({ type: 'response', id, success: true, data })
let held, tail
lines.on('line', line => {
  const { id, type } = JSON.parse(line)
  switch (type) {
    case 'get_state':
      send({ type: 'started', id, args: process.argv.slice(2),
        agent: process.env.PI_CODING_AGENT_DIR, sessions: process.env.PI_CODING_AGENT_SESSION_DIR })
      reply(id, { sessionId: '  session-42  ' })
      break
    case 'hold': held = id; break
    case 'reverse':
      reply(id, 'second')
      reply(held, 'first')
      break
    case 'stream': {
      const bytes = Buffer.from(JSON.stringify({ type: 'delta', text: '你\u2028好\u2029!' }))
      const cut = bytes.indexOf(Buffer.from('你')) + 1
      tail = bytes.subarray(cut)
      const ack = JSON.stringify({ type: 'response', id, success: true, data: 'partial' })
      process.stdout.write(Buffer.concat([Buffer.from('bad-json\r\n' + ack + '\n'), bytes.subarray(0, cut)]))
      break
    }
    case 'finish':
      process.stdout.write(tail)
      process.stdout.write('\r\n\n')
      send({ type: 'response', command: 'parse', success: false, error: 'bad command' })
      reply(id, 'done')
      break
    case 'noisy':
      process.stderr.write(Buffer.alloc(3 * 1024 * 1024, 65), () => reply(id, 'logged'))
      break
    case 'crash':
      process.stderr.write('lane disconnected\n')
      process.exitCode = 17
      lines.close()
      process.stdin.destroy()
      break
    case 'abort':
      reply(held, 'late')
      send({ type: 'aborted', id })
      break
    default: reply(id, type)
  }
})
lines.on('close', () => process.stdout.write('{"type":"tail"}'))
`

function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-rpc-'))
  const bin = join(dir, 'pi.cjs')
  const old = process.env.OC_PI_CLI_BIN
  const events: Record<string, unknown>[] = []
  const errors: string[] = []
  const closes: Parameters<PiRpcProcessCallbacks['onProcessClose']>[0][] = []
  const rpc = new PiRpcProcess({
    sessionKey: 'test-rpc',
    onActivity() {},
    onEvent: (_, record) => events.push(record),
    onParseError: ({ line }) => errors.push(line),
    onOverflow: (info) => assert.fail(JSON.stringify(info)),
    onProcessError: (err) => errors.push(err.message),
    onProcessClose: (info) => closes.push(info),
  })
  t.after(async () => {
    try {
      await rpc.teardown()
    } finally {
      if (old === undefined) Reflect.deleteProperty(process.env, 'OC_PI_CLI_BIN')
      else process.env.OC_PI_CLI_BIN = old
      rmSync(dir, { recursive: true, force: true })
    }
  })
  writeFileSync(bin, cli, { mode: 0o700 })
  process.env.OC_PI_CLI_BIN = bin
  const args: Parameters<PiRpcProcess['start']>[0] = {
    cwd: dir,
    fingerprint: 'fp',
    provider: 'test',
    upstreamModel: 'model-a',
    effort: 'high',
    resumeId: 'prior',
    resumeMode: 'fork',
    projection: {
      openClaudeHome: dir,
      root: dir,
      launchAgentDir: join(dir, 'agent'),
      sessionDir: join(dir, 'sessions'),
      systemPromptPath: join(dir, 'prompt.md'),
      authJsonPath: join(dir, 'auth.json'),
      hasAuth: false,
      advertisedMcpTools: [],
      toolWaitBudgetMs: () => undefined,
      cleanup() {},
    },
  }
  return { rpc, args, events, errors, closes, bin }
}

describe('PiRpcProcess — child JSONL lifecycle', () => {
  it('retains a responsive process after more than 4 MiB of cumulative stderr', async (t) => {
    const { rpc, args } = harness(t)
    await rpc.start(args)
    for (let i = 0; i < 2; i++) {
      assert.equal((await rpc.sendCommand({ type: 'noisy' }, 5000)).data, 'logged')
    }
    assert.equal((await rpc.sendCommand({ type: 'ping' }, 5000)).data, 'ping')
    assert.equal(rpc.isAlive, true)
  })

  it('launches in fork mode, initializes the session and matches reversed replies by id', async (t) => {
    const { rpc, args, events } = harness(t)
    assert.deepEqual(await rpc.start(args), { sessionId: 'session-42' })
    assert.equal(rpc.isAlive, true)
    assert.equal(rpc.fingerprint, 'fp')
    const { launchAgentDir, sessionDir, systemPromptPath } = args.projection
    assert.deepEqual(events, [
      {
        type: 'started',
        id: 'init-state',
        agent: launchAgentDir,
        sessions: sessionDir,
        args: [
          '--mode',
          'rpc',
          '--provider',
          'test',
          '--model',
          'model-a',
          '--agent-dir',
          launchAgentDir,
          '--session-dir',
          sessionDir,
          '--no-context-files',
          '--append-system-prompt',
          systemPromptPath,
          '--thinking',
          'high',
          '--fork',
          'prior',
        ],
      },
    ])
    const [first, second] = await Promise.all([
      rpc.sendCommand({ type: 'hold', id: 'custom' }, 5000),
      rpc.sendCommand({ type: 'reverse' }, 5000),
    ])
    assert.equal(first.id, 'custom')
    assert.deepEqual([first.data, second.data], ['first', 'second'])
    assert.equal(events.length, 1)
  })

  it('recovers from bad records, preserves split UTF-8 and Unicode separators and drains EOF', async (t) => {
    const { rpc, args, events, errors, closes } = harness(t)
    await rpc.start(args)
    const drain = rpc.waitForOutputDrain()
    assert.equal((await rpc.sendCommand({ type: 'stream' }, 5000)).data, 'partial')
    assert.equal((await rpc.sendCommand({ type: 'finish' }, 5000)).data, 'done')
    await rpc.teardown()
    await drain
    assert.deepEqual(errors, ['bad-json', 'bad command'])
    assert.deepEqual(events.slice(1), [
      { type: 'delta', text: '你\u2028好\u2029!' },
      { type: 'tail' },
    ])
    assert.deepEqual(
      closes.map(({ code, crashed }) => [code, crashed]),
      [[0, false]],
    )
    assert.equal(rpc.isAlive, false)
    assert.equal(rpc.fingerprint, null)
    await assert.rejects(rpc.sendCommand({ type: 'ping' }, 5000), /not writable/)
  })

  it('clears a failed spawn and permits a fresh handshake after the CLI is restored', async (t) => {
    const { rpc, args, errors, bin } = harness(t)
    process.env.OC_PI_CLI_BIN = `${bin}.missing`
    await assert.rejects(rpc.start(args), { code: 'ENOENT' })
    assert.match(errors[0], /ENOENT/)
    assert.equal(rpc.isAlive, false)
    assert.equal(rpc.fingerprint, null)
    process.env.OC_PI_CLI_BIN = bin
    assert.deepEqual(await rpc.start(args), { sessionId: 'session-42' })
  })

  it('rejects all outstanding commands on crash and can restart on the same handle', async (t) => {
    const { rpc, args, closes } = harness(t)
    await rpc.start(args)
    const drain = rpc.waitForOutputDrain()
    await Promise.all(
      ['hold', 'crash'].map((type) =>
        assert.rejects(rpc.sendCommand({ type }, 5000), /code=17.*lane disconnected/),
      ),
    )
    await drain
    assert.equal(closes[0].crashed, true)
    assert.equal(rpc.fingerprint, null)
    assert.equal(rpc.isAlive, false)
    await rpc.start({ ...args, fingerprint: 'replacement' })
    assert.equal(rpc.fingerprint, 'replacement')
    assert.equal((await rpc.sendCommand({ type: 'ping' }, 5000)).data, 'ping')
  })

  it('times out only the unanswered request, sends abort and ignores its late reply', async (t) => {
    const { rpc, args, events, errors } = harness(t)
    await rpc.start(args)
    await assert.rejects(rpc.sendCommand({ type: 'hold' }, 5), /'hold' timed out/)
    rpc.sendAbort()
    assert.equal((await rpc.sendCommand({ type: 'ping' }, 5000)).data, 'ping')
    assert.deepEqual(
      events.slice(1).map((e) => e.type),
      ['aborted'],
    )
    assert.deepEqual(errors, [])
    await rpc.teardown()
    await rpc.teardown()
    assert.equal(rpc.isAlive, false)
  })
})
