// turn dispatch inbox — 验签消费 / reconcile 决策输入 / boot recovery 故障注入
// (RFC-v5-durable-turn-dispatch §3/§4/§7)。全部行为断言,禁 regex 源码断言。
//
// §7 kill 用状态注入模拟:构造 inbox 行初态 + 跑 boot recovery + 断言终态。

import * as assert from 'node:assert/strict'
import { sign as edSign, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, describe, test } from 'node:test'

import type { MasterTapeStateResult } from '../turnDispatchInbox.js'

const testHome = await mkdtemp(join(tmpdir(), 'oc-gw-turn-dispatch-'))
process.env.OPENCLAUDE_HOME = testHome

const {
  computeDispatchRequestHash,
  dispatchAuthoritySigningInput,
  encodeDispatchAuthorityEnvelope,
} = await import('@openclaude/protocol')
const {
  casTurnDispatchState,
  closeSessionsDb,
  getTurnDispatchByLogicalKey,
  insertQueuedTurnDispatch,
  recordTurnDispatchRunning,
} = await import('@openclaude/storage')
const {
  DispatchAuthorityConsumer,
  DispatchRejected,
  TurnDispatchNotAcceptedError,
  admitTurnDispatch,
  buildSyntheticCrashedTapePayload,
  buildTurnDispatchReceiptFrame,
  buildTurnDispatchStateResponse,
  durableTurnDispatchCapabilities,
  failClosedOnRunningCasMiss,
  getTurnDispatchState,
  getTurnDispatchStateByDispatch,
  inboxSinkStaged,
  inboxTerminal,
  isInboundBypassMethodAllowed,
  isTurnDispatchLive,
  markTurnDispatchLive,
  normalizeDispatchUserId,
  queryMasterTapeState,
  recoverTurnDispatchInboxOnBoot,
  runDurableDispatchAdmission,
  unmarkTurnDispatchLive,
  rejectTurnDispatchIfAbsent,
  resolveInboxTerminalAck,
} = await import('../turnDispatchInbox.js')
const { lookupRecentTerminal, recordRecentTerminal } = await import('../sessionManager.js')
const { Gateway } = await import('../server.js')

after(async () => {
  await closeSessionsDb()
  await rm(testHome, { recursive: true, force: true })
})

// ── 签名工具:构造 master 侧签发的 __oc_dispatch envelope ─────────────────────
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const rawPub = new Uint8Array(
  Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url'),
)
const KEY_ID = 'dak1_test'
const keyring = new Map([[KEY_ID, rawPub]])

const UID = 'u1'
const CID = 'c1'
const CHALLENGE = 'chal-abc'

function signDispatch(over: Record<string, unknown>): string {
  const payload = {
    v: 1 as const,
    keyId: KEY_ID,
    uid: UID,
    containerId: CID,
    sessionId: 'web-1',
    clientMessageId: 'cm-1',
    dispatchId: 'd-1',
    attemptNo: 1,
    payloadHash: computeDispatchRequestHash({ text: 'hi' }),
    billingRequestId: 'a'.repeat(32),
    connectionChallenge: CHALLENGE,
    issuedAt: 1000,
    expiresAt: 999_999_999_999,
    ...over,
  }
  const sig = edSign(null, dispatchAuthoritySigningInput(payload as never), privateKey)
  return encodeDispatchAuthorityEnvelope(payload as never, new Uint8Array(sig))
}

function frameWith(envelope: string, over?: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'inbound.message',
    channel: 'webchat',
    peer: { id: 'web-1', kind: 'dm' },
    clientMessageId: 'cm-1',
    content: { text: 'hi' },
    __oc_dispatch: envelope,
    ...over,
  }
}

/** 捕获 DispatchRejected(assert.throws 不返回抛出的错误)。 */
function expectReject(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (e) {
    caught = e
  }
  assert.ok(caught instanceof DispatchRejected, `expected DispatchRejected, got ${String(caught)}`)
  assert.equal((caught as InstanceType<typeof DispatchRejected>).code, code)
}

describe('dispatch authority consumer', () => {
  const consumer = new DispatchAuthorityConsumer({ keyring, uid: UID, containerId: CID })

  test('enabled + capability 广播', () => {
    assert.equal(consumer.enabled, true)
    assert.deepEqual(consumer.capabilities(), ['durable-turn-dispatch-v1'])
    const bad = new DispatchAuthorityConsumer({ keyring: new Map(), uid: UID, containerId: CID })
    assert.equal(bad.enabled, false)
    assert.deepEqual(bad.capabilities(), [])
  })

  test('happy path:验签 + 全断言通过 → 产出 ctx', () => {
    const ctx = consumer.consume(frameWith(signDispatch({})), CHALLENGE, { text: 'hi' }, { now: 2000 })
    assert.equal(ctx.uid, UID)
    assert.equal(ctx.sessionId, 'web-1')
    assert.equal(ctx.clientMessageId, 'cm-1')
    assert.equal(ctx.dispatchId, 'd-1')
    assert.equal(ctx.attemptNo, 1)
  })

  test('payloadHash 与帧体不符 → payload_hash_mismatch', () => {
    // envelope 签的是 text:'hi' 的 hash;传入不同 content。
    expectReject(
      () =>
        consumer.consume(frameWith(signDispatch({})), CHALLENGE, { text: 'TAMPERED' }, { now: 2000 }),
      'payload_hash_mismatch',
    )
  })

  test('connectionChallenge 不符 → challenge_mismatch', () => {
    expectReject(
      () => consumer.consume(frameWith(signDispatch({})), 'WRONG-CHAL', { text: 'hi' }, { now: 2000 }),
      'challenge_mismatch',
    )
  })

  test('容器身份不符 → identity_mismatch', () => {
    const other = new DispatchAuthorityConsumer({ keyring, uid: 'uX', containerId: CID })
    expectReject(
      () => other.consume(frameWith(signDispatch({})), CHALLENGE, { text: 'hi' }, { now: 2000 }),
      'identity_mismatch',
    )
  })

  test('clientMessageId 与帧不符 → client_message_id_mismatch', () => {
    const env = signDispatch({ clientMessageId: 'cm-signed' })
    expectReject(
      () =>
        consumer.consume(
          frameWith(env, { clientMessageId: 'cm-frame' }),
          CHALLENGE,
          { text: 'hi' },
          { now: 2000 },
        ),
      'client_message_id_mismatch',
    )
  })

  test('sessionId 与 frame.peer.id 不符 → session_mismatch(B9)', () => {
    // envelope 签的 sessionId='web-1';frame.peer.id 换成别的会话 → 准入键与实际会话分裂。
    expectReject(
      () =>
        consumer.consume(
          frameWith(signDispatch({}), { peer: { id: 'web-OTHER', kind: 'dm' } }),
          CHALLENGE,
          { text: 'hi' },
          { now: 2000 },
        ),
      'session_mismatch',
    )
  })

  test('model-authority billingRequestId 交叉核对(B9):不一致拒 / 一致放行 / 缺省不校验', () => {
    const signedBilling = 'a'.repeat(32) // signDispatch 默认 billingRequestId
    // 不一致 → billing_request_id_mismatch。
    expectReject(
      () =>
        consumer.consume(frameWith(signDispatch({})), CHALLENGE, { text: 'hi' }, {
          now: 2000,
          modelAuthorityBillingRequestId: 'b'.repeat(32),
        }),
      'billing_request_id_mismatch',
    )
    // 一致 → 通过。
    const ok = consumer.consume(frameWith(signDispatch({})), CHALLENGE, { text: 'hi' }, {
      now: 2000,
      modelAuthorityBillingRequestId: signedBilling,
    })
    assert.equal(ok.billingRequestId, signedBilling)
    // 取不到 model authority(不传)→ 按现状不校验(census 混跑期兼容)。
    const legacy = consumer.consume(frameWith(signDispatch({})), CHALLENGE, { text: 'hi' }, { now: 2000 })
    assert.equal(legacy.billingRequestId, signedBilling)
  })

  test('伪造签名(错 key)→ verify_fail', () => {
    const otherPair = generateKeyPairSync('ed25519')
    const payload = {
      v: 1,
      keyId: KEY_ID,
      uid: UID,
      containerId: CID,
      sessionId: 'web-1',
      clientMessageId: 'cm-1',
      dispatchId: 'd-1',
      attemptNo: 1,
      payloadHash: computeDispatchRequestHash({ text: 'hi' }),
      billingRequestId: 'a'.repeat(32),
      connectionChallenge: CHALLENGE,
      issuedAt: 1000,
      expiresAt: 999_999_999_999,
    }
    const forgedSig = edSign(
      null,
      dispatchAuthoritySigningInput(payload as never),
      otherPair.privateKey,
    )
    const env = encodeDispatchAuthorityEnvelope(payload as never, new Uint8Array(forgedSig))
    expectReject(
      () => consumer.consume(frameWith(env), CHALLENGE, { text: 'hi' }, { now: 2000 }),
      'verify_fail',
    )
  })
})

describe('reconcile 身份对账 ring(§4 决策表输入)', () => {
  test('recordRecentTerminal / lookupRecentTerminal 四行为:completed/中断/未知 + cap 8', () => {
    const session = {} as Parameters<typeof recordRecentTerminal>[0]
    recordRecentTerminal(session, 'cm-a', 'completed')
    recordRecentTerminal(session, 'cm-b', 'interrupted')
    recordRecentTerminal(session, 'cm-c', 'crashed')
    // completed → turn_completed 分支
    assert.equal(lookupRecentTerminal(session, 'cm-a'), 'completed')
    assert.equal(
      lookupRecentTerminal(session, 'cm-a', { masterAuthoritative: true }),
      undefined,
      'commercial container must defer finality to master PG',
    )
    // 中断类 → interrupted 分支
    assert.equal(lookupRecentTerminal(session, 'cm-b'), 'interrupted')
    assert.equal(lookupRecentTerminal(session, 'cm-c'), 'crashed')
    // 未知身份 → turn_state_unknown 分支
    assert.equal(lookupRecentTerminal(session, 'cm-never'), undefined)

    // cap 8 淘汰最老;同 id 覆盖不占新槽。
    for (let i = 0; i < 10; i++) recordRecentTerminal(session, `x-${i}`, 'completed')
    assert.equal(lookupRecentTerminal(session, 'x-0'), undefined, '超 cap 淘汰最老')
    assert.equal(lookupRecentTerminal(session, 'x-9'), 'completed')
    recordRecentTerminal(session, 'x-9', 'interrupted')
    assert.equal(lookupRecentTerminal(session, 'x-9'), 'interrupted', '同 id 覆盖')
  })
})

