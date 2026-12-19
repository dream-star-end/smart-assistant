/**
 * OCV5-1151 / P1-3: the WS runtime wire fields + lightweight runtime frames have ONE source of truth
 * in `@openclaude/protocol` (types in framesTypes.ts, TypeBox in framesSchema.ts). These tests pin
 * the wire shapes the gateway really emits and the "types never reach TypeBox at runtime" rule.
 */
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { Value } from '@sinclair/typebox/value'

import {
  AckFrameSchema,
  ClientDeviceClassSchema,
  ColdStartFrameSchema,
  CostChargedFrameSchema,
  CronPushMetaSchema,
  LegacyBridgeErrorFrameSchema,
  OutboundMessageMetaSchema,
  OutboundRuntimeFrameSchema,
  PongFrameSchema,
  RepoBindErrorFrameSchema,
  RepoStatusFrameSchema,
  WireRuntimeFieldsSchema,
  serializeWsFramesSnapshot,
} from '../framesSchema.js'
import {
  CLIENT_DEVICE_CLASSES,
  type ClientDeviceClass,
  type OutboundMessageMeta,
  type OutboundWire,
  type WireRuntimeFields,
  isClientDeviceClass,
} from '../framesTypes.js'

describe('framesSchema: WireRuntimeFields + runtime frames', () => {
  it('WireRuntimeFields / CronPushMeta / OutboundMessageMeta are all-optional and open', () => {
    assert.equal(Value.Check(WireRuntimeFieldsSchema, {}), true)
    assert.equal(
      Value.Check(WireRuntimeFieldsSchema, { frameSeq: 3, ts: 1700000000000, sessionKey: 'k', extra: 1 }),
      true,
    )
    assert.equal(Value.Check(WireRuntimeFieldsSchema, { frameSeq: 'x' }), false)
    assert.equal(Value.Check(CronPushMetaSchema, { id: 'c1', heartbeat: true, label: 'daily' }), true)
    assert.equal(Value.Check(CronPushMetaSchema, { heartbeat: 'yes' }), false)
    assert.equal(
      Value.Check(OutboundMessageMetaSchema, {
        interrupted: 'service_restart',
        reconcile: 'turn_completed',
        reconcileSource: 'tape_commit',
      }),
      true,
    )
  })

  it('cost_charged / cold_start / ack / pong / repo_status / repo_bind_error / legacy error validate', () => {
    assert.equal(
      Value.Check(CostChargedFrameSchema, {
        type: 'outbound.cost_charged',
        requestId: 'r1',
        balanceAfter: '12',
        costCredits: null,
        debitedCredits: '1',
        futureField: true,
      }),
      true,
    )
    assert.equal(Value.Check(CostChargedFrameSchema, { type: 'outbound.cost_charged', costCredits: 5 }), false)
    assert.equal(Value.Check(ColdStartFrameSchema, { type: 'sys.cold_start' }), true)
    assert.equal(
      Value.Check(AckFrameSchema, {
        type: 'outbound.ack',
        admitted: true,
        deduplicated: false,
        clientMessageId: 'cm-1',
        recovery: {
          automatic: true,
          mode: 'replay',
          sourceClientMessageId: 'a',
          rootClientMessageId: 'a',
          attempt: 1,
          max: 10,
        },
      }),
      true,
    )
    assert.equal(Value.Check(PongFrameSchema, { type: 'pong', id: 7 }), true)
    assert.equal(Value.Check(PongFrameSchema, { type: 'ping' }), false)
    assert.equal(
      Value.Check(RepoStatusFrameSchema, {
        type: 'outbound.control.session_repo_status',
        sessionId: 's1',
        status: 'cloning',
        frameSeq: 4,
        ts: 1,
      }),
      true,
    )
    assert.equal(
      Value.Check(RepoStatusFrameSchema, {
        type: 'outbound.control.session_repo_status',
        sessionId: 's1',
        status: 'bogus',
      }),
      false,
    )
    assert.equal(
      Value.Check(RepoBindErrorFrameSchema, {
        type: 'outbound.control.session_repo_bind_error',
        sessionId: 's1',
        errorCode: 'stale',
      }),
      true,
    )
    assert.equal(
      Value.Check(LegacyBridgeErrorFrameSchema, {
        type: 'error',
        code: 'X',
        message: 'm',
        frameSeq: 1,
        peer: { id: 'p', kind: 'dm' },
      }),
      true,
    )
  })

  it('OutboundRuntimeFrameSchema union accepts every modelled frame and rejects unknown types', () => {
    const frames = [
      { type: 'outbound.cost_charged' },
      { type: 'outbound.cost_waived', turnKey: 't' },
      { type: 'sys.cold_start' },
      { type: 'sys.relay_ready', containerId: 3, runtimeYieldMs: 12 },
      { type: 'sys.runtime_yield', containerId: 3, waitMs: 0 },
      { type: 'sys.runtime_yield', containerId: 3, waitMs: 8000, holdMs: 45000 },
      { type: 'sys.frontend_build', build: 'b1' },
      { type: 'outbound.ack' },
      { type: 'pong' },
      { type: 'outbound.control.session_repo_status', sessionId: 's', status: 'ready' },
      { type: 'outbound.control.session_repo_bind_error', sessionId: 's' },
      { type: 'error', message: 'x' },
    ]
    for (const f of frames) assert.equal(Value.Check(OutboundRuntimeFrameSchema, f), true, f.type)
    assert.equal(Value.Check(OutboundRuntimeFrameSchema, { type: 'nope' }), false)
    assert.equal(Value.Check(OutboundRuntimeFrameSchema, {
      type: 'sys.runtime_yield', containerId: 3, waitMs: 8000, holdMs: 45001,
    }), false)
  })

  it('type-level: a wire object built from the pure types is accepted by the schemas', () => {
    const runtime: WireRuntimeFields = { frameSeq: 1, ts: 2, sessionKey: 's' }
    const meta: OutboundMessageMeta = { reconcile: 'turn_completed', reconcileSource: 'tape_commit' }
    const frame: OutboundWire = {
      type: 'pong',
      id: 1,
    }
    assert.equal(Value.Check(WireRuntimeFieldsSchema, runtime), true)
    assert.equal(Value.Check(OutboundMessageMetaSchema, meta), true)
    assert.equal(Value.Check(PongFrameSchema, frame), true)
  })
})

