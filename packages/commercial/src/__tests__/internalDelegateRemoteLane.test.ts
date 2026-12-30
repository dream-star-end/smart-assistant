/**
 * Unit tests for Master internal delegate/swarm remote-lane endpoint (OCV5-835).
 *
 * Covers:
 * - Selfhost v5 gate (404 on non-selfhost), method check (405), container identity auth (401)
 * - Child sessionKey boundary (rejects webchat & reserved keys, allows delegate & swarm)
 * - Catalog placement check (rejects local models) & user model authz (403)
 * - BLOCKER 2: Ownership-bound `/release` (foreign dispatch untouched; stale operationId returns
 *   `state: 'mismatch'` without stopping successor lane)
 * - BLOCKER 3: Master-verified `parentTurnKey` (403 on unknown/foreign, 200 on owned) embedded
 *   into signed `ModelAuthorityPayload.billingAttribution` (`mode: 'delegate'`)
 * - IMPORTANT 1: Uses standard rolling `TURN_LEASE_TTL_MS` (50 min) for dispatch & lease
 * - IMPORTANT 2: Rollback when `admitDispatch` OR `bindAuthorityTurnDispatch` throws; honest HTTP
 *   503 `{ released: false, state: 'unknown' }` when lane stop is unproven
 */
import assert from 'node:assert/strict'
import './helpers/selfhostRemoteModels.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { TURN_LEASE_TTL_MS } from '@openclaude/protocol'
import {
  EXECUTION_SPAN_HEADER,
  EXECUTION_SPAN_ROOT_TURN_HEADER,
  EXECUTION_SPAN_SLOT_GROUP_HEADER,
} from '@openclaude/protocol/collaboration'
import { admitVerificationTurnBudget } from '../account-pool/remotePool/verificationBudget.js'
import { createRemoteRelayClient } from '../agent-sandbox/remoteRelayClient.js'
import { hashSecret } from '../auth/containerIdentity.js'
import { atImageBoundary, imageBoundaryEdge, writerWaitMs } from '../dispatch/imageHandoffGate.js'
import { flushOcpProcessHooksForTest } from '../dispatch/ocpProcessLifecycleHook.js'
import {
  DELEGATE_REMOTE_LANE_ENSURE_PATH,
  DELEGATE_REMOTE_LANE_RELEASE_PATH,
  makeDelegateRemoteLaneHandler,
} from '../http/internalDelegateRemoteLane.js'

const VALID_SWARM_KEY = 'agent:main:swarm:dm:coord123_worker1_r1'
const VALID_DELEGATE_KEY = 'agent:coding-assistant:delegate:main:1763719200000-a1b2c3d4'
const TEST_SECRET_HEX = 'a'.repeat(64)
const TEST_CONTAINER_ID = 42
const VALID_AUTH_HEADER = `Bearer oc-v3.${TEST_CONTAINER_ID}.${TEST_SECRET_HEX}`
const OWNED_PARENT_TURN_KEY = 'b'.repeat(64)
const FOREIGN_PARENT_TURN_KEY = 'f'.repeat(64)
const OP_ID_GEN1 = '11111111-1111-4111-8111-111111111111'
const OP_ID_GEN2 = '22222222-2222-4222-8222-222222222222'

function makeReq(
  method: string,
  body?: unknown,
  auth = VALID_AUTH_HEADER,
  extraHeaders: Record<string, string> = {},
): IncomingMessage {
  const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  const stream = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []) as IncomingMessage
  stream.method = method
  stream.headers = { ...(auth ? { authorization: auth } : {}), ...extraHeaders }
  return stream
}

function makeRes() {
  let statusCode = 200
  const headers: Record<string, string> = {}
  let body = ''
  const res = {
    get statusCode() {
      return statusCode
    },
    set statusCode(v: number) {
      statusCode = v
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v)
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()]
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += chunk.toString()
    },
  } as unknown as ServerResponse
  return {
    res,
    get status() {
      return statusCode
    },
    json() {
      return JSON.parse(body) as Record<string, unknown>
    },
  }
}

