import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { describe, test } from 'node:test'
import {
  CODEX_CONTEXT_TIER_CAPABILITY,
  CODEX_PERSISTENT_CAPABILITY,
  CODEX_SPEED_TIERS_CAPABILITY,
  TURN_CANCEL_IF_QUEUED_PATH,
  TURN_DISPATCH_STATE_PATH,
  TURN_REJECT_IF_ABSENT_PATH,
} from '@openclaude/protocol'
import type { WebSocket } from 'ws'
import { checkInboundBypass, type ChannelHandlersHost } from '../channelHandlers.js'
import { LOCAL_BRIDGE_HEADER, LOCAL_BRIDGE_TOKEN_ENV } from '../localBridgeAuth.js'
import { CONTAINER_ATTEST_FRAME_TYPE, ModelAuthorityConsumer } from '../modelAuthority.js'
import { initializeWsConnection } from '../wsHandshake.js'
import type { WsConnectionHost } from '../wsFrameDelivery.js'

const TOKEN = 'c'.repeat(64)

function makeMockWs() {
  const ee = new EventEmitter()
  const sent: string[] = []
  let closed: { code?: number; reason?: string } | null = null
  const ws = Object.assign(ee, {
    send(data: string) {
      sent.push(data)
    },
    close(code?: number, reason?: string) {
      closed = { code, reason }
    },
  }) as unknown as WebSocket
  return {
    ws,
    sent,
    getClosed: () => closed,
  }
}

function makeHost(): WsConnectionHost {
  return {
    _shuttingDown: false,
    _bridgeConnections: new WeakSet<WebSocket>(),
    _authorityConns: new WeakMap(),
    _modelAuthority: new ModelAuthorityConsumer({ keyring: new Map() }),
    _dispatchAuthority: { enabled: false },
    _durableTurnDispatchReady: false,
    _pendingRepoBinds: new Map(),
    _recentHelloPeers: new WeakMap(),
    sessions: {},
    wsClients: new Set<WebSocket>(),
    checkHttpAuth: () => false,
    getUserId: () => 'default',
    log: {
      info: () => {},
      debug: () => {},
      warn: () => {},
      error: () => {},
    },
  } as unknown as WsConnectionHost
}

function makeReq(remoteAddress: string, headers: Record<string, string> = {}, method = 'GET'): IncomingMessage {
  return {
    method,
    socket: { remoteAddress },
    headers,
  } as unknown as IncomingMessage
}

