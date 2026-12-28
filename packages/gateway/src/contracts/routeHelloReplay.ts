/** Reconnect projections and predicates. Callers own the ring, session and per-socket state. */
import { createLimitRegistry } from '@openclaude/kernel'
import { isClientMessageId } from '@openclaude/protocol/frames'
import type { GatewayTurnPhase, TurnRetryMeta } from '../ccbMessageParser.js'

// ── active-turn cold replay candidate matching ──

const limits = createLimitRegistry()
limits.registerMany([
  {
    id: 'gateway.reconnect.active_turn_replay_candidate_max', value: 32,
    domain: 'gateway.reconnect', tier: 'L1_protocol', owner: 'gateway',
    unit: 'candidates', onHit: 'paginate',
    rationale: 'Bound reconnect history hints; oversized lists fall back to ordinary cursor replay',
  },
])

export const ACTIVE_TURN_REPLAY_CANDIDATE_MAX = limits.resolve('gateway.reconnect.active_turn_replay_candidate_max')

/** Match a bounded client history hint against the server-owned lock owner.
 * The browser may name candidates, but only the exact runtime marker can
 * authorize a cold replay. Malformed/oversized lists degrade to ordinary
 * cursor replay. */
export function _matchActiveTurnReplayCandidate(
  runningClientMessageId: string | undefined,
  rawCandidates: unknown,
): string | undefined {
  if (!isClientMessageId(runningClientMessageId)) return undefined
  if (
    !Array.isArray(rawCandidates) ||
    rawCandidates.length === 0 ||
    rawCandidates.length > ACTIVE_TURN_REPLAY_CANDIDATE_MAX
  ) {
    return undefined
  }
  return rawCandidates.some(
    (candidate) => isClientMessageId(candidate) && candidate === runningClientMessageId,
  )
    ? runningClientMessageId
    : undefined
}

/** OCV5-427: the exact-turn replay a hello may still get on this socket.
 * One per socket and turn; a repeat ask returns undefined so the caller
 * falls back to the cursor replay instead of resending the whole turn. */
export function _unservedActiveTurnReplay(
  served: WeakMap<object, Set<string>>,
  socket: object,
  sessionKey: string,
  matchedClientMessageId: string | undefined,
): string | undefined {
  if (!matchedClientMessageId) return undefined
  return served.get(socket)?.has(`${sessionKey}\u0000${matchedClientMessageId}`)
    ? undefined
    : matchedClientMessageId
}

/** OCV5-427: record an exact-turn replay that was actually sent on `socket`. */
export function _noteActiveTurnReplayServed(
  served: WeakMap<object, Set<string>>,
  socket: object,
  sessionKey: string,
  clientMessageId: string,
): void {
  let keys = served.get(socket)
  if (!keys) {
    keys = new Set()
    served.set(socket, keys)
  }
  keys.add(`${sessionKey}\u0000${clientMessageId}`)
}

/**
 * Identity-bound hello path: ring miss (or V5 master-authoritative lookup which
 * always returns unknown) while this cmid is not `_runningClientMessageId`.
 *
 * Keep `turn_state_unknown` only for the dispatchInbound-before-submit window
 * (counters > 0 but running id not bound yet). Otherwise the producer is gone
 * from this process and leaving unknown keeps the client on 「思考中」 forever.
 */
export function _shouldInterruptUnknownInFlight(input: {
  runningClientMessageId?: string | null
  admittingClientMessageId?: string | null
  inFlightClientMessageId: string
  engineTurnCount?: number
  clientTurnCount?: number
}): boolean {
  if (!input.inFlightClientMessageId) return false
  if (input.runningClientMessageId === input.inFlightClientMessageId) return false
  if (input.admittingClientMessageId === input.inFlightClientMessageId) return false
  if (
    !input.runningClientMessageId &&
    !input.admittingClientMessageId &&
    ((input.engineTurnCount ?? 0) > 0 || (input.clientTurnCount ?? 0) > 0)
  ) {
    return false
  }
  return true
}

// ── turn-alive-heartbeat (Plan 1) — autoResumeFromHello judgment helper ──