describe('ClientDeviceClass (OCV5-1154)', () => {
  it('single enum shared by the pure guard and the TypeBox schema', () => {
    assert.deepEqual([...CLIENT_DEVICE_CLASSES], ['desktop', 'tablet', 'mobile'])
    for (const c of CLIENT_DEVICE_CLASSES) {
      const typed: ClientDeviceClass = c
      assert.equal(isClientDeviceClass(typed), true)
      assert.equal(Value.Check(ClientDeviceClassSchema, typed), true)
    }
    assert.equal(isClientDeviceClass('unknown'), false)
    assert.equal(isClientDeviceClass(undefined), false)
    assert.equal(Value.Check(ClientDeviceClassSchema, 'phone'), false)
  })
})

describe('zero-TypeBox runtime in the browser-facing type modules', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const runtimeImportLines = (src: string) =>
    src.split('\n').filter((l) => /^\s*(import|export)\b[^\n]*from\s/.test(l) && !/^\s*(import|export)\s+type\b/.test(l))

  it('framesTypes.ts / httpContractsTypes.ts / bootstrapTypes.ts have no runtime TypeBox or node:* import', () => {
    for (const rel of ['../framesTypes.ts', '../httpContractsTypes.ts', '../bootstrapTypes.ts']) {
      const src = read(rel)
      assert.doesNotMatch(src, /from\s+['"]@sinclair\/typebox/, rel)
      assert.doesNotMatch(src, /from\s+['"]node:/, rel)
      // every statement that mentions `./frames.js`/`./httpContracts.js` must be type-only
      for (const l of runtimeImportLines(src)) {
        assert.doesNotMatch(l, /\.\/(frames|httpContracts)\.js/, `${rel}: ${l.trim()}`)
      }
    }
  })

  it('ws-frames-snapshot.json is in sync with live serializeWsFramesSnapshot() (CI compat gate)', () => {
    const diskRaw = read('../../ws-frames-snapshot.json')
    const expected = `${JSON.stringify(serializeWsFramesSnapshot(), null, 2)}\n`
    assert.equal(
      diskRaw,
      expected,
      'packages/protocol/ws-frames-snapshot.json drifted from frames.ts/framesSchema.ts; run: npx tsx scripts/check-ws-frames-compat.ts --write-snapshot',
    )
  })

  it('web-react and client-core chat/frames.ts are pure type re-exports (no hand-written wire definitions)', () => {
    const clientCoreSrc = read('../../../client-core/src/chat/frames.ts')
    assert.doesNotMatch(clientCoreSrc, /^export type WireRuntimeFields\s*=/m)
    assert.doesNotMatch(clientCoreSrc, /^export type (CostChargedWire|AckWire|PongWire|LegacyBridgeErrorWire)\s*=/m)
    assert.match(clientCoreSrc, /from ['"]@openclaude\/protocol\/framesTypes['"]/)

    const webSrc = read('../../../web-react/src/lib/chat/frames.ts')
    assert.doesNotMatch(webSrc, /^export type WireRuntimeFields\s*=/m)
    assert.doesNotMatch(webSrc, /^export type (CostChargedWire|AckWire|PongWire|LegacyBridgeErrorWire)\s*=/m)
    assert.match(webSrc, /from ['"]@openclaude\/(?:client-core\/chat\/frames|protocol\/framesTypes)['"]/)
  })
})
