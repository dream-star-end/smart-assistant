import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import {
  computeSchemaFilteredArgsSha256,
  computeToolIdempotencyKey,
  type ToolCallEnvelope,
} from '@openclaude/protocol'
import { assertBoundedTruncationReceipt } from '@openclaude/protocol/ocp'
import {
  CAPABILITY_TOKEN_PREFIX,
  SCOPED_CAPABILITY_TOKEN_PREFIX,
  type SpilledBlobRefOutput,
} from '../execEnv/index.js'
import {
  classifyPiOcpError,
  classifyPiTurnError,
  classifyPiUnavailable,
} from '../engine/piHelpers.js'
import {
  TerminalSession,
  classifyRelayOcpError,
  classifyRelayTerminalCode,
  type TerminalEvidence,
} from '../engine/relayTerminalClassifier.js'
import { GatewayToolBrokerRuntime } from '../toolBrokerRuntime.js'

const OCP_CLASSES = new Set(['PERMANENT', 'RETRYABLE', 'REAUTH', 'RESYNC'])

function makeCallEnvelope(
  leaseId: string,
  turnId: string,
  callId: string,
  canonicalName: string,
  args: Record<string, unknown> = {},
): ToolCallEnvelope {
  const argsSha256 = computeSchemaFilteredArgsSha256(args, null)
  return {
    schemaVersion: 1,
    leaseId,
    turnId,
    callId,
    idempotencyKey: computeToolIdempotencyKey(leaseId, turnId, callId),
    canonicalName,
    arguments: args,
    argsSha256,
    attestation: {
      kind: 'gateway_signed_grant',
      argsSha256,
      observedAt: new Date(1_700_000_000_000).toISOString(),
    },
  }
}

async function createRuntimeFixture(
  t: TestContext,
  opts: { nowMs?: () => number; maxInlinePayloadBytes?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'ocp-live-cutover-'))
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: dir,
    walDir: join(dir, 'wal'),
    credDir: join(dir, 'creds'),
    registerDefaultMcpTools: false,
    maxInlinePayloadBytes: opts.maxInlinePayloadBytes ?? 64,
    clock: opts.nowMs ?? (() => 1_700_000_000_000),
  })
  t.after(async () => {
    runtime.dispose()
    await new Promise((r) => setTimeout(r, 20))
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, runtime }
}

