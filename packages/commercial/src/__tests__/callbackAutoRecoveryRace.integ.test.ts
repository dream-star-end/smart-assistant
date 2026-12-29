import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, test } from 'node:test'
import {
  type DispatchRequestContent,
  LOSSLESS_TURN_TAPE_VERSION,
  computeDispatchRequestHash,
} from '@openclaude/protocol'
import type { MessageLike } from '@openclaude/storage'
import { getPool } from '../db/index.js'
import '../bootstrap/pgSessionsRuntimeDeps.js'
import { type PgSessionsBackend, createPgSessionsBackend } from '../db/pgSessionsBackend.js'
import { forgetBusyRelease, rememberBusyRelease } from '../db/sessions/releaseIdleHints.js'
import { snapshotAdmissionRequest } from '../dispatch/admissionRestartRecovery.js'
import { _resetContainerStopFenceForTest } from '../dispatch/containerStopFence.js'
import { casToTerminal, getDispatch } from '../dispatch/turnDispatchStore.js'
import { claimDueRecoveryJobs } from '../dispatch/turnRecoveryStore.js'
import { truncateAllForTest, useDedicatedTestDatabase } from './helpers/db.js'

const fixture = useDedicatedTestDatabase('ocv5_callback_recovery_race_test')
const sessionId = 's-callback-recovery-race'
const otherSessionId = 's-callback-recovery-other'
const sourceId = 'm-source-clear-debt'

let uid: bigint
let backend: PgSessionsBackend
let decisions: Array<{ scheduled: boolean; reason?: string; mode?: string }>

const sha = (input: Buffer | string) => createHash('sha256').update(input).digest('hex')

function makeUserWire(sid: string, cmid: string, text: string): Record<string, unknown> {
  return {
    type: 'inbound.message',
    channel: 'webchat',
    peer: { id: sid, kind: 'dm' },
    agentId: 'main',
    clientMessageId: cmid,
    idempotencyKey: `web:${cmid}:0`,
    ts: Date.now(),
    model: 'gpt-6.3-astra-400k',
    effortLevel: 'high',
    content: { text },
  }
}

async function seedAcceptedTurn(sid = sessionId, cmid = sourceId, text = 'clean technical debt') {
  const wire = makeUserWire(sid, cmid, text)
  const content = wire.content as DispatchRequestContent
  const admitted = await backend.admitUserTurn({
    uid,
    sessionUserId: `c:${uid}`,
    sessionId: sid,
    clientMessageId: cmid,
    agentId: 'main',
    model: 'gpt-6.3-astra-400k',
    requestHash: computeDispatchRequestHash(content),
    billingRequestId: randomUUID().replaceAll('-', ''),
    dispatchId: randomUUID(),
    ownerId: 'bridge-1',
    agentContainerId: 511,
    runtimeKind: 'docker',
    message: {
      id: cmid,
      role: 'user',
      text,
      ts: Date.now(),
      _routing: { model: 'gpt-6.3-astra-400k', effortLevel: 'high' },
      _admissionRestartRequest: snapshotAdmissionRequest(wire),
    } as MessageLike & { id: string },
  })
  assert.equal(admitted.kind, 'admitted')
  if (admitted.kind !== 'admitted') throw new Error('seed admission failed')
  await getPool().query(
    "UPDATE turn_dispatches SET status='accepted', accepted_at=NOW() WHERE dispatch_id=$1",
    [admitted.dispatch.dispatchId],
  )
  return admitted.dispatch
}

