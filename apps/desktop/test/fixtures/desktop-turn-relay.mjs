// Bundle only this simulated upstream on the Linux build worker. This keeps
// Windows tests independent of workspace dependencies without copying signing
// logic or including a fixture, a signing key or an alternate entry in the app.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  MODEL_AUTHORITY_FIELD, authoritySigningInput, encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope, turnLeaseSigningInput,
} from '../../../../packages/protocol/src/modelAuthority.ts'
import { REMOTE_DRIVER_BACKEND } from '../../../../packages/protocol/src/remotePool/backend.ts'
import { remoteCanonicalSha256 } from '../../../../packages/protocol/src/remotePool/canonical.ts'
import { REMOTE_DRIVER_PROTOCOL_VERSION } from '../../../../packages/protocol/src/remotePool/events.ts'
import { SERVER_AUTHORED_PATH } from '../../../../packages/protocol/src/internalRoutes.ts'
import { LOSSLESS_TURN_TAPE_VERSION } from '../../../../packages/protocol/src/losslessTurnTape.ts'

const model = 'antigravity-gemini-helium-remote'
const nativeSessionId = 'desktop-smoke'
const engine = 'antigravity'
const digest = 'a'.repeat(64)
const id = () => randomUUID().replaceAll('-', '')

export function createTurnRelay({ sessionId, calls, replyText, verifyStaged }) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const authorityKeyring = 'fixture:' + publicKey.export({ format: 'jwk' }).x
  const requestId = id()
  const authorityTurnId = id()
  const backend = {
    version: REMOTE_DRIVER_PROTOCOL_VERSION, engineId: engine, authorityEngine: engine,
    driverId: engine, driverVersion: '1.0.0', sessionKey: 'agent:main:webchat:dm:' + sessionId,
    operationId: randomUUID(), generation: '1', profileId: 'default', authEpoch: digest,
  }
  const identity = {
    version: backend.version, backendKind: REMOTE_DRIVER_BACKEND, engineId: engine,
    driverId: engine, driverVersion: backend.driverVersion, driverDigest: digest,
    operationId: backend.operationId, runId: randomUUID(), uid: '42', containerDbId: '7',
    dockerId: digest, sessionKey: backend.sessionKey, canonicalModel: model,
    upstreamModel: 'gemini-helium', profileId: backend.profileId, authEpoch: backend.authEpoch,
  }
  const binding = {
    ...identity, ...backend, coreDigest: digest, probeFingerprint: digest, manifestSha256: digest,
    capability: digest, expiresAt: Date.now() + 600_000,
  }

  function message(connectionChallenge) {
    const issuedAt = Date.now()
    const common = {
      v: 1, keyId: 'fixture', uid: 42, containerId: 7, authorityTurnId, connectionChallenge,
      canonicalModel: model, securityEpoch: 1, issuedAt,
    }
    const payload = {
      ...common, billingRequestId: requestId, engine, expiresAt: issuedAt + 120_000,
      executionBackend: { ...backend, kind: REMOTE_DRIVER_BACKEND }, executionRevision: 'rev-1',
      executionDescriptor: {
        capabilityProfile: {}, capabilitySchemaVersion: 1, contextWindow: 200_000,
        supportsVision: true, supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
    }
    const lease = { ...common, expiresAt: issuedAt + 600_000 }
    return {
      type: 'inbound.message', model, requestId, collabMode: 'swarm', effortLevel: 'xhigh',
      [MODEL_AUTHORITY_FIELD]: {
        authority: encodeAuthorityEnvelope(payload, sign(null, authoritySigningInput(payload), privateKey)),
        lease: encodeTurnLeaseEnvelope(lease, sign(null, turnLeaseSigningInput(lease), privateKey)),
      },
      channel: 'webchat', agentId: 'main', _workspaceMode: 'isolated_v1', _chatProjectId: 'example',
      peer: { kind: 'dm', id: sessionId }, content: { text: 'hi', media: [] },
      idempotencyKey: 'web:m-desktop-smoke:0', clientMessageId: 'm-desktop-smoke', ts: Date.now(),
    }
  }

  const frames = []
  const push = frame => frames.push({ seq: frames.length + 1, frame })
  let admitted, pending, started = false, completed = 0, received = false
  function advance() {
    if (completed === calls.length) {
      const countersFinal = { inputTokens: 100, outputTokens: 20 }
      const receipt = {
        ...identity, authorityTurnId, turnKey: admitted.turnKey, requestId, nativeSessionId,
        terminalId: 'term-' + authorityTurnId, usageSemantics: 'per_turn_delta', usageMode: 'per_turn',
        countersBaseline: null, countersFinal, usage: { ...countersFinal, cacheReadTokens: 0, cacheWriteTokens: 0 },
        status: 'success', nativeStatus: 'success', rawEvidenceDigest: digest, semanticDigest: digest,
        provenance: { generation: backend.generation, manifestHash: digest, coreDigest: digest, probeFingerprint: digest },
        receiptDigest: digest,
      }
      push({ kind: 'presentation', item: { kind: 'text_delta', text: replyText } })
      push({ kind: 'turn_settled', receipt, outcome: { kind: 'completed' } })
      return
    }
    const { name, args } = calls[completed]
    const seq = completed + 1
    const call = { callId: 'smoke-' + seq, name, arguments: args, argsHash: remoteCanonicalSha256(args) }
    push({
      kind: 'security',
      event: {
        protocolVersion: backend.version, operationId: backend.operationId, generation: backend.generation,
        profileId: backend.profileId, authEpoch: backend.authEpoch, authorityTurnId, nativeSessionId, seq,
        driverId: engine, driverVersion: backend.driverVersion,
        rawFrameRef: { channel: 'native', frameSeq: seq, sha256: digest },
        payload: { kind: 'toolCallObserved', phase: 'started', ...call },
      },
    })
    pending = { rpcId: seq, nativeSessionId, server: 'ocbridge', ...call }
  }

  // A tool result is not a delivered turn. Check the master-facing upload
  // separately, including its disk-backed receipt before acknowledging it.
  let tape, parts = 0, finalized = false
  function acknowledgeTape(body) {
    assert.equal(body.sessionId, sessionId)
    assert.equal(body.status, 'completed')
    assert.ok(!finalized, 'unexpected second upload after finalize')
    if (!tape) {
      assert.equal(body.action, 'visible')
      assert.ok(body.tapeId && Number.isInteger(body.partCount) && body.partCount > 0)
      assert.ok(body.settlement.text.includes(replyText))
      verifyStaged()
      tape = { id: body.tapeId, count: body.partCount }
      return { ok: true, visible: true, settlementHandoff: true }
    }
    assert.equal(body.tapeId, tape.id)
    assert.equal(body.partCount, tape.count)
    if (body.action === 'part') {
      assert.equal(body.partIndex, parts)
      assert.ok(parts < tape.count && body.data)
      parts++
      return { ok: true }
    }
    assert.equal(body.action, 'finalize')
    assert.equal(parts, tape.count)
    assert.ok(body.settlement.text.includes(replyText))
    verifyStaged()
    finalized = true
    return { ok: true, recordCount: 1, settlementHandoff: true }
  }

  async function handle(url, body) {
    if (url === SERVER_AUTHORED_PATH && body.protocolVersion === LOSSLESS_TURN_TAPE_VERSION) {
      return acknowledgeTape(body)
    }
    if (url.endsWith('/binding')) return { ok: true, binding, authorityKeyring: { version: 1, keyring: authorityKeyring } }
    if (url.endsWith('/baseline')) return { ok: true, seq: 0 }
    if (url.endsWith('/admit')) {
      assert.ok(!admitted, 'a single first turn must not be admitted twice')
      const tools = body.catalog.tools.map(tool => tool.name)
      for (const name of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']) assert.ok(tools.includes(name), name)
      assert.equal(tools.includes('Computer'), calls.some(call => call.name === 'Computer'), 'Computer tool availability')
      const { authority, lease, turnKey } = body
      admitted = { authority, lease, turnKey }
      return { ok: true, ready: true, seq: 0, nativeSessionId }
    }
    if (url.endsWith('/command')) {
      if (body.command.kind === 'newTurn') {
        assert.ok(admitted && !started, 'single newTurn after admit')
        started = true
        advance()
      }
      return { ok: true, accepted: true }
    }
    if (url.endsWith('/poll')) return { ok: true, frames: frames.filter(f => f.seq > body.afterSeq) }
    if (url.endsWith('/tool/next')) {
      if (!pending) {
        await delay(30)
        return { ok: true }
      }
      const request = pending
      pending = undefined
      return { ok: true, ...admitted, request }
    }
    if (url.endsWith('/tool/result')) {
      assert.equal(body.callId, 'smoke-' + (completed + 1))
      assert.ok(!received)
      calls[completed].check(body.result)
      received = true
      return { ok: true, callId: body.callId }
    }
    if (url.endsWith('/tool/ack')) {
      assert.equal(body.callId, 'smoke-' + (completed + 1))
      assert.ok(received)
      received = false
      completed++
      advance()
      return { ok: true }
    }
    if (url.includes('/remote-relay/')) return { ok: true, appStopped: true, remoteStopped: true }
    return { ok: true, seq: 1, slots: [], promptPolicy: { schemaVersion: 1, profile: null },
      identityCompat: { schema: 1, userId: '42', profiles: [] } }
  }

  return {
    authorityKeyring, message, handle,
    progress: () => ({ admitted: Boolean(admitted), started, completed, pending: pending?.name,
      visible: Boolean(tape), parts, finalized }),
    verify() {
      assert.ok(admitted && started)
      assert.equal(completed, calls.length)
      assert.ok(finalized, 'missing durable finalization before final')
    },
  }
}
