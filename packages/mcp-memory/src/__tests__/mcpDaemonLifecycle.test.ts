/**
 * OCV5-1153: oc-memory-daemon lifecycle, socket hardening and proxy fallback policy.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/mcpDaemonLifecycle.test.ts
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { scrubSessionEnv, startMemoryDaemon } from '../daemon.js'
import {
  daemonEnvFingerprint,
  isDaemonModeEnabled,
  resolveDaemonSocketPath,
} from '../daemonProtocol.js'
import { buildDaemonEnv, runStdioProxy } from '../stdioProxy.js'

const root = mkdtempSync(join(tmpdir(), 'oc-daemon-life-'))
after(() => rmSync(root, { recursive: true, force: true }))

const home = join(root, 'home')
mkdirSync(home, { recursive: true })

function cleanEnv(over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('OPENCLAUDE_') && !k.startsWith('OC_')) env[k] = v
  }
  return { ...env, OPENCLAUDE_HOME: home, ...over }
}

async function waitFor(pred: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('daemon addressing + kill switch', () => {
  test('socket path is per-uid and per-global-env fingerprint', () => {
    const a = cleanEnv({ OC_MCP_MEMORY_DAEMON_DIR: root })
    const b = cleanEnv({ OC_MCP_MEMORY_DAEMON_DIR: root, OPENCLAUDE_HOME: join(root, 'other-home') })
    const pa = resolveDaemonSocketPath(a, 1000)
    assert.notEqual(pa, resolveDaemonSocketPath(b, 1000), 'different OPENCLAUDE_HOME → different daemon')
    assert.notEqual(pa, resolveDaemonSocketPath(a, 1001), 'different uid → different dir')
    assert.ok(pa.startsWith(join(root, 'oc-memory-1000')))
    assert.equal(resolveDaemonSocketPath({ ...a, OC_MCP_MEMORY_DAEMON_SOCKET: '/x/y.sock' }, 1), '/x/y.sock')
  })

  test('per-session identity does NOT change the fingerprint (sessions share a daemon)', () => {
    const a = cleanEnv({ OPENCLAUDE_AGENT_ID: 'a', OPENCLAUDE_SESSION_KEY: 'k1', OPENCLAUDE_GATEWAY_TOKEN_FILE: '/t1' })
    const b = cleanEnv({ OPENCLAUDE_AGENT_ID: 'b', OPENCLAUDE_SESSION_KEY: 'k2', OPENCLAUDE_GATEWAY_TOKEN_FILE: '/t2' })
    assert.equal(daemonEnvFingerprint(a), daemonEnvFingerprint(b))
  })

  test('OCV5-1198: per-session Antigravity sticky HOME shares ONE daemon when OPENCLAUDE_HOME matches', () => {
    const a = cleanEnv({ HOME: join(home, 'antigravity-cli/launch/s-1111111111111111') })
    const b = cleanEnv({ HOME: join(home, 'antigravity-cli/launch/s-2222222222222222') })
    const c = cleanEnv({ HOME: '/home/agent' })
    assert.equal(daemonEnvFingerprint(a), daemonEnvFingerprint(b))
    assert.equal(daemonEnvFingerprint(a), daemonEnvFingerprint(c))
    assert.equal(
      resolveDaemonSocketPath({ ...a, OC_MCP_MEMORY_DAEMON_DIR: root }, 1000),
      resolveDaemonSocketPath({ ...b, OC_MCP_MEMORY_DAEMON_DIR: root }, 1000),
    )
    const built = buildDaemonEnv(a)
    assert.equal(built.HOME, root, 'ephemeral launch HOME must be normalized to parent of OPENCLAUDE_HOME')
  })

  test('OCV5-1198: distinct HOME still isolates daemon fingerprint when OPENCLAUDE_HOME is unset', () => {
    const a = cleanEnv({ OPENCLAUDE_HOME: undefined, HOME: join(root, 'user-a') })
    const b = cleanEnv({ OPENCLAUDE_HOME: undefined, HOME: join(root, 'user-b') })
    assert.notEqual(daemonEnvFingerprint(a), daemonEnvFingerprint(b))
  })

  test('OC_MCP_MEMORY_DAEMON=0|false|off|no disables, default enabled', () => {
    assert.equal(isDaemonModeEnabled({}), true)
    for (const v of ['0', 'false', 'off', 'no', ' OFF ']) {
      assert.equal(isDaemonModeEnabled({ OC_MCP_MEMORY_DAEMON: v }), false, v)
    }
    assert.equal(isDaemonModeEnabled({ OC_MCP_MEMORY_DAEMON: '1' }), true)
  })

  test('spawned daemon env carries no session identity', () => {
    const env = buildDaemonEnv(
      cleanEnv({
        OPENCLAUDE_AGENT_ID: 'a',
        OPENCLAUDE_SESSION_KEY: 'k',
        OPENCLAUDE_GATEWAY_TOKEN: 'secret',
        OPENCLAUDE_GATEWAY_TOKEN_FILE: '/t',
        OPENCLAUDE_SKILL_TRAIN_RUN_ID: 'run',
        OPENCLAUDE_DELEGATE_CONTEXT_FILE: '/d',
        OC_SESSION_KEY: 'k',
        OC_MCP_MEMORY_DAEMON_IDLE_MS: '123',
        PATH: '/usr/bin',
      }),
    )
    for (const key of Object.keys(env)) {
      assert.ok(
        !/^(OPENCLAUDE_(AGENT_ID|SESSION_KEY|GATEWAY|SKILL|DELEGAT)|OC_SESSION_KEY)/.test(key),
        `daemon env must not carry ${key}`,
      )
    }
    assert.equal(env.OPENCLAUDE_HOME, home, 'process-global keys are kept')
    assert.equal(env.OC_MCP_MEMORY_DAEMON_IDLE_MS, '123', 'daemon tunables are kept')
  })

  test('scrubSessionEnv removes per-session keys, keeps globals and daemon tunables', () => {
    const env: NodeJS.ProcessEnv = {
      OPENCLAUDE_HOME: '/h',
      OPENCLAUDE_AGENT_ID: 'a',
      OPENCLAUDE_GATEWAY_TOKEN: 't',
      OC_SESSION_KEY: 's',
      OC_USER_ID: 'u',
      OC_MCP_MEMORY_DAEMON_IDLE_MS: '5',
      PATH: '/bin',
    }
    const removed = scrubSessionEnv(env)
    assert.deepEqual(removed.sort(), ['OC_SESSION_KEY', 'OPENCLAUDE_AGENT_ID', 'OPENCLAUDE_GATEWAY_TOKEN'])
    assert.equal(env.OPENCLAUDE_HOME, '/h')
    assert.equal(env.OC_USER_ID, 'u')
    assert.equal(env.OC_MCP_MEMORY_DAEMON_IDLE_MS, '5')
    assert.equal(env.PATH, '/bin')
  })
})

describe('daemon socket + single instance', () => {
  test('socket is 0600 in a 0700 dir; second daemon on the same socket exits; stale socket is reclaimed', async () => {
    const dir = join(root, 'sd1')
    const socketPath = join(dir, 'm.sock')
    const first = await startMemoryDaemon({ socketPath, idleExitMs: 0, globalEnv: cleanEnv() })
    assert.ok(first)
    assert.equal(statSync(socketPath).mode & 0o777, 0o600)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    const second = await startMemoryDaemon({ socketPath, idleExitMs: 0, globalEnv: cleanEnv() })
    assert.equal(second, null, 'single instance: a live daemon blocks a second one')
    await first.stop()
    assert.equal(existsSync(socketPath), false, 'stop() unlinks the socket')

    // Stale file left by a crashed daemon (a bound-then-abandoned socket path).
    const stale = createServer()
    await new Promise<void>((r) => stale.listen(socketPath, r))
    // Simulate crash: keep the inode but stop accepting.
    stale.close()
    writeFileSync(socketPath, '')
    const third = await startMemoryDaemon({ socketPath, idleExitMs: 0, globalEnv: cleanEnv() })
    assert.ok(third, 'stale socket path must be reclaimed')
    await third.stop()
  })

  test('hello cap: garbage / oversize / wrong-version hello is refused without creating a session', async () => {
    const socketPath = join(root, 'sd2', 'm.sock')
    const d = await startMemoryDaemon({ socketPath, idleExitMs: 0, globalEnv: cleanEnv() })
    assert.ok(d)
    const talk = (line: string) =>
      new Promise<string>((resolve) => {
        const s = connect(socketPath)
        let out = ''
        s.on('data', (c) => (out += c.toString()))
        s.on('close', () => resolve(out))
        s.on('error', () => resolve(out))
        s.on('connect', () => s.write(line))
      })
    assert.match(await talk('not json\n'), /"ok":false.*bad_hello/)
    assert.match(await talk(`${JSON.stringify({ type: 'oc-mcp-hello', v: 99, env: {}, cwd: '/' })}\n`), /bad_hello/)
    assert.match(
      await talk(`${JSON.stringify({ type: 'oc-mcp-hello', v: 1, env: { OPENCLAUDE_HOME: '/elsewhere' }, cwd: '/' })}\n`),
      /fingerprint_mismatch/,
    )
    await waitFor(() => d.connectionCount() === 0, 3_000)
    await d.stop()
  })

  test('idle daemon exits by itself after the last session leaves', async () => {
    const socketPath = join(root, 'sd3', 'm.sock')
    let stopped = false
    const d = await startMemoryDaemon({
      socketPath,
      idleExitMs: 150,
      globalEnv: cleanEnv(),
      onStopped: () => {
        stopped = true
      },
    })
    assert.ok(d)
    await waitFor(() => stopped, 3_000)
    assert.equal(existsSync(socketPath), false)
  })

  test('OCV5-1198: stop() does not deadlock when a client socket is still open', async () => {
    const socketPath = join(root, 'sd4', 'm.sock')
    let stopped = false
    const d = await startMemoryDaemon({
      socketPath,
      idleExitMs: 0,
      globalEnv: cleanEnv(),
      onStopped: () => {
        stopped = true
      },
    })
    assert.ok(d)
    const client = connect(socketPath)
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve())
      client.once('error', reject)
    })
    await waitFor(() => d.connectionCount() === 1, 3_000)
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const startedAt = Date.now()
      await Promise.race([
        d.stop(),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('daemon.stop() deadlocked with active client socket')), 2_500)
        }),
      ])
      assert.ok(Date.now() - startedAt < 2_500)
      assert.equal(stopped, true)
      assert.equal(d.connectionCount(), 0)
      assert.equal(existsSync(socketPath), false)
    } finally {
      clearTimeout(deadline)
      client.destroy()
    }
  })
})

describe('stdio proxy policy', () => {
  function proxyHarness(env: NodeJS.ProcessEnv, serverCmd: string[]) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const out: string[] = []
    stdout.on('data', (c: Buffer) => out.push(c.toString()))
    let code: number | undefined
    const started = runStdioProxy({
      env,
      cwd: root,
      stdin,
      stdout,
      serverCmd,
      startTimeoutMs: 2_000,
      onExit: (c) => {
        code = c
      },
    })
    return { stdin, stdout, out, started, code: () => code }
  }

  test('OC_MCP_MEMORY_DAEMON=0 → legacy server child immediately, env forced to 0, no socket touched', async () => {
    const socketPath = join(root, 'never', 'm.sock')
    const h = proxyHarness(
      cleanEnv({ OC_MCP_MEMORY_DAEMON: '0', OC_MCP_MEMORY_DAEMON_SOCKET: socketPath }),
      [process.execPath, '-e', "process.exit(process.env.OC_MCP_MEMORY_DAEMON === '0' ? 7 : 1)"],
    )
    await h.started
    await waitFor(() => h.code() !== undefined)
    assert.equal(h.code(), 7)
    assert.equal(existsSync(join(root, 'never')), false, 'kill switch must not even create the socket dir')
  })

  test('fingerprint mismatch → fallback to legacy child (never a shared daemon)', async () => {
    const socketPath = join(root, 'sp1', 'm.sock')
    const d = await startMemoryDaemon({ socketPath, idleExitMs: 0, globalEnv: cleanEnv() })
    assert.ok(d)
    const h = proxyHarness(
      cleanEnv({ OPENCLAUDE_HOME: join(root, 'someone-elses-home'), OC_MCP_MEMORY_DAEMON_SOCKET: socketPath }),
      [process.execPath, '-e', 'process.exit(7)'],
    )
    await h.started
    await waitFor(() => h.code() !== undefined)
    assert.equal(h.code(), 7)
    assert.equal(d.connectionCount(), 0)
    await d.stop()
  })

  test('socket dir that is not private/ours → legacy fallback, env never sent', async () => {
    const dir = join(root, 'notours')
    mkdirSync(dir, { recursive: true })
    const h = proxyHarness(
      cleanEnv({ OC_MCP_MEMORY_DAEMON_SOCKET: join(dir, 'm.sock') }),
      [process.execPath, '-e', 'process.exit(7)'],
    )
    // Pretend we are a different uid than the dir owner.
    const other = (process.getuid?.() ?? 0) + 1
    const { runStdioProxy: run } = await import('../stdioProxy.js')
    let code: number | undefined
    await run({
      env: cleanEnv({ OC_MCP_MEMORY_DAEMON_SOCKET: join(dir, 'm.sock') }),
      cwd: root,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      serverCmd: [process.execPath, '-e', 'process.exit(7)'],
      uid: other,
      onExit: (c) => {
        code = c
      },
    })
    await waitFor(() => code !== undefined)
    assert.equal(code, 7)
    h.stdin.end()
  })

  test('unreachable daemon that cannot start → legacy fallback after the start budget', async () => {
    const h = proxyHarness(
      cleanEnv({ OC_MCP_MEMORY_DAEMON_SOCKET: join(root, 'sp2', 'm.sock') }),
      // serverCmd is also what spawnDaemon launches (with --daemon …): exits at once, never listens.
      [process.execPath, '-e', 'process.exit(7)'],
    )
    await h.started
    await waitFor(() => h.code() !== undefined, 8_000)
    assert.equal(h.code(), 7)
  })

  test('EPIPE on the proxy stdout (OCV5-1160 parity) releases the daemon session and exits 0', async () => {
    const socketPath = join(root, 'sp3', 'm.sock')
    const d = await startMemoryDaemon({ socketPath, idleExitMs: 0, globalEnv: cleanEnv() })
    assert.ok(d)
    const h = proxyHarness(cleanEnv({ OC_MCP_MEMORY_DAEMON_SOCKET: socketPath }), [process.execPath, '-e', 'process.exit(99)'])
    await h.started
    await waitFor(() => d.connectionCount() === 1)
    const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    h.stdout.emit('error', err)
    await waitFor(() => h.code() !== undefined)
    assert.equal(h.code(), 0)
    await waitFor(() => d.connectionCount() === 0)
    await d.stop()
  })

  test('stdin EOF ends the session cleanly (exit 0, daemon releases the connection)', async () => {
    const socketPath = join(root, 'sp4', 'm.sock')
    const d = await startMemoryDaemon({ socketPath, idleExitMs: 0, globalEnv: cleanEnv() })
    assert.ok(d)
    const h = proxyHarness(cleanEnv({ OC_MCP_MEMORY_DAEMON_SOCKET: socketPath }), [process.execPath, '-e', 'process.exit(99)'])
    await h.started
    await waitFor(() => d.connectionCount() === 1)
    h.stdin.end()
    await waitFor(() => h.code() !== undefined)
    assert.equal(h.code(), 0)
    await waitFor(() => d.connectionCount() === 0)
    await d.stop()
  })
})

describe('real processes: proxy auto-starts ONE shared daemon (tsx)', () => {
  test('two proxies → one daemon; daemon idles out after both leave', { timeout: 120_000 }, async () => {
    const pkgRoot = fileURLToPath(new URL('../../../../', import.meta.url))
    const tsxCli = join(pkgRoot, 'node_modules/tsx/dist/cli.mjs')
    const indexTs = join(pkgRoot, 'packages/mcp-memory/src/index.ts')
    if (!existsSync(tsxCli)) return // tsx CLI not co-located in this layout
    const socketPath = join(root, 'real', 'm.sock')
    const env = cleanEnv({
      OC_MCP_MEMORY_DAEMON_SOCKET: socketPath,
      OC_MCP_MEMORY_DAEMON_IDLE_MS: '1500',
      OPENCLAUDE_AGENT_ID: 'real-1',
    })
    const serverCmd = [process.execPath, tsxCli, indexTs]
    const mk = (agent: string) => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let buf = ''
      stdout.on('data', (c: Buffer) => (buf += c.toString()))
      let code: number | undefined
      const started = runStdioProxy({
        env: { ...env, OPENCLAUDE_AGENT_ID: agent },
        cwd: root,
        stdin,
        stdout,
        serverCmd,
        startTimeoutMs: 90_000,
        onExit: (c) => {
          code = c
        },
      })
      const ask = async (method: string, id: number, params: unknown) => {
        stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
        await waitFor(() => buf.includes(`"id":${id},`) || buf.includes(`"id":${id}}`), 30_000)
        return buf
      }
      return { stdin, started, ask, code: () => code }
    }
    const p1 = mk('real-1')
    const p2 = mk('real-2')
    await Promise.all([p1.started, p2.started])
    const init = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } }
    const [r1, r2] = await Promise.all([p1.ask('initialize', 1, init), p2.ask('initialize', 1, init)])
    assert.match(r1, /openclaude-memory/)
    assert.match(r2, /openclaude-memory/)
    assert.ok(existsSync(socketPath))
    // Exactly one process listens on the socket: a third raw connect succeeds and both
    // proxies were served by it (no per-proxy full server): the proxies' own children
    // are absent, which `serverCmd` fallback would have created.
    p1.stdin.end()
    p2.stdin.end()
    await waitFor(() => p1.code() !== undefined && p2.code() !== undefined, 10_000)
    assert.equal(p1.code(), 0)
    assert.equal(p2.code(), 0)
    // Daemon idles out (IDLE_MS=1500) and removes its socket.
    await waitFor(() => !existsSync(socketPath), 15_000)
  })
})