describe('admission — 重复到达单执行(§7-6)', () => {
  test('同逻辑键 admit 两次:第二次 inserted=false 返回现有行(不二次执行)', async () => {
    const ctx = {
      uid: 'u1',
      sessionId: 'web-dup',
      clientMessageId: 'cm-dup',
      dispatchId: 'd-dup',
      attemptNo: 1,
      payloadHash: 'h',
      billingRequestId: 'b',
    }
    const first = await admitTurnDispatch({ ctx })
    assert.equal(first.inserted, true)
    assert.equal(first.row?.state, 'queued')
    const second = await admitTurnDispatch({ ctx })
    assert.equal(second.inserted, false, '重复帧不再插入 → 调用方不二次执行')
    assert.equal(second.row?.state, 'queued')
  })
})

describe('端点核心行为', () => {
  test('reject-if-absent:无行插 rejected;有行返状态', async () => {
    const r = await rejectTurnDispatchIfAbsent({
      userId: 'u1',
      sessionId: 'web-ep',
      clientMessageId: 'cm-ep',
      dispatchId: 'd-ep',
      attemptNo: 1,
    })
    assert.equal(r.inserted, true)
    assert.equal(r.state, 'rejected')
    assert.equal(r.outcome, 'not_accepted')
    const again = await rejectTurnDispatchIfAbsent({
      userId: 'u1',
      sessionId: 'web-ep',
      clientMessageId: 'cm-ep',
      dispatchId: 'd-ep',
      attemptNo: 1,
    })
    assert.equal(again.inserted, false)
    assert.equal(again.state, 'rejected')
  })

  test('dispatch-state:命中返回行,未命中 null', async () => {
    const found = await getTurnDispatchState({
      userId: 'u1',
      sessionId: 'web-ep',
      clientMessageId: 'cm-ep',
    })
    assert.equal(found?.state, 'rejected')
    const missing = await getTurnDispatchState({
      userId: 'u1',
      sessionId: 'web-nope',
      clientMessageId: 'cm-nope',
    })
    assert.equal(missing, null)
  })
})

describe('boot recovery 故障注入(§7 1/2/3/4/8)', () => {
  async function seedRunning(sessionId: string, cm: string, dispatchId: string): Promise<void> {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId,
      clientMessageId: cm,
      dispatchId,
      attemptNo: 1,
      payloadHash: 'h',
    })
    await recordTurnDispatchRunning({
      userId: 'u1',
      sessionId,
      clientMessageId: cm,
      agentId: 'main',
      turnIndex: 2,
      turnKey: `tk-${dispatchId}`,
      requestId: `req-${dispatchId}`,
      createdAt: 5555,
    })
  }

  test('全场景一次 boot:queued→rejected;①→sink_staged 无重复 tape;三态收敛', async () => {
    // §7-1 fsync 后 enqueue 前 kill:queued 行。
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId: 'web-q',
      clientMessageId: 'cm-q',
      dispatchId: 'd-queued',
      attemptNo: 1,
      payloadHash: 'h',
    })
    // §7-3 retry entry fsync 后 sink_staged 前 kill:running + 本地 retry entry 存在 → ①路径。
    await seedRunning('web-r', 'cm-r', 'd-retry')
    // §7-4 master ACK 后 local terminal 前 kill:running + master finalized。
    await seedRunning('web-f', 'cm-f', 'd-finalized')
    // §7-8 partial tape + 本地 queue entry 丢失:running + master partial。
    await seedRunning('web-p', 'cm-p', 'd-partial')
    // §7-2 running 后模型返回前 kill + master none → synthetic crashed tape。
    await seedRunning('web-n', 'cm-n', 'd-none')
    // §7-2 不可达:保持 recovery_pending 重试(禁止推断)。
    await seedRunning('web-u', 'cm-u', 'd-unreachable')

    const stagedFor = new Set<string>()
    const manualFor = new Map<string, string>()
    const tapeState: Record<string, MasterTapeStateResult> = {
      'd-finalized': { state: 'finalized' },
      'd-partial': { state: 'partial' },
      'd-none': { state: 'none', dispatchLeaseActive: false },
      'd-unreachable': { state: 'unreachable' },
    }

    const stats = await recoverTurnDispatchInboxOnBoot({
      retryQueueHasDispatch: async (dispatchId) => dispatchId === 'd-retry',
      queryMasterTapeState: async (dispatchId) => tapeState[dispatchId] ?? { state: 'unreachable' },
      stageSyntheticCrashedTape: async (row) => {
        stagedFor.add(row.dispatchId)
      },
      onManualReconcile: (row, reason) => {
        manualFor.set(row.dispatchId, reason)
      },
    })

    const state = async (sessionId: string, cm: string) =>
      await getTurnDispatchByLogicalKey('u1', sessionId, cm)

    // §7-1 queued → rejected(not_accepted)→ fail-visible。
    const q = await state('web-q', 'cm-q')
    assert.equal(q?.state, 'rejected')
    assert.equal(q?.outcome, 'not_accepted')

    // §7-3 ①本地 retry entry 存在 → sink_staged,**不**生成 synthetic tape。
    assert.equal((await state('web-r', 'cm-r'))?.state, 'sink_staged')
    assert.equal(stagedFor.has('d-retry'), false, '① 路径不生成重复 tape')

    // §7-4 master finalized → terminal。
    const f = await state('web-f', 'cm-f')
    assert.equal(f?.state, 'terminal')

    // §7-8 partial → sink_stage_failed + manual,**无异 hash tape**。
    assert.equal((await state('web-p', 'cm-p'))?.state, 'sink_stage_failed')
    assert.equal(manualFor.get('d-partial'), 'partial_tape_on_boot')
    assert.equal(stagedFor.has('d-partial'), false, 'partial 不生成 synthetic tape')

    // §7-2 none → synthetic crashed tape staged → sink_staged。
    assert.equal((await state('web-n', 'cm-n'))?.state, 'sink_staged')
    assert.equal(stagedFor.has('d-none'), true, 'none 分支生成确定性 synthetic tape')

    // §7-2 unreachable → 保持 recovery_pending(禁止推断)。
    assert.equal((await state('web-u', 'cm-u'))?.state, 'recovery_pending')

    assert.ok(stats.rejected >= 1, 'queued 行至少收敛一条为 rejected')
    assert.equal(stats.terminal, 1)
    assert.equal(stats.sinkStageFailed, 1)
    assert.equal(stats.recoveryPending, 1)
    // sink_staged 计 ①(d-retry)+ none(d-none)= 2。
    assert.equal(stats.sinkStaged, 2)
  })

  test('活执行行一律跳过:sweep 撞在飞 turn 不得合成 crashed(2026-07-19 误杀事故回归)', async () => {
    // 复现事故形态:turn 已 running、真 tape 未 stage、master 无 part(none)——
    // 周期 sweep tick 落在这个窗口。修复前:走 none 分支合成 SERVICE_RESTART crashed;
    // 修复后:活标记行原样跳过,状态不动、零副作用。
    await seedRunning('web-live', 'cm-live', 'd-live')
    markTurnDispatchLive('d-live', 1)

    const stagedFor = new Set<string>()
    const deps = {
      retryQueueHasDispatch: async () => false,
      queryMasterTapeState: async (): Promise<MasterTapeStateResult> => ({
        state: 'none',
        dispatchLeaseActive: false,
      }),
      stageSyntheticCrashedTape: async (row: { dispatchId: string }) => {
        stagedFor.add(row.dispatchId)
      },
      isDispatchLive: isTurnDispatchLive,
    }

    const stats = await recoverTurnDispatchInboxOnBoot(deps)
    const live = await getTurnDispatchByLogicalKey('u1', 'web-live', 'cm-live')
    assert.equal(live?.state, 'running', '活行状态必须原样保持(不得过渡 recovery_pending)')
    assert.equal(stagedFor.has('d-live'), false, '活行绝不合成 synthetic crashed tape')
    assert.ok(stats.liveSkipped >= 1, 'liveSkipped 计数可观测')

    // queued 活行同样受保护(受理后等 session 锁的窗口):不得被打成 rejected。
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId: 'web-live-q',
      clientMessageId: 'cm-live-q',
      dispatchId: 'd-live-q',
      attemptNo: 1,
      payloadHash: 'h',
    })
    markTurnDispatchLive('d-live-q', 1)
    await recoverTurnDispatchInboxOnBoot(deps)
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-live-q', 'cm-live-q'))?.state,
      'queued',
      'queued 活行不得被 sweep 打成 rejected',
    )

    // 注销后回归正常协议:none 分支照常合成(证明保护不是永久豁免)。
    unmarkTurnDispatchLive('d-live', 1)
    unmarkTurnDispatchLive('d-live-q', 1)
    await recoverTurnDispatchInboxOnBoot(deps)
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-live', 'cm-live'))?.state,
      'sink_staged',
      '注销活标记后按协议收敛',
    )
    assert.equal(stagedFor.has('d-live'), true, '注销后 none 分支照常合成 synthetic tape')
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-live-q', 'cm-live-q'))?.state,
      'rejected',
      '注销后 queued 孤儿照常 rejected',
    )
  })

  test('活标记引用计数:重复帧 mark/unmark 不得误删首达执行的保护', () => {
    markTurnDispatchLive('d-rc', 1) // 首达(执行中)
    markTurnDispatchLive('d-rc', 1) // 重复帧到达
    unmarkTurnDispatchLive('d-rc', 1) // 重复帧早退注销
    assert.equal(isTurnDispatchLive('d-rc', 1), true, '首达执行的保护仍在')
    unmarkTurnDispatchLive('d-rc', 1) // 首达 settle
    assert.equal(isTurnDispatchLive('d-rc', 1), false)
    unmarkTurnDispatchLive('d-rc', 1) // 多余注销安全 no-op
    assert.equal(isTurnDispatchLive('d-rc', 1), false)
    // attemptNo 参与键:同 dispatch 不同 attempt 互不串扰。
    markTurnDispatchLive('d-rc', 2)
    assert.equal(isTurnDispatchLive('d-rc', 1), false)
    assert.equal(isTurnDispatchLive('d-rc', 2), true)
    unmarkTurnDispatchLive('d-rc', 2)
  })

  test('synthetic crashed tape 确定性:同 inbox 行 → 同 payload(严禁 Date.now())', async () => {
    const row = await getTurnDispatchByLogicalKey('u1', 'web-n', 'cm-n')
    assert.ok(row)
    const a = buildSyntheticCrashedTapePayload(row!)
    const b = buildSyntheticCrashedTapePayload(row!)
    assert.deepEqual(a, b)
    assert.equal(a.status, 'crashed')
    assert.equal(a.text, '')
    assert.equal(a.errorCode, 'SERVICE_RESTART')
    assert.equal(a.createdAt, 5555, 'createdAt 取 inbox 持久化值,确定性')
    assert.equal(a.turnKey, 'tk-d-none')
    assert.equal(a.dispatchId, 'd-none')
  })
})