/**
 * Decide whether `autoResumeFromHello` should push a synthetic
 * turn-interrupted `isFinal` to the resuming peer.
 *
 * Background — why this is its own helper(not inlined at the call site):
 *
 * The old judgment was `peerInFlight && !runner.isRunning`. That treats
 * `runner.isRunning` as "turn ended" authority, but `runner.isRunning` is
 * **process-level** truth(`subprocessRunner.ts`: `proc !== null && !closed
 * || starting`). The CCB subprocess can legitimately be in `isRunning=false`
 * mid-turn during these windows:
 *
 *   1. phantom-turn retry — `sessionManager.ts` ~L1386-1424:
 *      `runner.shutdown()` is called and a fresh runner spawned, all inside
 *      the same `submit()` call's try-block.
 *   2. auth-refresh restart — `sessionManager.ts` ~L1445: token refresh
 *      forces a runner restart, also inside the same `submit()`.
 *   3. effort / model swap shutdown — `sessionManager.ts` ~L1196:
 *      `runner.shutdown()` to flip CLI flags, then respawn.
 *
 * If a WS hello arrives in any of these ms-wide windows with `peer.inFlight
 * = true`, the old code pushed a synthetic `isFinal` and the client cleared
 * its sending state — but the CCB respawn then continued the same turn,
 * stranding the user with a "turn is over" UI while gateway was still
 * working. That is the bug Plan 1 fixes.
 *
 * The correct authority is **turn-level**, not process-level:
 * `AgentSession._activeTurnCount` counts in-flight `submit()` promises and
 * stays > 0 across all the windows above(they're inside `submit()`'s
 * try / finally). See `AgentSession._activeTurnCount` jsdoc for the
 * counter's full contract.
 *
 * ── team-durability(2026-07-07)改判据 ──
 *
 * 旧判据还看 `runner.isRunning`(peerInFlight && isRunning → 不推)。这在 warm
 * runner 架构下是死条件:codex app-server 与 warm CCB runner 在 turn **之间**
 * 常驻(isRunning 恒 true),导致"turn 已在服务端正常结束、客户端错过终态帧还
 * 挂着发送态"的会话永远等不到对账 —— 2026-07-07 团队模式事故里客户端重连 6 次
 * 都没被救回,spinner 无限计数。turn 是否在飞的真值源是两个 turn 级计数,进程级
 * isRunning 不再参与判定:turn 活着 ⇒ 必有 submit 在飞 ⇒ engine counter > 0;
 * 团队模式 review 编排窗口(engine turn 已结束、编排未收尾)⇒ client counter > 0。
 * 旧判据护住的三个 respawn 窗口(phantom-turn / auth-refresh / effort swap)全在
 * submit try/finally 内,engine counter 覆盖,语义无回退。
 *
 * Decision table:
 *
 * | peerInFlight | engineTurnCount | clientTurnCount | result |
 * |--------------|-----------------|-----------------|--------|
 * | false        | *               | *               | false (nothing stuck to clear) |
 * | true         | > 0             | *               | false (engine turn in flight) |
 * | true         | *               | > 0             | false (turn 编排在飞,含 review pass) |
 * | true         | 0/undefined     | 0/undefined     | **true** (turn 已终结,客户端悬空) |
 *
 * counters are `undefined` for historical session objects / test fakes —
 * treat as 0(`?? 0`).
 *
 * Exported as `_`-prefixed test seam — single-call-site internal helper,
 * underscore signals "do not import from outside gateway". Pure function,
 * no side effects, no logging — caller owns observability.
 */
export function _shouldPushTurnInterruptedFinal(
  peerInFlight: boolean | undefined,
  engineTurnCount: number | undefined,
  clientTurnCount: number | undefined,
): boolean {
  if (!peerInFlight) return false
  if ((engineTurnCount ?? 0) > 0) return false
  if ((clientTurnCount ?? 0) > 0) return false
  return true
}

/**
 * Phase to re-send on a reconnect hello, or undefined when nothing should be
 * sent (runner idle: the ring / synthetic isFinal own the terminal state).
 * A running turn always gets its authoritative phase, including null: the
 * startup phase's clear frame may have been emitted while no browser was
 * attached, and without this the tab keeps showing 「正在启动引擎」 until the
 * next content frame (INC-20261028-STALE-ENGINE-STARTING).
 */
export function _helloTurnStatusResendPhase(
  runnerIsRunning: boolean,
  currentTurnStatus: GatewayTurnPhase | undefined,
): GatewayTurnPhase | undefined {
  if (!runnerIsRunning) return undefined
  return currentTurnStatus ?? null
}

