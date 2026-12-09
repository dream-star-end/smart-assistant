import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  type WsFramesSnapshot,
  serializeWsFramesSnapshot,
} from '../../packages/protocol/src/framesSchema.js'
import {
  checkWsFramesCompat,
  diffWsFramesSnapshots,
  formatWsFrameBreak,
  formatWsSnapshotJson,
} from '../check-ws-frames-compat.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function cloneSnapshot(snap: WsFramesSnapshot): WsFramesSnapshot {
  return JSON.parse(JSON.stringify(snap)) as WsFramesSnapshot
}

const SAMPLE_BASE: WsFramesSnapshot = {
  schema: 1,
  frames: {
    'inbound:inbound.demo': {
      direction: 'inbound',
      frameType: 'inbound.demo',
      source: 'frames.ts',
      schema: {
        type: 'object',
        required: ['type', 'text'],
        properties: {
          type: { const: 'inbound.demo', type: 'string' },
          text: { type: 'string', minLength: 1 },
          mode: { anyOf: [{ const: 'fast', type: 'string' }, { const: 'deep', type: 'string' }] },
        },
      },
    },
    'outbound:outbound.demo': {
      direction: 'outbound',
      frameType: 'outbound.demo',
      source: 'frames.ts',
      schema: {
        type: 'object',
        required: ['type', 'status', 'items'],
        properties: {
          type: { const: 'outbound.demo', type: 'string' },
          status: {
            anyOf: [{ const: 'running', type: 'string' }, { const: 'done', type: 'string' }],
          },
          count: { type: 'number', minimum: 0 },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'string', minLength: 1 },
              },
            },
          },
        },
      },
    },
    'runtime:outbound.demo_union': {
      direction: 'outbound',
      frameType: 'outbound.demo_union',
      source: 'framesSchema.ts',
      schema: {
        anyOf: [
          {
            type: 'object',
            required: ['type', 'phase'],
            properties: {
              type: { const: 'outbound.demo_union', type: 'string' },
              phase: { const: 'start', type: 'string' },
            },
          },
          {
            type: 'object',
            required: ['type', 'phase'],
            properties: {
              type: { const: 'outbound.demo_union', type: 'string' },
              phase: { const: 'end', type: 'string' },
            },
          },
        ],
      },
    },
  },
}