async function stageTurnTape(args: {
  sid?: string
  cmid: string
  dispatchId: string
  turnIndex: number
  status: 'completed' | 'interrupted' | 'crashed'
  errorCode?: string
  text: string
  thinkingText?: string
}) {
  const sid = args.sid ?? sessionId
  const createdAt = Date.now()
  const turnKey = sha(`${args.dispatchId}:${args.turnIndex}:${args.status}`)
  const payload = {
    agentId: 'main',
    sessionId: sid,
    turnIndex: args.turnIndex,
    clientMessageId: args.cmid,
    status: args.status,
    turnKey,
    createdAt,
    text: args.text,
    ...(args.thinkingText ? { thinkingText: args.thinkingText } : {}),
    ...(args.errorCode ? { errorCode: args.errorCode, errorDetail: 'container restart' } : {}),
    dispatchId: args.dispatchId,
    attemptNo: 1,
    usage: { inputTokens: 10, outputTokens: 20 },
  }
  const bytes = Buffer.from(JSON.stringify(payload))
  const hash = sha(bytes)
  const base = {
    protocolVersion: LOSSLESS_TURN_TAPE_VERSION,
    sessionId: sid,
    agentId: 'main',
    turnIndex: args.turnIndex,
    status: args.status,
    turnKey,
    tapeId: sha(`tape:${turnKey}`),
    tapeSha256: hash,
    totalBytes: bytes.length,
    partCount: 1,
    createdAt,
  }
  await backend.stageLosslessTurnTapePart(
    `c:${uid}`,
    { ...base, action: 'part', partIndex: 0, partSha256: hash, data: bytes.toString('base64') },
    bytes,
    { dispatchId: args.dispatchId, attemptNo: 1 },
  )
  return { ...base, action: 'finalize' as const, dispatchId: args.dispatchId, attemptNo: 1 }
}

function admitExclusiveCallback(clientMessageId: string, sid = sessionId, agentContainerId = 511) {
  const text = '发布已上线'
  return backend.admitUserTurn({
    uid,
    sessionUserId: `c:${uid}`,
    sessionId: sid,
    clientMessageId,
    agentId: 'main',
    model: 'gpt-6.3-astra-400k',
    exclusiveSession: true,
    requestHash: computeDispatchRequestHash({ text }),
    billingRequestId: randomUUID().replaceAll('-', ''),
    dispatchId: randomUUID(),
    ownerId: `cron-origin:${clientMessageId}`,
    agentContainerId,
    runtimeKind: 'docker',
    message: { id: clientMessageId, role: 'user', text, ts: Date.now(), _systemCallback: true },
  })
}

beforeEach(async () => {
  _resetContainerStopFenceForTest()
  if (!fixture.available) return
  await truncateAllForTest([
    'turn_recovery_jobs',
    'turn_control_requests',
    'turn_dispatches',
    'client_session_turn_tapes',
    'client_sessions',
    'request_finalize_journal',
    'usage_records',
    'credit_ledger',
  ])
  const pool = getPool()
  assert.equal(
    (await pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0].db,
    'ocv5_callback_recovery_race_test',
  )
  await pool.query(
    "DELETE FROM agent_containers WHERE user_id IN (SELECT id FROM users WHERE email='cb-recovery-race@test.local')",
  )
  await pool.query("DELETE FROM users WHERE email='cb-recovery-race@test.local'")
  uid = BigInt(
    (
      await pool.query<{ id: string }>(
        "INSERT INTO users(email,password_hash,credits,role) VALUES ('cb-recovery-race@test.local','stub',1000,'user') RETURNING id::text",
      )
    ).rows[0].id,
  )
  await pool.query(
    `INSERT INTO agent_containers(id,user_id,secret_hash,state,runtime_channel,runtime_kind)
     VALUES (511,$1,$2,'active','v5','docker')`,
    [uid.toString(), Buffer.alloc(32)],
  )
  await pool.query(
    `INSERT INTO sessions_store_migration_state
       (singleton,authority,generation,cutover_id,source_digest,completed_at)
     VALUES (true,'pg_authoritative',1,'test','test',1)
     ON CONFLICT (singleton) DO UPDATE SET authority='pg_authoritative',generation=1,
       cutover_id='test',source_digest='test',completed_at=1`,
  )
  decisions = []
  backend = createPgSessionsBackend(pool, {
    expectedGeneration: 1,
    allowConfirmedContainerRebuildAutoResume: true,
    onAutomaticRecoveryDecision: (_u, _s, verdict) => {
      decisions.push(
        verdict.scheduled
          ? { scheduled: true, mode: verdict.mode }
          : { scheduled: false, reason: verdict.reason },
      )
    },
  })
})

afterEach(() => {
  _resetContainerStopFenceForTest()
})