describe('master tape-state lease fence', () => {
  const env = {
    OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.test',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'token',
  }

  function fetcher(body: Record<string, unknown>) {
    return (async () => ({
      statusCode: 200,
      body: Readable.from([JSON.stringify(body)]),
    })) as never
  }

  test('none 必须带 boolean lease;老 master 缺字段按 unreachable fail-closed', async () => {
    assert.deepEqual(
      await queryMasterTapeState('d-lease-wire', 1, {
        env,
        fetcher: fetcher({ state: 'none', status: null, dispatchLeaseActive: true }),
      }),
      { state: 'none', dispatchLeaseActive: true },
    )
    assert.deepEqual(
      await queryMasterTapeState('d-lease-wire', 1, {
        env,
        fetcher: fetcher({ state: 'none', status: null, dispatchLeaseActive: false }),
      }),
      { state: 'none', dispatchLeaseActive: false },
    )
    assert.deepEqual(
      await queryMasterTapeState('d-lease-wire', 1, {
        env,
        fetcher: fetcher({ state: 'none', status: null }),
      }),
      { state: 'unreachable' },
      '滚动窗口老 master 缺 lease 证据不得被当作 none negative proof',
    )
    assert.deepEqual(
      await queryMasterTapeState('d-lease-wire', 1, {
        env,
        fetcher: fetcher({
          state: 'none',
          status: null,
          dispatchLeaseActive: true,
          gatewayShutdownEvidence: true,
        }),
      }),
      { state: 'none', dispatchLeaseActive: true, gatewayShutdownEvidence: true },
    )
  })

  test('none+活 lease 延后 synthetic;lease 失活后的下一轮正常收敛', async () => {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId: 'web-lease-defer',
      clientMessageId: 'cm-lease-defer',
      dispatchId: 'd-lease-defer',
      attemptNo: 1,
      payloadHash: 'h',
    })
    await recordTurnDispatchRunning({
      userId: 'u1',
      sessionId: 'web-lease-defer',
      clientMessageId: 'cm-lease-defer',
      agentId: 'main',
      turnIndex: 1,
      turnKey: 'tk-lease-defer',
      requestId: null,
      createdAt: 1,
    })

    let leaseActive = true
    let staged = 0
    const deps = {
      retryQueueHasDispatch: async () => false,
      queryMasterTapeState: async (dispatchId: string): Promise<MasterTapeStateResult> =>
        dispatchId === 'd-lease-defer'
          ? { state: 'none', dispatchLeaseActive: leaseActive }
          : { state: 'unreachable' },
      stageSyntheticCrashedTape: async (row: { dispatchId: string }) => {
        if (row.dispatchId === 'd-lease-defer') staged++
      },
    }

    const first = await recoverTurnDispatchInboxOnBoot(deps)
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-lease-defer', 'cm-lease-defer'))?.state,
      'recovery_pending',
    )
    assert.ok(first.leaseDeferred >= 1)
    assert.equal(staged, 0, '活 lease 下不得合成 SERVICE_RESTART')

    leaseActive = false
    await recoverTurnDispatchInboxOnBoot(deps)
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-lease-defer', 'cm-lease-defer'))?.state,
      'sink_staged',
    )
    assert.equal(staged, 1, 'lease 失活后按既有确定性 none 分支收敛')
  })

  test('none+活 lease+停机证据 → 仍可合成 SERVICE_RESTART', async () => {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId: 'web-lease-shutdown',
      clientMessageId: 'cm-lease-shutdown',
      dispatchId: 'd-lease-shutdown',
      attemptNo: 1,
      payloadHash: 'h',
    })
    await recordTurnDispatchRunning({
      userId: 'u1',
      sessionId: 'web-lease-shutdown',
      clientMessageId: 'cm-lease-shutdown',
      agentId: 'main',
      turnIndex: 1,
      turnKey: 'tk-lease-shutdown',
      requestId: null,
      createdAt: 1,
    })
    let staged = 0
    const stats = await recoverTurnDispatchInboxOnBoot({
      retryQueueHasDispatch: async () => false,
      queryMasterTapeState: async (dispatchId: string): Promise<MasterTapeStateResult> =>
        dispatchId === 'd-lease-shutdown'
          ? { state: 'none', dispatchLeaseActive: true, gatewayShutdownEvidence: true }
          : { state: 'unreachable' },
      stageSyntheticCrashedTape: async (row: { dispatchId: string }) => {
        if (row.dispatchId === 'd-lease-shutdown') staged++
      },
    })
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-lease-shutdown', 'cm-lease-shutdown'))?.state,
      'sink_staged',
    )
    assert.equal(staged, 1, '有停机证据时即使 lease 仍显示活也合成')
    assert.equal(stats.leaseDeferred, 0)
  })

  test('直接注入 none 但缺 lease 字段也保持 recovery_pending', async () => {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId: 'web-lease-missing',
      clientMessageId: 'cm-lease-missing',
      dispatchId: 'd-lease-missing',
      attemptNo: 1,
      payloadHash: 'h',
    })
    await recordTurnDispatchRunning({
      userId: 'u1',
      sessionId: 'web-lease-missing',
      clientMessageId: 'cm-lease-missing',
      agentId: 'main',
      turnIndex: 1,
      turnKey: 'tk-lease-missing',
      requestId: null,
      createdAt: 1,
    })
    let staged = false
    await recoverTurnDispatchInboxOnBoot({
      retryQueueHasDispatch: async () => false,
      queryMasterTapeState: async (dispatchId) =>
        dispatchId === 'd-lease-missing' ? { state: 'none' } : { state: 'unreachable' },
      stageSyntheticCrashedTape: async () => {
        staged = true
      },
    })
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-lease-missing', 'cm-lease-missing'))?.state,
      'recovery_pending',
    )
    assert.equal(staged, false)
  })
})

describe('生产受理接线 × 压缩 periodic tick', () => {
  test('原始执行与重复帧重叠时,真实 tick 仍看见 live 引用;settle 后下一 tick 收敛', async () => {
    const ctx = {
      uid: 'u1',
      sessionId: 'web-live-e2e',
      clientMessageId: 'cm-live-e2e',
      dispatchId: 'd-live-e2e',
      attemptNo: 1,
      payloadHash: 'h',
      billingRequestId: 'b',
    }
    const events: string[] = []
    let releaseDispatch!: () => void
    const held = new Promise<void>((resolve) => {
      releaseDispatch = resolve
    })
    let started!: () => void
    const dispatchStarted = new Promise<void>((resolve) => {
      started = resolve
    })

    const original = runDurableDispatchAdmission({
      ctx,
      sendReceipt: (row) => events.push(`receipt:${row?.state ?? 'absent'}`),
      dispatch: async () => {
        events.push('dispatch')
        await recordTurnDispatchRunning({
          userId: ctx.uid,
          sessionId: ctx.sessionId,
          clientMessageId: ctx.clientMessageId,
          agentId: 'main',
          turnIndex: 1,
          turnKey: 'tk-live-e2e',
          requestId: null,
          createdAt: 1,
        })
        started()
        await held
      },
    })
    await dispatchStarted
    assert.deepEqual(events.slice(0, 2), ['receipt:queued', 'dispatch'])

    const duplicate = await runDurableDispatchAdmission({
      ctx,
      sendReceipt: (row) => events.push(`duplicate-receipt:${row?.state ?? 'absent'}`),
      dispatch: async () => {
        throw new Error('duplicate must not dispatch')
      },
    })
    assert.equal(duplicate, 'duplicate')
    assert.equal(isTurnDispatchLive(ctx.dispatchId, ctx.attemptNo), true)
    assert.ok(events.includes('duplicate-receipt:running'))

    const oldSweep = process.env.OC_TURN_DISPATCH_SWEEP_MS
    process.env.OC_TURN_DISPATCH_SWEEP_MS = '1000'
    const gateway = Object.create(Gateway.prototype) as any
    gateway._turnDispatchRecoveryTimer = null
    gateway._turnDispatchRecoveryInFlight = false
    gateway.log = { error: () => {} }
    let synthetic = 0
    let ticks = 0
    let firstTick!: () => void
    let secondTick!: () => void
    const firstTickDone = new Promise<void>((resolve) => {
      firstTick = resolve
    })
    const secondTickDone = new Promise<void>((resolve) => {
      secondTick = resolve
    })
    let firstStats: Awaited<ReturnType<typeof recoverTurnDispatchInboxOnBoot>> | undefined
    gateway._runTurnDispatchRecoverySweep = async () => {
      const stats = await recoverTurnDispatchInboxOnBoot({
        retryQueueHasDispatch: async () => false,
        queryMasterTapeState: async (dispatchId: string): Promise<MasterTapeStateResult> =>
          dispatchId === ctx.dispatchId
            ? { state: 'none', dispatchLeaseActive: false }
            : { state: 'unreachable' },
        isDispatchLive: isTurnDispatchLive,
        stageSyntheticCrashedTape: async (row: { dispatchId: string }) => {
          if (row.dispatchId === ctx.dispatchId) synthetic++
        },
      })
      ticks++
      if (ticks === 1) {
        firstStats = stats
        firstTick()
      } else if (ticks === 2) {
        secondTick()
      }
    }

    try {
      gateway._startTurnDispatchRecoveryLoop({})
      // Production unrefs the timer so it never blocks process shutdown; the
      // test explicitly refs this exact timer while awaiting two real ticks.
      gateway._turnDispatchRecoveryTimer.ref()
      await firstTickDone
      assert.ok((firstStats?.liveSkipped ?? 0) >= 1)
      assert.equal(synthetic, 0)
      assert.equal(
        (await getTurnDispatchByLogicalKey(ctx.uid, ctx.sessionId, ctx.clientMessageId))?.state,
        'running',
      )

      releaseDispatch()
      assert.equal(await original, 'executed')
      assert.equal(isTurnDispatchLive(ctx.dispatchId, ctx.attemptNo), false)

      await secondTickDone
      assert.equal(synthetic, 1)
      assert.equal(
        (await getTurnDispatchByLogicalKey(ctx.uid, ctx.sessionId, ctx.clientMessageId))?.state,
        'sink_staged',
      )
    } finally {
      releaseDispatch()
      await original.catch(() => {})
      if (gateway._turnDispatchRecoveryTimer) clearInterval(gateway._turnDispatchRecoveryTimer)
      if (oldSweep === undefined) delete process.env.OC_TURN_DISPATCH_SWEEP_MS
      else process.env.OC_TURN_DISPATCH_SWEEP_MS = oldSweep
    }
  })

  test('dispatch 抛错仍在 finally 注销 live 引用', async () => {
    const ctx = {
      uid: 'u1',
      sessionId: 'web-live-throw',
      clientMessageId: 'cm-live-throw',
      dispatchId: 'd-live-throw',
      attemptNo: 1,
      payloadHash: 'h',
      billingRequestId: 'b',
    }
    await assert.rejects(
      runDurableDispatchAdmission({
        ctx,
        sendReceipt: () => {},
        dispatch: async () => {
          await recordTurnDispatchRunning({
            userId: ctx.uid,
            sessionId: ctx.sessionId,
            clientMessageId: ctx.clientMessageId,
            agentId: 'main',
            turnIndex: 1,
            turnKey: 'tk-live-throw',
            requestId: null,
            createdAt: 1,
          })
          throw new Error('dispatch boom')
        },
      }),
      /dispatch boom/,
    )
    assert.equal(isTurnDispatchLive(ctx.dispatchId, ctx.attemptNo), false)
  })
})