/** Flatten the phase into the status/retry/detail fields of a hello replay. */
export function _turnStatusWireFields(
  phase: GatewayTurnPhase,
):
  | { status: 'compacting' | 'waiting_for_user' | 'engine_starting' | 'engine_resuming' | null }
  | { status: 'retrying'; retry: TurnRetryMeta }
  | { status: 'working'; detail?: string } {
  if (phase && typeof phase === 'object') {
    if (phase.status === 'working') {
      return phase.detail ? { status: 'working', detail: phase.detail } : { status: 'working' }
    }
    return { status: 'retrying', retry: phase.retry }
  }
  return { status: phase }
}

/** Matches the client's 16-minute prepare wait with margin. */
const MODEL_SWITCH_FAILURE_REPLAY_MS = 30 * 60_000

/** Replay a prepared native model-switch onto a reconnecting socket.
 *  Ring `peekReplay(fromSeq=0)` is intentionally no_buffer to avoid
 *  duplicate assistant deltas; this control frame is idempotent by requestId. */
export function preparedModelSwitchCatchupFrame(
  session: {
    sessionKey: string
    _modelSwitchTransition?: {
      id: string
      sourceModel: string
      targetModel: string
      state: 'preparing' | 'prepared' | 'consuming'
      expiresAt?: number
    }
    _modelSwitchFailure?: {
      id: string
      sourceModel: string
      targetModel: string
      errorCode: string
      message: string
      at: number
    }
  },
  now = Date.now(),
): Record<string, unknown> | null {
  const transition = session._modelSwitchTransition
  const failure = session._modelSwitchFailure
  if (!transition && failure && now - failure.at < MODEL_SWITCH_FAILURE_REPLAY_MS) {
    // The client matches by requestId, so replaying a failure it already
    // received (or never asked about) is a no-op.
    return {
      type: 'outbound.model_switch.prepared',
      requestId: failure.id,
      sessionKey: session.sessionKey,
      sourceModel: failure.sourceModel,
      targetModel: failure.targetModel,
      status: 'failed',
      errorCode: failure.errorCode,
      message: failure.message,
      ts: now,
    }
  }
  if (!transition || transition.state !== 'prepared') return null
  if (typeof transition.expiresAt === 'number' && now >= transition.expiresAt) return null
  return {
    type: 'outbound.model_switch.prepared',
    requestId: transition.id,
    sessionKey: session.sessionKey,
    sourceModel: transition.sourceModel,
    targetModel: transition.targetModel,
    status: 'completed',
    ts: now,
  }
}

export interface PendingPermissionCatchupEntry {
  sessionKey: string
  peerKey: string
  toolName: string
  input: Record<string, unknown>
  toolUseId?: string
  clientMessageId?: string
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  expiresAt: number
  detachedAskUser?: boolean
}

/**
 * INC-20260903-PENDING-PERMISSION-LOST — hello-time catch-up for prompts that
 * are still waiting for the user. `_sendStampedSessionFrame` only reaches
 * sockets registered at emit time; a browser that (re)attaches during the
 * bridge reconnect window never sees the request, while the engine sits in
 * waitingForUserInput with the watchdog legitimately suppressed. The pending
 * map is the gateway's authority for "still answerable", so replay it to the
 * newly registered socket. Frames are deliberately unstamped (no frameSeq):
 * the reducer dedupes permission prompts by requestId and a fresh ring seq
 * would collide with the client cursor.
 */
export function _pendingPermissionCatchupFrames(
  pending: ReadonlyMap<string, PendingPermissionCatchupEntry>,
  sessionKey: string,
  peerKey: string,
  nowMs: number = Date.now(),
): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = []
  for (const [requestId, entry] of pending) {
    if (entry.sessionKey !== sessionKey || entry.peerKey !== peerKey) continue
    if (!(typeof entry.expiresAt === 'number' && entry.expiresAt > nowMs)) continue
    frames.push({
      type: 'outbound.permission_request',
      sessionKey,
      channel: entry.channel,
      peer: entry.peer,
      requestId,
      toolName: entry.toolName,
      ...(entry.toolUseId ? { toolUseId: entry.toolUseId } : {}),
      ...(entry.clientMessageId ? { clientMessageId: entry.clientMessageId } : {}),
      inputPreview: JSON.stringify(entry.input).slice(0, 400),
      inputJson: entry.input,
      expiresAt: entry.expiresAt,
      ...(entry.detachedAskUser ? { detachedAskUser: true } : {}),
      ts: nowMs,
    })
  }
  return frames
}