test('exclusive callbacks wait across abnormal Phase A, Phase B auto-recovery backoff, and recovery execution, then wake on completion', async (t) => {
  if (fixture.skipIfUnavailable(t)) return
  const pool = getPool()
  const dispatch = await seedAcceptedTurn()
  await seedAcceptedTurn(otherSessionId, 'm-other-done', 'other work')
  const otherDisp = (
    await pool.query<{ dispatch_id: string }>(
      'SELECT dispatch_id FROM turn_dispatches WHERE session_id=$1',
      [otherSessionId],
    )
  ).rows[0]!.dispatch_id
  const otherFin = await stageTurnTape({
    sid: otherSessionId,
    cmid: 'm-other-done',
    dispatchId: otherDisp,
    turnIndex: 1,
    status: 'completed',
    text: 'other done',
  })
  assert.equal((await backend.finalizeLosslessTurnTape(`c:${uid}`, otherFin)).applied, 'finalized')

  // Simulate container 511 crashing/vanishing and being replaced by active container 515.
  await pool.query("UPDATE agent_containers SET state='vanished' WHERE id=511")
  await pool.query(
    `INSERT INTO agent_containers(id,user_id,secret_hash,state,runtime_channel,runtime_kind)
     VALUES (515,$1,$2,'active','v5','docker')`,
    [uid.toString(), Buffer.alloc(32)],
  )

  let idleWakes = 0
  const hintId = `lsc-race-${randomUUID().slice(0, 8)}`
  rememberBusyRelease(hintId, `c:${uid}:${sessionId}`, async () => {
    idleWakes += 1
  })
  t.after(() => forgetBusyRelease(hintId))
  t.mock.timers.enable({ apis: ['setTimeout'] })

  // 1) Phase A (materialize: false) marks dispatch terminal=crashed/SERVICE_RESTART while Phase B is still pending.
  const crashedFin = await stageTurnTape({
    cmid: sourceId,
    dispatchId: dispatch.dispatchId,
    turnIndex: 1,
    status: 'crashed',
    errorCode: 'SERVICE_RESTART',
    thinkingText: '正在拆解并行清理步骤',
    text: '已开始执行清理',
  })
  const phaseA = await backend.finalizeLosslessTurnTape(`c:${uid}`, crashedFin, {
    materialize: false,
  })
  assert.notEqual(phaseA.applied, 'incomplete')
  assert.equal((await getDispatch(pool, dispatch.dispatchId))?.status, 'terminal')

  // Phase A of a crashed turn MUST NOT fire signalReleaseIdle.
  t.mock.timers.tick(2_000)
  await new Promise<void>((r) => setImmediate(r))
  assert.equal(idleWakes, 0, 'crashed Phase A must not wake release idle hints before Phase B')

  // All exclusive callback families must yield (session_busy) without appending messages or dispatches.
  const counts = async () =>
    (
      await pool.query<{ message_count: string; dispatches: number }>(
        'SELECT message_count, (SELECT count(*)::int FROM turn_dispatches WHERE session_id=$1) AS dispatches FROM client_sessions WHERE id=$1',
        [sessionId],
      )
    ).rows[0]!
  const before = await counts()
  for (const cbId of [hintId, 'dlgcb-race-1', 'cron-origin-race-1']) {
    assert.equal(
      (await admitExclusiveCallback(cbId)).kind,
      'session_busy',
      `${cbId} must wait during crashed Phase A`,
    )
  }
  assert.deepEqual(await counts(), before)

  // 2) Phase B commits: because no callback polluted latestUser, auto-recovery enqueues cleanly!
  const phaseB = await backend.finalizeLosslessTurnTape(`c:${uid}`, crashedFin)
  assert.equal(phaseB.applied, 'finalized')
  assert.deepEqual(decisions.at(-1), { scheduled: true, mode: 'checkpoint' })
  const queued = (
    await pool.query('SELECT * FROM turn_recovery_jobs WHERE session_id=$1', [sessionId])
  ).rows
  assert.equal(queued.length, 1)
  assert.equal(queued[0]!.status, 'queued')
  assert.equal(queued[0]!.dispatch_id, null)

  // Recovery was scheduled -> signalReleaseIdle must STILL not fire!
  t.mock.timers.tick(2_000)
  await new Promise<void>((r) => setImmediate(r))
  assert.equal(idleWakes, 0, 'Phase B that scheduled recovery must not wake release idle hints')

  // During the 30s backoff (queued) AND while leased pre-dispatch, callbacks still wait.
  assert.equal((await admitExclusiveCallback(hintId)).kind, 'session_busy')
  assert.deepEqual(await counts(), before)

  // An unrelated session must NOT be blocked by this session's recovery job.
  assert.equal(
    (await admitExclusiveCallback('lsc-other-session', otherSessionId, 515)).kind,
    'admitted',
  )

  // 3) Recovery scheduler claims & admits the recovery turn (still blocks callbacks).
  await pool.query('UPDATE turn_recovery_jobs SET next_attempt_at=NOW() WHERE session_id=$1', [
    sessionId,
  ])
  const [job] = await claimDueRecoveryJobs(pool, {
    userId: uid,
    ownerId: 'recovery-master',
    leaseMs: 60_000,
  })
  assert.ok(job)
  assert.equal(
    (await admitExclusiveCallback(hintId)).kind,
    'session_busy',
    'leased recovery job must still hold barrier',
  )

  const r = job.request
  const content = r.content as Record<string, unknown>
  const recoveryCmid = String(r.clientMessageId)
  const recovery = (
    r.content as {
      recovery: NonNullable<Parameters<PgSessionsBackend['admitUserTurn']>[0]['recovery']>
    }
  ).recovery
  const recAdmitted = await backend.admitUserTurn({
    uid,
    sessionUserId: `c:${uid}`,
    sessionId,
    clientMessageId: recoveryCmid,
    agentId: 'main',
    model: 'gpt-6.3-astra-400k',
    ownerId: 'recovery-bridge',
    requestHash: computeDispatchRequestHash(content as DispatchRequestContent),
    billingRequestId: randomUUID().replaceAll('-', ''),
    dispatchId: randomUUID(),
    agentContainerId: 515,
    runtimeKind: 'docker',
    recovery,
    recoveryJob: { jobId: job.jobId, leaseOwner: job.leaseOwner, leaseEpoch: job.leaseEpoch },
    message: {
      id: recoveryCmid,
      role: 'user',
      text: String(content.displayText ?? content.text),
      _modelText: String(content.text),
      ts: Date.now(),
      _admissionRestartRequest: snapshotAdmissionRequest(r),
    },
  })
  assert.equal(recAdmitted.kind, 'admitted')
  if (recAdmitted.kind !== 'admitted') return
  assert.equal(
    (await admitExclusiveCallback(hintId)).kind,
    'session_busy',
    'active recovery dispatch must hold barrier',
  )

  // 4) Recovery turn completes -> Phase B commits, signalReleaseIdle wakes, and callback admits cleanly!
  const recFin = await stageTurnTape({
    cmid: recoveryCmid,
    dispatchId: recAdmitted.dispatch.dispatchId,
    turnIndex: 2,
    status: 'completed',
    text: '并行清债已全部完成',
  })
  assert.equal((await backend.finalizeLosslessTurnTape(`c:${uid}`, recFin)).applied, 'finalized')
  t.mock.timers.tick(1_500)
  await new Promise<void>((r) => setImmediate(r))
  assert.equal(idleWakes, 1, 'completed recovery turn must wake pending release idle hint')

  const cbFinal = await admitExclusiveCallback(hintId, sessionId, 515)
  assert.equal(cbFinal.kind, 'admitted')
})