describe('M1 — finalized outcome 按 master tapeStatus 映射(不再固定 completed)', () => {
  async function seedRunningRow(sessionId: string, cm: string, dispatchId: string): Promise<void> {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId,
      clientMessageId: cm,
      dispatchId,
      attemptNo: 1,
      payloadHash: 'h',
    })
    await recordTurnDispatchRunning({
      userId: 'u1',
      sessionId,
      clientMessageId: cm,
      agentId: 'main',
      turnIndex: 1,
      turnKey: `tk-${dispatchId}`,
      requestId: null,
      createdAt: 1,
    })
  }

  test('finalized+interrupted / finalized+crashed / 旧 master(无 status)→ completed', async () => {
    await seedRunningRow('web-m-i', 'cm-m-i', 'd-m-interrupted')
    await seedRunningRow('web-m-c', 'cm-m-c', 'd-m-crashed')
    await seedRunningRow('web-m-o', 'cm-m-o', 'd-m-oldmaster')

    const results: Record<string, MasterTapeStateResult> = {
      'd-m-interrupted': { state: 'finalized', tapeStatus: 'interrupted' },
      'd-m-crashed': { state: 'finalized', tapeStatus: 'crashed' },
      'd-m-oldmaster': { state: 'finalized' }, // 旧 master 不带 status
    }
    const stats = await recoverTurnDispatchInboxOnBoot({
      retryQueueHasDispatch: async () => false,
      queryMasterTapeState: async (dispatchId) => results[dispatchId] ?? { state: 'unreachable' },
      stageSyntheticCrashedTape: async () => {},
    })
    assert.equal(stats.terminal, 3)

    const i = await getTurnDispatchByLogicalKey('u1', 'web-m-i', 'cm-m-i')
    assert.equal(i?.state, 'terminal')
    assert.equal(i?.outcome, 'interrupted', 'finalized+interrupted → outcome=interrupted')
    const c = await getTurnDispatchByLogicalKey('u1', 'web-m-c', 'cm-m-c')
    assert.equal(c?.outcome, 'crashed', 'finalized+crashed → outcome=crashed')
    const o = await getTurnDispatchByLogicalKey('u1', 'web-m-o', 'cm-m-o')
    assert.equal(o?.outcome, 'completed', '旧 master 无 status → 保守 completed')
  })
})

describe('B4 — 周期 recovery 把 unreachable 行最终收敛(多轮重试)', () => {
  test('第一轮 unreachable → recovery_pending;第二轮 finalized → terminal', async () => {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId: 'web-b4',
      clientMessageId: 'cm-b4',
      dispatchId: 'd-b4',
      attemptNo: 1,
      payloadHash: 'h',
    })
    await recordTurnDispatchRunning({
      userId: 'u1',
      sessionId: 'web-b4',
      clientMessageId: 'cm-b4',
      agentId: 'main',
      turnIndex: 1,
      turnKey: 'tk-b4',
      requestId: null,
      createdAt: 1,
    })

    // 第一轮:master 不可达 → 保持 recovery_pending(禁止推断)。deps 只对 d-b4 应答
    // (共享测试库里其它测试留下的 open 行不干扰本行的收敛断言)。断言落在**本行 state**,
    // 不用聚合计数(共享库计数受残留行影响)。
    let reachable = false
    const deps = {
      retryQueueHasDispatch: async () => false,
      queryMasterTapeState: async (dispatchId: string): Promise<MasterTapeStateResult> =>
        dispatchId === 'd-b4'
          ? reachable
            ? { state: 'finalized', tapeStatus: 'completed' }
            : { state: 'unreachable' }
          : { state: 'unreachable' },
      stageSyntheticCrashedTape: async () => {},
    }
    await recoverTurnDispatchInboxOnBoot(deps)
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-b4', 'cm-b4'))?.state,
      'recovery_pending',
      '首轮不可达 → recovery_pending,未被推断为任何终态',
    )

    // 第二轮(周期重试):master 恢复 → finalized → terminal。同一 recovery 协议对
    // recovery_pending 行继续跑(recoverOneRow 对 running/recovery_pending 都走②路径)。
    reachable = true
    await recoverTurnDispatchInboxOnBoot(deps)
    const final = await getTurnDispatchByLogicalKey('u1', 'web-b4', 'cm-b4')
    assert.equal(final?.state, 'terminal', '次轮 master 可达 finalized → terminal(最终收敛)')
    assert.equal(final?.outcome, 'completed')
  })
})

describe('B3 — running CAS fail-closed helper', () => {
  test('queued 行 running CAS 未确认 → 落 rejected(not_accepted)墓碑 + 抛 TurnDispatchNotAcceptedError', async () => {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId: 'web-b3',
      clientMessageId: 'cm-b3',
      dispatchId: 'd-b3',
      attemptNo: 1,
      payloadHash: 'h',
    })
    // 模拟 recordTurnDispatchRunning 返回 null / 抛异常后的 fail-closed。
    let threw: unknown
    try {
      await failClosedOnRunningCasMiss({
        userId: 'u1',
        sessionId: 'web-b3',
        clientMessageId: 'cm-b3',
        dispatchId: 'd-b3',
      })
    } catch (e) {
      threw = e
    }
    assert.ok(
      threw instanceof TurnDispatchNotAcceptedError,
      '必抛 TurnDispatchNotAcceptedError 以阻断模型调用',
    )
    const row = await getTurnDispatchByLogicalKey('u1', 'web-b3', 'cm-b3')
    assert.equal(row?.state, 'rejected', '行 CAS 为 rejected(negative proof)')
    assert.equal(row?.outcome, 'not_accepted')
    assert.equal(
      row?.userFailureCode,
      'DURABLE_DISPATCH_UNAVAILABLE',
      'OCV5-194: running CAS miss must persist structured rejection attribution',
    )
  })

  test('行已非 queued(已终态)时仍必抛,不回退终态', async () => {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId: 'web-b3b',
      clientMessageId: 'cm-b3b',
      dispatchId: 'd-b3b',
      attemptNo: 1,
      payloadHash: 'h',
    })
    // 推进到 running 再 sink_staged(模拟"行已非 queued")。
    await recordTurnDispatchRunning({
      userId: 'u1',
      sessionId: 'web-b3b',
      clientMessageId: 'cm-b3b',
      agentId: 'main',
      turnIndex: 1,
      turnKey: 'tk',
      requestId: null,
      createdAt: 1,
    })
    await casTurnDispatchState({
      userId: 'u1',
      sessionId: 'web-b3b',
      clientMessageId: 'cm-b3b',
      fromStates: ['running'],
      toState: 'sink_staged',
    })
    let threw = false
    try {
      await failClosedOnRunningCasMiss({
        userId: 'u1',
        sessionId: 'web-b3b',
        clientMessageId: 'cm-b3b',
        dispatchId: 'd-b3b',
      })
    } catch {
      threw = true
    }
    assert.equal(threw, true, 'CAS 落空仍必抛(阻断模型调用)')
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-b3b', 'cm-b3b'))?.state,
      'sink_staged',
      'rejected CAS(from queued)不回退非 queued 终态',
    )
  })
})

describe('B1 — inbox user_id 归一裸 uid', () => {
  test('normalizeDispatchUserId:剥 c: 前缀,裸形态原样', () => {
    assert.equal(normalizeDispatchUserId('c:42'), '42')
    assert.equal(normalizeDispatchUserId('42'), '42')
    assert.equal(normalizeDispatchUserId('c:'), '')
  })

  test('裸 uid 插入 → 同 uid reject-if-absent 命中现状(不插 tombstone)', async () => {
    // 以裸 uid 插一条 running 行(descriptor.uid 同源形态)。
    await insertQueuedTurnDispatch({
      userId: '77',
      sessionId: 'web-b1',
      clientMessageId: 'cm-b1',
      dispatchId: 'd-b1',
      attemptNo: 1,
      payloadHash: 'h',
    })
    await recordTurnDispatchRunning({
      userId: '77',
      sessionId: 'web-b1',
      clientMessageId: 'cm-b1',
      agentId: 'main',
      turnIndex: 1,
      turnKey: 'tk-b1',
      requestId: null,
      createdAt: 1,
    })
    // 端点侧收到 c:77(旧 master 形态)→ normalize 后按裸 77 查 → 命中 running,不插墓碑。
    const r = await rejectTurnDispatchIfAbsent({
      userId: normalizeDispatchUserId('c:77'),
      sessionId: 'web-b1',
      clientMessageId: 'cm-b1',
      dispatchId: 'd-b1',
      attemptNo: 1,
    })
    assert.equal(r.inserted, false, '命中裸 uid 现有行 → 不插 tombstone')
    assert.equal(r.state, 'running', '返回现状,negative proof 不成立')
  })
})

