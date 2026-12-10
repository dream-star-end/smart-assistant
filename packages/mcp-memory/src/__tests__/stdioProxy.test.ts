/**
 * Deterministic unit tests for `stdioProxy.ts` broken-pipe, slow-reader drain & stalled-drain
 * exit hardening (OCV5-1185 P0-4A & T2 audit B8).
 *
 * Covers:
 *   1. Normal daemon socket close flushes buffered bytes and invokes `onExit(0)` once.
 *   2. True broken pipe (`EPIPE` / `ERR_STREAM_DESTROYED`) and destroyed / ended `stdout` exit
 *      promptly (<250ms): exit `0` when idle with zero buffered bytes, and exit `1` (`!== 0`)
 *      when daemon response bytes were queued / truncated mid-delivery.
 *   3. Healthy slow reader: local Unix socket ACKs, writes `>= 32,768` bytes, and immediately
 *      FINs while downstream `Writable` requires `~480ms` to drain (both monolithic 32 KiB write
 *      under default options and multi-chunk incremental drain whose total duration exceeds the
 *      single-stall budget because `writableLength` steadily decreases) -> receives all bytes
 *      byte-for-byte intact and exits with `exitCode === 0`.
 *   4. Permanently deadlocked stream (`write` never calls callback and `writableLength` makes
 *      zero progress across stalled-drain check windows) -> exits deterministically after the
 *      stalled-drain budget with `exitCode !== 0` (`1`) and never double-fires `onExit`.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { type Server, type Socket, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, it } from 'node:test'

import { DAEMON_PROTOCOL_VERSION, encodeLine } from '../daemonProtocol.js'
import { STDOUT_FLUSH_TIMEOUT_MS, STDOUT_MAX_STALLED_CHECKS, runStdioProxy } from '../stdioProxy.js'

const tempDirs: string[] = []
const openServers: Server[] = []

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

async function startMockDaemon(opts: {
  onAccepted?: (conn: Socket) => void
  trailingPayload?: string | Buffer
}): Promise<{ socketPath: string; connections: Socket[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'oc-proxy-test-'))
  chmodSync(dir, 0o700)
  tempDirs.push(dir)
  const socketPath = join(dir, 'daemon.sock')
  const connections: Socket[] = []

  const server = createServer((conn) => {
    connections.push(conn)
    let buf = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const nl = buf.indexOf(0x0a)
      if (nl < 0) return
      conn.off('data', onData)
      const ack = encodeLine({
        type: 'oc-mcp-ack',
        v: DAEMON_PROTOCOL_VERSION,
        ok: true,
      })
      if (opts.trailingPayload !== undefined) {
        const payloadBuf = Buffer.isBuffer(opts.trailingPayload)
          ? opts.trailingPayload
          : Buffer.from(opts.trailingPayload, 'utf8')
        conn.write(Buffer.concat([ack, payloadBuf]))
      } else {
        conn.write(ack)
      }
      opts.onAccepted?.(conn)
    }
    conn.on('data', onData)
  })
  openServers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })
  return { socketPath, connections }
}

function buildLargeRpcPayload(minBytes = 32_768): Buffer {
  const prefix = '{"jsonrpc":"2.0","id":42,"result":{"blob":"'
  const suffix = '"}}\n'
  const bodyLen = Math.max(minBytes, minBytes - prefix.length - suffix.length + 64)
  const pattern = '0123456789abcdefABCDEFGHIJKLMNOPQRSTUVWXYZ_-'
  const body = pattern.repeat(Math.ceil(bodyLen / pattern.length)).slice(0, bodyLen)
  const buf = Buffer.from(`${prefix}${body}${suffix}`, 'utf8')
  assert.ok(buf.length >= minBytes)
  return buf
}

describe('stdioProxy: B8 slow-reader drain, broken-pipe fast exit & stalled-drain failure reporting', () => {
  it('normal socket close flushes buffered output and calls onExit(0) exactly once', async () => {
    const { socketPath } = await startMockDaemon({
      trailingPayload: '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n',
      onAccepted: (conn) => {
        setTimeout(() => conn.end(), 15)
      },
    })

    const stdin = new PassThrough()
    const chunks: Buffer[] = []
    const stdout = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        cb()
      },
    })

    const exitCodes: number[] = []
    let resolveExit!: (code: number) => void
    const exited = new Promise<number>((r) => {
      resolveExit = r
    })

    await runStdioProxy({
      env: { OC_MCP_MEMORY_DAEMON_SOCKET: socketPath },
      cwd: '/',
      stdin,
      stdout,
      serverCmd: [process.execPath, '-e', 'process.exit(0)'],
      onExit: (code) => {
        exitCodes.push(code)
        resolveExit(code)
      },
    })

    const code = await exited
    assert.equal(code, 0)
    assert.deepEqual(exitCodes, [0])
    const output = Buffer.concat(chunks).toString('utf8')
    assert.match(output, /"result":\{"ok":true\}/)
    stdin.destroy()
  })

  it('broken pipe / EPIPE / destroyed or ended stdout exits promptly in <250ms (0 when idle, 1 when dropping buffered bytes)', async () => {
    // (a) Idle EPIPE with zero buffered bytes exits <250ms with code 0 (OCV5-1160 parity)
    {
      const { socketPath } = await startMockDaemon({})
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const exitCodes: number[] = []
      let resolveExit!: (code: number) => void
      const exited = new Promise<number>((r) => {
        resolveExit = r
      })

      await runStdioProxy({
        env: { OC_MCP_MEMORY_DAEMON_SOCKET: socketPath },
        cwd: '/',
        stdin,
        stdout,
        serverCmd: [process.execPath, '-e', 'process.exit(0)'],
        onExit: (code) => {
          exitCodes.push(code)
          resolveExit(code)
        },
      })

      const t0 = Date.now()
      stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      const code = await exited
      const elapsedMs = Date.now() - t0
      assert.equal(code, 0)
      assert.ok(elapsedMs < 250, `expected <250ms fast EPIPE exit, got ${elapsedMs}ms`)
      assert.deepEqual(exitCodes, [0])
      stdin.destroy()
      stdout.destroy()
    }

    // (b) Destroyed / ended idle stdout exits <250ms with code 0 without writing to dead stream
    {
      let serverConn: Socket | null = null
      const { socketPath } = await startMockDaemon({
        onAccepted: (conn) => {
          serverConn = conn
        },
      })

      const stdin = new PassThrough()
      let writesAfterDestroy = 0
      const stdout = new Writable({
        write(_chunk, _enc, cb) {
          if (stdout.destroyed) writesAfterDestroy++
          cb()
        },
      })

      const exitCodes: number[] = []
      let resolveExit!: (code: number) => void
      const exited = new Promise<number>((r) => {
        resolveExit = r
      })

      await runStdioProxy({
        env: { OC_MCP_MEMORY_DAEMON_SOCKET: socketPath },
        cwd: '/',
        stdin,
        stdout,
        serverCmd: [process.execPath, '-e', 'process.exit(0)'],
        onExit: (code) => {
          exitCodes.push(code)
          resolveExit(code)
        },
      })

      const t0 = Date.now()
      stdout.destroy()
      ;(serverConn as Socket | null)?.destroy()
      const code = await exited
      const elapsedMs = Date.now() - t0
      assert.equal(code, 0)
      assert.ok(elapsedMs < 250, `expected <250ms destroyed exit, got ${elapsedMs}ms`)
      assert.deepEqual(exitCodes, [0])
      assert.equal(writesAfterDestroy, 0)
      stdin.destroy()
    }

    // (c) Mid-delivery EPIPE / destroyed stdout while >=32,768 bytes are queued exits <250ms with code 1 (never false 0)
    {
      const payload = buildLargeRpcPayload(32_768)
      const { socketPath } = await startMockDaemon({
        trailingPayload: payload,
        onAccepted: (conn) => {
          conn.end()
        },
      })

      const stdin = new PassThrough()
      let triggerBrokenPipe!: () => void
      const writeQueued = new Promise<void>((r) => {
        triggerBrokenPipe = r
      })
      const midBreakStdout = new Writable({
        write(_chunk, _enc, _cb) {
          triggerBrokenPipe()
          // Reader vanishes mid-write before callback completes
        },
      })

      const exitCodes: number[] = []
      let resolveExit!: (code: number) => void
      const exited = new Promise<number>((r) => {
        resolveExit = r
      })

      await runStdioProxy({
        env: { OC_MCP_MEMORY_DAEMON_SOCKET: socketPath },
        cwd: '/',
        stdin,
        stdout: midBreakStdout,
        serverCmd: [process.execPath, '-e', 'process.exit(0)'],
        onExit: (code) => {
          exitCodes.push(code)
          resolveExit(code)
        },
      })

      await writeQueued
      const t0 = Date.now()
      midBreakStdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      const code = await exited
      const elapsedMs = Date.now() - t0
      assert.equal(code, 1, 'truncated response on mid-write EPIPE must exit non-zero')
      assert.ok(elapsedMs < 250, `expected <250ms mid-write EPIPE exit, got ${elapsedMs}ms`)
      assert.deepEqual(exitCodes, [1])
      stdin.destroy()
      midBreakStdout.destroy()
    }
  })

  it('healthy slow Writable (~480ms drain) receives full >=32,768-byte response after immediate Unix socket FIN and exits 0', async () => {
    const payload = buildLargeRpcPayload(32_768)
    const { socketPath } = await startMockDaemon({
      trailingPayload: payload,
      onAccepted: (conn) => {
        // Immediate FIN right after sending ACK + >=32,768 bytes (exact T2 audit B8 repro)
        conn.end()
      },
    })

    const stdin = new PassThrough()
    const receivedChunks: Buffer[] = []
    const slowHealthyStdout = new Writable({
      write(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        setTimeout(() => {
          receivedChunks.push(buf)
          cb()
        }, 480)
      },
    })

    const exitCodes: number[] = []
    let resolveExit!: (code: number) => void
    const exited = new Promise<number>((r) => {
      resolveExit = r
    })

    const t0 = Date.now()
    await runStdioProxy({
      env: { OC_MCP_MEMORY_DAEMON_SOCKET: socketPath },
      cwd: '/',
      stdin,
      stdout: slowHealthyStdout,
      serverCmd: [process.execPath, '-e', 'process.exit(0)'],
      onExit: (code) => {
        exitCodes.push(code)
        resolveExit(code)
      },
    })

    const code = await exited
    const elapsedMs = Date.now() - t0
    const received = Buffer.concat(receivedChunks)
    assert.equal(code, 0)
    assert.deepEqual(exitCodes, [0])
    assert.ok(
      elapsedMs >= 450,
      `expected proxy to wait for ~480ms slow drain, exited in ${elapsedMs}ms`,
    )
    assert.equal(received.length, payload.length)
    assert.equal(Buffer.compare(received, payload), 0)
    assert.equal((JSON.parse(received.toString('utf8')) as { id: number }).id, 42)
    stdin.destroy()
  })

  it('multi-chunk slow reader exceeding single-stall budget continues until drained because writableLength decreases', async () => {
    const payload = buildLargeRpcPayload(32_768)
    const chunkSize = 4_096
    const { socketPath } = await startMockDaemon({
      onAccepted: (conn) => {
        let offset = 0
        const pushNext = () => {
          if (offset >= payload.length) {
            conn.end()
            return
          }
          const next = Math.min(payload.length, offset + chunkSize)
          conn.write(payload.subarray(offset, next))
          offset = next
          setTimeout(pushNext, 5)
        }
        pushNext()
      },
    })

    const stdin = new PassThrough()
    const receivedChunks: Buffer[] = []
    // ~8 chunks * 65ms ~= 520ms total, while total stalled budget is only 3 * 80ms = 240ms (< 250ms & < 520ms).
    // Because writableLength shrinks on every chunk completion, stalledChecks keeps resetting to 0.
    const incrementalSlowStdout = new Writable({
      highWaterMark: 65_536,
      write(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        setTimeout(() => {
          receivedChunks.push(buf)
          cb()
        }, 65)
      },
    })

    const exitCodes: number[] = []
    let resolveExit!: (code: number) => void
    const exited = new Promise<number>((r) => {
      resolveExit = r
    })

    const t0 = Date.now()
    await runStdioProxy({
      env: { OC_MCP_MEMORY_DAEMON_SOCKET: socketPath },
      cwd: '/',
      stdin,
      stdout: incrementalSlowStdout,
      stdoutFlushTimeoutMs: 80,
      stdoutMaxStalledChecks: 3,
      serverCmd: [process.execPath, '-e', 'process.exit(0)'],
      onExit: (code) => {
        exitCodes.push(code)
        resolveExit(code)
      },
    })

    const code = await exited
    const elapsedMs = Date.now() - t0
    const received = Buffer.concat(receivedChunks)
    assert.equal(code, 0)
    assert.deepEqual(exitCodes, [0])
    assert.ok(
      elapsedMs >= 450,
      `expected >450ms incremental drain (>240ms stall budget), got ${elapsedMs}ms`,
    )
    assert.equal(received.length, payload.length)
    assert.equal(Buffer.compare(received, payload), 0)
    stdin.destroy()
  })

  it('permanently deadlocked stdout (write never invokes cb and writableLength never shrinks) exits non-zero after stalled timeout', async () => {
    assert.equal(STDOUT_FLUSH_TIMEOUT_MS, 5_000)
    assert.equal(STDOUT_MAX_STALLED_CHECKS, 12)

    const payload = buildLargeRpcPayload(32_768)
    const { socketPath } = await startMockDaemon({
      trailingPayload: payload,
      onAccepted: (conn) => {
        conn.end()
      },
    })

    const stdin = new PassThrough()
    let pendingWriteCb: ((error?: Error | null) => void) | null = null
    const deadlockedStdout = new Writable({
      write(_chunk, _enc, cb) {
        // Never invoke cb — writableLength stays permanently > 0 with zero progress.
        pendingWriteCb = cb
      },
    })

    const exitCodes: number[] = []
    let resolveExit!: (code: number) => void
    const exited = new Promise<number>((r) => {
      resolveExit = r
    })

    const t0 = Date.now()
    await runStdioProxy({
      env: { OC_MCP_MEMORY_DAEMON_SOCKET: socketPath },
      cwd: '/',
      stdin,
      stdout: deadlockedStdout,
      stdoutFlushTimeoutMs: 40,
      stdoutMaxStalledChecks: 4,
      serverCmd: [process.execPath, '-e', 'process.exit(0)'],
      onExit: (code) => {
        exitCodes.push(code)
        resolveExit(code)
      },
    })

    const code = await exited
    const elapsedMs = Date.now() - t0
    assert.notEqual(code, 0, 'dropping buffered bytes due to stalled pipe must NEVER report exit 0')
    assert.equal(code, 1)
    assert.ok(deadlockedStdout.writableLength > 0)
    assert.ok(
      elapsedMs >= 120 && elapsedMs < 1_500,
      `expected ~160ms stalled exit, got ${elapsedMs}ms`,
    )
    assert.deepEqual(exitCodes, [1])

    // Even if the wedged callback eventually fires late, settled guard blocks duplicate onExit.
    ;(pendingWriteCb as ((error?: Error | null) => void) | null)?.(null)
    assert.deepEqual(exitCodes, [1])
    stdin.destroy()
    deadlockedStdout.destroy()
  })

  it('real child-process OS stdout pipe delivers full 1,048,613-byte frame to slow 1KiB reader on active connection without premature exit', async () => {
    const payload = buildLargeRpcPayload(1_048_576)
    assert.ok(payload.length >= 1_048_576)
    let activeConn: Socket | null = null
    const { socketPath } = await startMockDaemon({
      trailingPayload: payload,
      onAccepted: (conn) => {
        // Keep connection open during active slow reading, just like real oc-memory-daemon
        activeConn = conn
      },
    })

    const proxyEntryUrl = new URL('../stdioProxy.ts', import.meta.url).href
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `import(${JSON.stringify(proxyEntryUrl)}).then(m => m.runStdioProxyMain())`,
      ],
      {
        env: {
          ...process.env,
          OC_MCP_MEMORY_DAEMON_SOCKET: socketPath,
          OC_MCP_MEMORY_DAEMON_CMD: JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )

    child.stdout.pause()
    const receivedParts: Buffer[] = []
    let receivedBytes = 0
    // First read slowly at 1 KiB per 55ms for >1,800ms (> old 1,500ms premature timeout!) to prove active backpressure never kills live session,
    // then finish draining the rest of the 1 MiB frame in 32 KiB steps and close the daemon socket cleanly.
    const startMs = Date.now()
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      const pump = () => {
        const elapsed = Date.now() - startMs
        const maxStep = elapsed < 1_900 ? 1_024 : 32_768
        const interval = elapsed < 1_900 ? 55 : 5
        const avail = child.stdout.readableLength
        if (avail > 0) {
          const chunk = child.stdout.read(Math.min(maxStep, avail)) as Buffer | null
          if (chunk) {
            receivedParts.push(chunk)
            receivedBytes += chunk.length
            if (receivedBytes >= payload.length) {
              ;(activeConn as Socket | null)?.end()
              child.stdin.end()
            }
          }
        }
        if (
          child.stdout.readableEnded ||
          (receivedBytes >= payload.length && child.exitCode !== null)
        ) {
          resolve()
          return
        }
        setTimeout(pump, interval)
      }
      child.stdout.once('end', () => resolve())
      setTimeout(pump, 20)
    })

    const exitCode = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) {
        resolve(child.exitCode)
        return
      }
      child.once('exit', (code) => resolve(code))
    })

    const fullReceived = Buffer.concat(receivedParts)
    assert.equal(exitCode, 0, `expected clean exit 0 after full 1 MiB delivery, got ${exitCode}`)
    assert.equal(fullReceived.length, payload.length)
    assert.equal(Buffer.compare(fullReceived, payload), 0)
  })
})