test('non-recoverable abnormal turn wakes release idle hint after Phase B and unblocks callbacks', async (t) => {
  if (fixture.skipIfUnavailable(t)) return
  const dispatch = await seedAcceptedTurn()

  // Container 511 stays active -> SERVICE_RESTART declines auto-recovery (checkpoint_unsafe).
  let idleWakes = 0
  const hintId = `lsc-declined-${randomUUID().slice(0, 8)}`
  rememberBusyRelease(hintId, `c:${uid}:${sessionId}`, async () => {
    idleWakes += 1
  })
  t.after(() => forgetBusyRelease(hintId))
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const crashedFin = await stageTurnTape({
    cmid: sourceId,
    dispatchId: dispatch.dispatchId,
    turnIndex: 1,
    status: 'interrupted',
    errorCode: 'SERVICE_RESTART',
    thinkingText: 'partial work',
    text: 'halfway',
  })
  await backend.finalizeLosslessTurnTape(`c:${uid}`, crashedFin, { materialize: false })
  t.mock.timers.tick(2_000)
  await new Promise<void>((r) => setImmediate(r))
  assert.equal(idleWakes, 0)
  assert.equal((await admitExclusiveCallback(hintId)).kind, 'session_busy')

  const phaseB = await backend.finalizeLosslessTurnTape(`c:${uid}`, crashedFin)
  assert.equal(phaseB.applied, 'finalized')
  assert.equal(decisions.at(-1)?.scheduled, false)

  t.mock.timers.tick(1_500)
  await new Promise<void>((r) => setImmediate(r))
  assert.equal(idleWakes, 1, 'declined abnormal Phase B must wake waiting release idle hint')
  assert.equal((await admitExclusiveCallback(hintId)).kind, 'admitted')
})