describe('B2 — turn_dispatch_receipt 首次受理即回执', () => {
  test('新插 queued 行 → receipt state=queued(bridge 据此 CAS accepted)', async () => {
    const ctx = {
      uid: 'u1',
      sessionId: 'web-b2',
      clientMessageId: 'cm-b2',
      dispatchId: 'd-b2',
      attemptNo: 1,
      payloadHash: 'h',
      billingRequestId: 'b',
    }
    const admitted = await admitTurnDispatch({ ctx })
    assert.equal(admitted.inserted, true)
    const frame = buildTurnDispatchReceiptFrame(
      { dispatchId: ctx.dispatchId, attemptNo: ctx.attemptNo, sessionId: ctx.sessionId, clientMessageId: ctx.clientMessageId },
      admitted.row,
      12345,
    )
    assert.equal(frame.type, 'outbound.control.turn_dispatch_receipt')
    assert.equal(frame.state, 'queued', '首次受理回执 state=queued')
    assert.equal(frame.outcome, null)
    assert.equal(frame.dispatchId, 'd-b2')
    assert.equal(frame.clientMessageId, 'cm-b2')
    assert.equal(frame.ts, 12345, 'ts 由调用方注入(纯函数可断言)')
  })

  test('无行(row=null)→ receipt state=null', () => {
    const frame = buildTurnDispatchReceiptFrame(
      { dispatchId: 'd', attemptNo: 1, sessionId: 's', clientMessageId: 'c' },
      null,
      1,
    )
    assert.equal(frame.state, null)
    assert.equal(frame.outcome, null)
  })
})

describe('B5 — capability 绑定完整 readiness', () => {
  test('sink 未装配(ready=false)→ 不广播;enabled+ready → 广播', () => {
    assert.deepEqual(durableTurnDispatchCapabilities(true, false), [], 'ready=false → 不申报')
    assert.deepEqual(durableTurnDispatchCapabilities(false, true), [], 'enabled=false → 不申报')
    assert.deepEqual(durableTurnDispatchCapabilities(false, false), [])
    assert.deepEqual(durableTurnDispatchCapabilities(true, true), ['durable-turn-dispatch-v1'])
  })
})

describe('M-R1-1 ② — 周期 sweep 兜底:sink_staged 行按 master 三态收敛', () => {
  async function seedSinkStaged(sessionId: string, cm: string, dispatchId: string): Promise<void> {
    await insertQueuedTurnDispatch({
      userId: 'u1',
      sessionId,
      clientMessageId: cm,
      dispatchId,
      attemptNo: 1,
      payloadHash: 'h',
    })
    await recordTurnDispatchRunning({
      userId: 'u1',
      sessionId,
      clientMessageId: cm,
      agentId: 'main',
      turnIndex: 1,
      turnKey: `tk-${dispatchId}`,
      requestId: null,
      createdAt: 1,
    })
    // running → sink_staged(模型终态、tape stage 成功后的可恢复态)。
    await casTurnDispatchState({
      userId: 'u1',
      sessionId,
      clientMessageId: cm,
      fromStates: ['running'],
      toState: 'sink_staged',
    })
  }

  test('sink_staged + master finalized → 本地 terminal(按 tapeStatus 映射 outcome)', async () => {
    // 模拟 M-R1-1 主 bug 残留:tape 已 finalize 到 master,但本地行永停 sink_staged(旧序
    // ack 已删 retry entry / 终态 CAS 曾写失败)。周期 sweep 查 master → finalized → 收敛。
    await seedSinkStaged('web-ss-c', 'cm-ss-c', 'd-ss-completed')
    await seedSinkStaged('web-ss-i', 'cm-ss-i', 'd-ss-interrupted')
    await seedSinkStaged('web-ss-o', 'cm-ss-o', 'd-ss-oldmaster')

    const results: Record<string, MasterTapeStateResult> = {
      'd-ss-completed': { state: 'finalized', tapeStatus: 'completed' },
      'd-ss-interrupted': { state: 'finalized', tapeStatus: 'interrupted' },
      'd-ss-oldmaster': { state: 'finalized' }, // 旧 master 无 status → 保守 completed
    }
    await recoverTurnDispatchInboxOnBoot({
      // ① 路径关闭:强制走 ② master 三态查询(本用例专测 sink_staged 兜底)。
      retryQueueHasDispatch: async () => false,
      queryMasterTapeState: async (dispatchId) => results[dispatchId] ?? { state: 'unreachable' },
      stageSyntheticCrashedTape: async () => {},
    })

    const c = await getTurnDispatchByLogicalKey('u1', 'web-ss-c', 'cm-ss-c')
    assert.equal(c?.state, 'terminal', 'finalized → terminal')
    assert.equal(c?.outcome, 'completed')
    const i = await getTurnDispatchByLogicalKey('u1', 'web-ss-i', 'cm-ss-i')
    assert.equal(i?.state, 'terminal')
    assert.equal(i?.outcome, 'interrupted', '按精确 tapeStatus 映射 outcome')
    const o = await getTurnDispatchByLogicalKey('u1', 'web-ss-o', 'cm-ss-o')
    assert.equal(o?.state, 'terminal')
    assert.equal(o?.outcome, 'completed', '旧 master 无 status → 保守 completed')
  })

  test('sink_staged + master 非 finalized(none/partial/unreachable)→ 保持 sink_staged 不动', async () => {
    await seedSinkStaged('web-ss-n', 'cm-ss-n', 'd-ss-none')
    await seedSinkStaged('web-ss-p', 'cm-ss-p', 'd-ss-partial')
    await seedSinkStaged('web-ss-u', 'cm-ss-u', 'd-ss-unreachable')

    const results: Record<string, MasterTapeStateResult> = {
      'd-ss-none': { state: 'none' },
      'd-ss-partial': { state: 'partial' },
      // d-ss-unreachable → 默认 unreachable
    }
    await recoverTurnDispatchInboxOnBoot({
      retryQueueHasDispatch: async () => false,
      queryMasterTapeState: async (dispatchId) => results[dispatchId] ?? { state: 'unreachable' },
      stageSyntheticCrashedTape: async () => {},
    })

    // 非 finalized 一律不动:retry queue 仍在送(none),不合成异 hash tape(partial),
    // fail-closed 禁把不可达当 none(unreachable)。绝不推断终态。
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-ss-n', 'cm-ss-n'))?.state,
      'sink_staged',
      'none → 不动(retry queue 仍在送)',
    )
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-ss-p', 'cm-ss-p'))?.state,
      'sink_staged',
      'partial → 不动(不合成异 hash tape)',
    )
    assert.equal(
      (await getTurnDispatchByLogicalKey('u1', 'web-ss-u', 'cm-ss-u'))?.state,
      'sink_staged',
      'unreachable → 不动(fail-closed 禁推断)',
    )
  })

  test('OCV5-1409: bounded staged GETs preserve identity, skip live rows and isolate failures', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => 'cold-staged-' + i)
    for (const id of ids) await seedSinkStaged(id, id, id)
    let active = 0
    let peak = 0
    const queried = new Set<string>()
    const live = new Set([ids[1]!])
    const synthetic: string[] = []
    await recoverTurnDispatchInboxOnBoot({
      retryQueueHasDispatch: async () => false,
      isDispatchLive: id => live.has(id),
      queryMasterTapeState: async (id, attempt) => {
        if (!ids.includes(id)) return { state: 'unreachable' }
        if (attempt !== 1 || queried.has(id)) throw new Error('duplicate or wrong attempt')
        queried.add(id)
        peak = Math.max(peak, ++active)
        try {
          await new Promise<void>(resolve => setImmediate(resolve))
          if (id === ids[3]) throw new Error('isolated lookup failure')
          if (id === ids[5]) live.add(id)
          if (id === ids[7]) return { state: 'partial' }
          if (id === ids[8]) return { state: 'none', dispatchLeaseActive: false }
          if (id === ids[9]) return { state: 'unreachable' }
          if (id === ids[11]) {
            await inboxTerminal({ userId: 'u1', sessionId: id, clientMessageId: id }, 'interrupted')
          }
          return { state: 'finalized', tapeStatus: id === ids[22] ? 'interrupted' : 'completed' }
        } finally {
          active--
        }
      },
      stageSyntheticCrashedTape: async row => { synthetic.push(row.dispatchId) },
    })
    assert.equal(peak, 4)
    assert.equal(active, 0, 'the boot barrier waits for all probes')
    assert.equal(queried.size, ids.length - 1)
    assert.equal(queried.has(ids[1]!), false)
    assert.deepEqual(synthetic, [])
    for (const [i, id] of ids.entries()) {
      const row = await getTurnDispatchByLogicalKey('u1', id, id)
      if ([1, 3, 5, 7, 8, 9].includes(i)) {
        assert.equal(row?.state, 'sink_staged', id)
      } else {
        assert.equal(row?.outcome, i === 11 || i === 22 ? 'interrupted' : 'completed', id)
      }
    }
  })
})