describe('check-ws-frames-compat: breaking changes (red)', () => {
  test('blocks deleting an existing WS frame', () => {
    const curr = cloneSnapshot(SAMPLE_BASE)
    Reflect.deleteProperty(curr.frames, 'outbound:outbound.demo')
    const breaks = diffWsFramesSnapshots(SAMPLE_BASE, curr)
    assert.deepEqual(
      breaks.map((b) => [b.rule, b.frame]),
      [['WS-FRAME-REMOVED', 'outbound:outbound.demo']],
    )
    assert.match(formatWsFrameBreak(breaks[0]!), /\[GATE-ERROR\] WS-FRAME-REMOVED/)
  })

  test('blocks deleting a field on inbound or outbound WS frames (including nested array items)', () => {
    const curr = cloneSnapshot(SAMPLE_BASE)
    const outProps = curr.frames['outbound:outbound.demo']!.schema.properties as Record<
      string,
      Record<string, unknown>
    >
    Reflect.deleteProperty(outProps, 'count')
    const itemProps = (outProps.items!.items as Record<string, unknown>).properties as Record<
      string,
      unknown
    >
    Reflect.deleteProperty(itemProps, 'id')

    const inProps = curr.frames['inbound:inbound.demo']!.schema.properties as Record<string, unknown>
    Reflect.deleteProperty(inProps, 'mode')

    const breaks = diffWsFramesSnapshots(SAMPLE_BASE, curr)
    assert.deepEqual(
      breaks.map((b) => [b.rule, b.frame, b.path]),
      [
        ['WS-FRAME-FIELD-REMOVED', 'inbound:inbound.demo', '$.mode'],
        ['WS-FRAME-FIELD-REMOVED', 'outbound:outbound.demo', '$.count'],
        ['WS-FRAME-FIELD-REMOVED', 'outbound:outbound.demo', '$.items[].id'],
      ],
    )
  })

  test('blocks downgrading a required outbound field to optional', () => {
    const curr = cloneSnapshot(SAMPLE_BASE)
    curr.frames['outbound:outbound.demo']!.schema.required = ['type', 'items'] // dropped 'status'
    const breaks = diffWsFramesSnapshots(SAMPLE_BASE, curr)
    assert.deepEqual(
      breaks.map((b) => [b.rule, b.frame, b.path]),
      [['WS-FRAME-FIELD-MADE-OPTIONAL', 'outbound:outbound.demo', '$.status']],
    )
  })

  test('blocks adding a required field or promoting optional field to required', () => {
    const curr = cloneSnapshot(SAMPLE_BASE)
    const inSchema = curr.frames['inbound:inbound.demo']!.schema
    ;(inSchema.properties as Record<string, unknown>).tenantId = { type: 'string' }
    inSchema.required = ['type', 'text', 'mode', 'tenantId']

    const outSchema = curr.frames['outbound:outbound.demo']!.schema
    ;(outSchema.properties as Record<string, unknown>).mandatoryExtra = { type: 'boolean' }
    outSchema.required = ['type', 'status', 'items', 'mandatoryExtra']

    const breaks = diffWsFramesSnapshots(SAMPLE_BASE, curr)
    assert.deepEqual(
      breaks.map((b) => [b.rule, b.frame, b.path]),
      [
        ['WS-FRAME-REQUIRED-FIELD-ADDED', 'inbound:inbound.demo', '$.tenantId'],
        ['WS-FRAME-FIELD-MADE-REQUIRED', 'inbound:inbound.demo', '$.mode'],
        ['WS-FRAME-REQUIRED-FIELD-ADDED', 'outbound:outbound.demo', '$.mandatoryExtra'],
      ],
    )
  })

  test('blocks deleting an enum value, narrowing a type, or dropping a union branch', () => {
    const curr = cloneSnapshot(SAMPLE_BASE)
    const outProps = curr.frames['outbound:outbound.demo']!.schema.properties as Record<
      string,
      Record<string, unknown>
    >
    outProps.status = { anyOf: [{ const: 'running', type: 'string' }] } // dropped 'done'
    outProps.count = { type: 'integer', minimum: 0 } // narrowed number -> integer

    // Collapse union to only 1 branch
    const unionBranches = curr.frames['runtime:outbound.demo_union']!.schema.anyOf as Record<
      string,
      unknown
    >[]
    curr.frames['runtime:outbound.demo_union']!.schema = unionBranches[0]!

    const breaks = diffWsFramesSnapshots(SAMPLE_BASE, curr)
    assert.deepEqual(
      breaks.map((b) => [b.rule, b.frame, b.path]),
      [
        ['WS-FRAME-TYPE-NARROWED', 'outbound:outbound.demo', '$.count'],
        ['WS-FRAME-ENUM-VALUE-REMOVED', 'outbound:outbound.demo', '$.status'],
        ['WS-FRAME-UNION-BRANCH-REMOVED', 'runtime:outbound.demo_union', '$|1'],
      ],
    )
  })

  test('blocks tightening inbound bounds and relaxing outbound bounds on real snapshot', () => {
    const realBase = serializeWsFramesSnapshot()

    // 1. Delete `status` field from runtime:outbound.control.session_repo_status
    const deletedField = cloneSnapshot(realBase)
    const repoProps = deletedField.frames['runtime:outbound.control.session_repo_status']!.schema
      .properties as Record<string, unknown>
    Reflect.deleteProperty(repoProps, 'status')
    const b1 = diffWsFramesSnapshots(realBase, deletedField)
    assert.deepEqual(
      b1.map((b) => [b.rule, b.frame, b.path]),
      [['WS-FRAME-FIELD-REMOVED', 'runtime:outbound.control.session_repo_status', '$.status']],
    )

    // 2. Tighten inbound constraint on inbound:inbound.prompt_queue.enqueue (agentId minLength 1 -> 5)
    const tightened = cloneSnapshot(realBase)
    const enqProps = tightened.frames['inbound:inbound.prompt_queue.enqueue']!.schema
      .properties as Record<string, Record<string, unknown>>
    enqProps.agentId!.minLength = 5
    const b2 = diffWsFramesSnapshots(realBase, tightened)
    assert.deepEqual(
      b2.map((b) => [b.rule, b.frame, b.path]),
      [['WS-FRAME-CONSTRAINT-TIGHTENED', 'inbound:inbound.prompt_queue.enqueue', '$.agentId']],
    )

    // 3. Relax outbound constraint on outbound:outbound.turn_usage (usage.totalTokens minimum 0 -> removed)
    const relaxed = cloneSnapshot(realBase)
    const usageProps = (
      relaxed.frames['outbound:outbound.turn_usage']!.schema.properties as Record<
        string,
        Record<string, unknown>
      >
    ).usage!.properties as Record<string, Record<string, unknown>>
    Reflect.deleteProperty(usageProps.totalTokens!, 'minimum')
    const b3 = diffWsFramesSnapshots(realBase, relaxed)
    assert.deepEqual(
      b3.map((b) => [b.rule, b.frame, b.path]),
      [['WS-FRAME-CONSTRAINT-RELAXED', 'outbound:outbound.turn_usage', '$.usage.totalTokens']],
    )
  })

  test('detects snapshot drift vs live framesSchema export', async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ws-compat-drift-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(path.join(dir, 'ws-snap.json'), '{"schema":1,"frames":{}}\n')

    const res = await checkWsFramesCompat({
      root: dir,
      snapshotRel: 'ws-snap.json',
      liveSnapshot: SAMPLE_BASE,
    })
    assert.equal(res.snapshotSynced, false)
    assert.deepEqual(
      res.breaks.map((b) => b.rule),
      ['WS-FRAME-SNAPSHOT-DRIFT'],
    )
  })
})