function makeHarness(overrides: {
  relay?: ReturnType<typeof createRemoteRelayClient>
  flavor?: 'selfhost' | 'commercial'
  authOk?: boolean
  canUseModel?: boolean
  placement?: 'local' | 'remote_pool'
  canonicalModel?: string
  engine?: 'ccb' | 'codex' | 'antigravity'
  failAdmit?: boolean
  duringEnsure?: () => void
  failBind?: boolean
  releaseCas?: 'lost' | 'error'
  laneReleaseState?: 'released' | 'not_found' | 'mismatch' | 'unknown'
  currentOperationId?: string
  activeParentDispatches?: Array<{
    dispatch_id: string
    attempt_no?: number
    user_id: string
    agent_container_id: string
    session_id: string
    turn_key: string | null
    /** Positive Master-side evidence key (authority_turn_dispatches / inflight journal). */
    evidence_turn_key?: string | null
  }>
  rejectBindTurnKeys?: string[]
} = {}) {
  const prevChannel = process.env.OC_RUNTIME_CHANNEL
  process.env.OC_RUNTIME_CHANNEL = 'v5'

  const sqlCalls: Array<{ sql: string; params: unknown[] }> = []
  const releasedCalls: Array<{
    uid: number
    sessionKey: string
    opts?: { operationId?: string; generation?: string }
  }> = []
  const ensuredCalls: Array<{
    uid: number
    sessionKey: string
    model: string
    slotGroupSessionKey?: string
  }> = []
  const signedInputs: Array<{ payload: Record<string, unknown>; opts?: { leaseTtlMs?: number } }> = []

  let storedDispatch: Record<string, unknown> | null = null
  const storedDispatches: Array<Record<string, unknown>> = []
  const ocpProcesses = new Map<string, Record<string, unknown>>()
  const ocpJournal: Array<Record<string, unknown>> = []
  let storedBinding: Record<string, unknown> | null = null
  let currentOp = overrides.currentOperationId ?? OP_ID_GEN1
  const activeParentDispatches = (overrides.activeParentDispatches ?? []).map((row) => ({ ...row }))
  const rejectBindTurnKeys = new Set(overrides.rejectBindTurnKeys ?? [])

  const runQuery = async (sql: string, params: unknown[] = []) => {
    sqlCalls.push({ sql, params })
    if (sql.includes('delegate-remote-lane:verify-parent-turn')) {
      const uid = String(params[0])
      const containerId = String(params[1])
      const key = String(params[2])
      if (uid === '3' && containerId === String(TEST_CONTAINER_ID) && key === OWNED_PARENT_TURN_KEY) {
        return { rows: [{ session_id: 'parent-sess-1' }], rowCount: 1 }
      }
      const matched = activeParentDispatches.find(
        (row) => row.user_id === uid && row.agent_container_id === containerId && row.turn_key === key,
      )
      if (matched) {
        return { rows: [{ session_id: matched.session_id }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('open-turn:verify-parent-turn-evidence')) {
      const uid = String(params[0])
      const containerId = String(params[1])
      const turnKey = String(params[2])
      const matched = activeParentDispatches.find(
        (row) =>
          row.user_id === uid &&
          row.agent_container_id === containerId &&
          (row.turn_key === null || row.turn_key === turnKey) &&
          row.evidence_turn_key === turnKey,
      )
      if (!matched) return { rows: [], rowCount: 0 }
      return {
        rows: [
          {
            dispatch_id: matched.dispatch_id,
            attempt_no: matched.attempt_no ?? 1,
            session_id: matched.session_id,
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.includes('open-turn:bind-active-dispatch-turn-key')) {
      const dispatchId = String(params[0])
      const uid = String(params[1])
      const turnKey = String(params[2])
      const containerId = String(params[3])
      if (rejectBindTurnKeys.has(turnKey)) return { rows: [], rowCount: 0 }
      const target = activeParentDispatches.find(
        (row) =>
          row.dispatch_id === dispatchId &&
          row.user_id === uid &&
          row.agent_container_id === containerId &&
          (row.turn_key === null || row.turn_key === turnKey),
      )
      if (!target) return { rows: [], rowCount: 0 }
      target.turn_key = turnKey
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('delegate-remote-lane:check-owned')) {
      const dispatchId = String(params[0])
      if (storedDispatch && storedDispatch.dispatch_id === dispatchId) {
        return { rows: [storedDispatch], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('INSERT INTO turn_dispatches')) {
      if (overrides.failAdmit) {
        throw new Error('DB_ADMIT_FAILED')
      }
      storedDispatch = {
        dispatch_id: params[0],
        user_id: String(params[1]),
        session_id: params[2],
        client_message_id: params[3],
        agent_id: params[4],
        model: params[5],
        request_hash: params[6],
        billing_request_id: params[7],
        owner_id: params[8],
        status: 'admitted',
        outcome: null,
        failure_code: null,
        conflict_reason: null,
        resolution: null,
        resolved_at: null,
        client_notified: false,
        attempt_no: 1,
        lease_epoch: '1',
        lease_until: new Date(Date.now() + TURN_LEASE_TTL_MS),
        anchor_seq: null,
        admitted_at: Date.now(),
        accepted_at: null,
        terminal_at: null,
        last_attempt_at: Date.now(),
        agent_container_id: String(TEST_CONTAINER_ID),
        runtime_kind: 'v5',
        shutdown_ctx: null,
      }
      storedDispatches.push(storedDispatch)
      return { rows: [storedDispatch], rowCount: 1 }
    }
    if (sql.includes('execution-span:stamp-dispatch')) {
      const dispatchId = String(params[0])
      const key = String(params[1])
      const payload = JSON.parse(String(params[2])) as Record<string, unknown>
      const target =
        storedDispatches.find((row) => row.dispatch_id === dispatchId) ?? storedDispatch
      if (target) {
        const existingCtx = (target.shutdown_ctx as Record<string, unknown> | null) ?? {}
        target.shutdown_ctx = { ...existingCtx, [key]: payload }
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (
      sql.includes('FROM turn_dispatches') &&
      sql.includes('FOR UPDATE') &&
      storedDispatch &&
      (!sql.includes('client_message_id') || storedDispatch.client_message_id === params[2])
    ) {
      return { rows: [storedDispatch], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO authority_turn_dispatches')) {
      if (overrides.failBind) {
        throw new Error('DB_BIND_FAILED')
      }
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
    if (sql.includes('delegate-remote-lane:release-owned')) {
      if (overrides.releaseCas === 'lost') return { rows: [], rowCount: 0 }
      if (overrides.releaseCas === 'error') throw new Error('DB_RELEASE_FAILED')
      const [dispatchId, uid, containerId, sessionId, ownerId, leaseEpoch, outcome, clientNotified] = params
      const matches =
        storedDispatch !== null &&
        storedDispatch.dispatch_id === dispatchId &&
        storedDispatch.user_id === String(uid) &&
        storedDispatch.agent_container_id === String(containerId) &&
        storedDispatch.session_id === sessionId &&
        storedDispatch.owner_id === ownerId &&
        Number(storedDispatch.lease_epoch) === Number(leaseEpoch) &&
        storedDispatch.status !== 'terminal'
      if (matches && storedDispatch) {
        storedDispatch.status = 'terminal'
        storedDispatch.outcome = outcome
        storedDispatch.client_notified = Boolean(clientNotified)
        storedDispatch.terminal_at = Date.now()
        storedDispatch.lease_until = null
        return { rows: [{ dispatch_id: dispatchId }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT * FROM ocp_agent_processes WHERE process_id = $1')) {
      const rec = ocpProcesses.get(String(params[0]))
      return { rows: rec ? [{ ...rec }] : [], rowCount: rec ? 1 : 0 }
    }
    if (sql.includes('INSERT INTO ocp_agent_processes')) {
      const rec = {
        process_id: String(params[0]),
        root_task_id: String(params[1]),
        lease_epoch: String(params[2]),
        parent_process_id: params[3] ? String(params[3]) : null,
        deadline_at: params[4] ?? null,
        state: String(params[5]),
        step_seq: String(params[6]),
        event_seq: String(params[7]),
      }
      ocpProcesses.set(rec.process_id, rec)
      ocpJournal.push({ ...rec })
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('UPDATE ocp_agent_processes AS p')) {
      const ids = params[0] as string[]
      const epochs = params[1] as string[]
      const newEpochs = params[2] as string[]
      const newSteps = params[3] as number[]
      const newEvents = params[4] as number[]
      const nextState = String(params[5])
      const updated: Array<{ process_id: string }> = []
      for (let i = 0; i < ids.length; i++) {
        const rec = ocpProcesses.get(ids[i]!)
        if (rec && rec.lease_epoch === epochs[i] && Number(rec.step_seq) + 1 === newSteps[i]) {
          rec.state = nextState
          rec.lease_epoch = newEpochs[i]!
          rec.step_seq = String(newSteps[i]!)
          rec.event_seq = String(newEvents[i]!)
          ocpJournal.push({ ...rec })
          updated.push({ process_id: String(rec.process_id) })
        }
      }
      return { rows: updated, rowCount: updated.length }
    }
    return { rows: [], rowCount: 0 }
  }

  const pool = {
    query: runQuery,
    async connect() {
      return { query: runQuery, release() {} }
    },
  }

  const fakeBackend = {
    kind: 'remote-driver-v4' as const,
    version: 4 as const,
    engineId: 'antigravity',
    authorityEngine: 'antigravity' as const,
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    sessionKey: VALID_SWARM_KEY,
    operationId: OP_ID_GEN1,
    generation: '1',
    profileId: 'prof-1',
    authEpoch: 'epoch-1',
  }

  const cc5Runtime = {
    async ensureLane(input: {
      uid: number
      sessionKey: string
      canonicalModel: string
      slotGroupSessionKey?: string
    }) {
      ensuredCalls.push({
        uid: input.uid,
        sessionKey: input.sessionKey,
        model: input.canonicalModel,
        ...(input.slotGroupSessionKey ? { slotGroupSessionKey: input.slotGroupSessionKey } : {}),
      })
      overrides.duringEnsure?.()
      return { ...fakeBackend, sessionKey: input.sessionKey, operationId: currentOp }
    },
    async releaseSessionKey(
      uid: number,
      sessionKey: string,
      opts?: { operationId?: string; generation?: string },
    ) {
      releasedCalls.push({ uid, sessionKey, opts })
      if (overrides.laneReleaseState) {
        return {
          released: overrides.laneReleaseState === 'released' || overrides.laneReleaseState === 'not_found',
          state: overrides.laneReleaseState,
        }
      }
      if (opts?.operationId && opts.operationId !== currentOp) {
        return { released: false, state: 'mismatch' as const }
      }
      return { released: true, state: 'released' as const }
    },
  }

  const entry = {
    canonicalModel: overrides.canonicalModel ?? 'antigravity-gemini-4-neon-remote',
    engine: overrides.engine ?? 'antigravity',
    placement: overrides.placement ?? 'remote_pool',
    contextWindow: 1_000_000,
    capabilitySchemaVersion: 1,
    capabilityProfile: {
      supportsVision: true,
      reasoning: { supported: ['medium', 'high', 'xhigh'], codexModelDefault: null },
      ccb: { capabilityZero: false, supportsThinking: true, contextOwner: 'gateway' },
    },
  }

  const handler = makeDelegateRemoteLaneHandler({
    identityRepo: {
      async findActiveByHostAndBoundIp() {
        if (overrides.authOk === false) return null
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
    flavorIdentity: {
      status: 'ok',
      flavor: overrides.flavor ?? 'selfhost',
    } as never,
    env: {
      OC_SELFHOST_CC5_T1555U_ENABLED: '1',
      OC_SELFHOST_CC5_T1555U_TEST_UID: '3',
    },
    loadUserModelAuthz: (async () => ({ userId: 3n })) as never,
    cc5RuntimeRef: { current: overrides.relay ?? (cc5Runtime as never) },
    getModelAuthoritySigner: () =>
      ({
        signBundle: (payload: Record<string, unknown>, opts?: { leaseTtlMs?: number }) => {
          signedInputs.push({ payload, opts })
          return {
            payload: { ...payload, authorityTurnId: '2'.repeat(32) },
            bundle: {
              v: 1,
              sig: 'test-sig',
              payload: { ...payload, authorityTurnId: '2'.repeat(32) },
            },
          }
        },
      }) as never,
    getModelCatalog: () =>
      ({
        assertFresh: async () => ({
          executionRevision: 7,
          securityEpoch: 1n,
          aliasToCanonical: (m: string) => m,
          resolve: (m: string) => (m === entry.canonicalModel ? entry : undefined),
          canUseModel: () => overrides.canUseModel ?? true,
        }),
      }) as never,
  })

  return {
    handler,
    fakeBackend,
    sqlCalls,
    releasedCalls,
    ensuredCalls,
    signedInputs,
    setCurrentOp(op: string) {
      currentOp = op
    },
    getStoredDispatch() {
      return storedDispatch
    },
    getStoredDispatches() {
      return storedDispatches
    },
    getOcpProcess(dispatchId: string) {
      return ocpProcesses.get(dispatchId)
    },
    getOcpJournal() {
      return ocpJournal
    },
    restore() {
      if (prevChannel === undefined) delete process.env.OC_RUNTIME_CHANNEL
      else process.env.OC_RUNTIME_CHANNEL = prevChannel
    },
  }
}

describe('internalDelegateRemoteLane (OCV5-835)', () => {
  it('OCV5-1254: one dispatch and one signature per swarm or delegate request across relay drain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-child-'))
    const socketPath = join(dir, 'relay.sock')
    const relay = createRemoteRelayClient({ socketPath, secret: TEST_SECRET_HEX })
    const h = makeHarness({ relay })
    const seen: string[] = []
    const server = createServer(async (req, res) => {
      let payload = ''
      for await (const chunk of req) payload += chunk
      seen.push(payload)
      if (seen.length % 2 === 1) {
        res.writeHead(503).end(JSON.stringify({ ok: false, error: { code: 'REMOTE_POOL_DRAINING_RETRY_LATER' } }))
        return
      }
      res.end(JSON.stringify({
        ok: true, result: { ...h.fakeBackend, sessionKey: JSON.parse(payload).sessionKey },
      }))
    })
    try {
      await new Promise<void>((resolve) => server.listen(socketPath, resolve))
      for (const sessionKey of [VALID_SWARM_KEY, VALID_DELEGATE_KEY]) {
        const r = makeRes()
        await h.handler(
          makeReq('POST', {
            sessionKey, model: 'antigravity-gemini-4-neon-remote', agentId: 'main',
            delegateAgentId: sessionKey === VALID_SWARM_KEY ? 'swarm:worker1' : 'coding-assistant',
            parentTurnKey: OWNED_PARENT_TURN_KEY,
          }),
          r.res, { hostUuid: 'host-1', boundIp: '172.18.0.5' }, DELEGATE_REMOTE_LANE_ENSURE_PATH,
        )
        assert.equal(r.status, 200, JSON.stringify(r.json()))
        assert.equal(seen.at(-2), seen.at(-1))
        assert.equal(JSON.parse(seen.at(-1)!).sessionKey, sessionKey)
      }
      assert.equal(seen.length, 4)
      assert.equal(h.signedInputs.length, 2)
      assert.equal(h.getStoredDispatches().length, 2)
    } finally {
      h.restore()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns 404 on non-selfhost flavor and 405 on GET', async () => {
    const h = makeHarness({ flavor: 'commercial' })
    try {
      const r1 = makeRes()
      await h.handler(
        makeReq('POST', {}),
        r1.res,
        { hostUuid: 'host-1', boundIp: '172.18.0.5' },
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(r1.status, 404)

      const r2 = makeRes()
      await h.handler(
        makeReq('GET'),
        r2.res,
        { hostUuid: 'host-1', boundIp: '172.18.0.5' },
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(r2.status, 405)
    } finally {
      h.restore()
    }
  })

  it('rejects unauthenticated (401), webchat sessionKey (400), local model (400), forbidden model (403), and foreign parentTurnKey (403)', async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    const hAuth = makeHarness({ authOk: false })
    try {
      const r = makeRes()
      await hAuth.handler(
        makeReq('POST', { sessionKey: VALID_SWARM_KEY, model: 'antigravity-gemini-4-neon-remote' }),
        r.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(r.status, 401)
    } finally {
      hAuth.restore()
    }

    const hLocal = makeHarness({ placement: 'local' })
    try {
      const rWeb = makeRes()
      await hLocal.handler(
        makeReq('POST', {
          sessionKey: 'agent:main:webchat:dm:sess-12345678',
          model: 'antigravity-gemini-4-neon-remote',
        }),
        rWeb.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rWeb.status, 400)

      const rLocal = makeRes()
      await hLocal.handler(
        makeReq('POST', { sessionKey: VALID_DELEGATE_KEY, model: 'antigravity-gemini-4-neon-remote' }),
        rLocal.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rLocal.status, 400)
    } finally {
      hLocal.restore()
    }

    const hForbid = makeHarness({ canUseModel: false })
    try {
      const rForbid = makeRes()
      await hForbid.handler(
        makeReq('POST', { sessionKey: VALID_DELEGATE_KEY, model: 'antigravity-gemini-4-neon-remote' }),
        rForbid.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rForbid.status, 403)
    } finally {
      hForbid.restore()
    }

    const hParent = makeHarness()
    try {
      const rParent = makeRes()
      await hParent.handler(
        makeReq('POST', {
          sessionKey: VALID_DELEGATE_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          parentTurnKey: FOREIGN_PARENT_TURN_KEY,
        }),
        rParent.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rParent.status, 403)
      assert.equal(hParent.ensuredCalls.length, 0, 'invalid parentTurnKey must reject before acquiring lane')
    } finally {
      hParent.restore()
    }
  })

  it('signs TURN_LEASE_TTL_MS with Master-verified delegate billingAttribution and enforces ownership + operationId on release', async () => {
    const h = makeHarness()
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    try {
      const rEnsure = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          agentId: 'main',
          delegateAgentId: 'swarm:worker1',
          parentTurnKey: OWNED_PARENT_TURN_KEY,
        }),
        rEnsure.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rEnsure.status, 200, JSON.stringify(rEnsure.json()))
      const body = rEnsure.json()
      assert.equal(h.signedInputs.length, 1)
      assert.equal(h.signedInputs[0]?.opts?.leaseTtlMs, TURN_LEASE_TTL_MS)
      assert.deepEqual(h.signedInputs[0]?.payload.billingAttribution, {
        mode: 'delegate',
        parentTurnKey: OWNED_PARENT_TURN_KEY,
        parentSessionId: 'parent-sess-1',
        delegateAgentId: 'swarm:worker1',
      })

      // Foreign/mismatched ownerId release with VALID operationId must return 403 and NEVER stop the lane (B2)
      const rWrongOwner = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          dispatchId: body.dispatchId,
          ownerId: 'wrong-owner',
          leaseEpoch: body.leaseEpoch,
          operationId: OP_ID_GEN1,
          outcome: 'completed',
          releaseLane: true,
        }),
        rWrongOwner.res,
        ctx,
        DELEGATE_REMOTE_LANE_RELEASE_PATH,
      )
      assert.equal(rWrongOwner.status, 403)
      assert.equal(rWrongOwner.json().dispatchUpdated, false)
      assert.equal(rWrongOwner.json().released, false)
      assert.equal(rWrongOwner.json().state, 'forbidden')
      assert.equal(h.releasedCalls.length, 0, 'wrong-owner release must NOT call releaseSessionKey')
      assert.equal(h.getStoredDispatch()?.status, 'admitted', 'foreign release must leave dispatch untouched')

      // Stale operationId with valid owner returns mismatch without stopping successor lane
      const rStaleOp = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          dispatchId: body.dispatchId,
          ownerId: body.ownerId,
          leaseEpoch: body.leaseEpoch,
          operationId: OP_ID_GEN2,
          outcome: 'completed',
          releaseLane: true,
        }),
        rStaleOp.res,
        ctx,
        DELEGATE_REMOTE_LANE_RELEASE_PATH,
      )
      assert.equal(rStaleOp.status, 200)
      assert.equal(rStaleOp.json().released, false)
      assert.equal(rStaleOp.json().state, 'mismatch')

      // Idempotent retry with matching operationId releases lane cleanly
      const rRel = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          dispatchId: body.dispatchId,
          ownerId: body.ownerId,
          leaseEpoch: body.leaseEpoch,
          operationId: OP_ID_GEN1,
          generation: '1',
          outcome: 'completed',
          releaseLane: true,
        }),
        rRel.res,
        ctx,
        DELEGATE_REMOTE_LANE_RELEASE_PATH,
      )
      assert.equal(rRel.status, 200)
      assert.equal(rRel.json().released, true)
      assert.equal(h.getStoredDispatch()?.status, 'terminal')
    } finally {
      h.restore()
    }
  })

  it('releases only the late lane when a worker disconnects during placement', async () => {
    const r = makeRes()
    const h = makeHarness({ duringEnsure: () => { Object.defineProperty(r.res, 'destroyed', { value: true }) } })
    try {
      await h.handler(
        makeReq('POST', { sessionKey: VALID_DELEGATE_KEY, model: 'antigravity-gemini-4-neon-remote' }),
        r.res, { hostUuid: 'host-1', boundIp: '172.18.0.5' }, DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(h.ensuredCalls.length, 1)
      assert.equal(h.releasedCalls.length, 1)
      assert.equal(h.releasedCalls[0]?.opts?.operationId, OP_ID_GEN1)
      assert.equal(h.releasedCalls[0]?.opts?.generation, '1')
    } finally { h.restore() }
  })

  it('rolls back lane on admitDispatch throw, rolls back both dispatch & lane on bind throw, and returns 503 on unproven stop', async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }

    const hAdmitFail = makeHarness({ failAdmit: true })
    try {
      const r = makeRes()
      await hAdmitFail.handler(
        makeReq('POST', {
          sessionKey: VALID_DELEGATE_KEY,
          model: 'antigravity-gemini-4-neon-remote',
        }),
        r.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(r.status, 500)
      assert.equal(hAdmitFail.releasedCalls.length, 1, 'admitDispatch throw must release acquired lane')
      assert.equal(hAdmitFail.releasedCalls[0]?.opts?.operationId, OP_ID_GEN1)
    } finally {
      hAdmitFail.restore()
    }

    const hBindFail = makeHarness({ failBind: true })
    try {
      const r = makeRes()
      await hBindFail.handler(
        makeReq('POST', {
          sessionKey: VALID_DELEGATE_KEY,
          model: 'antigravity-gemini-4-neon-remote',
        }),
        r.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(r.status, 500)
      assert.equal(hBindFail.releasedCalls.length, 1)
      assert.equal(hBindFail.getStoredDispatch()?.status, 'terminal')
    } finally {
      hBindFail.restore()
    }

    const hUnknownStop = makeHarness({ laneReleaseState: 'unknown' })
    try {
      const r = makeRes()
      await hUnknownStop.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          operationId: OP_ID_GEN1,
          releaseLane: true,
        }),
        r.res,
        ctx,
        DELEGATE_REMOTE_LANE_RELEASE_PATH,
      )
      assert.equal(r.status, 503)
      assert.equal(r.json().released, false)
      assert.equal(r.json().state, 'unknown')
    } finally {
      hUnknownStop.restore()
    }
  })

  it('OCV5-897 B5: rejects non-4-family remote_pool delegate models with 400 before lane ensure or dispatch', async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    for (const [model, engine] of [
      ['box-claude-opus-5-5', 'ccb'],
      ['antigravity-claude-sonnet-5.5', 'antigravity'],
    ] as const) {
      const h = makeHarness({ canonicalModel: model, engine })
      try {
        const r = makeRes()
        await h.handler(
          makeReq('POST', { sessionKey: VALID_DELEGATE_KEY, model }),
          r.res,
          ctx,
          DELEGATE_REMOTE_LANE_ENSURE_PATH,
        )
        assert.equal(r.status, 400, model)
        assert.equal(
          (r.json().error as { code?: string } | undefined)?.code,
          'DELEGATE_REMOTE_LANE_MODEL_FAMILY_NOT_ALLOWED',
        )
        assert.equal(h.ensuredCalls.length, 0, `${model} must not call ensureLane`)
        assert.equal(h.getStoredDispatch(), null, `${model} must not insert turn_dispatches`)
      } finally {
        h.restore()
      }
    }
  })

  it('OCV5-898 R2: rejects unverified parentTurnKey even with matching parentSessionId (403), accepts positive Master evidence and backfills fast path', async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    const UNVERIFIED_KEY = '9'.repeat(64)
    const EVIDENCED_KEY = '8'.repeat(64)
    const WAIVED_EVIDENCED_KEY = '7'.repeat(64)
    const PARENT_SESS = 'webmwvihnbb151ji6'
    const OTHER_SESS = 'webmwwg72yp1adrv5'

    const h = makeHarness({
      activeParentDispatches: [
        {
          dispatch_id: '33333333-3333-4333-8333-333333333333',
          attempt_no: 1,
          user_id: '3',
          agent_container_id: String(TEST_CONTAINER_ID),
          session_id: PARENT_SESS,
          turn_key: null,
          evidence_turn_key: EVIDENCED_KEY,
        },
        {
          dispatch_id: '44444444-4444-4444-8444-444444444444',
          attempt_no: 1,
          user_id: '3',
          agent_container_id: String(TEST_CONTAINER_ID),
          session_id: OTHER_SESS,
          turn_key: null,
          evidence_turn_key: WAIVED_EVIDENCED_KEY,
        },
      ],
      rejectBindTurnKeys: [WAIVED_EVIDENCED_KEY],
    })
    try {
      // 1. BLOCKER 1: Caller-supplied key with matching active parentSessionId but NO positive Master evidence MUST return 403
      const rUnverified = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_DELEGATE_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          delegateAgentId: 'coding-assistant',
          parentSessionId: PARENT_SESS,
          parentTurnKey: UNVERIFIED_KEY,
        }),
        rUnverified.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rUnverified.status, 403)
      assert.equal(
        (rUnverified.json().error as { code?: string } | undefined)?.code,
        'DELEGATE_REMOTE_LANE_PARENT_TURN_INVALID',
      )
      assert.equal(h.ensuredCalls.length, 0, 'unverified parentTurnKey must reject before lane ensure')

      // 2. Positive Master evidence with wrong parentSessionId MUST return 403
      const rWrongSess = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_DELEGATE_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          parentSessionId: OTHER_SESS,
          parentTurnKey: EVIDENCED_KEY,
        }),
        rWrongSess.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rWrongSess.status, 403)
      assert.equal(h.ensuredCalls.length, 0)

      // 3. Positive Master evidence (authority_turn_dispatches / inflight journal) + matching session -> backfills & signs 200
      const rOk = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_DELEGATE_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          delegateAgentId: 'coding-assistant',
          parentSessionId: PARENT_SESS,
          parentTurnKey: EVIDENCED_KEY,
        }),
        rOk.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rOk.status, 200, JSON.stringify(rOk.json()))
      assert.deepEqual(h.signedInputs[0]?.payload.billingAttribution, {
        mode: 'delegate',
        parentTurnKey: EVIDENCED_KEY,
        parentSessionId: PARENT_SESS,
        delegateAgentId: 'coding-assistant',
      })

      // 4. Subsequent delegate call on the same parent turn hits fast path directly (no second bind UPDATE)
      const bindCallsBefore = h.sqlCalls.filter((c) => c.sql.includes('open-turn:bind-active-dispatch-turn-key')).length
      const rFast = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          delegateAgentId: 'swarm:w1',
          parentSessionId: PARENT_SESS,
          parentTurnKey: EVIDENCED_KEY,
        }),
        rFast.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rFast.status, 200, JSON.stringify(rFast.json()))
      const bindCallsAfter = h.sqlCalls.filter((c) => c.sql.includes('open-turn:bind-active-dispatch-turn-key')).length
      assert.equal(bindCallsAfter, bindCallsBefore, 'backfilled parent turn must hit fast verify path')

      // 5. Evidence whose guarded bind fails (e.g. waived/conflict) MUST return 403
      const rWaived = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_DELEGATE_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          parentSessionId: OTHER_SESS,
          parentTurnKey: WAIVED_EVIDENCED_KEY,
        }),
        rWaived.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rWaived.status, 403)
      assert.equal(
        (rWaived.json().error as { code?: string } | undefined)?.code,
        'DELEGATE_REMOTE_LANE_PARENT_TURN_INVALID',
      )
    } finally {
      h.restore()
    }
  })

  it("OCV5-1019: writes runtime_kind='docker' (never runtime_channel 'v5') on delegate remote-lane ensure", async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    const h = makeHarness()
    try {
      const r = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          delegateAgentId: 'author-reconciler',
          parentTurnKey: OWNED_PARENT_TURN_KEY,
        }),
        r.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(r.status, 200, JSON.stringify(r.json()))
      const insertCall = h.sqlCalls.find((c) => c.sql.includes('INSERT INTO turn_dispatches'))
      assert.ok(insertCall, 'must insert turn_dispatches row')
      assert.equal(insertCall.params[13], 'docker', 'turn_dispatches.runtime_kind must be docker, never v5')
      assert.notEqual(insertCall.params[13], 'v5')
    } finally {
      h.restore()
    }
  })

  it('OCV5-1132: verifies slotGroupSessionKey ownership before forwarding to ensureLane and rejects forged session keys with 403', async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    const h = makeHarness()
    try {
      // 1) Owned coordinator session key matching verified parentSessionId -> accepted & forwarded.
      const rOk = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          delegateAgentId: 'swarm:worker-1',
          parentTurnKey: OWNED_PARENT_TURN_KEY,
          slotGroupSessionKey: 'agent:main:webchat:dm:parent-sess-1',
        }),
        rOk.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rOk.status, 200, JSON.stringify(rOk.json()))
      assert.equal(h.ensuredCalls[0]?.slotGroupSessionKey, 'agent:main:webchat:dm:parent-sess-1')

      // 2) Unowned/forged slotGroupSessionKey -> rejected with 403 DELEGATE_REMOTE_LANE_SLOT_GROUP_INVALID.
      const rForged = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          delegateAgentId: 'swarm:worker-1',
          parentTurnKey: OWNED_PARENT_TURN_KEY,
          slotGroupSessionKey: 'agent:main:webchat:dm:foreign-chat-999',
        }),
        rForged.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rForged.status, 403)
      assert.equal(
        (rForged.json().error as { code?: string } | undefined)?.code,
        'DELEGATE_REMOTE_LANE_SLOT_GROUP_INVALID',
      )
      assert.equal(h.ensuredCalls.length, 1, 'forged slotGroupSessionKey must not invoke ensureLane')
    } finally {
      h.restore()
    }
  })

  it('OCV5-1185 B5: derives authoritative child ExecutionSpan ignoring forged verification_budget/rootTurnId and never consumes verification run turn cap', async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    const h = makeHarness()
    const targetRunId = '99999999-9999-4999-8999-999999999999'

    try {
      // 1) Container sends 3 delegate `/ensure` requests attempting to forge verification_budget + targetRunId
      //    across body.executionSpan, body.rootTurnId, and x-openclaude-* headers (exceeding maxPaidTurnsPerRun=2).
      for (let i = 0; i < 3; i++) {
        const r = makeRes()
        await h.handler(
          makeReq(
            'POST',
            {
              sessionKey: `${VALID_DELEGATE_KEY}-${i}`,
              model: 'antigravity-gemini-4-neon-remote',
              delegateAgentId: 'coding-assistant',
              parentTurnKey: OWNED_PARENT_TURN_KEY,
              rootTurnId: targetRunId,
              slotGroupId: 'sg-unverified-group',
              parentSpanYielded: true,
              executionSpan: {
                spanId: `forged-span-${i}`,
                parentSpanId: 'forged-parent',
                rootTurnId: targetRunId,
                dispatchMode: 'verification',
                timelineBinding: 'anchored_visible',
                billingScope: 'verification_budget',
                leasePolicy: 'standard',
                slotGroupId: 'sg-forged-span-group',
              },
            },
            VALID_AUTH_HEADER,
            {
              [EXECUTION_SPAN_HEADER]: JSON.stringify({
                dispatchMode: 'verification',
                billingScope: 'verification_budget',
                rootTurnId: targetRunId,
                leasePolicy: 'standard',
              }),
              [EXECUTION_SPAN_ROOT_TURN_HEADER]: targetRunId,
              [EXECUTION_SPAN_SLOT_GROUP_HEADER]: 'sg-forged-hdr-group',
            },
          ),
          r.res,
          ctx,
          DELEGATE_REMOTE_LANE_ENSURE_PATH,
        )
        assert.equal(r.status, 200, JSON.stringify(r.json()))
        const bodyOut = r.json()
        const spanOut = bodyOut.executionSpan as Record<string, unknown>
        assert.equal(spanOut.dispatchMode, 'delegate')
        assert.equal(spanOut.billingScope, 'user_turn')
        assert.equal(spanOut.leasePolicy, 'extendable_headless')
        assert.equal(spanOut.rootTurnId, OWNED_PARENT_TURN_KEY)
        assert.equal(spanOut.parentSpanId, OWNED_PARENT_TURN_KEY)
        assert.equal(spanOut.spanId, bodyOut.dispatchId)
        assert.equal(spanOut.slotGroupId, undefined, 'unowned slotGroupId without verified slotGroupSessionKey must be ignored')
      }

      assert.equal(h.getStoredDispatches().length, 3)
      for (const row of h.getStoredDispatches()) {
        const stamped = (row.shutdown_ctx as { executionSpan?: Record<string, unknown> } | null)
          ?.executionSpan
        assert.ok(stamped, 'shutdown_ctx.executionSpan must be stamped')
        assert.equal(stamped.billingScope, 'user_turn')
        assert.equal(stamped.dispatchMode, 'delegate')
        assert.equal(stamped.rootTurnId, OWNED_PARENT_TURN_KEY)
        assert.notEqual(stamped.rootTurnId, targetRunId)
      }

      // 2) Defense-in-depth: even if a container delegate row in `turn_dispatches` (same uid=3!)
      //    hypothetically carried `billingScope='verification_budget'` and `rootTurnId=targetRunId`
      //    in `shutdown_ctx`, `admitVerificationTurnBudget` MUST exclude it and report paidTurnsSoFar=0.
      const allDispatches: Array<Record<string, unknown>> = [
        ...h.getStoredDispatches(),
        {
          dispatch_id: '88888888-8888-4888-8888-888888888888',
          user_id: '3',
          session_id: VALID_DELEGATE_KEY,
          billing_request_id: '00112233445566778899aabbccddeeff',
          owner_id: `delegate-remote:${TEST_CONTAINER_ID}:88888888`,
          shutdown_ctx: {
            executionSpan: {
              dispatchMode: 'verification',
              billingScope: 'verification_budget',
              rootTurnId: targetRunId,
            },
          },
        },
      ]
      const existingRuns = new Set<string>([targetRunId])

      const budgetSqlCalls: string[] = []
      const runBudgetQuery = async (sql: string, params: unknown[] = []) => {
        budgetSqlCalls.push(sql)
        if (sql.includes('FROM system_settings')) {
          return {
            rows: [{ value: { version: 1, uid: 3, maxPaidTurnsPerRun: 2 } }],
            rowCount: 1,
          }
        }
        if (sql.includes('FROM turn_dispatches td')) {
          const likePrefix = String(params[0]).replace(/%$/, '')
          const runId = String(params[1])
          const policyUid = String(params[2])
          if (!existingRuns.has(runId)) return { rows: [{ cnt: '0' }], rowCount: 1 }
          const matched = allDispatches.filter((td) => {
            if (String(td.user_id) !== policyUid) return false
            const ownerId = String(td.owner_id ?? '')
            if (ownerId.startsWith('delegate-remote:')) return false
            const billingReq = String(td.billing_request_id ?? '')
            if (billingReq.startsWith(likePrefix)) return true
            const sess = String(td.session_id ?? '')
            const reservedSess =
              sess.startsWith('agent:v4verify:') ||
              sess.startsWith('agent:main:v4v:') ||
              sess.startsWith('remote-driver-verify:')
            const span = (
              td.shutdown_ctx as { executionSpan?: Record<string, unknown> } | null | undefined
            )?.executionSpan
            return (
              reservedSess &&
              span?.dispatchMode === 'verification' &&
              span?.billingScope === 'verification_budget' &&
              span?.rootTurnId === runId
            )
          })
          return { rows: [{ cnt: String(matched.length) }], rowCount: 1 }
        }
        if (sql.includes('FROM usage_records')) {
          return { rows: [{ settled: '0' }], rowCount: 1 }
        }
        if (sql.includes('FROM request_finalize_journal')) {
          return { rows: [{ cnt: '0' }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      const verifyPool = {
        query: runBudgetQuery,
        async connect() {
          return { query: runBudgetQuery, release() {} }
        },
      }

      // Forged non-rdv requestId is rejected even when explicit verification_budget span is passed
      await assert.rejects(
        () =>
          admitVerificationTurnBudget(verifyPool as never, {
            runId: targetRunId,
            requestId: 'drl-forged-request-id',
            executionSpan: {
              dispatchMode: 'verification',
              billingScope: 'verification_budget',
              rootTurnId: targetRunId,
            },
          }),
        /REMOTE_VERIFICATION_REQUEST_SCOPE_INVALID/,
      )

      // Independent verification run still sees paidTurnsSoFar === 0 despite 4 delegate rows!
      const admitted = await admitVerificationTurnBudget(verifyPool as never, {
        runId: targetRunId,
        requestId: `rdv-${targetRunId}-g1-1`,
      })
      assert.equal(admitted.paidTurnsSoFar, 0)
      const countSql = budgetSqlCalls.find((s) => s.includes('FROM turn_dispatches td')) ?? ''
      assert.match(countSql, /FROM remote_driver_verification_runs r/)
      assert.match(countSql, /NOT LIKE 'delegate-remote:%'/)

      // Legitimate server-bound verification dispatches DO count toward maxPaidTurnsPerRun=2
      allDispatches.push(
        {
          dispatch_id: '77777777-7777-4777-8777-777777777771',
          user_id: '3',
          session_id: `agent:v4verify:webchat:dm:rv_${targetRunId.replaceAll('-', '')}_g1`,
          billing_request_id: `rdv-${targetRunId}-g1-1`,
          owner_id: OP_ID_GEN1,
          shutdown_ctx: null,
        },
        {
          dispatch_id: '77777777-7777-4777-8777-777777777772',
          user_id: '3',
          session_id: `agent:v4verify:webchat:dm:rv_${targetRunId.replaceAll('-', '')}_g2`,
          billing_request_id: `rdv-${targetRunId}-g2-1`,
          owner_id: OP_ID_GEN2,
          shutdown_ctx: null,
        },
      )
      await assert.rejects(
        () =>
          admitVerificationTurnBudget(verifyPool as never, {
            runId: targetRunId,
            requestId: `rdv-${targetRunId}-g3-1`,
          }),
        /REMOTE_VERIFICATION_TURN_CAP_EXCEEDED/,
      )
    } finally {
      h.restore()
    }
  })

  it('OCV5-1543: only a winning child terminal CAS wakes its writer, retaining a busy cleanup retry', async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    const options: { releaseCas?: 'lost' | 'error' } = {}
    const h = makeHarness(options)
    try {
      const ensured = makeRes()
      await h.handler(makeReq('POST', {
        sessionKey: VALID_SWARM_KEY, model: 'antigravity-gemini-4-neon-remote',
        delegateAgentId: 'swarm:worker1', parentTurnKey: OWNED_PARENT_TURN_KEY,
      }), ensured.res, ctx, DELEGATE_REMOTE_LANE_ENSURE_PATH)
      assert.equal(ensured.status, 200)
      const { dispatchId, ownerId, leaseEpoch } = ensured.json()
      const release = async (overrides: Record<string, unknown> = {}) => {
        const r = makeRes()
        await h.handler(makeReq('POST', {
          sessionKey: VALID_SWARM_KEY, dispatchId, ownerId, leaseEpoch, releaseLane: false, ...overrides,
        }), r.res, ctx, DELEGATE_REMOTE_LANE_RELEASE_PATH)
        return r
      }
      let checks = 0
      let finish!: () => void
      const retried = new Promise<void>(resolve => { finish = resolve })
      atImageBoundary(TEST_CONTAINER_ID, () => {
        if (++checks === 1) return // Gateway has not finished detaching the child yet.
        atImageBoundary(TEST_CONTAINER_ID)
        finish()
      })
      const original = imageBoundaryEdge(TEST_CONTAINER_ID)
      assert.equal((await release({ ownerId: 'wrong' })).status, 403)
      assert.equal((await release({ leaseEpoch: Number(leaseEpoch) + 1 })).status, 403)
      options.releaseCas = 'lost'
      assert.equal((await release()).json().dispatchUpdated, false)
      options.releaseCas = 'error'
      assert.equal((await release()).status, 503)
      assert.equal(writerWaitMs(TEST_CONTAINER_ID), 0)
      assert.equal(checks, 0)
      assert.equal(imageBoundaryEdge(TEST_CONTAINER_ID), original)

      delete options.releaseCas
      assert.equal((await release()).json().dispatchUpdated, true)
      assert.notEqual(imageBoundaryEdge(TEST_CONTAINER_ID), original)
      assert.equal(writerWaitMs(TEST_CONTAINER_ID), 0, 'a child completion cannot freeze an active parent')
      const deadline = setTimeout(finish, 3000)
      await retried
      clearTimeout(deadline)
      assert.equal(checks, 2)

      atImageBoundary(TEST_CONTAINER_ID, () => { checks++ })
      const next = imageBoundaryEdge(TEST_CONTAINER_ID)
      assert.equal((await release()).json().dispatchUpdated, false)
      assert.equal(imageBoundaryEdge(TEST_CONTAINER_ID), next)
      assert.equal(writerWaitMs(TEST_CONTAINER_ID), 0)
      assert.equal(h.releasedCalls.length, 0)
    } finally {
      atImageBoundary(TEST_CONTAINER_ID)
      h.restore()
    }
  })

  it('OCV5-1403: /release terminateOwnedDispatch transitions ocp_agent_processes from CREATED to terminal', async () => {
    const ctx = { hostUuid: 'host-1', boundIp: '172.18.0.5' }
    const h = makeHarness()
    try {
      const rEnsure = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          model: 'antigravity-gemini-4-neon-remote',
          delegateAgentId: 'author-ocp02',
          parentTurnKey: OWNED_PARENT_TURN_KEY,
        }),
        rEnsure.res,
        ctx,
        DELEGATE_REMOTE_LANE_ENSURE_PATH,
      )
      assert.equal(rEnsure.status, 200, JSON.stringify(rEnsure.json()))
      const ensured = rEnsure.json() as { dispatchId: string; ownerId: string; leaseEpoch: number }
      await flushOcpProcessHooksForTest()
      assert.equal(h.getOcpProcess(ensured.dispatchId)?.state, 'CREATED')

      const rRel = makeRes()
      await h.handler(
        makeReq('POST', {
          sessionKey: VALID_SWARM_KEY,
          dispatchId: ensured.dispatchId,
          ownerId: ensured.ownerId,
          leaseEpoch: ensured.leaseEpoch,
          operationId: OP_ID_GEN1,
          generation: '1',
          outcome: 'completed',
          releaseLane: true,
        }),
        rRel.res,
        ctx,
        DELEGATE_REMOTE_LANE_RELEASE_PATH,
      )
      assert.equal(rRel.status, 200)
      assert.equal(rRel.json().dispatchUpdated, true)
      await flushOcpProcessHooksForTest()
      assert.equal(h.getOcpProcess(ensured.dispatchId)?.state, 'COMPLETED')
      assert.deepEqual(
        h.getOcpJournal()
          .filter((j) => j.process_id === ensured.dispatchId)
          .map((j) => `${j.step_seq}:${j.state}`),
        ['0:CREATED', '1:RUNNING', '2:COMPLETED'],
      )
    } finally {
      h.restore()
    }
  })
})
