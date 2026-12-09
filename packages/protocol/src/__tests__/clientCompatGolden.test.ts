/**
 * OCV5-1169: N-2 Golden Fixture Compatibility Replay & Pure Bootstrap Types Guard.
 *
 * Replays pinned N-2 client payloads (`desktop-v0.4`, `desktop-v0.5`, `mobile-v0.9`)
 * across `GET /api/client/bootstrap`, `POST /api/auth/oauth/exchange`,
 * `POST /api/auth/refresh`, and WebSocket inbound/outbound/runtime frames against
 * the live TypeBox schemas to guarantee backend changes never break shipped clients.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { Value } from '@sinclair/typebox/value'

import type { ClientBootstrapResponse } from '../bootstrapTypes.js'
import {
  CLIENT_BOOTSTRAP_HEADERS,
  CLIENT_BOOTSTRAP_MIN_SUPPORTED_PROTOCOL,
  CLIENT_BOOTSTRAP_PROTOCOL_VERSION,
  isClientDeployEnv,
  isClientKind,
} from '../bootstrapTypes.js'
import { AnyFrame, ControlFrame, InboundFrame } from '../frames.js'
import { OutboundRuntimeFrameSchema } from '../framesSchema.js'
import {
  AuthOAuthExchangeRequestSchema,
  AuthOAuthExchangeResponseSchema,
  AuthRefreshRequestSchema,
  AuthRefreshResponseSchema,
  ClientBootstrapResponseSchema,
  type ClientBootstrapResponseContract,
  HTTP_REST_CONTRACTS,
} from '../httpContracts.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_DIR = path.join(HERE, 'fixtures', 'golden')

interface GoldenFixture {
  fixture: string
  description: string
  client: { kind: string; version: string; protocolVersion: number }
  bootstrapResponse: Record<string, unknown>
  oauthExchange: {
    request: Record<string, unknown>
    response: Record<string, unknown>
    linkResponse?: Record<string, unknown>
  }
  refresh: {
    request: Record<string, unknown>
    response: Record<string, unknown>
  }
  wsInboundFrames: Array<Record<string, unknown>>
  wsOutboundFrames: Array<Record<string, unknown>>
  wsRuntimeFrames: Array<Record<string, unknown>>
}

const GOLDEN_FIXTURE_FILES = ['desktop-v0.4.json', 'desktop-v0.5.json', 'mobile-v0.9.json'] as const

function loadFixture(name: string): GoldenFixture {
  return JSON.parse(readFileSync(path.join(GOLDEN_DIR, name), 'utf8')) as GoldenFixture
}

// Compile-time mutual assignability guard between pure `bootstrapTypes.ts` and TypeBox `httpContracts.ts`
type _AssertBootstrapSchemaToPureType =
  ClientBootstrapResponseContract extends ClientBootstrapResponse ? true : never
type _AssertPureTypeToBootstrapSchema =
  ClientBootstrapResponse extends ClientBootstrapResponseContract ? true : never
const _bootstrapTypeGuards: [_AssertBootstrapSchemaToPureType, _AssertPureTypeToBootstrapSchema] = [
  true,
  true,
]

describe('N-2 Golden Fixtures compatibility replay (OCV5-1169)', () => {
  it('bootstrapTypes.ts is zero-TypeBox, zero-node:* and stays type-locked to ClientBootstrapResponseSchema', () => {
    assert.deepEqual(_bootstrapTypeGuards, [true, true])
    assert.equal(CLIENT_BOOTSTRAP_PROTOCOL_VERSION, 1)
    assert.equal(CLIENT_BOOTSTRAP_MIN_SUPPORTED_PROTOCOL, 1)
    assert.equal(CLIENT_BOOTSTRAP_HEADERS.clientKind, 'x-openclaude-client-kind')
    assert.equal(isClientKind('desktop'), true)
    assert.equal(isClientKind('unknown'), false)
    assert.equal(isClientDeployEnv('dogfood'), true)
    assert.equal(isClientDeployEnv('selfhost'), false)

    const src = readFileSync(path.join(HERE, '../bootstrapTypes.ts'), 'utf8')
    assert.doesNotMatch(src, /from\s+['"]@sinclair\/typebox/, 'bootstrapTypes.ts must not import TypeBox')
    assert.doesNotMatch(src, /from\s+['"]node:/, 'bootstrapTypes.ts must not import node:*')
    assert.ok(HTTP_REST_CONTRACTS['GET /api/client/bootstrap'])
    assert.ok(HTTP_REST_CONTRACTS['POST /api/auth/oauth/exchange'])
    assert.ok(HTTP_REST_CONTRACTS['POST /api/auth/refresh'])
  })

  for (const file of GOLDEN_FIXTURE_FILES) {
    it(`replays ${file} across bootstrap, oauth exchange, refresh, and WS frames`, () => {
      const fx = loadFixture(file)
      assert.equal(isClientKind(fx.client.kind), true, `${fx.fixture}: valid client kind`)

      // 1. GET /api/client/bootstrap response
      assert.equal(
        Value.Check(ClientBootstrapResponseSchema, fx.bootstrapResponse),
        true,
        `${fx.fixture}: bootstrapResponse must satisfy ClientBootstrapResponseSchema`,
      )
      if (fx.client.kind === 'mobile') {
        assert.equal(fx.bootstrapResponse.desktop, undefined, `${fx.fixture}: mobile omits desktop block`)
      } else {
        assert.ok(fx.bootstrapResponse.desktop, `${fx.fixture}: desktop includes desktop block`)
      }

      // 2. POST /api/auth/oauth/exchange request + response (+ optional link variant)
      assert.equal(
        Value.Check(AuthOAuthExchangeRequestSchema, fx.oauthExchange.request),
        true,
        `${fx.fixture}: oauthExchange.request must satisfy AuthOAuthExchangeRequestSchema`,
      )
      assert.equal(
        Value.Check(AuthOAuthExchangeResponseSchema, fx.oauthExchange.response),
        true,
        `${fx.fixture}: oauthExchange.response must satisfy AuthOAuthExchangeResponseSchema`,
      )
      if (fx.oauthExchange.linkResponse) {
        assert.equal(
          Value.Check(AuthOAuthExchangeResponseSchema, fx.oauthExchange.linkResponse),
          true,
          `${fx.fixture}: oauthExchange.linkResponse must satisfy AuthOAuthExchangeResponseSchema`,
        )
      }

      // 3. POST /api/auth/refresh request + response
      assert.equal(
        Value.Check(AuthRefreshRequestSchema, fx.refresh.request),
        true,
        `${fx.fixture}: refresh.request must satisfy AuthRefreshRequestSchema`,
      )
      assert.equal(
        Value.Check(AuthRefreshResponseSchema, fx.refresh.response),
        true,
        `${fx.fixture}: refresh.response must satisfy AuthRefreshResponseSchema`,
      )

      // 4. WS inbound / control frames
      for (const frame of fx.wsInboundFrames) {
        const ok = Value.Check(InboundFrame, frame) || Value.Check(ControlFrame, frame)
        assert.equal(ok, true, `${fx.fixture}: inbound frame ${String(frame.type)} must validate`)
      }

      // 5. WS outbound protocol frames
      for (const frame of fx.wsOutboundFrames) {
        assert.equal(
          Value.Check(AnyFrame, frame),
          true,
          `${fx.fixture}: outbound frame ${String(frame.type)} must validate against AnyFrame`,
        )
      }

      // 6. WS runtime frames
      for (const frame of fx.wsRuntimeFrames) {
        assert.equal(
          Value.Check(OutboundRuntimeFrameSchema, frame),
          true,
          `${fx.fixture}: runtime frame ${String(frame.type)} must validate against OutboundRuntimeFrameSchema`,
        )
      }
    })
  }

  it('forward-compat: unknown future WS frame types are rejected cleanly (safe no-op) while additive optional fields pass', () => {
    const unknownFutureFrame = { type: 'sys.future_v2_signal', payload: { version: 2 } }
    assert.equal(Value.Check(AnyFrame, unknownFutureFrame), false)
    assert.equal(Value.Check(OutboundRuntimeFrameSchema, unknownFutureFrame), false)

    // Existing frame with extra additive server field stays valid (open schema)
    const additiveRuntimeFrame = {
      type: 'sys.relay_ready',
      containerId: 7,
      futureTelemetryFlag: true,
    }
    assert.equal(Value.Check(OutboundRuntimeFrameSchema, additiveRuntimeFrame), true)
  })
})