// ── M5(R3):resolveInboxTerminalAck — master ACK 落 terminal 的去重安全收口 ──────────────
describe('M5 resolveInboxTerminalAck(CAS null 不删 entry)', () => {
  async function seedSinkStaged(sessionId: string, cm: string, dispatchId: string): Promise<void> {
    await insertQueuedTurnDispatch({ userId: 'u1', sessionId, clientMessageId: cm, dispatchId, attemptNo: 1, payloadHash: 'h' })
    await recordTurnDispatchRunning({
      userId: 'u1', sessionId, clientMessageId: cm, agentId: 'main', turnIndex: 1,
      turnKey: `tk-${dispatchId}`, requestId: `req-${dispatchId}`, createdAt: 1,
    })
    await inboxSinkStaged({ userId: 'u1', sessionId, clientMessageId: cm })
  }

  test('sink_staged → CAS 成功 terminal → true', async () => {
    await seedSinkStaged('web-m5a', 'cm-m5a', 'd-m5a')
    assert.equal(await resolveInboxTerminalAck('d-m5a', 1, 'completed'), true, 'CAS 成功 → true')
    assert.equal((await getTurnDispatchStateByDispatch('d-m5a', 1))?.state, 'terminal')
  })

  test('已终态同 outcome → CAS null 但幂等成功 true', async () => {
    await seedSinkStaged('web-m5b', 'cm-m5b', 'd-m5b')
    await inboxTerminal({ userId: 'u1', sessionId: 'web-m5b', clientMessageId: 'cm-m5b' }, 'completed')
    // 第二次 ACK 同 outcome:inboxTerminal CAS 从 terminal 不再迁移 → null;回读幂等 → true。
    assert.equal(await resolveInboxTerminalAck('d-m5b', 1, 'completed'), true, '已终态同 outcome → 幂等 true')
  })

  test('queued 行(非 from-state)→ CAS null 且非终态 → false,entry 保留', async () => {
    // §7-1 类:INSERT queued 后未进 running。ACK 落空(queued 不在 sink_staged/running/recovery_pending)。
    await insertQueuedTurnDispatch({ userId: 'u1', sessionId: 'web-m5c', clientMessageId: 'cm-m5c', dispatchId: 'd-m5c', attemptNo: 1, payloadHash: 'h' })
    assert.equal(await resolveInboxTerminalAck('d-m5c', 1, 'completed'), false, 'CAS 落空且非目标终态 → false(保留 entry)')
    assert.equal((await getTurnDispatchStateByDispatch('d-m5c', 1))?.state, 'queued', '行仍 queued(未被误 terminal)')
  })

  test('行缺失 → false,entry 保留', async () => {
    assert.equal(await resolveInboxTerminalAck('d-m5-missing', 1, 'completed'), false, '无行 → false')
  })

  test('已终态但异 outcome → false(绝不幂等冒充)', async () => {
    await seedSinkStaged('web-m5e', 'cm-m5e', 'd-m5e')
    await inboxTerminal({ userId: 'u1', sessionId: 'web-m5e', clientMessageId: 'cm-m5e' }, 'completed')
    assert.equal(await resolveInboxTerminalAck('d-m5e', 1, 'crashed'), false, '已终态 completed vs ACK crashed → false')
    assert.equal((await getTurnDispatchStateByDispatch('d-m5e', 1))?.outcome, 'completed', 'outcome 未被改')
  })
})

// ── B4(R3):buildTurnDispatchStateResponse — 行缺失 → state:'absent' 单一权威 ──────────
describe('inbound bypass method×path 契约(2026-07-19 GET 恒 401 回归锁)', () => {
  test('GET 仅放行 turn-dispatch-state;POST 全放;其余方法全拒', () => {
    assert.equal(isInboundBypassMethodAllowed('GET', '/internal/v3/turn-dispatch-state'), true)
    assert.equal(isInboundBypassMethodAllowed('GET', '/internal/v3/turn-reject-if-absent'), false)
    assert.equal(isInboundBypassMethodAllowed('GET', '/internal/v3/turn-dispatch-state/extra'), false)
    assert.equal(isInboundBypassMethodAllowed('POST', '/internal/v3/turn-reject-if-absent'), true)
    assert.equal(isInboundBypassMethodAllowed('POST', '/internal/v3/turn-dispatch-state'), true)
    assert.equal(isInboundBypassMethodAllowed('PUT', '/internal/v3/turn-dispatch-state'), false)
    assert.equal(isInboundBypassMethodAllowed('DELETE', '/internal/v3/turn-dispatch-state'), false)
    assert.equal(isInboundBypassMethodAllowed('', '/internal/v3/turn-dispatch-state'), false)
  })
})

describe('B4 buildTurnDispatchStateResponse(缺行 → absent)', () => {
  test('row=null → found:false + state:absent(非 null)', () => {
    assert.deepEqual(buildTurnDispatchStateResponse(null), {
      found: false, state: 'absent', outcome: null, dispatchId: null, attemptNo: null,
    })
  })

  test('row 存在 → found:true + 透传 state/outcome/身份(纯函数)', () => {
    // buildTurnDispatchStateResponse 是纯函数;用 literal row 断言透传,避开共享 sqlite 的跨测试污染。
    const row = {
      userId: 'u1', sessionId: 'web-b4', clientMessageId: 'cm-b4',
      dispatchId: 'd-b4', attemptNo: 1, state: 'sink_staged', outcome: null,
    } as unknown as Parameters<typeof buildTurnDispatchStateResponse>[0]
    assert.deepEqual(buildTurnDispatchStateResponse(row), {
      found: true, state: 'sink_staged', outcome: null, dispatchId: 'd-b4', attemptNo: 1,
    })
  })
})

test('OCV5-121 live queued recovery consumes only explicit master terminal', async () => {
  const statuses = ['terminal', 'accepted', 'manual_reconcile', 'absent', undefined] as const
  for (const status of statuses) {
    const k = { userId: 'u1', sessionId: 'r121-' + status, clientMessageId: 'cm',
      dispatchId: 'r121-' + status, attemptNo: 1, payloadHash: 'h' }
    await insertQueuedTurnDispatch(k)
    markTurnDispatchLive(k.dispatchId, 1)
    try {
      await recoverTurnDispatchInboxOnBoot({
        retryQueueHasDispatch: async () => false,
        queryMasterTapeState: async () => ({ state: 'none', dispatchLeaseActive: false,
          dispatchStatus: status }),
        stageSyntheticCrashedTape: async () => {},
        isDispatchLive: isTurnDispatchLive,
      })
      assert.equal((await getTurnDispatchByLogicalKey(k.userId, k.sessionId, k.clientMessageId))?.state,
        status === 'terminal' ? 'rejected' : 'queued')
    } finally {
      unmarkTurnDispatchLive(k.dispatchId, 1)
    }
  }
})

