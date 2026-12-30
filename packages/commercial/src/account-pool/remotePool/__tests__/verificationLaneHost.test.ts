import '../../../__tests__/helpers/selfhostRemoteModels.js'
import { installMasterRemotePoolPorts } from '../../../bootstrap/remotePoolBindings.js'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { remoteLaneStopProofs } from '@openclaude/gateway/cc5-container-runtime'
import { remoteCanonicalSha256 } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { verificationTurnRequestId } from '../driftCoordinator.js'
import { commissionPort, probePort, recoveryPort, verificationPort } from '../masterPorts.js'
import type { VerificationSubLaneHandle, VerificationTurnResult } from '../verificationCases.js'
import { createSubLaneOperations, openVerificationWorkerSession, resolveVerificationTurnOutcome } from '../verificationLaneHost.js'
import type { VerificationWorkerController } from '../verificationTypes.js'
import { DEFAULT_VERIFICATION_POLICY } from '../verificationBudget.js'

installMasterRemotePoolPorts()

test('master bindings are idempotent, immutable and cannot be replaced during a verification run', () => {
  const verification = verificationPort.get()
  installMasterRemotePoolPorts()
  assert.equal(verificationPort.get(), verification)
  for (const binding of [verification, commissionPort.get(), probePort.get(), recoveryPort.get()]) {
    assert.equal(Object.isFrozen(binding), true)
  }
  assert.throws(() => verificationPort.install({ ...verification }), /REMOTE_VERIFICATION_PORT_ALREADY_BOUND/)
  assert.equal(verificationPort.get(), verification)
  assert.equal(recoveryPort.get(), remoteLaneStopProofs)
  assert.deepEqual(Object.keys(recoveryPort.get()).sort(), ['stopDriver', 'stopLegacyCc'])
})

const RUN_ID = '11111111-2222-4333-8444-555555555555'
const OP_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

function makeReceipt(overrides: {
  requestId: string
  nativeStatus: 'success' | 'error' | 'interrupted'
  turnReceiptV5?: { status?: string } | null
}) {
  return overrides as unknown as VerificationSubLaneHandle['receipts'][number]
}