describe('check-ws-frames-compat: additive evolution (green)', () => {
  test('allows adding optional fields, enum values, union branches, and brand new frames', () => {
    const curr = cloneSnapshot(SAMPLE_BASE)

    // Optional field on inbound + new enum value
    const inProps = curr.frames['inbound:inbound.demo']!.schema.properties as Record<
      string,
      Record<string, unknown>
    >
    inProps.clientTraceTag = { type: 'string' }
    inProps.mode = {
      anyOf: [
        { const: 'fast', type: 'string' },
        { const: 'deep', type: 'string' },
        { const: 'auto', type: 'string' },
      ],
    }

    // Optional field on outbound
    const outProps = curr.frames['outbound:outbound.demo']!.schema.properties as Record<
      string,
      unknown
    >
    outProps.extraBadge = { type: 'string' }

    // New union branch on runtime:outbound.demo_union
    const unionBranches = curr.frames['runtime:outbound.demo_union']!.schema.anyOf as Record<
      string,
      unknown
    >[]
    unionBranches.push({
      type: 'object',
      required: ['type', 'phase'],
      properties: {
        type: { const: 'outbound.demo_union', type: 'string' },
        phase: { const: 'paused', type: 'string' },
      },
    })

    // Brand new WS frame type (ignored as no-op by legacy clients)
    curr.frames['runtime:sys.new_future_signal'] = {
      direction: 'outbound',
      frameType: 'sys.new_future_signal',
      source: 'framesSchema.ts',
      schema: {
        type: 'object',
        required: ['type'],
        properties: { type: { const: 'sys.new_future_signal', type: 'string' } },
      },
    }

    assert.deepEqual(diffWsFramesSnapshots(SAMPLE_BASE, curr), [])
  })

  test('passes when snapshot file matches live export', async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ws-compat-ok-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(path.join(dir, 'ws-snap.json'), formatWsSnapshotJson(SAMPLE_BASE))

    const res = await checkWsFramesCompat({
      root: dir,
      snapshotRel: 'ws-snap.json',
      liveSnapshot: SAMPLE_BASE,
    })
    assert.equal(res.snapshotSynced, true)
    assert.deepEqual(res.breaks, [])
  })

  test('repo ws-frames-snapshot.json is in sync with live framesSchema.ts', async () => {
    const res = await checkWsFramesCompat({ root: ROOT })
    assert.equal(res.snapshotSynced, true)
    assert.deepEqual(res.breaks, [])
    assert.ok(res.frameCount >= 35, `expected >= 35 WS frame contracts, got ${res.frameCount}`)
  })
})
