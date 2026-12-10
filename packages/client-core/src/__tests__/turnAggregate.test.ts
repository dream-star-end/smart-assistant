import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ChatMessage } from '../chat/model'
import {
  freezeErrorCardSnapshots,
  projectCommittedErrorCardSnapshot,
  projectFrozenErrorCardSnapshots,
} from '../chat/render'
import {
  buildTurnAggregates,
  projectSingleTurnAggregate,
  projectTurnAggregates,
  selectCurrentTurnSettled,
  selectFollowingTurnOutcome,
  selectProcessDisclosureTurnState,
  selectProcessRoundCredits,
  turnProjectionEngine,
} from '../chat/turnAggregate'
import { TurnTelemetryTracker } from '../chat/turnTelemetryTracker'

function msg(
  id: string,
  role: ChatMessage['role'],
  text: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return Object.freeze({
    id,
    role,
    text,
    ts: 1_700_000_000_000,
    ...extra,
  }) as ChatMessage
}

describe('TurnProjectionEngine & TurnAggregate (OCV5-1185 P0-4B)', () => {
  it('projects deeply read-only TurnAggregate records without mutating frozen input ChatMessage objects', () => {
    const u1 = msg('u1', 'user', '分析库存', { status: 'replied', ts: 1_000 })
    const think1 = msg('th1', 'thinking', '先想一下', { _clientMessageId: 'u1', ts: 1_200 })
    const tool1 = msg('tl1', 'tool', 'Read', {
      _clientMessageId: 'u1',
      toolName: 'Read',
      _completed: true,
      ts: 1_400,
    })
    const tool2 = msg('tl2', 'tool', 'Bash', {
      _clientMessageId: 'u1',
      toolName: 'Bash',
      _completed: true,
      ts: 1_600,
    })
    const swarm1 = msg('sw1', 'agent-group', '子任务', {
      _clientMessageId: 'u1',
      _completed: true,
      _delegateStatus: 'ok',
      ts: 1_800,
    })
    const perm1 = msg('pm1', 'permission', '确认吗', {
      _clientMessageId: 'u1',
      _resolved: true,
      ts: 1_900,
    })
    const ans1 = msg('a1', 'assistant', '库存正常', {
      _clientMessageId: 'u1',
      _turnTapeComplete: true,
      usage: { costCredits: '42', traceId: 'a'.repeat(32) },
      ts: 2_200,
    })

    const input = Object.freeze([u1, think1, tool1, tool2, swarm1, perm1, ans1])
    const result = turnProjectionEngine.projectTurnAggregates(input)
    assert.equal(result.ordered.length, 1)

    const agg = result.byRootId.get('u1')!
    assert.ok(agg)
    assert.equal(Object.isFrozen(agg), true)
    assert.equal(Object.isFrozen(agg.phase), true)
    assert.equal(Object.isFrozen(agg.attempts), true)
    assert.equal(Object.isFrozen(agg.spans), true)
    assert.equal(Object.isFrozen(agg.terminalDecision), true)

    assert.equal(agg.turnRootId, 'u1')
    assert.deepEqual(agg.phase, {
      kind: 'terminal',
      clientMessageId: 'u1',
      outcome: 'completed',
      settledAt: 2_200,
    })
    assert.equal(agg.settled, true)
    assert.equal(agg.blockedOnPrompt, false)
    assert.equal(agg.settledCredits, '42')
    assert.deepEqual(agg.terminalDecision, { outcome: 'done' })
    assert.deepEqual(
      agg.spans.map((s) => [s.kind, s.messageIds]),
      [
        ['thinking', ['th1']],
        ['toolGroup', ['tl1', 'tl2']],
        ['swarm', ['sw1']],
        ['permission', ['pm1']],
        ['narrative', ['a1']],
      ],
    )
    assert.equal(agg.telemetry?.submittedAt, 1_000)
    assert.equal(agg.telemetry?.firstThinkingAt, 1_200)
    assert.equal(agg.telemetry?.firstTextAt, 2_200)
  })

  it('unifies multi-hop automatic recovery lineage and m-recovery-giveup-* into attempts and monotonic failed decision', () => {
    const uRoot = msg('u-root', 'user', '执行部署', { status: 'error', ts: 1_000 })
    const t1 = msg('t1', 'tool', 'Bash', {
      _clientMessageId: 'u-root',
      _completed: true,
      ts: 1_100,
    })
    const err1 = msg('err1', 'assistant', 'capacity', {
      _clientMessageId: 'u-root',
      _errorCode: 'model_capacity',
      ts: 1_200,
    })
    const recUser = msg('m-recover-1', 'user', 'auto retry', {
      _automaticRecovery: true,
      _recoveryOfClientMessageId: 'u-root',
      _automaticRecoveryRootClientMessageId: 'u-root',
      _recoveryMode: 'checkpoint',
      status: 'error',
      ts: 1_300,
    })
    const err2 = msg('err2', 'assistant', 'boom', {
      _clientMessageId: 'm-recover-1',
      _errorCode: 'engine_error',
      ts: 1_400,
    })
    const giveUp = msg('m-recovery-giveup-u-root', 'assistant', '自动恢复已停止', {
      _errorCode: 'engine_error',
      _userError: { code: 'automatic_retry_exhausted', message: '自动恢复已停止' } as never,
      ts: 1_500,
    })

    const input = Object.freeze([uRoot, t1, err1, recUser, err2, giveUp])
    const result = projectTurnAggregates(input)
    assert.equal(result.ordered.length, 1)

    // Caller input objects remain strictly unmutated (even though err1 was held for recovery).
    assert.equal(uRoot.status, 'error')
    assert.equal(err1._errorHeldForRecovery, undefined)
    assert.equal(err1._errorCardSnapshot, undefined)
    assert.equal(err2._errorCardSnapshot, undefined)

    const agg = result.byRootId.get('u-root')!
    assert.equal(agg.attempts.length, 2)
    assert.equal(agg.attempts[0]?.clientMessageId, 'u-root')
    assert.equal(agg.attempts[0]?.automaticRecovery, false)
    assert.equal(agg.attempts[0]?.outcome, 'superseded')
    assert.equal(agg.attempts[1]?.clientMessageId, 'm-recover-1')
    assert.equal(agg.attempts[1]?.automaticRecovery, true)
    assert.equal(agg.attempts[1]?.isGiveUpCard, true)
    assert.equal(agg.attempts[1]?.recoveryMode, 'checkpoint')
    assert.equal(agg.attempts[1]?.outcome, 'failed')

    assert.equal(agg.terminalDecision?.outcome, 'failed')
    assert.equal(agg.terminalDecision?.isGiveUp, true)
    assert.equal(agg.terminalDecision?.terminalMessageId, 'm-recovery-giveup-u-root')
    assert.equal(agg.phase.kind, 'terminal')
    if (agg.phase.kind === 'terminal') {
      assert.equal(agg.phase.outcome, 'error')
    }
  })

  it('detects trailing system/status crash frames and deferred locators after early tool segments (never false green done)', () => {
    const u1 = msg('u1', 'user', '长任务', { status: 'error', ts: 1_000 })
    const tool1 = msg('t1', 'tool', 'Bash', { _clientMessageId: 'u1', _completed: true, ts: 1_200 })
    const statusCrash = msg('turn-status:u1', 'system', '', {
      _clientMessageId: 'u1',
      _turnStatusRecord: true,
      _dispatchTerminal: true,
      _dispatchLost: true,
      _errorCode: 'dispatch_lost',
      ts: 1_500,
    })

    const single = projectSingleTurnAggregate([u1, tool1, statusCrash], 1)
    assert.equal(single.turnRootId, 'u1')
    assert.equal(single.terminalDecision?.outcome, 'failed')
    assert.equal(single.terminalDecision?.errorCode, 'dispatch_lost')
    assert.equal(selectFollowingTurnOutcome([statusCrash], 'u1', [tool1]), 'failed')

    // Assistant crash followed by empty _payloadDeferred locator and text _turnStatusRecord must stay failed!
    const assistantCrash = msg('err-mid', 'assistant', 'crash', {
      _clientMessageId: 'u1',
      _errorCode: 'runner_crashed',
      ts: 1_400,
    })
    const deferredLocator = msg('loc', 'assistant', '', {
      _clientMessageId: 'u1',
      _payloadDeferred: true,
      ts: 1_450,
    })
    const trailingStatus = msg('st', 'assistant', '本轮结束', {
      _clientMessageId: 'u1',
      _turnStatusRecord: true,
      ts: 1_500,
    })
    const disclosureState = selectProcessDisclosureTurnState({
      active: false,
      sectionMessages: [tool1],
      following: [assistantCrash, deferredLocator, trailingStatus],
    })
    assert.equal(disclosureState.outcome, 'failed')
  })

  it('allows mid-turn recoverable error followed by real tool/answer continuation to settle as done', () => {
    const u1 = msg('u1', 'user', '合并分支', { status: 'replied', ts: 1_000 })
    const t1 = msg('t1', 'tool', 'Bash', { _clientMessageId: 'u1', _completed: true, ts: 1_100 })
    const midErr = msg('err-mid', 'assistant', '模型暂不可用', {
      _clientMessageId: 'u1',
      _errorCode: 'model_not_available',
      ts: 1_200,
    })
    const t2 = msg('t2', 'tool', 'Bash', { _clientMessageId: 'u1', _completed: true, ts: 1_300 })
    const finalAns = msg('ans', 'assistant', '已成功合并', {
      _clientMessageId: 'u1',
      _turnTapeComplete: true,
      usage: { costCredits: '88' },
      ts: 1_500,
    })

    const agg = projectSingleTurnAggregate([u1, t1, midErr, t2, finalAns], 0)
    assert.equal(agg.terminalDecision?.outcome, 'done')
    assert.equal(
      selectProcessRoundCredits({
        active: false,
        sectionMessages: [t1, midErr, t2],
        following: [finalAns],
      }),
      '88',
    )
  })

  it('isolates consecutive ccb-tn-* autonomous turns and tracks blockedOnPrompt with expiry', () => {
    const turn2Ans = msg('a2', 'assistant', '回调2完成', {
      _clientMessageId: 'ccb-tn-2',
      _turnTapeComplete: true,
      usage: { costCredits: '25' },
    })
    const turn3Err = msg('e3', 'assistant', '回调3失败', {
      _clientMessageId: 'ccb-tn-3',
      _errorCode: 'engine_error',
      usage: { costCredits: '7' },
    })
    assert.equal(selectFollowingTurnOutcome([turn2Ans, turn3Err]), 'done')
    assert.equal(
      selectProcessRoundCredits({
        active: false,
        sectionMessages: [],
        following: [turn2Ans, turn3Err],
      }),
      '25',
    )

    const openPrompt = msg('ask-1', 'permission', '选哪个？', {
      _clientMessageId: 'u-ask',
      _askUserExpiresAt: 5_000,
    })
    assert.equal(
      selectProcessDisclosureTurnState({
        active: true,
        now: 4_000,
        sectionMessages: [],
        following: [openPrompt],
      }).blockedOnPrompt,
      true,
    )
    assert.equal(
      selectProcessDisclosureTurnState({
        active: true,
        now: 5_500,
        sectionMessages: [],
        following: [openPrompt],
      }).blockedOnPrompt,
      false,
    )
  })

  it('copy-on-write snapshot projection preserves identity for unchanged rows and integrates tracker telemetry', () => {
    const cleanRow = msg('a-clean', 'assistant', 'ok')
    const errRow = msg('a-err', 'assistant', 'boom', { _errorCode: 'upstream_failed' })
    const projectedSingle = projectCommittedErrorCardSnapshot(cleanRow)
    assert.equal(projectedSingle.message, cleanRow)

    const projectedList = projectFrozenErrorCardSnapshots(Object.freeze([cleanRow, errRow]))
    assert.equal(projectedList[0], cleanRow)
    assert.notEqual(projectedList[1], errRow)
    assert.equal(errRow._errorCardSnapshot, undefined)
    assert.equal(projectedList[1]?._errorCardSnapshot?.disposition, 'card')

    const bg = false
    let now = 1_000
    const tracker = new TurnTelemetryTracker({ isBackground: () => bg }, { now: () => now })
    tracker.recordTurnSubmitted('u-tel', 1_000, { traceId: 'b'.repeat(32), sessionId: 's-tel' })
    now = 1_300
    tracker.recordFirstThinking('u-tel', 1_300)
    now = 1_600
    tracker.recordFirstText('u-tel', 1_600)
    now = 1_640
    tracker.recordFirstTextPaint({ turnId: 'u-tel', paintedAt: 1_640 })

    const agg = projectSingleTurnAggregate(
      [
        msg('u-tel', 'user', 'hi', { status: 'replied', ts: 1_000 }),
        msg('a-tel', 'assistant', 'hello', {
          _clientMessageId: 'u-tel',
          _turnTapeComplete: true,
          ts: 1_600,
        }),
      ],
      0,
      { telemetryTracker: tracker },
    )
    assert.equal(agg.telemetry?.pureForegroundPaintMs, 640)
    assert.equal(agg.telemetry?.backgroundTainted, false)
    assert.equal(agg.telemetry?.visibilityBucket, 'foreground')
  })

  it('absorbs OCV5-1170 mid-turn crash detachment and tail work-row status/dispatchOutcome/errorCode projection without mutating inputs', () => {
    const runtimeMsg = (
      id: string,
      role: ChatMessage['role'],
      text: string,
      extra: Partial<ChatMessage>,
      runtimeFields: Record<string, unknown> = {},
    ): ChatMessage =>
      Object.freeze({
        id,
        role,
        text,
        ts: 1_700_000_000_000,
        ...extra,
        ...runtimeFields,
      }) as ChatMessage

    // 1) Detached OCV5-1170 crashed segmented turn: early assistant segment (no _errorCode) + tools + detached tail empty assistant error
    const earlySeg = runtimeMsg(
      'srv-t3-s0',
      'assistant',
      '先汇报阶段结论，随后继续执行工具链。',
      { _clientMessageId: 'u-1170', usage: { costCredits: '30' }, ts: 1_100 },
      { status: 'crashed' },
    )
    const tailTool = runtimeMsg(
      'tool-64',
      'tool',
      'Bash',
      { _clientMessageId: 'u-1170', _dispatchOutcome: 'crashed', _completed: false, ts: 2_500 },
      { status: 'crashed' },
    )
    const detachedTailError = runtimeMsg(
      'srv-t3',
      'assistant',
      '',
      {
        _clientMessageId: 'u-1170',
        _isError: true,
        _errorCode: 'ENGINE_ERROR',
        _errorDetail: 'stream closed after 130 trailing steps',
        ts: 2_600,
      },
      { status: 'crashed' },
    )
    const fullProjected = projectTurnAggregates(
      Object.freeze([earlySeg, tailTool, detachedTailError]),
    )
    const fullAgg = fullProjected.byRootId.get('u-1170')!
    assert.equal(fullAgg.settled, true)
    assert.equal(fullAgg.settledCredits, '30')
    assert.equal(fullAgg.terminalDecision?.outcome, 'failed')
    assert.equal(fullAgg.terminalDecision?.errorCode, 'ENGINE_ERROR')
    assert.equal(fullAgg.terminalDecision?.terminalMessageId, 'srv-t3')
    assert.equal(detachedTailError._errorCardSnapshot, undefined)

    // 2) Paginated latest-100 slice hitting ONLY thinking/tool rows with status/dispatchOutcome = crashed or interrupted
    const pagedThinking = runtimeMsg(
      'th-1220',
      'thinking',
      '继续排查',
      { _clientMessageId: 'u-paged', _dispatchOutcome: 'crashed', ts: 3_000 },
      { status: 'crashed' },
    )
    const pagedTool = runtimeMsg(
      'tool-1319',
      'tool',
      'Bash',
      { _clientMessageId: 'u-paged', _dispatchOutcome: 'crashed', _completed: false, ts: 3_100 },
      { status: 'crashed' },
    )
    assert.equal(
      selectProcessDisclosureTurnState({
        active: false,
        sectionMessages: [pagedThinking, pagedTool],
        following: [],
      }).outcome,
      'failed',
    )

    const interruptedTool = runtimeMsg(
      'tool-stop',
      'tool',
      'Bash',
      { _clientMessageId: 'u-stop', _dispatchOutcome: 'interrupted', _completed: false, ts: 4_000 },
      { status: 'interrupted' },
    )
    assert.equal(selectFollowingTurnOutcome([], undefined, [interruptedTool]), 'stopped')
    assert.equal(
      selectFollowingTurnOutcome([], undefined, [
        runtimeMsg('t-ec', 'tool', 'Bash', {}, { errorCode: 'USER_CANCELLED' }),
      ]),
      'stopped',
    )
    assert.equal(
      selectFollowingTurnOutcome([], undefined, [
        runtimeMsg('t-rc', 'tool', 'Bash', {}, { errorCode: 'RUNNER_CRASHED' }),
      ]),
      'failed',
    )

    // 3) Ordinary completed tool miss (error: true, status: completed) without trailing assistant remains done
    const ordinaryMiss = runtimeMsg(
      'tool-miss',
      'tool',
      'Read',
      {
        _clientMessageId: 'u-ok',
        _dispatchOutcome: 'completed',
        _completed: true,
        error: true,
        ts: 5_000,
      },
      { status: 'completed' },
    )
    assert.equal(selectFollowingTurnOutcome([], undefined, [ordinaryMiss]), 'done')

    // 4) ccb-tn-* completed tool section with no assistant is isolated from next ccb-tn-* error in following
    const ccbPrevTool = runtimeMsg(
      't-prev',
      'tool',
      'Bash',
      { _clientMessageId: 'ccb-tn-prev' },
      { status: 'completed' },
    )
    const ccbNextErr = msg('err-next', 'assistant', '下一轮失败', {
      _clientMessageId: 'ccb-tn-next',
      _errorCode: 'ENGINE_ERROR',
    })
    assert.equal(selectFollowingTurnOutcome([ccbNextErr], undefined, [ccbPrevTool]), 'done')

    // 5) Pre-held partial answer error row stays held in scoped disclosure slice without mutating frozen input
    const heldPartial = msg('a-held', 'assistant', '部分有效正文回答', {
      _clientMessageId: 'u-held',
      _errorCode: 'engine_error',
      _errorHeldForRecovery: true,
    })
    assert.equal(selectFollowingTurnOutcome([heldPartial], undefined, [ordinaryMiss]), 'done')
    assert.equal(heldPartial._errorCardSnapshot, undefined)
  })

  it('reuses WeakMap projection cache across selectors in O(1) while isolating freezeErrorCardSnapshots & new array snapshots', () => {
    const history: ChatMessage[] = []
    for (let i = 0; i < 64; i += 1) {
      const uid = `u-h-${i}`
      history.push(msg(uid, 'user', `历史问题 ${i}`, { status: 'replied', ts: 1_000 + i * 10 }))
      history.push(
        msg(`a-h-${i}`, 'assistant', `历史回答 ${i}`, {
          _clientMessageId: uid,
          _turnTapeComplete: true,
          usage: { costCredits: '5' },
          ts: 1_005 + i * 10,
        }),
      )
    }
    const uLive = msg('u-live', 'user', '正在处理的问题', { status: 'sent', ts: 9_000 })
    const tLive = msg('t-live', 'tool', 'Bash', {
      _clientMessageId: 'u-live',
      _completed: true,
      ts: 9_100,
    })
    const errLive = msg('err-live', 'assistant', '瞬态错误', {
      _clientMessageId: 'u-live',
      _errorCode: 'model_capacity',
      ts: 9_200,
    })

    const snapshotA = Object.freeze([...history, uLive, tLive])
    const built1 = buildTurnAggregates(snapshotA)
    const built2 = projectTurnAggregates(snapshotA)
    const built3 = turnProjectionEngine.buildTurnAggregates(snapshotA)
    const singleTail = projectSingleTurnAggregate(snapshotA, snapshotA.length - 1)
    assert.strictEqual(built1, built2)
    assert.strictEqual(built1, built3)
    assert.strictEqual(singleTail, built1.byRootId.get('u-live'))
    assert.equal(selectCurrentTurnSettled(snapshotA), false)

    // freezeErrorCardSnapshots / new array reference yields a distinct cache key without mutating snapshotA
    const unsealedWithErr: readonly ChatMessage[] = Object.freeze([...snapshotA, errLive])
    const frozenCopy = freezeErrorCardSnapshots(unsealedWithErr)
    assert.notStrictEqual(frozenCopy, unsealedWithErr)
    assert.equal(errLive._errorCardSnapshot, undefined)
    assert.equal(frozenCopy[frozenCopy.length - 1]?._errorCardSnapshot?.disposition, 'card')

    const projUnsealed = buildTurnAggregates(unsealedWithErr)
    const projFrozenCopy = buildTurnAggregates(frozenCopy)
    assert.strictEqual(buildTurnAggregates(frozenCopy), projFrozenCopy)
    assert.notStrictEqual(projFrozenCopy, built1)
    assert.equal(built1.byRootId.get('u-live')?.settled, false)
    assert.equal(projUnsealed.byRootId.get('u-live')?.terminalDecision?.outcome, 'failed')
    assert.equal(projFrozenCopy.byRootId.get('u-live')?.terminalDecision?.outcome, 'failed')

    // Expiring permission prompt on the same array reference transitions cleanly across expiry deadline
    const promptSnapshot = Object.freeze([
      uLive,
      msg('perm-exp', 'permission', '允许执行？', {
        _clientMessageId: 'u-live',
        _askUserExpiresAt: 10_000,
        ts: 9_300,
      }),
    ])
    const beforeExp = buildTurnAggregates(promptSnapshot, {
      now: 9_500,
      preserveHeldErrorCards: true,
    })
    const beforeExpHit = buildTurnAggregates(promptSnapshot, {
      now: 9_800,
      preserveHeldErrorCards: true,
    })
    assert.strictEqual(beforeExp, beforeExpHit)
    assert.equal(beforeExp.byRootId.get('u-live')?.blockedOnPrompt, true)

    const afterExp = buildTurnAggregates(promptSnapshot, {
      now: 10_500,
      preserveHeldErrorCards: true,
    })
    assert.notStrictEqual(afterExp, beforeExp)
    assert.equal(afterExp.byRootId.get('u-live')?.blockedOnPrompt, false)
  })

  it('does not mark an in-flight/reopened turn settled when only intermediate tool/work steps have completed', () => {
    const stepMsg = (
      id: string,
      role: ChatMessage['role'],
      text: string,
      extra: Partial<ChatMessage>,
      runtimeFields: Record<string, unknown> = {},
    ): ChatMessage =>
      Object.freeze({
        id,
        role,
        text,
        ts: 2_000,
        ...extra,
        ...runtimeFields,
      }) as ChatMessage

    const uSent = msg('u-mid', 'user', '排查线上延迟并修复', { status: 'sent', ts: 1_000 })
    const doneThinking = stepMsg(
      'th-mid',
      'thinking',
      '先检查日志',
      { _clientMessageId: 'u-mid', ts: 1_100 },
      { status: 'completed' },
    )
    const doneTool = stepMsg(
      'tl-mid',
      'tool',
      'Bash',
      {
        _clientMessageId: 'u-mid',
        toolName: 'Bash',
        _completed: true,
        completedAt: 1_300,
        ts: 1_200,
      },
      { status: 'completed' },
    )
    const donePlan = stepMsg(
      'pl-mid',
      'plan',
      '执行计划',
      { _clientMessageId: 'u-mid', ts: 1_350 },
      { status: 'completed' },
    )
    const doneDelegate = stepMsg(
      'ag-mid',
      'agent-group',
      '子任务完成',
      { _clientMessageId: 'u-mid', _completed: true, _delegateStatus: 'ok', ts: 1_400 },
      { status: 'completed' },
    )
    const midNarration = msg('a-mid', 'assistant', '工具步骤已跑完，正在汇总结论…', {
      _clientMessageId: 'u-mid',
      ts: 1_450,
    })

    // Disconnect & reopen mid-turn: intermediate steps completed, no final tape/dispatchOutcome/replied marker
    const reopenedMidTurn = Object.freeze([uSent, doneThinking, doneTool, donePlan, doneDelegate])
    const midAgg = buildTurnAggregates(reopenedMidTurn).byRootId.get('u-mid')!
    assert.equal(midAgg.settled, false)
    assert.equal(midAgg.attempts[0]?.settled, false)
    assert.equal(midAgg.attempts[0]?.outcome, 'in_progress')
    assert.equal(midAgg.terminalDecision, undefined)
    assert.equal(midAgg.phase.kind, 'streaming')
    assert.equal(selectCurrentTurnSettled(reopenedMidTurn), false)

    // Adding unsealed mid-turn assistant narration still keeps turn in-flight until authoritative terminal evidence
    const reopenedWithNarration = Object.freeze([...reopenedMidTurn, midNarration])
    const narrAgg = buildTurnAggregates(reopenedWithNarration).byRootId.get('u-mid')!
    assert.equal(narrAgg.settled, false)
    assert.equal(narrAgg.terminalDecision, undefined)
    assert.equal(narrAgg.phase.kind, 'streaming')
    assert.equal(selectCurrentTurnSettled(reopenedWithNarration), false)

    // Headless / autonomous reopened slice with only completed intermediate tool step is also unsettled
    const reopenedAutonomousMid = Object.freeze([
      stepMsg(
        'tl-auto',
        'tool',
        'Bash',
        { _clientMessageId: 'ccb-tn-mid', _completed: true },
        { status: 'completed' },
      ),
    ])
    const autoMidAgg = buildTurnAggregates(reopenedAutonomousMid).byRootId.get('ccb-tn-mid')!
    assert.equal(autoMidAgg.settled, false)
    assert.equal(autoMidAgg.terminalDecision, undefined)
    assert.equal(selectCurrentTurnSettled(reopenedAutonomousMid), false)

    // Authoritative turn completion (_turnTapeComplete or turn-level _dispatchOutcome="completed") settles the turn
    const finalAns = msg('a-final', 'assistant', '根因已定位并修复完成。', {
      _clientMessageId: 'u-mid',
      _turnTapeComplete: true,
      _dispatchOutcome: 'completed',
      usage: { costCredits: '19' },
      ts: 1_800,
    })
    const completedTurn = Object.freeze([...reopenedMidTurn, finalAns])
    const doneAgg = buildTurnAggregates(completedTurn).byRootId.get('u-mid')!
    assert.equal(doneAgg.settled, true)
    assert.equal(doneAgg.terminalDecision?.outcome, 'done')
    assert.equal(doneAgg.phase.kind, 'terminal')
    assert.equal(selectCurrentTurnSettled(completedTurn), true)
  })

  it('WeakMap cache invalidates when a non-tail permission prompt row is resolved in place on the same array reference', () => {
    const userRow = msg('u-perm', 'user', 'deploy it', { status: 'sent', ts: 1_000 })
    const permRow: ChatMessage = {
      id: 'perm-mid',
      role: 'permission',
      text: 'Approve action?',
      ts: 1_100,
      _clientMessageId: 'u-perm',
      _resolved: false,
    }
    const trailingThinking = msg('th-after', 'thinking', 'waiting...', {
      _clientMessageId: 'u-perm',
      ts: 1_200,
    })
    const mutableTimeline: ChatMessage[] = [userRow, permRow, trailingThinking]

    assert.equal(buildTurnAggregates(mutableTimeline).byRootId.get('u-perm')?.blockedOnPrompt, true)

    // Simulate permissionReducer mutating non-tail permRow in place without replacing array or tail row
    permRow._resolved = true
    permRow.status = 'replied'

    assert.equal(
      buildTurnAggregates(mutableTimeline).byRootId.get('u-perm')?.blockedOnPrompt,
      false,
      'in-place resolution of middle permission row must invalidate stale WeakMap entry',
    )
  })
})