describe('OCP-04/05 ToolBroker live cutover', () => {
  it('enforces occap1 capability tokens, epoch fencing, revocation, tampering, tool binding, and preserves octk1', async (t) => {
    let nowMs = 1_700_000_000_000
    const { runtime } = await createRuntimeFixture(t, { nowMs: () => nowMs })
    let echoExecutions = 0
    let otherExecutions = 0

    runtime.registerTool({
      canonicalName: 'ocp.echo',
      description: 'Read-only echo test tool',
      readOnly: true,
      handler: (args) => {
        echoExecutions += 1
        return { echoed: String(args.msg ?? '') }
      },
    })
    runtime.registerTool({
      canonicalName: 'ocp.other',
      description: 'Second test tool for capability binding check',
      readOnly: true,
      handler: () => {
        otherExecutions += 1
        return 'other-ran'
      },
    })

    const sessionKey = 'sess-ocp04-live'
    const issued = runtime.issueOcpCapabilityToken({ sessionKey, toolName: 'ocp.echo', ttlSec: 60 })
    assert.ok(issued.token.startsWith(`${CAPABILITY_TOKEN_PREFIX}.`))
    assert.equal(issued.leaseEpoch, '1')
    assert.equal(issued.capabilityRef, 'ocp.echo@1.0.0')

    const invokeWith = (
      token: string,
      lease: { leaseId: string; fencingToken: string; brainGen: number },
      sk: string,
      turnId: string,
      callId: string,
      tool: string,
      args: Record<string, unknown> = {},
    ) =>
      runtime.handleInvokeRequest({
        capabilityToken: token,
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken,
        brainGen: lease.brainGen,
        sessionKey: sk,
        call: makeCallEnvelope(lease.leaseId, turnId, callId, tool, args),
      })

    // 1. Valid occap1 token succeeds
    const okRes = await invokeWith(issued.token, issued.lease, sessionKey, 'turn-1', 'call-occap-ok', 'ocp.echo', { msg: 'hello-occap1' })
    assert.equal(okRes.status, 200)
    assert.equal(okRes.body.ok, true)
    assert.equal(echoExecutions, 1)

    // 2. Legacy octk1.* single-use token continues to work identically
    const legacy = runtime.issueSingleUseCapabilityToken({ sessionKey, callId: 'call-octk-ok', toolName: 'ocp.echo' })
    assert.ok(legacy.token.startsWith(`${SCOPED_CAPABILITY_TOKEN_PREFIX}.`))
    const legacyRes = await invokeWith(legacy.token, legacy.lease, sessionKey, 'turn-1', 'call-octk-ok', 'ocp.echo', { msg: 'hello-octk1' })
    assert.equal(legacyRes.status, 200)
    assert.equal(echoExecutions, 2)

    // 3. Tool binding mismatch -> 0 execution
    const mismatchRes = await invokeWith(issued.token, issued.lease, sessionKey, 'turn-1', 'call-mismatch', 'ocp.other')
    assert.equal(mismatchRes.status, 403)
    assert.equal(mismatchRes.body.errorCode, 'CAPABILITY_TOKEN_TOOL_MISMATCH')
    assert.equal(otherExecutions, 0)

    // 4. Tampered signature -> 0 execution
    const tampered = `${issued.token.slice(0, -1)}${issued.token.endsWith('A') ? 'B' : 'A'}`
    const tamperedRes = await invokeWith(tampered, issued.lease, sessionKey, 'turn-1', 'call-tampered', 'ocp.echo')
    assert.equal(tamperedRes.status, 403)
    assert.equal(tamperedRes.body.errorCode, 'CAPABILITY_TOKEN_SIGNATURE_INVALID')
    assert.equal(echoExecutions, 2)

    // 5. Stale lease_epoch after brain rebind -> EPOCH_FENCED, 0 execution
    const rebound = await runtime.rebindSessionBrain(sessionKey, 2)
    assert.equal(rebound.brainGen, 2)
    const staleRes = await invokeWith(issued.token, rebound, sessionKey, 'turn-2', 'call-stale-epoch', 'ocp.echo')
    assert.equal(staleRes.status, 403)
    assert.equal(staleRes.body.errorCode, 'CAPABILITY_TOKEN_EPOCH_FENCED')
    assert.equal(echoExecutions, 2)

    // 6. Explicit revocation blocks with 0 execution
    const epoch2 = runtime.issueOcpCapabilityToken({ sessionKey, toolName: 'ocp.echo', ttlSec: 30 })
    assert.equal(epoch2.leaseEpoch, '2')
    assert.equal(runtime.revokeOcpCapabilityLease(sessionKey), true)
    const revokedRes = await invokeWith(epoch2.token, rebound, sessionKey, 'turn-2', 'call-revoked', 'ocp.echo')
    assert.equal(revokedRes.status, 403)
    assert.equal(revokedRes.body.errorCode, 'CAPABILITY_TOKEN_REVOKED')
    assert.equal(echoExecutions, 2)

    // 7. Expired token on fresh session -> CAPABILITY_TOKEN_EXPIRED, 0 execution
    const freshSession = 'sess-ocp04-expiry'
    const shortLived = runtime.issueOcpCapabilityToken({ sessionKey: freshSession, toolName: 'ocp.echo', ttlSec: 5 })
    nowMs += 6_000
    const expiredRes = await invokeWith(shortLived.token, shortLived.lease, freshSession, 'turn-3', 'call-expired', 'ocp.echo')
    assert.equal(expiredRes.status, 403)
    assert.equal(expiredRes.body.errorCode, 'CAPABILITY_TOKEN_EXPIRED')
    assert.equal(echoExecutions, 2)
  })

  it('spills oversized multi-byte UTF-8 tool output losslessly to ArtifactStore with artifactRef + blob_ref compatibility', async (t) => {
    const { runtime } = await createRuntimeFixture(t, { maxInlinePayloadBytes: 24 })
    const fullUtf8Output = `A中🙂-head-${'无损制品落盘🚀测试'.repeat(8)}-tail-终`
    const fullBytes = Buffer.byteLength(fullUtf8Output, 'utf8')
    assert.ok(fullBytes > 24)

    runtime.registerTool({
      canonicalName: 'ocp.large_utf8',
      description: 'Returns oversized multi-byte UTF-8 text',
      readOnly: true,
      handler: () => fullUtf8Output,
    })

    const sessionKey = 'sess-ocp05-spill'
    const cap = runtime.issueOcpCapabilityToken({ sessionKey, toolName: 'ocp.large_utf8', ttlSec: 60 })
    const invokeRes = await runtime.handleInvokeRequest({
      capabilityToken: cap.token,
      leaseId: cap.lease.leaseId,
      fencingToken: cap.lease.fencingToken,
      brainGen: cap.lease.brainGen,
      sessionKey,
      call: makeCallEnvelope(cap.lease.leaseId, 'turn-spill', 'call-spill-1', 'ocp.large_utf8'),
    })

    assert.equal(invokeRes.status, 200)
    const envelope = invokeRes.body.result as { status: string; spilledBlobId?: string; output: SpilledBlobRefOutput }
    assert.equal(envelope.status, 'ok')
    assert.equal(envelope.output.type, 'blob_ref')
    assert.equal(envelope.output.blobId, envelope.spilledBlobId)
    assert.equal(envelope.output.bytes, fullBytes)
    assert.ok(envelope.output.artifactRef?.startsWith('sha256:'))
    assert.ok(envelope.output.truncationReceipt)
    assertBoundedTruncationReceipt(envelope.output.truncationReceipt)
    assert.equal(envelope.output.truncationReceipt.truncated, true)
    assert.equal(envelope.output.truncationReceipt.total, fullBytes)
    assert.ok(envelope.output.preview)
    assert.ok(!envelope.output.preview.includes('\uFFFD'), 'UTF-8 boundary must never split multi-byte characters')
    assert.ok(Buffer.byteLength(envelope.output.preview, 'utf8') <= 24)

    // Lossless read-back via ArtifactStore (`readArtifactText` / `readArtifact`)
    assert.equal(await runtime.readArtifactText(envelope.output.artifactRef!), fullUtf8Output)
    assert.equal((await runtime.readArtifact(envelope.output.artifactRef!)).byteLength, fullBytes)

    // Legacy `readSpilledBlobVerifiedAsync` and MCP `handleSpillRead` remain 100% compatible
    const verifiedBlob = await runtime.server.readSpilledBlobVerifiedAsync(envelope.output)
    assert.equal(Buffer.from(verifiedBlob.bytes).toString('utf8'), fullUtf8Output)

    const mcpToken = runtime.issueTurnMcpToken({ sessionKey, turnId: 'turn-spill' })
    const spillSlice = await runtime.handleSpillRead(mcpToken.token, {
      blobId: envelope.output.blobId,
      sha256: envelope.output.sha256,
    })
    assert.equal(spillSlice.status, 200)
    assert.equal(spillSlice.body.ok, true)
    if (spillSlice.body.ok) {
      assert.equal(typeof spillSlice.body.contentBase64, 'string')
      assert.equal(Buffer.from(spillSlice.body.contentBase64!, 'base64').toString('utf8'), fullUtf8Output)
    }
  })
})

