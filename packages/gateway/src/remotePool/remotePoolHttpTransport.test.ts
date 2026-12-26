import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { REMOTE_DRIVER_BACKEND } from '@openclaude/protocol'
import { RemoteEngineAdapter } from './remoteEngineAdapter.js'
import {
  REMOTE_LOCAL_BRIDGE_HEADER,
  buildRemoteRelayHttpTarget,
  fetchRemotePoolBindingAndKeyringHttp,
  parseRemoteRelayHttpBaseUrl,
  resolveRemoteRelayHttpConfig,
} from './remotePoolHttpRelay.js'
import {
  RemoteStreamUnsupportedError,
  openRemotePoolStream,
  remotePoolControlRequest,
  type RemotePoolStreamEvent,
} from './remotePoolTransport.js'
import type { RemotePoolBinding } from './types.js'

function makeTestBindingAndKeyring(overrides?: Partial<RemotePoolBinding>): {
  readonly binding: RemotePoolBinding
  readonly keyringString: string
  readonly keyId: string
} {
  const { publicKey } = generateKeyPairSync('ed25519')
  const keyId = 'kid-http-test'
  const pubB64Url = publicKey.export({ format: 'jwk' }).x!
  const keyringString = `${keyId}:${pubB64Url}`
  const hex64 = 'a'.repeat(64)
  const binding: RemotePoolBinding = {
    version: 4,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId: randomUUID(),
    runId: randomUUID(),
    uid: '3',
    containerDbId: '9001',
    dockerId: 'b'.repeat(64),
    sessionKey: 'agent:main:webchat:dm:http-relay-test',
    canonicalModel: 'antigravity-gemini-4-neon-remote',
    upstreamModel: 'gemini-4-neon-high',
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: hex64,
    coreDigest: hex64,
    probeFingerprint: hex64,
    manifestSha256: hex64,
    generation: '1',
    profileId: 'default',
    authEpoch: hex64,
    capability: 'c'.repeat(64),
    expiresAt: Date.now() + 600_000,
    ...overrides,
  }
  return { binding, keyringString, keyId }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function startMockRelayServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'MOCK_ERROR' }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/internal/v3/remote-relay`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  }
}

describe('HTTP Remote-Relay transport', () => {
  it('parses valid loopback relay URLs and rejects non-loopback or malformed URLs', () => {
    assert.equal(resolveRemoteRelayHttpConfig({}), null)
    assert.equal(resolveRemoteRelayHttpConfig({ OPENCLAUDE_REMOTE_RELAY_URL: '   ' }), null)

    const valid = resolveRemoteRelayHttpConfig({
      OPENCLAUDE_REMOTE_RELAY_URL: 'http://127.0.0.1:18792/internal/v3/remote-relay/',
      OPENCLAUDE_LOCAL_BRIDGE_TOKEN: 'f'.repeat(64),
    })
    assert.deepEqual(valid, {
      baseUrl: 'http://127.0.0.1:18792/internal/v3/remote-relay',
      bridgeToken: 'f'.repeat(64),
    })

    for (const bad of [
      'https://127.0.0.1:18792/internal/v3/remote-relay',
      'http://localhost:18792/internal/v3/remote-relay',
      'http://10.0.0.1:18792/internal/v3/remote-relay',
      'http://127.0.0.1/no-port',
      'http://user:pass@127.0.0.1:18792/relay',
      'http://127.0.0.1:18792/relay?foo=bar',
      'http://127.0.0.1:18792/relay/../escape',
    ]) {
      assert.equal(parseRemoteRelayHttpBaseUrl(bad), null, `expected null for ${bad}`)
      assert.throws(
        () => resolveRemoteRelayHttpConfig({ OPENCLAUDE_REMOTE_RELAY_URL: bad }),
        /REMOTE_RELAY_URL_INVALID/,
      )
    }
  })

  it('fetches and verifies binding + keyring over HTTP with bridge token header and error mapping', async () => {
    const { binding, keyringString, keyId } = makeTestBindingAndKeyring()
    const bridgeToken = 'e'.repeat(64)
    let mode: 'ok-string' | 'ok-object' | 'expired' | 'bad-keyring' | 'forbidden' | 'structured' = 'ok-string'
    let seenHeader: string | undefined
    let seenUrl: string | undefined

    const server = await startMockRelayServer((req, res) => {
      seenHeader = String(req.headers[REMOTE_LOCAL_BRIDGE_HEADER] ?? '')
      seenUrl = req.url
      if (mode === 'forbidden') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'DESKTOP_LANE_FORBIDDEN', message: 'owner mismatch' } }))
        return
      }
      if (mode === 'structured') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'REMOTE_LANE_NOT_FOUND' }))
        return
      }
      if (mode === 'expired') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            binding: { ...binding, expiresAt: Date.now() - 10_000 },
            authorityKeyring: keyringString,
          }),
        )
        return
      }
      if (mode === 'bad-keyring') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, binding, authorityKeyring: 'corrupt-keyring' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          binding,
          authorityKeyring:
            mode === 'ok-object' ? { version: 1, keyring: keyringString } : keyringString,
        }),
      )
    })

    try {
      const target = buildRemoteRelayHttpTarget({ baseUrl: server.baseUrl, bridgeToken }, binding.operationId)

      // String authorityKeyring format
      const loaded = await fetchRemotePoolBindingAndKeyringHttp(target)
      assert.equal(seenHeader, bridgeToken)
      assert.equal(seenUrl, `/internal/v3/remote-relay/lanes/${binding.operationId}/binding`)
      assert.equal(loaded.binding.operationId, binding.operationId)
      assert.equal(loaded.keyring.has(keyId), true)

      // Object { version: 1, keyring } format
      mode = 'ok-object'
      const loadedObj = await fetchRemotePoolBindingAndKeyringHttp(target)
      assert.equal(loadedObj.keyring.has(keyId), true)

      // Expired binding fails closed
      mode = 'expired'
      await assert.rejects(() => fetchRemotePoolBindingAndKeyringHttp(target), /REMOTE_BINDING_INVALID/)

      // Bad keyring fails closed
      mode = 'bad-keyring'
      await assert.rejects(
        () => fetchRemotePoolBindingAndKeyringHttp(target),
        /CC5_BRIDGE_AUTHORITY_KEYS_INVALID/,
      )

      // Nested { error: { code } } mapping
      mode = 'forbidden'
      await assert.rejects(() => fetchRemotePoolBindingAndKeyringHttp(target), /DESKTOP_LANE_FORBIDDEN/)

      // Flat { error } mapping
      mode = 'structured'
      await assert.rejects(() => fetchRemotePoolBindingAndKeyringHttp(target), /REMOTE_LANE_NOT_FOUND/)
    } finally {
      await server.close()
    }
  })

  it('sends control POST requests and streams SSE events over HTTP with bridge token and abort', async () => {
    const { binding } = makeTestBindingAndKeyring()
    const bridgeToken = 'd'.repeat(64)
    const seenRequests: Array<{ url: string; bridge: string; body: Record<string, unknown> }> = []
    let signalClose!: () => void
    const closed = new Promise<void>((resolve) => { signalClose = resolve })

    const server = await startMockRelayServer(async (req, res) => {
      const rawBody = await readBody(req)
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
      seenRequests.push({
        url: req.url ?? '',
        bridge: String(req.headers[REMOTE_LOCAL_BRIDGE_HEADER] ?? ''),
        body: parsed,
      })

      if (req.url?.endsWith('/admit')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ready: true, seq: 1, nativeSessionId: 'native-1', streamSupported: true }))
        return
      }
      if (req.url?.endsWith('/reject-test')) {
        res.writeHead(409, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'REMOTE_TURN_CONFLICT' }))
        return
      }
      if (req.url?.endsWith('/stream')) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        })
        res.write(
          `event: heartbeat\ndata: ${JSON.stringify({ seq: 1 })}\n\n` +
            `event: tool_ready\ndata: ${JSON.stringify({ callId: 'call-1', pending: 1 })}\n\n` +
            `event: frame\ndata: ${JSON.stringify({ seq: 2, frame: { kind: 'relay_error', code: 'NONE' } })}\n\n` +
            `event: end\ndata: ${JSON.stringify({ seq: 2 })}\n\n`,
        )
        res.end()
        return
      }
      if (req.url?.endsWith('/stream-hang')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.once('close', signalClose)
        res.write(`event: heartbeat\ndata: ${JSON.stringify({ seq: 1 })}\n\n`)
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'REMOTE_CONTROL_PATH_UNKNOWN' }))
    })

    try {
      const target = buildRemoteRelayHttpTarget({ baseUrl: server.baseUrl, bridgeToken }, binding.operationId)

      // Control POST success
      const admitReply = await remotePoolControlRequest('/admit', { turnKey: 'x' }, target)
      assert.equal(admitReply.ready, true)
      assert.equal(seenRequests[0]?.url, `/internal/v3/remote-relay/lanes/${binding.operationId}/admit`)
      assert.equal(seenRequests[0]?.bridge, bridgeToken)

      // Control POST error mapping
      await assert.rejects(
        () => remotePoolControlRequest('/reject-test', {}, target),
        /REMOTE_TURN_CONFLICT/,
      )

      // SSE stream receives ordered events
      const events: RemotePoolStreamEvent[] = []
      let opened = false
      await openRemotePoolStream('/stream', { afterSeq: 0 }, target, {
        signal: new AbortController().signal,
        onOpen: () => {
          opened = true
        },
        onEvent: (ev) => events.push(ev),
      })
      assert.equal(opened, true)
      assert.deepEqual(
        events.map((e) => e.kind),
        ['heartbeat', 'tool_ready', 'frame', 'end'],
      )

      // SSE stream unsupported 404 maps to RemoteStreamUnsupportedError
      await assert.rejects(
        () =>
          openRemotePoolStream('/missing-stream', {}, target, {
            signal: new AbortController().signal,
            onEvent: () => {},
          }),
        (err: unknown) => err instanceof RemoteStreamUnsupportedError,
      )

      // SSE stream cleanly aborts via AbortController
      const abortCtrl = new AbortController()
      await openRemotePoolStream('/stream-hang', {}, target, {
        signal: abortCtrl.signal,
        onEvent: () => abortCtrl.abort(),
      })
      assert.equal(abortCtrl.signal.aborted, true)
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          closed,
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error('SSE abort did not close the server response')), 40)
          }),
        ])
      } finally {
        clearTimeout(deadline)
      }
    } finally {
      await server.close()
    }
  })

  it('boots RemoteEngineAdapter over HTTP relay + DesktopNodeToolHost without Linux relay.sock or Python', async () => {
    const { binding, keyringString } = makeTestBindingAndKeyring()
    const bridgeToken = '1'.repeat(64)
    const workspace = await mkdtemp(join(tmpdir(), 'oc-http-adapter-'))
    let bindingRequests = 0
    let stopRequests = 0

    const server = await startMockRelayServer(async (req, res) => {
      assert.equal(req.headers[REMOTE_LOCAL_BRIDGE_HEADER], bridgeToken)
      if (req.method === 'GET' && req.url === `/internal/v3/remote-relay/lanes/${binding.operationId}/binding`) {
        bindingRequests += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, binding, authorityKeyring: keyringString }))
        return
      }
      if (req.method === 'POST' && req.url === `/internal/v3/remote-relay/lanes/${binding.operationId}/tool/stopped`) {
        await readBody(req)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.method === 'POST' && req.url === `/internal/v3/remote-relay/lanes/${binding.operationId}/stop`) {
        await readBody(req)
        stopRequests += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, remoteStopped: true }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'NOT_FOUND' }))
    })

    const prevRelayUrl = process.env.OPENCLAUDE_REMOTE_RELAY_URL
    const prevBridgeToken = process.env.OPENCLAUDE_LOCAL_BRIDGE_TOKEN
    const prevDesktopExec = process.env.OPENCLAUDE_DESKTOP_EXEC_ENV
    const prevEngineCwd = process.env.OPENCLAUDE_ENGINE_CWD

    try {
      process.env.OPENCLAUDE_REMOTE_RELAY_URL = server.baseUrl
      process.env.OPENCLAUDE_LOCAL_BRIDGE_TOKEN = bridgeToken
      process.env.OPENCLAUDE_DESKTOP_EXEC_ENV = '1'
      process.env.OPENCLAUDE_ENGINE_CWD = workspace

      const adapter = new RemoteEngineAdapter(
        {
          sessionKey: binding.sessionKey,
          agentId: 'main',
          agentBaseDir: workspace,
          model: binding.canonicalModel,
          config: {} as never,
          executionBackend: {
            kind: REMOTE_DRIVER_BACKEND,
            version: 4,
            engineId: binding.engineId,
            driverId: binding.driverId,
            driverVersion: binding.driverVersion,
            authorityEngine: binding.authorityEngine,
            operationId: binding.operationId,
            sessionKey: binding.sessionKey,
            generation: binding.generation,
            profileId: binding.profileId,
            authEpoch: binding.authEpoch,
          },
        },
        {
          executionRoot: join(workspace, '.tools'),
          toolContextFactory: async () => ({
            profile: { cwd: workspace, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
            env: { OPENCLAUDE_DESKTOP_EXEC_ENV: '1', OPENCLAUDE_ENGINE_CWD: workspace },
            platformPrompt: 'desktop prompt',
            promptCwd: workspace,
            cleanup: () => {},
          }),
        },
      )

      // Constructor did NOT touch Linux /run/oc disk; start() fetches binding over HTTP.
      assert.equal(bindingRequests, 0)
      await adapter.start()
      assert.equal(bindingRequests, 1)
      assert.equal(adapter.remoteBindingUid, binding.uid)

      // Preheat initializes DesktopNodeToolHost (zero Python supervisor!)
      await adapter.preheat()

      // Shutdown sends HTTP POST /stop
      await adapter.shutdown()
      assert.equal(stopRequests, 1)
    } finally {
      if (prevRelayUrl === undefined) delete process.env.OPENCLAUDE_REMOTE_RELAY_URL
      else process.env.OPENCLAUDE_REMOTE_RELAY_URL = prevRelayUrl
      if (prevBridgeToken === undefined) delete process.env.OPENCLAUDE_LOCAL_BRIDGE_TOKEN
      else process.env.OPENCLAUDE_LOCAL_BRIDGE_TOKEN = prevBridgeToken
      if (prevDesktopExec === undefined) delete process.env.OPENCLAUDE_DESKTOP_EXEC_ENV
      else process.env.OPENCLAUDE_DESKTOP_EXEC_ENV = prevDesktopExec
      if (prevEngineCwd === undefined) delete process.env.OPENCLAUDE_ENGINE_CWD
      else process.env.OPENCLAUDE_ENGINE_CWD = prevEngineCwd
      await server.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