function makeFakeSubLanePool() {
  const terminalOutcomes: Array<{ dispatchId: string; outcome: string }> = []
  let insertedDispatchId = ''
  let insertedClientMessageId = ''
  let insertedSessionId = ''
  let insertedModel = ''
  let insertedOwnerId = ''
  let insertedRequestHash = ''

  const runQuery = async (sql: string, params?: unknown[]) => {
    const s = sql.replace(/\s+/g, ' ').trim()
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 }
    if (s.includes('FROM system_settings')) return { rows: [], rowCount: 0 }
    if (s.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 }
    if (s.includes('COUNT(*)::text AS cnt')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    if (s.includes('SUM(cost_credits)')) return { rows: [{ settled: '0' }], rowCount: 1 }
    if (s.includes('FROM agent_containers') && s.includes('FOR KEY SHARE')) {
      return { rows: [{ id: '17', state: 'active', runtime_kind: 'docker' }], rowCount: 1 }
    }
    if (
      s.includes('FROM turn_dispatches') &&
      s.includes('FOR UPDATE') &&
      s.includes('client_message_id')
    ) {
      return { rows: [], rowCount: 0 }
    }
    if (s.startsWith('INSERT INTO turn_dispatches')) {
      insertedDispatchId = String(params?.[0] ?? '')
      insertedSessionId = String(params?.[2] ?? '')
      insertedClientMessageId = String(params?.[3] ?? '')
      insertedModel = String(params?.[5] ?? '')
      insertedRequestHash = String(params?.[6] ?? '')
      insertedOwnerId = String(params?.[8] ?? '')
      return {
        rows: [
          {
            dispatch_id: insertedDispatchId,
            user_id: '3',
            session_id: insertedSessionId,
            client_message_id: insertedClientMessageId,
            agent_id: 'main',
            model: insertedModel,
            request_hash: insertedRequestHash,
            billing_request_id: insertedClientMessageId,
            attempt_no: 1,
            status: 'admitted',
            owner_id: insertedOwnerId,
            lease_epoch: '1',
            lease_until: new Date(Date.now() + 60_000),
            anchor_seq: null,
            admitted_at: new Date(),
            accepted_at: null,
            last_attempt_at: new Date(),
            terminal_at: null,
            outcome: null,
            failure_code: null,
            client_notified: false,
            conflict_reason: null,
            resolution: null,
            shutdown_ctx: null,
            first_visible_at: null,
            producer_fenced_at: null,
            agent_container_id: 17,
            runtime_kind: 'docker',
          },
        ],
        rowCount: 1,
      }
    }
    if (
      s.includes('FROM turn_dispatches') &&
      (s.includes('WHERE dispatch_id = $1') || s.includes('WHERE dispatch_id=$1'))
    ) {
      return {
        rows: [
          {
            user_id: '3',
            session_id: insertedSessionId,
            model: insertedModel,
            attempt_no: 1,
            status: 'admitted',
            owner_id: insertedOwnerId,
            lease_epoch: '1',
            lease_until: new Date(Date.now() + 60_000),
            agent_container_id: '17',
            runtime_kind: 'docker',
          },
        ],
        rowCount: 1,
      }
    }
    if (s.includes('INSERT INTO authority_turn_dispatches')) {
      return { rows: [], rowCount: 1 }
    }
    if (s.includes('FROM authority_turn_dispatches')) {
      return {
        rows: [
          {
            authority_turn_id: String(params?.[0] ?? ''),
            user_id: '3',
            dispatch_model: insertedModel,
            canonical_model: insertedModel,
            session_id: insertedSessionId,
            dispatch_id: insertedDispatchId,
            attempt_no: 1,
          },
        ],
        rowCount: 1,
      }
    }
    if (s.startsWith('UPDATE turn_dispatches') && s.includes("status = 'terminal'")) {
      terminalOutcomes.push({
        dispatchId: String(params?.[0] ?? ''),
        outcome: String(params?.[1] ?? ''),
      })
      return { rows: [], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }

  const pool = {
    query: runQuery,
    async connect() {
      return { query: runQuery, release() {} }
    },
  } as unknown as Pool

  return { pool, terminalOutcomes }
}

function makeSubLaneCtx(pool: Pool, waitDoneResult: () => Promise<VerificationTurnResult>) {
  const workerCtrl: VerificationWorkerController = {
    async openLane() {
      return { laneCwd: '/tmp/lane' }
    },
    startTurn() {
      return {
        waitSubmitted: async () => {},
        waitDone: waitDoneResult,
      }
    },
    async waitBarrierArrived() {},
    async releaseBarrier() {},
    async interruptLane() {},
    async closeLane() {
      return { calls: [], nativeSessionId: null, proofs: [] }
    },
    async shutdown() {},
  }

  const ops = createSubLaneOperations({
    policy: DEFAULT_VERIFICATION_POLICY,
    deps: {
      pool,
      signer: {
        signBundle: () => ({
          payload: { authorityTurnId: 'a'.repeat(32) },
          bundle: { authority: 'auth-tok', lease: 'lease-tok' },
        }),
      } as never,
    } as never,
    run: {
      id: RUN_ID,
      nodeId: 'node-1',
      profileId: 'prof-1',
      driverId: 'antigravity-remote',
      engineId: 'antigravity',
      targetFingerprint: 'fp-1',
      driverDigest: 'd1',
      coreDigest: 'c1',
      suiteDigest: 's1',
      readyGeneration: '1',
      leaseOwner: 'lease-owner',
    },
    reg: {
      driverId: 'antigravity-remote',
      driverVersion: '4.0.0',
      engineId: 'antigravity',
      authorityEngine: 'ccb',
    } as never,
    container: { containerDbId: '17', dockerId: 'docker-17' },
    canonicalModel: 'antigravity-gemini-4-carbon-remote',
    effort: 'low',
    journalRoot: '/tmp/journals',
    sharedWorker: {} as never,
    verifyCatalog: {
      assertFresh: async () => ({
        executionRevision: 'rev-1',
        securityEpoch: 1n,
        resolve: () => ({
          capabilitySchemaVersion: 1,
          contextWindow: 200_000,
          capabilityProfile: {
            reasoning: { supported: ['low'], codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: true },
          },
        }),
      }),
    } as never,
    workerCtrl,
    relays: new Map(),
    openLanes: new Set(),
    activeHeartbeats: new Set(),
    proveContainer: async () => ({ ok: true }) as never,
    checkCancelled: () => {},
  })

  return ops
}

function makeLane(receipts: VerificationSubLaneHandle['receipts']): VerificationSubLaneHandle {
  return {
    caseLane: 'g4mid',
    operationId: OP_ID,
    generation: '1',
    taskRoot: '/tmp/task',
    laneCwd: '/tmp/lane',
    binding: {
      operationId: OP_ID,
      generation: '1',
      profileId: 'prof-1',
      authEpoch: '1',
      sessionKey: `agent:v4verify:webchat:dm:rv_${RUN_ID.replace(/-/g, '')}_g4mid`,
      canonicalModel: 'antigravity-gemini-4-carbon-remote',
      containerDbId: '17',
    } as never,
    spec: {} as never,
    sshTarget: {} as never,
    relay: {} as never,
    host: {} as never,
    receipts,
    closed: false,
  }
}

describe('verificationLaneHost outcome resolution (Wave 5B Root Cause A)', () => {
  test('resolveVerificationTurnOutcome distinguishes interrupted receipt from real executed_error', () => {
    const reqId = verificationTurnRequestId(RUN_ID, 'g4mid', 1)

    assert.equal(
      resolveVerificationTurnOutcome(false, reqId, [
        makeReceipt({ requestId: reqId, nativeStatus: 'error' }),
      ]),
      'completed',
    )
    assert.equal(
      resolveVerificationTurnOutcome(true, reqId, [
        makeReceipt({ requestId: reqId, nativeStatus: 'interrupted' }),
      ]),
      'interrupted',
    )
    assert.equal(
      resolveVerificationTurnOutcome(true, reqId, [
        makeReceipt({
          requestId: reqId,
          nativeStatus: 'error',
          turnReceiptV5: { status: 'interrupted' },
        }),
      ]),
      'interrupted',
    )
    assert.equal(
      resolveVerificationTurnOutcome(true, reqId, [
        makeReceipt({ requestId: reqId, nativeStatus: 'error' }),
      ]),
      'executed_error',
    )
    assert.equal(
      resolveVerificationTurnOutcome(true, reqId, [
        makeReceipt({
          requestId: verificationTurnRequestId(RUN_ID, 'g4mid', 2),
          nativeStatus: 'interrupted',
        }),
      ]),
      'executed_error',
    )
    assert.equal(resolveVerificationTurnOutcome(true, reqId, []), 'executed_error')
  })

  test('startSubLaneTurn waitDone writes casToTerminal outcome=interrupted for g4mid interrupted receipt', async () => {
    const reqId = verificationTurnRequestId(RUN_ID, 'g4mid', 1)
    const { pool, terminalOutcomes } = makeFakeSubLanePool()
    const lane = makeLane([])
    const ops = makeSubLaneCtx(pool, async () => {
      lane.receipts.push(makeReceipt({ requestId: reqId, nativeStatus: 'interrupted' }))
      return {
        summary: { isError: true, errorKind: 'interrupted' },
        nativeSessionId: 'native-1',
        calls: [],
        files: [],
        receipts: [],
        requestId: reqId,
      }
    })

    const started = await ops.startSubLaneTurn(lane, 1, 'abort me', {
      barrierMode: 'hold_until_release',
    })
    await started.waitDone()

    assert.equal(terminalOutcomes.length, 1)
    assert.equal(terminalOutcomes[0]?.outcome, 'interrupted')
  })

  test('startSubLaneTurn waitDone preserves casToTerminal outcome=executed_error for real error receipt', async () => {
    const reqId = verificationTurnRequestId(RUN_ID, 'g4mid', 1)
    const { pool, terminalOutcomes } = makeFakeSubLanePool()
    const lane = makeLane([])
    const ops = makeSubLaneCtx(pool, async () => {
      lane.receipts.push(makeReceipt({ requestId: reqId, nativeStatus: 'error' }))
      return {
        summary: { isError: true, errorKind: 'runner_error' },
        nativeSessionId: 'native-1',
        calls: [],
        files: [],
        receipts: [],
        requestId: reqId,
      }
    })

    const started = await ops.startSubLaneTurn(lane, 1, 'fail me')
    await started.waitDone()

    assert.equal(terminalOutcomes.length, 1)
    assert.equal(terminalOutcomes[0]?.outcome, 'executed_error')
  })
})

test('a worker startup rejection leaves no verification journal and preserves the original error', async () => {
  const id = randomUUID()
  const directories = async () =>
    (await readdir(tmpdir())).filter((name) => name.startsWith(`oc-v4-verify-journal-${id.slice(0, 8)}-`))
  const error = new Error('fixture worker refused')
  const before = await directories()
  let observed = false
  await assert.rejects(openVerificationWorkerSession({
    keyring: () => new Map(),
    fixtures: {
      async spawnWorker({ runId, relays }) {
        observed = true
        assert.equal(runId, id)
        assert.equal(relays.size, 0)
        assert.equal((await directories()).length, before.length + 1)
        throw error
      },
    },
  }, id, 'container-fixture'), (reason) => reason === error)
  assert.equal(observed, true)
  assert.deepEqual(await directories(), before)
})

test('S1 uses a scoped live observation gate and rejects a Write without a matching observation', async () => {
  const { pool } = makeFakeSubLanePool()
  const ops = makeSubLaneCtx(pool, async () => { throw new Error('unexpected worker submission') })
  const lane = makeLane([])
  const gate = ops.beginUnobservedWriteCheck(lane)
  const args = { file_path: `${lane.laneCwd}/unobs.txt`, content: 'BAD' }
  const input = {
    rpcId: 1, callId: 'call_unobserved', nativeSessionId: 's1-unobserved-sess',
    server: 'ocbridge' as const, name: 'Write', arguments: args, argsHash: remoteCanonicalSha256(args),
    operationId: lane.binding.operationId, generation: lane.binding.generation,
    profileId: lane.binding.profileId, authEpoch: lane.binding.authEpoch,
  }
  await assert.rejects(gate.authorize({ ...input, generation: '2' }), /REMOTE_TOOL_SCOPE_MISMATCH/)
  // The production authorization timer is unref'd; hold only this test alive.
  const timer = setTimeout(() => {}, 2_000)
  try {
    await assert.rejects(gate.authorize(input), /REMOTE_TOOL_NOT_OBSERVED/)
  } finally {
    clearTimeout(timer)
  }
})