describe('wsHandshake local-bridge attestation (OCV5-1274)', () => {
  test('verified local-bridge WS is treated as trusted bridge and emits container_attest', () => {
    const prevToken = process.env[LOCAL_BRIDGE_TOKEN_ENV]
    const prevTrust = process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    process.env[LOCAL_BRIDGE_TOKEN_ENV] = TOKEN
    delete process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    try {
      const host = makeHost()
      const { ws, sent, getClosed } = makeMockWs()
      const req = makeReq('127.0.0.1', { [LOCAL_BRIDGE_HEADER]: TOKEN })

      const res = initializeWsConnection(host, ws, req)
      assert.ok(res, 'handshake should succeed')
      assert.equal(res.isFromBridge, true)
      assert.equal(host._bridgeConnections.has(ws), true)
      assert.equal(getClosed(), null)
      assert.equal(sent.length, 1, 'should immediately send container_attest frame')
      const frame = JSON.parse(sent[0]!) as Record<string, unknown>
      assert.equal(frame.type, CONTAINER_ATTEST_FRAME_TYPE)
      assert.equal(typeof frame.connectionChallenge, 'string')
      assert.ok((frame.connectionChallenge as string).length > 0)
      assert.ok(Array.isArray(frame.capabilities), 'container_attest should include capabilities array')
      assert.ok((frame.capabilities as unknown[]).includes(CODEX_SPEED_TIERS_CAPABILITY))
      assert.ok((frame.capabilities as unknown[]).includes(CODEX_CONTEXT_TIER_CAPABILITY))
    } finally {
      if (prevToken === undefined) delete process.env[LOCAL_BRIDGE_TOKEN_ENV]
      else process.env[LOCAL_BRIDGE_TOKEN_ENV] = prevToken
      if (prevTrust === undefined) delete process.env.OPENCLAUDE_TRUST_BRIDGE_IP
      else process.env.OPENCLAUDE_TRUST_BRIDGE_IP = prevTrust
    }
  })

  test('Persistent attestation is advertised for both personal and commercial local engine runtimes', () => {
    const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    const token = process.env[LOCAL_BRIDGE_TOKEN_ENV]
    process.env[LOCAL_BRIDGE_TOKEN_ENV] = TOKEN
    try {
      assert.equal(CODEX_PERSISTENT_CAPABILITY, 'codex-persistent-v2')
      for (const mode of ['0', '1']) {
        process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = mode
        const { ws, sent } = makeMockWs()
        initializeWsConnection(makeHost(), ws, makeReq('127.0.0.1', { [LOCAL_BRIDGE_HEADER]: TOKEN }))
        const capabilities = JSON.parse(sent[0]!).capabilities as unknown[]
        assert.equal(capabilities.includes(CODEX_PERSISTENT_CAPABILITY), true)
        assert.equal(capabilities.includes('codex-persistent-v1'), false)
        ws.emit('close')
      }
    } finally {
      if (prior === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
      if (token === undefined) Reflect.deleteProperty(process.env, LOCAL_BRIDGE_TOKEN_ENV)
      else process.env[LOCAL_BRIDGE_TOKEN_ENV] = token
    }
  })

  test('non-loopback request with matching local-bridge token is rejected with 1008', () => {
    const prevToken = process.env[LOCAL_BRIDGE_TOKEN_ENV]
    const prevTrust = process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    process.env[LOCAL_BRIDGE_TOKEN_ENV] = TOKEN
    delete process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    try {
      const host = makeHost()
      const { ws, sent, getClosed } = makeMockWs()
      const req = makeReq('172.31.0.5', { [LOCAL_BRIDGE_HEADER]: TOKEN })

      const res = initializeWsConnection(host, ws, req)
      assert.equal(res, null)
      assert.equal(host._bridgeConnections.has(ws), false)
      assert.equal(sent.length, 0)
      assert.equal(getClosed()?.code, 1008)
    } finally {
      if (prevToken === undefined) delete process.env[LOCAL_BRIDGE_TOKEN_ENV]
      else process.env[LOCAL_BRIDGE_TOKEN_ENV] = prevToken
      if (prevTrust === undefined) delete process.env.OPENCLAUDE_TRUST_BRIDGE_IP
      else process.env.OPENCLAUDE_TRUST_BRIDGE_IP = prevTrust
    }
  })

  test('loopback request without valid local-bridge token is rejected when HTTP auth fails', () => {
    const prevToken = process.env[LOCAL_BRIDGE_TOKEN_ENV]
    const prevTrust = process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    process.env[LOCAL_BRIDGE_TOKEN_ENV] = TOKEN
    delete process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    try {
      const host = makeHost()
      const { ws, sent, getClosed } = makeMockWs()
      const req = makeReq('127.0.0.1', { [LOCAL_BRIDGE_HEADER]: 'd'.repeat(64) })

      const res = initializeWsConnection(host, ws, req)
      assert.equal(res, null)
      assert.equal(host._bridgeConnections.has(ws), false)
      assert.equal(sent.length, 0)
      assert.equal(getClosed()?.code, 1008)
    } finally {
      if (prevToken === undefined) delete process.env[LOCAL_BRIDGE_TOKEN_ENV]
      else process.env[LOCAL_BRIDGE_TOKEN_ENV] = prevToken
      if (prevTrust === undefined) delete process.env.OPENCLAUDE_TRUST_BRIDGE_IP
      else process.env.OPENCLAUDE_TRUST_BRIDGE_IP = prevTrust
    }
  })
})

describe('checkInboundBypass local-bridge scoping (OCV5-1274)', () => {
  test('allows only the 3 desktop durable-turn-dispatch routes with valid local-bridge token', () => {
    const prevToken = process.env[LOCAL_BRIDGE_TOKEN_ENV]
    const prevTrust = process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    process.env[LOCAL_BRIDGE_TOKEN_ENV] = TOKEN
    delete process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    try {
      const host = {} as ChannelHandlersHost
      const ok = (method: string, path: string, remote = '127.0.0.1', tok = TOKEN) =>
        checkInboundBypass.call(
          host,
          makeReq(remote, { [LOCAL_BRIDGE_HEADER]: tok }, method),
          new URL(`http://127.0.0.1:18789${path}`),
        )

      assert.equal(ok('POST', TURN_REJECT_IF_ABSENT_PATH), true)
      assert.equal(ok('GET', TURN_DISPATCH_STATE_PATH), true)
      assert.equal(ok('POST', TURN_CANCEL_IF_QUEUED_PATH), true)

      // Wrong method or disallowed internal routes stay fail-closed
      assert.equal(ok('GET', TURN_CANCEL_IF_QUEUED_PATH), false)
      assert.equal(ok('POST', '/internal/v3/wechat-inbound'), false)
      assert.equal(ok('POST', '/internal/v3/qq-inbound'), false)
      assert.equal(ok('POST', '/internal/v3/runtime-recycle-drain'), false)
      assert.equal(ok('POST', TURN_CANCEL_IF_QUEUED_PATH, '10.0.0.2', TOKEN), false)
      assert.equal(ok('POST', TURN_CANCEL_IF_QUEUED_PATH, '127.0.0.1', 'e'.repeat(64)), false)
    } finally {
      if (prevToken === undefined) delete process.env[LOCAL_BRIDGE_TOKEN_ENV]
      else process.env[LOCAL_BRIDGE_TOKEN_ENV] = prevToken
      if (prevTrust === undefined) delete process.env.OPENCLAUDE_TRUST_BRIDGE_IP
      else process.env.OPENCLAUDE_TRUST_BRIDGE_IP = prevTrust
    }
  })
})
