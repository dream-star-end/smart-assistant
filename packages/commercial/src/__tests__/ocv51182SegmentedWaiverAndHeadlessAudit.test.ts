import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import { installDispatchJournal } from '../billing/finalizeJournalReconciler.js'
import { hashSecret } from '../auth/containerIdentity.js'
import { materializeLosslessTurn } from '../db/sessions/losslessTurnTapeCore.js'
import {
  hydrateTapeRecord,
  mergeBillingAnchorUsage,
  mergeExactUsage,
} from '../db/sessions/pgTapeUsageAndRecordHydrate.js'
import { hydrateUnifiedTimelineTapeUnits } from '../db/sessions/pgTimelineUnitHydrator.js'
import { runReconcileTick } from '../dispatch/turnDispatchReconciler.js'
import { scanOpenSessionGone } from '../dispatch/turnDispatchStore.js'
import {
  DELEGATE_REMOTE_LANE_ENSURE_PATH,
  DELEGATE_REMOTE_LANE_RELEASE_PATH,
  makeDelegateRemoteLaneHandler,
} from '../http/internalDelegateRemoteLane.js'

installDispatchJournal()

type RawDispatchRow = Record<string, unknown> & {
  dispatch_id: string
  user_id: string
  session_id: string
  client_message_id: string
  agent_id: string
  model: string
  request_hash: string
  billing_request_id: string
  owner_id: string
  status: string
  outcome: string | null
  failure_code: string | null
  turn_key: string | null
  attempt_no: number
  lease_epoch: string
  lease_until: Date | null
  anchor_seq: number | null
  admitted_at: Date
  accepted_at: Date | null
  terminal_at: Date | null
  last_attempt_at: Date
  client_notified: boolean
  conflict_reason: string | null
  resolution: string | null
  resolved_at: Date | null
  agent_container_id: string
  runtime_kind: string
}

const TEST_SECRET_HEX = 'a'.repeat(64)
const TEST_CONTAINER_ID = 77
const VALID_AUTH_HEADER = `Bearer oc-v3.${TEST_CONTAINER_ID}.${TEST_SECRET_HEX}`
const VALID_DELEGATE_KEY = 'agent:coding-assistant:delegate:main:1763719200000-a1b2c3d4'