test('liveness: failed materializations, stale bound recovery jobs, manual turns, and own ACK retries are never falsely blocked', async (t) => {
  if (fixture.skipIfUnavailable(t)) return
  const pool = getPool()
  const dispatch = await seedAcceptedTurn()

  // 1) Historical failed materialization (finalized_at IS NULL, materialization_status='failed') must NOT block callbacks.
  const crashedFin = await stageTurnTape({
    cmid: sourceId,
    dispatchId: dispatch.dispatchId,
    turnIndex: 1,
    status: 'crashed',
    errorCode: 'SERVICE_RESTART',
    text: 'broken materialization',
  })
  await backend.finalizeLosslessTurnTape(`c:${uid}`, crashedFin, { materialize: false })
  assert.equal((await admitExclusiveCallback('lsc-while-pending')).kind, 'session_busy')
  await pool.query(
    "UPDATE client_session_turn_tapes SET materialization_status='failed' WHERE session_id=$1",
    [sessionId],
  )

  // 2) Stale historical turn_recovery_jobs row with dispatch_id IS NOT NULL (bound dispatch already terminal) must NOT block.
  await pool.query(
    `INSERT INTO turn_recovery_jobs
       (user_id, session_id, root_client_message_id, source_client_message_id, source_turn_key,
        error_code, recovery_mode, semantic_recovery_attempt, request_json, tape_sha256,
        status, dispatch_id, dispatch_attempt_no)
     VALUES ($1,$2,$3,$3,$4,'service_restart','checkpoint',1,'{}'::jsonb,$4,'queued',$5,1)`,
    [uid.toString(), sessionId, sourceId, sha('stale-bound-job'), dispatch.dispatchId],
  )
  const afterStale = await admitExclusiveCallback('lsc-after-failed-and-stale')
  assert.equal(afterStale.kind, 'admitted')
  if (afterStale.kind !== 'admitted') return

  // 3) Callback retrying its own ACK while its own crashed tape is pending Phase B must NOT get session_busy.
  await casToTerminal(pool, {
    dispatchId: afterStale.dispatch.dispatchId,
    outcome: 'crashed',
    failureCode: 'SERVICE_RESTART',
    clientNotified: true,
    expectedEpoch: afterStale.dispatch.leaseEpoch,
  })
  const ownTape = await stageTurnTape({
    cmid: 'lsc-after-failed-and-stale',
    dispatchId: afterStale.dispatch.dispatchId,
    turnIndex: 2,
    status: 'crashed',
    errorCode: 'SERVICE_RESTART',
    text: 'cb crashed',
  })
  await backend.finalizeLosslessTurnTape(`c:${uid}`, ownTape, { materialize: false })
  assert.notEqual(
    (await admitExclusiveCallback('lsc-after-failed-and-stale')).kind,
    'session_busy',
    "a callback's own ACK retry must still reach idempotency lookup",
  )
  assert.equal(
    (await admitExclusiveCallback('lsc-another-callback')).kind,
    'session_busy',
    'a different callback must still yield to the pending crashed tape',
  )

  // 4) Manual user message (exclusiveSession unset) is NEVER blocked by pending abnormal tape or queued recovery job.
  const manualCmid = 'm-manual-override'
  const manual = await backend.admitUserTurn({
    uid,
    sessionUserId: `c:${uid}`,
    sessionId,
    clientMessageId: manualCmid,
    agentId: 'main',
    model: 'gpt-6.3-astra-400k',
    requestHash: computeDispatchRequestHash({ text: 'stop and do this instead' }),
    billingRequestId: randomUUID().replaceAll('-', ''),
    dispatchId: randomUUID(),
    ownerId: 'manual-bridge',
    agentContainerId: 511,
    runtimeKind: 'docker',
    message: { id: manualCmid, role: 'user', text: 'stop and do this instead', ts: Date.now() },
  })
  assert.equal(manual.kind, 'admitted')
})
