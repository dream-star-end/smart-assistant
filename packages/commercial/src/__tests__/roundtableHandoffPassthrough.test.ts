import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { snapshotAdmissionRequest } from '../dispatch/admissionRestartRecovery.js'
import {
  isLeftoverHotWsFrame,
  parseLeftoverHotWsPayload,
  parsePromptQueueDispatchRequest,
} from '../ws/bridge/wireHelpers.js'
import { PROMPT_QUEUE_DISPATCH_REQUEST_TYPE } from '../ws/promptQueueDispatchTypes.js'

describe('commercial roundtableHandoff allowlist & sanitization', () => {
  const validHandoff = {
    roundtableId: 'rt_abc123',
    title: '架构评审决议',
    resolutionPath: '/workspace/roundtable/resolution-rt_abc123.md',
    transcriptPath: '/workspace/roundtable/transcript-rt_abc123.md',
    summary: '采用模块化方案',
    targetMode: 'swarm' as const,
  }

  it('preserves valid roundtableHandoff and drops invalid traversal payload in admissionRestartRecovery', () => {
    const baseFrame = {
      type: 'inbound.message',
      idempotencyKey: 'idem-1',
      channel: 'webchat',
      peer: { id: 'sess-1', kind: 'dm' },
      agentId: 'main',
      clientMessageId: 'cmid-1',
      content: { text: '执行决议' },
      ts: Date.now(),
    }

    const snapOk = snapshotAdmissionRequest({ ...baseFrame, roundtableHandoff: validHandoff })
    const decodedOk = JSON.parse(Buffer.from(snapOk.wireBase64, 'base64').toString('utf8')) as {
      roundtableHandoff?: typeof validHandoff
    }
    assert.deepEqual(decodedOk.roundtableHandoff, validHandoff)

    const snapBad = snapshotAdmissionRequest({
      ...baseFrame,
      roundtableHandoff: { ...validHandoff, resolutionPath: '../etc/passwd' },
    })
    const decodedBad = JSON.parse(Buffer.from(snapBad.wireBase64, 'base64').toString('utf8')) as Record<
      string,
      unknown
    >
    assert.equal('roundtableHandoff' in decodedBad, false)
  })

  it('parses valid roundtableHandoff in prompt queue dispatch request and rejects traversal payload', () => {
    const makeReq = (roundtableHandoff: unknown) => ({
      type: PROMPT_QUEUE_DISPATCH_REQUEST_TYPE,
      grantId: '11111111-2222-3333-4444-555555555555',
      owner: {
        sessionKey: 'agent:main:webchat:dm:sess-1',
        clientSessionId: 'sess-1',
        agentId: 'main',
        peer: { id: 'sess-1', kind: 'dm' },
      },
      claim: {
        epoch: '1',
        claimToken: 'a'.repeat(64),
      },
      item: {
        itemId: 'pq-item-1',
        clientMessageId: 'cmid-pq-1',
        contentHash: 'b'.repeat(64),
        content: { text: '按决议执行' },
        requestedExecution: {
          agentId: 'main',
          collabMode: 'swarm',
          roundtableHandoff,
        },
      },
    })

    const parsedOk = parsePromptQueueDispatchRequest(makeReq(validHandoff))
    assert.ok(parsedOk)
    assert.deepEqual(parsedOk.item.requestedExecution.roundtableHandoff, validHandoff)

    const parsedBad = parsePromptQueueDispatchRequest(
      makeReq({ ...validHandoff, resolutionPath: '../../outside.md' }),
    )
    assert.equal(parsedBad, null)
  })

  it('allows paused-state roundtable swarm_snapshot and concluded summary frames without clientMessageId while keeping normal leftover guard', () => {
    const rtLiveSnapshot = {
      type: 'outbound.message',
      isFinal: false,
      blocks: [
        {
          kind: 'swarm_snapshot',
          blockId: 'rt-rt_1',
          snapshot: { boardMode: 'roundtable', roundtable: { stage: 'paused_for_user' } },
        },
      ],
    }
    assert.equal(isLeftoverHotWsFrame(rtLiveSnapshot), false)
    assert.equal(parseLeftoverHotWsPayload(JSON.stringify(rtLiveSnapshot)), false)

    const rtConcludedFinal = {
      type: 'outbound.message',
      isFinal: true,
      blocks: [
        {
          kind: 'swarm_snapshot',
          blockId: 'rt-rt_1',
          snapshot: { boardMode: 'roundtable', roundtable: { stage: 'concluded' } },
        },
        { kind: 'text', text: '**圆桌讨论已达成决议**' },
      ],
    }
    assert.equal(isLeftoverHotWsFrame(rtConcludedFinal), false)
    assert.equal(parseLeftoverHotWsPayload(JSON.stringify(rtConcludedFinal)), false)

    // Non-roundtable frames without cmid remain blocked as leftover
    assert.equal(
      isLeftoverHotWsFrame({
        type: 'outbound.message',
        isFinal: false,
        blocks: [{ kind: 'text', text: 'stale leftover text' }],
      }),
      true,
    )
    assert.equal(
      isLeftoverHotWsFrame({
        type: 'outbound.message',
        isFinal: false,
        blocks: [{ kind: 'swarm_snapshot', snapshot: { boardMode: 'swarm' } }],
      }),
      true,
    )
    assert.equal(isLeftoverHotWsFrame({ type: 'outbound.error' }), true)
  })
})