describe('OCV5-1182 T2 audit fixes: release->reconciler financial check, headless session-gone guard, and segmented tape waiver hydration', () => {
  it('materializeLosslessTurn (#1514) -> hydrateTapeRecord keeps unique billing anchor while stamping waived:true onto detached tail error row', async () => {
    const turnKey = 'a'.repeat(64)
    const turn = materializeLosslessTurn({
      sessionId: 'webmxeunigexk6wrv',
      agentId: 'main',
      turnIndex: 6,
      status: 'crashed',
      turnKey,
      clientMessageId: 'm-seg-waived-6',
      text: '早段正文',
      thinkingText: '后续思考',
      createdAt: 1_700_000_000_000,
      errorCode: 'LIVENESS_TIMEOUT',
      errorDetail: 'liveness timeout after long tool sequence',
      usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      assistantSegments: [{ index: 0, text: '早段正文', ts: 1_700_000_000_100, eventOrdinal: 1 }],
      thinkingSegments: [{ index: 0, text: '后续思考', ts: 1_700_000_000_200, eventOrdinal: 2 }],
      tools: [
        {
          blockId: 'tool-1',
          toolName: 'Bash',
          status: 'done',
          output: 'ok',
          arrivedAt: 1_700_000_000_300,
          eventOrdinal: 3,
        },
      ],
    })

    const prefix = 'srv-webmxeunigexk6wrv-main-t6'
    assert.equal(
      turn.billingAnchorId,
      `${prefix}-s0`,
      'billing anchor must remain on last assistant text segment',
    )
    const anchorRec = turn.records.find((r) => r.id === turn.billingAnchorId)
    const tailErrRec = turn.records.find((r) => r.id === prefix)
    assert.ok(anchorRec, 'anchor segment record exists')
    assert.ok(tailErrRec, 'detached trailing error record exists')
    assert.equal(anchorRec.payload._errorCode, undefined)
    assert.equal(tailErrRec.payload._errorCode, 'LIVENESS_TIMEOUT')

    const tapeSha = createHash('sha256').update('tape-seg-6').digest('hex')
    const anchorStub = { id: turn.billingAnchorId, _turnTapeSha256: anchorRec.payloadSha256 }

    const hydratedAnchor = hydrateTapeRecord(
      {
        tape_id: 'tk-seg-waived-6',
        msg_id: anchorRec.id,
        ordinal: 0,
        role: anchorRec.role,
        content_sha256: anchorRec.payloadSha256,
        payload: anchorRec.payloadBytes,
        tape_sha256: tapeSha,
        waive_reason: 'liveness_timeout',
        waiver_applied: true,
        cost_credits: '250',
        delegate_costs: [],
      },
      anchorStub,
      false,
      true,
    )
    const hydratedTailErr = hydrateTapeRecord(
      {
        tape_id: 'tk-seg-waived-6',
        msg_id: tailErrRec.id,
        ordinal: 3,
        role: tailErrRec.role,
        content_sha256: tailErrRec.payloadSha256,
        payload: tailErrRec.payloadBytes,
        tape_sha256: tapeSha,
        waive_reason: 'liveness_timeout',
        waiver_applied: true,
        cost_credits: '0',
        delegate_costs: [],
      },
      anchorStub,
      false,
      true,
    )
    const toolRec = turn.records.find((r) => r.role === 'tool')!
    const hydratedTool = hydrateTapeRecord(
      {
        tape_id: 'tk-seg-waived-6',
        msg_id: toolRec.id,
        ordinal: 2,
        role: toolRec.role,
        content_sha256: toolRec.payloadSha256,
        payload: toolRec.payloadBytes,
        tape_sha256: tapeSha,
        waive_reason: 'liveness_timeout',
        waiver_applied: true,
        cost_credits: '0',
        delegate_costs: [],
      },
      anchorStub,
      false,
      true,
    )

    assert.equal((hydratedAnchor.usage as Record<string, unknown>)?.costCredits, '250')
    assert.equal((hydratedAnchor.usage as Record<string, unknown>)?.waived, true)
    assert.equal(
      (hydratedTailErr.usage as Record<string, unknown>)?.costCredits,
      undefined,
      'detached tail error row must NOT duplicate costCredits',
    )
    assert.equal(
      (hydratedTailErr.usage as Record<string, unknown>)?.waived,
      true,
      'detached tail error row MUST receive waived:true so card freezes yellow',
    )
    assert.equal(
      (hydratedTool.usage as Record<string, unknown>)?.waived,
      undefined,
      'non-error tool row must not receive waived usage',
    )

    // Verify mergeExactUsage & mergeBillingAnchorUsage also protect costCredits/delegates on non-anchor rows
    const nonAnchorMerged = mergeExactUsage(
      { id: tailErrRec.id, role: 'assistant', _errorCode: 'LIVENESS_TIMEOUT' },
      {
        costCredits: '250',
        waiverApplied: true,
        delegates: [{ agentId: 'explorer', costCredits: '30' }],
      },
      false,
    )
    assert.deepEqual(nonAnchorMerged.usage, { waived: true })

    const fromAnchorWaiver = mergeBillingAnchorUsage(
      { id: tailErrRec.id, role: 'assistant', _errorCode: 'LIVENESS_TIMEOUT' },
      { id: anchorRec.id, role: 'assistant', usage: { costCredits: '250', inputTokens: 100, waived: true } },
      false,
    )
    assert.deepEqual(fromAnchorWaiver.usage, { waived: true })

    // Verify view=units production timeline hydrator (hydrateUnifiedTimelineTapeUnits) propagates waiverApplied to detached trailing error unit
    const fakeUnitsClient = {
      async query(sql: string) {
        if (sql.includes('r.msg_id=t.billing_anchor_id')) {
          return {
            rows: [
              {
                tape_id: 'tk-seg-waived-6',
                msg_id: anchorRec.id,
                ordinal: 0,
                role: 'assistant',
                ts: String(anchorRec.ts),
                payload_bytes: String(anchorRec.payloadBytes.length),
                visible_content_sha256: null,
                billing_anchor_id: anchorRec.id,
                waiver_applied: true,
                cost_credits: '250',
                delegate_costs: [{ agentId: 'explorer', costCredits: '30' }],
              },
            ],
            rowCount: 1,
          }
        }
        if (sql.includes('client_session_turn_tape_records r')) {
          return {
            rows: [
              {
                tape_id: 'tk-seg-waived-6',
                msg_id: anchorRec.id,
                ordinal: 0,
                role: 'assistant',
                content_sha256: anchorRec.payloadSha256,
                payload: anchorRec.payloadBytes,
                payload_encoding: 'raw',
                visible_payload: null,
                visible_payload_encoding: null,
                visible_content_sha256: null,
              },
              {
                tape_id: 'tk-seg-waived-6',
                msg_id: tailErrRec.id,
                ordinal: 3,
                role: 'assistant',
                content_sha256: tailErrRec.payloadSha256,
                payload: tailErrRec.payloadBytes,
                payload_encoding: 'raw',
                visible_payload: null,
                visible_payload_encoding: null,
                visible_content_sha256: null,
              },
            ],
            rowCount: 2,
          }
        }
        return { rows: [], rowCount: 0 }
      },
    }
    const commonHeader = {
      tapeId: 'tk-seg-waived-6',
      turnKey: 'tk-seg-waived-6',
      tapeSha256: tapeSha,
      billingAnchorId: anchorRec.id,
      status: 'crashed',
      materializationStatus: 'complete',
      finalizedAt: new Date(),
      continuationOfTurnKey: null,
      clientMessageId: 'm-seg-waived-6',
      logicalCount: 4,
      physicalCount: 4,
      totalBytes: 512,
    }
    const unitsMap = await hydrateUnifiedTimelineTapeUnits(
      fakeUnitsClient as never,
      'webmxeunigexk6wrv',
      'c:3',
      [
        {
          kind: 'tape',
          orderSeq: 10,
          anchor: anchorStub,
          header: commonHeader as never,
          head: {
            msg_id: anchorRec.id,
            ordinal: 0,
            role: 'assistant',
            ts: String(anchorRec.ts),
            payload_bytes: String(anchorRec.payloadBytes.length),
            visible_content_sha256: null,
          } as never,
        },
        {
          kind: 'tape',
          orderSeq: 13,
          anchor: anchorStub,
          header: commonHeader as never,
          head: {
            msg_id: tailErrRec.id,
            ordinal: 3,
            role: 'assistant',
            ts: String(tailErrRec.ts),
            payload_bytes: String(tailErrRec.payloadBytes.length),
            visible_content_sha256: null,
          } as never,
        },
      ],
    )
    const unitAnchorMsgs = unitsMap.get('tk-seg-waived-6\u00000')!
    const unitTailMsgs = unitsMap.get('tk-seg-waived-6\u00003')!
    assert.equal((unitAnchorMsgs[0]!.usage as Record<string, unknown>)?.costCredits, '250')
    assert.equal((unitAnchorMsgs[0]!.usage as Record<string, unknown>)?.waived, true)
    assert.equal((unitTailMsgs[0]!.usage as Record<string, unknown>)?.costCredits, undefined)
    assert.equal((unitTailMsgs[0]!.usage as Record<string, unknown>)?.waived, true)
  })

  it('scanOpenSessionGone SQL excludes headless verification/delegate/commissioning rows while reconciler branch 0 also guards them', async () => {
    let capturedSql = ''
    await scanOpenSessionGone(
      {
        query: async <T>(sql: string) => {
          capturedSql = sql
          return { rows: [] as T[], rowCount: 0 }
        },
      } as never,
      { minAgeMs: 300_000, limit: 20, now: 1_800_000_000_000 },
    )
    assert.match(capturedSql, /d\.anchor_seq IS NULL/)
    assert.match(capturedSql, /agent:v4verify:%/)
    assert.match(capturedSql, /delegate-remote:%/)
    assert.match(capturedSql, /commission-%/)

    const headlessOpenRow: RawDispatchRow = {
      dispatch_id: '11111111-2222-4333-8444-555555555555',
      user_id: '3',
      session_id: 'agent:v4verify:webchat:dm:rv_deadbeef_g4mid',
      client_message_id: 'rdv-deadbeef-g4mid-1',
      agent_id: 'v4verify',
      model: 'antigravity-gemini-4-hydrogen-remote',
      request_hash: 'h1',
      billing_request_id: 'req-v4v-1',
      status: 'accepted',
      outcome: null,
      failure_code: null,
      turn_key: null,
      attempt_no: 1,
      owner_id: 'op-1',
      lease_epoch: '1',
      lease_until: new Date(1_800_000_000_000 - 60_000),
      anchor_seq: null,
      admitted_at: new Date(1_800_000_000_000 - 600_000),
      accepted_at: new Date(1_800_000_000_000 - 590_000),
      terminal_at: null,
      last_attempt_at: new Date(1_800_000_000_000 - 590_000),
      client_notified: false,
      conflict_reason: null,
      resolution: null,
      resolved_at: null,
      agent_container_id: '101',
      runtime_kind: 'docker',
    }
    const manualCasReasons: string[] = []
    let rejectProbeCount = 0
    const headlessAdmittedRow: RawDispatchRow = {
      ...headlessOpenRow,
      status: 'admitted',
      accepted_at: null,
    }
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes('LEFT JOIN client_sessions s')) {
          return { rows: [headlessAdmittedRow], rowCount: 1 }
        }
        if (sql.includes("WHERE status = 'admitted'") && sql.includes('lease_until')) {
          return headlessAdmittedRow.status === 'admitted'
            ? { rows: [headlessAdmittedRow], rowCount: 1 }
            : { rows: [], rowCount: 0 }
        }
        if (sql.includes("SET status = 'rejecting'")) {
          headlessAdmittedRow.status = 'rejecting'
          headlessAdmittedRow.lease_epoch = String(Number(headlessAdmittedRow.lease_epoch) + 1)
          return { rows: [headlessAdmittedRow], rowCount: 1 }
        }
        if (sql.includes("SET status = 'terminal'") && sql.includes('outcome = $2')) {
          headlessAdmittedRow.status = 'terminal'
          headlessAdmittedRow.outcome = String(params[1])
          headlessAdmittedRow.failure_code = params[2] ? String(params[2]) : null
          headlessAdmittedRow.client_notified = Boolean(params[3])
          headlessAdmittedRow.terminal_at = new Date(1_800_000_000_000)
          return { rows: [headlessAdmittedRow], rowCount: 1 }
        }
        if (sql.includes("WHERE status = 'terminal' AND client_notified = FALSE")) {
          return headlessAdmittedRow.status === 'terminal' && !headlessAdmittedRow.client_notified
            ? { rows: [headlessAdmittedRow], rowCount: 1 }
            : { rows: [], rowCount: 0 }
        }
        if (sql.includes('FOR UPDATE') && sql.includes('FROM turn_dispatches')) {
          return { rows: [headlessAdmittedRow], rowCount: 1 }
        }
        if (sql.includes('SET client_notified = TRUE')) {
          headlessAdmittedRow.client_notified = true
          return { rows: [{ dispatch_id: headlessAdmittedRow.dispatch_id }], rowCount: 1 }
        }
        if (sql.includes("SET status = 'manual_reconcile'")) {
          manualCasReasons.push(String(params[1]))
          return { rows: [headlessAdmittedRow], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      },
      async connect() {
        return { query: this.query.bind(this), release() {} }
      },
    }
    const counts = await runReconcileTick({
      pool: pool as never,
      container: {
        rejectIfAbsent: async () => {
          rejectProbeCount++
          return { kind: 'ok', state: 'rejected' } as never
        },
        getDispatchState: async () => ({ kind: 'ok', state: 'absent' }) as never,
      },
      now: () => 1_800_000_000_000,
    })
    assert.equal(counts.sessionGoneClosed, 0)
    assert.equal(manualCasReasons.includes('session_deleted'), false)
    assert.equal(rejectProbeCount, 1, 'must proceed to container execution probe instead of session_deleted')
    assert.equal(headlessAdmittedRow.status, 'terminal')
    assert.equal(headlessAdmittedRow.outcome, 'not_accepted')
    assert.equal(headlessAdmittedRow.client_notified, true)
    assert.equal(counts.notified, 1)
  })

  it('DELEGATE_REMOTE_LANE_RELEASE_PATH leaves executed_error client_notified=false so reconciler routes billed->billed_but_failed and unbilled->notified once', async () => {
    const prevChannel = process.env.OC_RUNTIME_CHANNEL
    process.env.OC_RUNTIME_CHANNEL = 'v5'
    try {
      for (const isBilled of [false, true]) {
        let row: RawDispatchRow | null = null
        let storedBinding: Record<string, unknown> | null = null
        const opId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        const query = async (sql: string, params: unknown[] = []) => {
          if (sql.includes('INSERT INTO turn_dispatches')) {
            row = {
              dispatch_id: String(params[0]),
              user_id: String(params[1]),
              session_id: String(params[2]),
              client_message_id: String(params[3]),
              agent_id: String(params[4]),
              model: String(params[5]),
              request_hash: String(params[6]),
              billing_request_id: String(params[7]),
              owner_id: String(params[8]),
              status: 'admitted',
              outcome: null,
              failure_code: null,
              turn_key: null,
              attempt_no: 1,
              lease_epoch: '1',
              lease_until: new Date(Date.now() + 60_000),
              anchor_seq: null,
              admitted_at: new Date(),
              accepted_at: null,
              terminal_at: null,
              last_attempt_at: new Date(),
              client_notified: false,
              conflict_reason: null,
              resolution: null,
              resolved_at: null,
              agent_container_id: String(TEST_CONTAINER_ID),
              runtime_kind: 'docker',
            }
            return { rows: [row], rowCount: 1 }
          }
          if (sql.includes('INSERT INTO authority_turn_dispatches')) {
            storedBinding = {
              authority_turn_id: params[0],
              user_id: String(params[1]),
              dispatch_model: params[2],
              canonical_model: params[3],
              session_id: params[4],
              dispatch_id: String(params[5]),
              attempt_no: params[6],
            }
            return { rows: [], rowCount: 1 }
          }
          if (sql.includes('FROM authority_turn_dispatches') && storedBinding) {
            return { rows: [storedBinding], rowCount: 1 }
          }
          if (sql.includes('delegate-remote-lane:check-owned')) {
            return row && row.dispatch_id === String(params[0])
              ? { rows: [row], rowCount: 1 }
              : { rows: [], rowCount: 0 }
          }
          if (sql.includes('delegate-remote-lane:release-owned')) {
            if (!row || row.dispatch_id !== String(params[0])) return { rows: [], rowCount: 0 }
            row.status = 'terminal'
            row.outcome = String(params[6])
            row.client_notified = Boolean(params[7])
            row.terminal_at = new Date()
            row.lease_until = null
            return { rows: [{ dispatch_id: row.dispatch_id }], rowCount: 1 }
          }
          if (sql.includes("WHERE status = 'terminal' AND client_notified = FALSE")) {
            return row && row.status === 'terminal' && !row.client_notified
              ? { rows: [row], rowCount: 1 }
              : { rows: [], rowCount: 0 }
          }
          if (sql.includes('FOR UPDATE') && sql.includes('FROM turn_dispatches')) {
            return row && row.dispatch_id === String(params[0])
              ? { rows: [row], rowCount: 1 }
              : { rows: [], rowCount: 0 }
          }
          if (sql.includes('FROM usage_records') || sql.includes('FROM request_finalize_journal')) {
            if (isBilled && sql.includes('FROM usage_records')) {
              return { rows: [{ n: '1' }], rowCount: 1 }
            }
            if (!isBilled && sql.includes('FROM usage_records')) {
              return { rows: [{ n: '0' }], rowCount: 1 }
            }
            return { rows: [], rowCount: 0 }
          }
          if (sql.includes("SET status = 'manual_reconcile'")) {
            if (!row) return { rows: [], rowCount: 0 }
            row.status = 'manual_reconcile'
            row.conflict_reason = String(params[1])
            return { rows: [row], rowCount: 1 }
          }
          if (sql.includes('SET client_notified = TRUE')) {
            if (!row || row.client_notified) return { rows: [], rowCount: 0 }
            row.client_notified = true
            return { rows: [{ dispatch_id: row.dispatch_id }], rowCount: 1 }
          }
          return { rows: [], rowCount: 0 }
        }
        const pool = {
          query,
          async connect() {
            return { query, release() {} }
          },
        }
        const entry = {
          canonicalModel: 'antigravity-gemini-4-neon-remote',
          engine: 'antigravity',
          placement: 'remote_pool',
          contextWindow: 1_000_000,
          capabilitySchemaVersion: 1,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ['medium', 'high'], codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: true, contextOwner: 'gateway' },
          },
        }
        const handler = makeDelegateRemoteLaneHandler({
          identityRepo: {
            async findActiveByHostAndBoundIp() {
              return {
                id: TEST_CONTAINER_ID,
                user_id: 3,
                host_uuid: 'host-1',
                bound_ip: '172.18.0.5',
                secret_hash: hashSecret(TEST_SECRET_HEX),
              }
            },
          },
          pool: pool as never,
          flavorIdentity: { status: 'ok', flavor: 'selfhost' } as never,
          env: {
            OC_SELFHOST_CC5_T1555U_ENABLED: '1',
            OC_SELFHOST_CC5_T1555U_TEST_UID: '3',
          },
          loadUserModelAuthz: (async () => ({ userId: 3n })) as never,
          cc5RuntimeRef: {
            current: {
              async ensureLane(input: { sessionKey: string }) {
                return {
                  kind: 'remote-driver-v4' as const,
                  version: 4 as const,
                  engineId: 'antigravity',
                  authorityEngine: 'antigravity' as const,
                  driverId: 'antigravity',
                  driverVersion: '1.0.0',
                  sessionKey: input.sessionKey,
                  operationId: opId,
                  generation: '1',
                  profileId: 'prof-1',
                  authEpoch: 'epoch-1',
                }
              },
              async releaseSessionKey() {
                return { released: true, state: 'released' as const }
              },
            } as never,
          },
          getModelAuthoritySigner: () =>
            ({
              signBundle: (payload: Record<string, unknown>) => ({
                payload: { ...payload, authorityTurnId: '2'.repeat(32) },
                bundle: {
                  v: 1,
                  sig: 'test-sig',
                  payload: { ...payload, authorityTurnId: '2'.repeat(32) },
                },
              }),
            }) as never,
          getModelCatalog: () =>
            ({
              assertFresh: async () => ({
                executionRevision: 7,
                securityEpoch: 1n,
                aliasToCanonical: (m: string) => m,
                resolve: (m: string) => (m === entry.canonicalModel ? entry : undefined),
                canUseModel: () => true,
              }),
            }) as never,
        })

        const sendReq = async (path: string, payload: Record<string, unknown>) => {
          const req = Readable.from([
            Buffer.from(JSON.stringify(payload)),
          ]) as unknown as IncomingMessage
          req.method = 'POST'
          req.url = path
          req.headers = {
            'content-type': 'application/json',
            authorization: VALID_AUTH_HEADER,
          }
          let status = 200
          let out = ''
          const res = {
            writeHead(c: number) {
              status = c
              return this
            },
            setHeader() {},
            getHeader() {
              return undefined
            },
            end(chunk?: string | Buffer) {
              if (chunk) out += chunk.toString()
            },
          } as unknown as ServerResponse
          await handler(req, res, { hostUuid: 'host-1', boundIp: '172.18.0.5' }, path)
          return { status, json: JSON.parse(out) as Record<string, unknown> }
        }

        const ensured = await sendReq(DELEGATE_REMOTE_LANE_ENSURE_PATH, {
          sessionKey: VALID_DELEGATE_KEY,
          model: 'antigravity-gemini-4-neon-remote',
        })
        assert.equal(ensured.status, 200, JSON.stringify(ensured.json))

        const released = await sendReq(DELEGATE_REMOTE_LANE_RELEASE_PATH, {
          sessionKey: VALID_DELEGATE_KEY,
          dispatchId: ensured.json.dispatchId,
          ownerId: ensured.json.ownerId,
          leaseEpoch: ensured.json.leaseEpoch,
          operationId: opId,
          generation: '1',
          outcome: 'executed_error',
          releaseLane: true,
        })
        assert.equal(released.status, 200, JSON.stringify(released.json))
        assert.equal(row!.status, 'terminal')
        assert.equal(row!.outcome, 'executed_error')
        assert.equal(
          row!.client_notified,
          false,
          'executed_error release MUST keep client_notified=false for reconciler billing check',
        )

        const mockContainer = {
          rejectIfAbsent: async () => ({ kind: 'ok', state: 'absent' }) as never,
          getDispatchState: async () => ({ kind: 'ok', state: 'absent' }) as never,
        }
        const tick1 = await runReconcileTick({
          pool: pool as never,
          container: mockContainer,
        })
        if (isBilled) {
          assert.equal(row!.status, 'manual_reconcile')
          assert.equal(row!.conflict_reason, 'billed_but_failed')
          assert.equal(row!.client_notified, false)
          assert.equal(tick1.manualReconcile, 1)
        } else {
          assert.equal(row!.status, 'terminal')
          assert.equal(row!.client_notified, true)
          assert.equal(tick1.notified, 1)
          const tick2 = await runReconcileTick({
            pool: pool as never,
            container: mockContainer,
          })
          assert.equal(tick2.notified, 0, 'unbilled failure must settle exactly once')
        }
      }
    } finally {
      if (prevChannel === undefined) Reflect.deleteProperty(process.env, 'OC_RUNTIME_CHANNEL')
      else process.env.OC_RUNTIME_CHANNEL = prevChannel
    }
  })
})