describe('OCP-03 multi-engine error classification cutover (Pi + Claude/Cursor Sand Relay)', () => {
  it('classifies Pi engine errors into all 4 OCP-03 terminal classes with zero other/unknown buckets', () => {
    const stale = classifyPiOcpError('Session found in different project: /tmp/x. Fork this session into current directory? [y/N] Aborted.')
    assert.equal(stale.errorClass, 'RESYNC')
    assert.equal(stale.recommendedAction, 'resync_and_relaunch')

    const auth = classifyPiOcpError('401 Unauthorized: token expired, please run /login')
    assert.equal(auth.errorClass, 'REAUTH')
    assert.equal(classifyPiUnavailable('401 Unauthorized: token expired'), 'auth')

    const quota = classifyPiOcpError('429 RESOURCE_EXHAUSTED: reached your monthly allowance. Switch to a Gemini API key')
    assert.equal(quota.errorClass, 'RETRYABLE')
    assert.equal(classifyPiUnavailable('429 RESOURCE_EXHAUSTED: reached your monthly allowance'), 'quota')

    const unclassified = classifyPiOcpError('completely novel pi runtime anomaly without known pattern')
    assert.equal(unclassified.errorClass, 'PERMANENT')
    assert.ok(OCP_CLASSES.has(unclassified.errorClass))
    assert.ok(!/^(?:other|unknown)$/i.test(unclassified.reasonCode))

    assert.equal(
      classifyPiTurnError({ errorDetail: null, interrupted: true, interruptReason: 'user', errorKindOverride: null, errorClassOverride: null })?.errorClass,
      'PERMANENT',
    )
    assert.equal(
      classifyPiTurnError({ errorDetail: 'stream idle', interrupted: false, interruptReason: null, errorKindOverride: null, errorClassOverride: 'upstream_timeout' })?.errorClass,
      'RETRYABLE',
    )
  })

  it('classifies Claude / Cursor Sand relay errors across all 4 OCP-03 states on live TerminalSession', async () => {
    const usageState = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usageSeen: false }
    const cases: Array<{ err: unknown; expectedClass: string; expectedLegacy: string }> = [
      { err: new Error('LEASE_EPOCH_MISMATCH: stale lease epoch'), expectedClass: 'RESYNC', expectedLegacy: 'CURSOR_SAND_UPSTREAM_ERROR' },
      { err: 'CURSOR_SAND_AUTH_HTTP_401: invalid jwt', expectedClass: 'REAUTH', expectedLegacy: 'CURSOR_SAND_AUTH_HTTP_401' },
      { err: new Error('CURSOR_SAND_UPSTREAM_STALLED'), expectedClass: 'RETRYABLE', expectedLegacy: 'CURSOR_SAND_UPSTREAM_STALLED' },
      { err: new Error('unrecognized proprietary upstream fault'), expectedClass: 'PERMANENT', expectedLegacy: 'CURSOR_SAND_UPSTREAM_ERROR' },
    ]

    for (const c of cases) {
      assert.equal(classifyRelayTerminalCode(c.err), c.expectedLegacy)
      const direct = classifyRelayOcpError(c.err)
      assert.equal(direct.errorClass, c.expectedClass)
      assert.ok(OCP_CLASSES.has(direct.errorClass))

      const emitted: TerminalEvidence[] = []
      const term = new TerminalSession(async (ev) => { emitted.push(ev) })
      await term.notifyCatch(usageState, c.err)
      assert.equal(emitted.length, 1)
      assert.equal(emitted[0]?.outcome, 'failed')
      assert.equal(emitted[0]?.terminalCode, c.expectedLegacy)
      assert.equal(emitted[0]?.ocpErrorClass, c.expectedClass)
      assert.ok(emitted[0]?.ocpReasonCode)
      assert.ok(emitted[0]?.ocpRecommendedAction)
    }
  })
})