test('OCV5-121 delayed original submit silently drains after exact cancellation', async () => {
  const { SessionManager } = await import('../sessionManager.js')
  const { CcbAdapter } = await import('../engine/ccbAdapter.js')
  const { EventEmitter } = await import('node:events')
  const rawRunner = Object.assign(new EventEmitter(), {
    isRunning: true,
    lastActivityAt: Date.now(),
    consultTurnBinding: undefined as
      | { turnKey: string; turnIndex: number; configVersion: string }
      | undefined,
    setConsultTurn(
      binding: { turnKey: string; turnIndex: number; configVersion: string } | undefined,
    ) {
      this.consultTurnBinding = binding
    },
  })
  const adapter = new CcbAdapter({} as never, rawRunner as never)
  const { cancelQueuedTurnDispatchExact } = await import('@openclaude/storage')
  const { setV3MasterSinkSingleton } = await import('../v3MasterSink.js')
  const ctx = { uid: 'u1', sessionId: 'late-121', clientMessageId: 'late-cm',
    dispatchId: 'late-121', attemptNo: 1, payloadHash: 'h', billingRequestId: 'b' }
  let release!: () => void
  const predecessor = new Promise<void>(resolve => { release = resolve })
  const session = {
    sessionKey: 'agent:main:webchat:dm:late-121', agentId: 'main', peerId: ctx.sessionId,
    channel: 'unit', turns: 0, lock: predecessor, lastUsedAt: 0,
    totalCostUSD: 0, totalInputTokens: 0, totalOutputTokens: 0,
    totalCacheReadTokens: 0, totalCacheCreationTokens: 0,
    toolUseIdToName: new Map(), providerTag: 'ccb', executionTarget: { kind: 'local' },
    runner: adapter,
  } as unknown as import('../sessionManager.js').AgentSession
  const sm = new SessionManager({ version: 1, defaults: {}, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' } } as never)
  let model = 0
  let tape = 0
  let errors = 0
  let tools = 0
  const events: unknown[] = []
  ;(sm as unknown as { _runOneTurn: () => Promise<void> })._runOneTurn = async () => { model++; tools++ }
  setV3MasterSinkSingleton({ stageDurable: async () => { tape++ } } as never)
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  try {
    const original = runDurableDispatchAdmission({
      ctx, sendReceipt: () => {},
      dispatch: async () => {
        const pending = sm.submit(session, 'test', event => events.push(event),
          undefined, undefined, undefined, undefined, undefined, {
            dispatchContext: { userId: ctx.uid, sessionId: ctx.sessionId, clientMessageId: ctx.clientMessageId,
              dispatchId: ctx.dispatchId, attemptNo: ctx.attemptNo },
            replayLifecycle: { clientMessageId: ctx.clientMessageId, onStart() {},
              onBeforeRelease(error) { if (error !== undefined) errors++ }, onEnd() {} },
          })
        entered()
        await pending
      },
    })
    await waiting
    assert.equal(isTurnDispatchLive(ctx.dispatchId, 1), true)
    assert.equal(session._activeTurnCount, 1)
    assert.equal(model, 0)
    assert.equal((await cancelQueuedTurnDispatchExact({ ...ctx, userId: ctx.uid })).applied, true)
    release()
    await original
    assert.equal(model, 0)
    assert.equal(tools, 0)
    assert.equal(tape, 0)
    assert.equal(errors, 0)
    assert.deepEqual(events, [])
    assert.equal(session._currentDispatch, undefined)
    assert.equal(session._activeTurnCount, 0)
    assert.equal(isTurnDispatchLive(ctx.dispatchId, 1), false)
    await session.lock
  } finally {
    release()
    setV3MasterSinkSingleton(null)
  }
})

test('OCV5-121 cancel HTTP route uses inbound auth and exact body identity', async () => {
  const { createServer } = await import('node:http')
  const env = { OPENCLAUDE_TRUST_BRIDGE_IP: '127.0.0.1', OC_CONTAINER_ID: '7',
    OPENCLAUDE_INBOUND_NONCE: 's'.repeat(43) }
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  Object.assign(process.env, env)
  const gateway = new Gateway({
    config: { gateway: { accessToken: 'test' }, auth: { mode: 'subscription', claudeCodePath: '' },
      defaults: {}, sessions: { dbPath: '' } } as never,
    agentsConfig: { agents: [{ id: 'main' }], routes: [], default: 'main' } as never,
  })
  const server = createServer((req, res) => {
    ;(gateway as unknown as { handleHttp: (req: unknown, res: unknown) => void }).handleHttp(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const url = 'http://127.0.0.1:' + address.port + '/internal/v3/turn-cancel-if-queued'
  const k = { userId: 'u1', sessionId: 'http121', clientMessageId: 'cm', dispatchId: 'http121',
    attemptNo: 1, payloadHash: 'h' }
  await insertQueuedTurnDispatch(k)
  const headers = { 'content-type': 'application/json', 'x-openclaude-container-id': '7',
    'x-openclaude-inbound-nonce': env.OPENCLAUDE_INBOUND_NONCE }
  try {
    for (const bad of [{}, { ...headers, 'x-openclaude-inbound-nonce': 'x'.repeat(43) },
      { ...headers, 'x-openclaude-container-id': '8' }]) {
      const response = await fetch(url, { method: 'POST', headers: bad, body: JSON.stringify(k) })
      assert.equal(response.status, 401)
      await response.text()
    }
    assert.equal((await getTurnDispatchStateByDispatch(k.dispatchId, 1))?.state, 'queued')
    for (const mismatch of [{ userId: 'other' }, { sessionId: 'other' }, { clientMessageId: 'other' },
      { dispatchId: 'other' }, { attemptNo: 2 }]) {
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...k, ...mismatch }) })
      assert.equal(response.status, 409)
      await response.text()
    }
    for (const body of ['null', '{}', JSON.stringify({ ...k, attemptNo: 1.5 })]) {
      const response = await fetch(url, { method: 'POST', headers, body })
      assert.equal(response.status, 400)
      await response.text()
    }
    // Existing readBody destroys over-limit streams: either a rejected transport or 400, never 2xx.
    let oversizedAccepted = false
    try {
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...k, pad: 'x'.repeat(17 * 1024) }) })
      oversizedAccepted = response.ok
      await response.text()
    } catch {}
    assert.equal(oversizedAccepted, false)
    assert.equal((await getTurnDispatchStateByDispatch(k.dispatchId, 1))?.state, 'queued')
    for (const applied of [true, false]) {
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(k) })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { applied, found: true, conflict: false,
        state: 'rejected', outcome: 'not_accepted' })
    }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('OCV5-121 master authority wire fields preserve unknown and all tape states', async () => {
  const env = { OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.test', OPENCLAUDE_V3_CONTAINER_TOKEN: 'token' }
  for (const state of ['none', 'partial', 'finalized']) {
    for (const authority of [{}, { dispatchStatus: 'bogus', producerFenced: 'true' },
      { dispatchStatus: 'terminal', dispatchOutcome: 'interrupted', producerFenced: true }]) {
      const result = await queryMasterTapeState('wire121', 1, { env,
        fetcher: (async () => ({ statusCode: 200, body: Readable.from([JSON.stringify({
          state, status: 'interrupted', dispatchLeaseActive: false, ...authority,
        })]) })) as never })
      assert.equal(result.state, state)
      assert.equal(result.dispatchStatus, authority.dispatchStatus === 'terminal' ? 'terminal' : undefined)
      assert.equal(result.producerFenced, authority.producerFenced === true ? true : undefined)
    }
  }
})

test('OCV5-121 live queued recovery unreachable and running CAS winner remain protected', async () => {
  for (const mode of ['unreachable', 'running-wins']) {
    const k = { userId: 'u1', sessionId: 'race121-' + mode, clientMessageId: 'cm',
      dispatchId: 'race121-' + mode, attemptNo: 1, payloadHash: 'h' }
    await insertQueuedTurnDispatch(k)
    markTurnDispatchLive(k.dispatchId, 1)
    try {
      await recoverTurnDispatchInboxOnBoot({
        isDispatchLive: isTurnDispatchLive, retryQueueHasDispatch: async () => false,
        stageSyntheticCrashedTape: async () => {},
        queryMasterTapeState: async (id) => {
          if (id !== k.dispatchId || mode === 'unreachable') return { state: 'unreachable' }
          await recordTurnDispatchRunning({ ...k, agentId: 'main', turnIndex: 1, turnKey: 'tk',
            requestId: null, createdAt: 1 })
          return { state: 'none', dispatchLeaseActive: false, dispatchStatus: 'terminal' }
        },
      })
      assert.equal((await getTurnDispatchStateByDispatch(k.dispatchId, 1))?.state,
        mode === 'unreachable' ? 'queued' : 'running')
    } finally { unmarkTurnDispatchLive(k.dispatchId, 1) }
  }
})

test('OCV5-121 running CAS misses other than exact rejected still fail closed', async (t) => {
  const { SessionManager } = await import('../sessionManager.js')
  const { getSessionsDb } = await import('@openclaude/storage')
  for (const mode of ['absent', 'wrong-identity', 'running', 'read-error', 'write-error']) {
    const ctx = { userId: 'u1', sessionId: 'miss121-' + mode, clientMessageId: 'cm',
      dispatchId: 'miss121-' + mode, attemptNo: 1 }
    if (mode !== 'absent') {
      await insertQueuedTurnDispatch({ ...ctx, payloadHash: 'h' })
      await casTurnDispatchState({ ...ctx, fromStates: ['queued'],
        toState: mode === 'running' ? 'running' : 'rejected', outcome: 'not_accepted' })
    }
    const sm = new SessionManager({ version: 1, gateway: {}, auth: {}, defaults: {}, sessions: {} } as never)
    const session = { sessionKey: 'agent:main:webchat:dm:' + ctx.sessionId,
      peerId: ctx.sessionId, agentId: 'main', turns: 0 } as never
    let model = 0
    let events = 0
    ;(sm as unknown as { _runOneTurn: () => Promise<void> })._runOneTurn = async () => { model++ }
    const db = await getSessionsDb()
    const prepare = db.prepare
    if (mode === 'read-error' || mode === 'write-error') {
      t.mock.method(db, 'prepare', function (sql: string) {
        if ((mode === 'read-error' && sql.includes('WHERE dispatch_id = ? AND attempt_no = ?'))
          || (mode === 'write-error' && sql.includes('UPDATE turn_dispatch_inbox'))) {
          throw new Error('injected sqlite fault')
        }
        return prepare.call(db, sql)
      })
    }
    try {
      await assert.rejects(
        (sm as unknown as { runOneTurnWithRetry: (...args: unknown[]) => Promise<void> })
          .runOneTurnWithRetry(session, 'test', () => { events++ }, undefined, undefined,
            undefined, undefined, ctx.clientMessageId,
            mode === 'wrong-identity' ? { ...ctx, clientMessageId: 'other' } : ctx),
        TurnDispatchNotAcceptedError,
      )
      assert.equal(model, 0)
      assert.equal(events, 0)
    } finally { t.mock.restoreAll() }
  }
})

test('OCV5-898: running receipt carries valid 64-hex turnKey before engine execution and keeps _currentDispatch pure data', async () => {
  const { SessionManager } = await import('../sessionManager.js')
  const {
    attachDispatchReceiptSender,
    buildTurnDispatchReceiptFrame,
    forwardDispatchReceiptSender,
  } = await import('../turnDispatchInbox.js')

  const validKey = 'a'.repeat(64)
  const ctxMeta = { dispatchId: 'd-898-frame', attemptNo: 1, sessionId: 'sess-898', clientMessageId: 'cm-898' }
  const queuedFrame = buildTurnDispatchReceiptFrame(ctxMeta, { state: 'queued', outcome: null, turnKey: null }, 1000)
  assert.equal('turnKey' in queuedFrame, false, 'queued receipt omits null turnKey')
  const badKeyFrame = buildTurnDispatchReceiptFrame(ctxMeta, { state: 'running', outcome: null, turnKey: 'bad-key' }, 1001)
  assert.equal('turnKey' in badKeyFrame, false, 'malformed turnKey must not leak onto wire')
  const runningFrame = buildTurnDispatchReceiptFrame(ctxMeta, { state: 'running', outcome: null, turnKey: validKey }, 1002)
  assert.equal(runningFrame.turnKey, validKey)

  const ctx = {
    userId: 'u3',
    sessionId: 'sess-898-live',
    clientMessageId: 'cm-898-live',
    dispatchId: '11111111-1111-4111-8111-111111111898',
    attemptNo: 1,
  }
  await insertQueuedTurnDispatch({ ...ctx, payloadHash: 'h898' })
  const sourceToken = {}
  const receivedFrames: ReturnType<typeof buildTurnDispatchReceiptFrame>[] = []
  attachDispatchReceiptSender(sourceToken, (row) => {
    receivedFrames.push(buildTurnDispatchReceiptFrame(ctx, row, 2000))
  })
  const dispatchContext = { ...ctx }
  forwardDispatchReceiptSender(sourceToken, dispatchContext)

  const sm = new SessionManager({ version: 1, gateway: {}, auth: {}, defaults: {}, sessions: {} } as never)
  const session = {
    sessionKey: 'agent:main:webchat:dm:' + ctx.sessionId,
    peerId: ctx.sessionId,
    agentId: 'main',
    turns: 0,
    runner: { executionBackend: undefined },
  } as never
  let turnKeyAtModelStart: string | undefined
  let receiptsAtModelStart = -1
  ;(sm as unknown as { _runOneTurn: (...args: unknown[]) => Promise<void> })._runOneTurn = async (
    _s, _u, _e, _r, _t, _c, _am, _tm, _tool, tk,
  ) => {
    turnKeyAtModelStart = tk as string
    receiptsAtModelStart = receivedFrames.length
  }

  await (sm as unknown as { runOneTurnWithRetry: (...args: unknown[]) => Promise<void> }).runOneTurnWithRetry(
    session, 'hello', () => {}, undefined, undefined, undefined, undefined, ctx.clientMessageId, dispatchContext,
  )
  assert.equal(receiptsAtModelStart, 1, 'running receipt must be emitted before engine starts')
  assert.equal(receivedFrames.length, 1)
  assert.equal(receivedFrames[0]?.state, 'running')
  assert.match(receivedFrames[0]?.turnKey ?? '', /^[0-9a-f]{64}$/)
  assert.equal(receivedFrames[0]?.turnKey, turnKeyAtModelStart)
  assert.deepEqual(Object.keys((session as { _currentDispatch?: Record<string, unknown> })._currentDispatch ?? {}).sort(), [
    'attemptNo', 'clientMessageId', 'dispatchId', 'sessionId', 'userId',
  ])
})

test('OCV5-898 R2: selectBridgeReceiptSocket routes strictly to original socket or same-peer same-owner open bridge socket', async () => {
  const { selectBridgeReceiptSocket } = await import('../turnDispatchInbox.js')
  type FakeSock = { id: string; readyState: number; bridge: boolean; uid: string }
  const openPrimary: FakeSock = { id: 'primary', readyState: 1, bridge: true, uid: 'u3' }
  const closedPrimary: FakeSock = { id: 'primary-closed', readyState: 3, bridge: true, uid: 'u3' }
  const browserSock: FakeSock = { id: 'browser', readyState: 1, bridge: false, uid: 'u3' }
  const otherUserBridge: FakeSock = { id: 'other-user-bridge', readyState: 1, bridge: true, uid: 'u9' }
  const samePeerBridge: FakeSock = { id: 'reconnected-bridge', readyState: 1, bridge: true, uid: 'u3' }

  assert.equal(
    selectBridgeReceiptSocket(openPrimary, [samePeerBridge], (s) => s.bridge, 'u3', (s) => s.uid, 1),
    openPrimary,
    'open originating socket always wins',
  )
  assert.equal(
    selectBridgeReceiptSocket(closedPrimary, [browserSock, otherUserBridge, samePeerBridge], (s) => s.bridge, 'u3', (s) => s.uid, 1),
    samePeerBridge,
    'closed primary falls back strictly to same-peer same-owner open bridge socket',
  )
  assert.equal(
    selectBridgeReceiptSocket(closedPrimary, [browserSock, otherUserBridge], (s) => s.bridge, 'u3', (s) => s.uid, 1),
    null,
    'skips cleanly when only browser or foreign-owner sockets exist on peer',
  )
  assert.equal(
    selectBridgeReceiptSocket(closedPrimary, undefined, (s) => s.bridge, 'u3', (s) => s.uid, 1),
    null,
    'skips cleanly when peer has no active sockets',
  )
})

test('OCV5-933 R1 B10: user_failure_code enforces closed finite enum on write and dirty-row read', async () => {
  const {
    ALLOWED_TURN_FAILURE_CODES,
    extractTurnFailureCode,
    sanitizeStoredTurnFailureCode,
  } = await import('../turnFailureCodeExtractor.js')
  const { getSessionsDb } = await import('@openclaude/storage')

  assert.equal(ALLOWED_TURN_FAILURE_CODES.has('ENGINE_ERROR'), true)
  assert.equal(ALLOWED_TURN_FAILURE_CODES.has('API_INTERNAL_SECRET_PROJECT'), false)
  assert.equal(extractTurnFailureCode('API_INTERNAL_SECRET_PROJECT'), 'ENGINE_ERROR')
  assert.equal(
    extractTurnFailureCode({ message: 'API_INTERNAL_SECRET_PROJECT' }, { fallbackForCrash: true }),
    'ENGINE_ERROR',
  )
  assert.equal(sanitizeStoredTurnFailureCode('API_INTERNAL_SECRET_PROJECT'), undefined)
  assert.equal(sanitizeStoredTurnFailureCode('IDLE_RECOVERY_PENDING:5'), 'IDLE_RECOVERY_PENDING:5')

  const k = {
    userId: 'u1',
    sessionId: 'sess-b10-enum',
    clientMessageId: 'cm-b10-enum',
    dispatchId: 'd-b10-enum',
    attemptNo: 1,
    payloadHash: 'h',
  }
  await insertQueuedTurnDispatch(k)
  await recordTurnDispatchRunning({
    ...k,
    agentId: 'main',
    turnIndex: 1,
    turnKey: 'c'.repeat(64),
    requestId: 'req-b10',
    createdAt: 100,
  })
  const crashedRow = await inboxTerminal(k, 'crashed', 110, new Error('API_INTERNAL_SECRET_PROJECT'))
  assert.equal(crashedRow?.userFailureCode, 'ENGINE_ERROR')
  assert.equal(buildTurnDispatchStateResponse(crashedRow).userFailureCode, 'ENGINE_ERROR')

  // Simulate a legacy dirty SQLite row carrying an unapproved prefixed string
  const db = await getSessionsDb()
  db.prepare(
    'UPDATE turn_dispatch_inbox SET user_failure_code = ? WHERE dispatch_id = ? AND attempt_no = ?',
  ).run('API_INTERNAL_SECRET_PROJECT', k.dispatchId, k.attemptNo)
  const dirtyRow = await getTurnDispatchStateByDispatch(k.dispatchId, k.attemptNo)
  assert.equal(dirtyRow?.userFailureCode, 'API_INTERNAL_SECRET_PROJECT')
  const projectedState = buildTurnDispatchStateResponse(dirtyRow)
  assert.equal('userFailureCode' in projectedState, false)
  const projectedReceipt = buildTurnDispatchReceiptFrame(k, dirtyRow, 120)
  assert.equal('userFailureCode' in projectedReceipt, false)
})

test('replay-consumed privacy error survives live error frame and durable rejected inbox lookup', async () => {
  const { buildLeaderSubmitOptions } = await import('../inbound/finalizeInbound.js')
  const { attachDispatchContext } = await import('../turnDispatchInbox.js')
  const { PromptPrivacyUnavailableError } = await import('../promptPrivacyPolicy.js')
  const { _buildEngineErrorFrame } = await import('../turnFrames.js')
  const ctx = { uid: 'u1', sessionId: 'web-consent', clientMessageId: 'cm-consent', dispatchId: 'd-consent',
    attemptNo: 1, payloadHash: 'h', billingRequestId: 'b' }
  const frame = { content: { text: 'hi' } }
  attachDispatchContext(frame, ctx)
  const live: string[] = []
  await runDurableDispatchAdmission({
    ctx, sendReceipt() {},
    dispatch: async () => {
      const opts = buildLeaderSubmitOptions({
        host: {} as never, frame: frame as never, agent: { id: 'main' } as never, session: {} as never,
        sessionKey: 'agent:main:webchat:dm:web-consent', turnOpts: { safeClientMessageId: ctx.clientMessageId } as never,
        teamMode: false, turnReadOnly: false, emitContextRebuilt() {},
        onLeaderEvent(event) {
          assert.equal(event.kind, 'error')
          if (event.kind !== 'error') return
          const out = _buildEngineErrorFrame({ sessionKey: 'web-consent', channel: 'webchat', peer: { kind: 'dm', id: ctx.sessionId } }, event)
          live.push(out.code)
          assert.match(out.message, /隐私设置/)
        },
        getTurnOutcome: () => ({ turnErrored: false, leaderFinalCount: 0 }),
        markReplayTerminalized() {}, settleInboundTurnEndPermissions() {},
      })
      opts.replayLifecycle!.onBeforeRelease(new PromptPrivacyUnavailableError())
      // Same as dispatchInbound after the replay handler consumed the error: resolve, do not rethrow.
    },
  })
  assert.deepEqual(live, ['prompt_privacy_unavailable'])
  const row = await getTurnDispatchByLogicalKey(ctx.uid, ctx.sessionId, ctx.clientMessageId)
  assert.equal(row?.state, 'rejected')
  assert.equal(row?.outcome, 'not_accepted')
  assert.equal(buildTurnDispatchStateResponse(row).userFailureCode, 'PROMPT_PRIVACY_UNAVAILABLE')
})

test('100 signed turns: transient privacy errors recover once, replay never double-executes or reuses consent', async t => {
  const { createServer } = await import('node:http')
  const { getDesiredPromptPrivacy } = await import('../promptPrivacyDesired.js')
  const consumer = new DispatchAuthorityConsumer({ keyring, uid: UID, containerId: CID })
  const reads = new Map<string, number>()
  const starts = new Set<string>()
  const server = createServer((req, res) => {
    const query = new URL(req.url!, 'http://localhost').searchParams
    const sid = query.get('sessionId')!
    const n = (reads.get(sid) ?? 0) + 1
    reads.set(sid, n)
    if (query.get('privacyOnly') !== '1') { res.writeHead(400).end(); return }
    if (n === 1) { res.writeHead(503).end(); return }
    // Five concurrent sessions, twenty consecutive turns each. Revoke after
    // the first turn; subsequent turns must not inherit the previous name.
    const profile = n === 2 ? { nickname: 'fixture', sessionId: sid } : null
    res.end(JSON.stringify({ slots: [], promptPolicy: { schemaVersion: 1, profile } }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const port = (server.address() as { port: number }).port
  const env = { OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:' + port, OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-fixture-only' }
  const lane = async (i: number) => {
    const sessionId = 'web-pressure-' + i
    for (let seq = 1; seq <= 20; seq++) {
      const id = i * 20 + seq
      const clientMessageId = 'cm-pressure-' + id
      const billingRequestId = id.toString(16).padStart(32, '0')
      const envelope = signDispatch({ sessionId, clientMessageId, dispatchId: 'dp-pressure-' + id, billingRequestId })
      const frame = frameWith(envelope, { peer: { id: sessionId, kind: 'dm' }, clientMessageId })
      const deliver = () => runDurableDispatchAdmission({
        ctx: consumer.consume(frame, CHALLENGE, { text: 'hi' }, { now: 2000 }),
        sendReceipt(row) { assert.ok(row) },
        dispatch: async () => {
          const policy = await getDesiredPromptPrivacy(sessionId, { env })
          assert.deepEqual(policy.profile, seq === 1 ? { nickname: 'fixture', sessionId } : null)
          const key = { userId: UID, sessionId, clientMessageId }
          await recordTurnDispatchRunning({ ...key, agentId: 'main', turnIndex: seq,
            turnKey: 'tk-pressure-' + id, requestId: billingRequestId, createdAt: Date.now() })
          // Boundary only: do not call a paid provider or write a real ledger.
          assert.ok(!starts.has(billingRequestId))
          starts.add(billingRequestId)
          await inboxSinkStaged(key)
          await inboxTerminal(key, 'completed')
        },
      })
      assert.deepEqual((await Promise.all([deliver(), deliver()])).sort(), ['duplicate', 'executed'])
      const row = await getTurnDispatchByLogicalKey(UID, sessionId, clientMessageId)
      assert.equal(row?.state, 'terminal')
      assert.equal(row?.outcome, 'completed')
    }
    assert.equal(reads.get(sessionId), 21)
  }
  await Promise.all(Array.from({ length: 5 }, (_, i) => lane(i)))
  assert.equal(starts.size, 100)
})
