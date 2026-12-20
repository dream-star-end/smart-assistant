import type { ChatMessage, ChatSession, RecoveryStatusState, TurnStatusState } from "./model";
import { isTurnDetached } from "./model";
import { isPlatedAssistantMessage } from "./pure";
import type { ProblemCardReport } from "./reducers/types";
import { activeTurnStatus } from "./retryStatus";

/** Newest body is usually at the tail. Check the owner before inspecting
 * potentially large text or blocks, but allow interleaved and legacy rows. */
export function hasPlatedReply(messages: readonly ChatMessage[], owner?: string): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row && !row.cronPush && (!owner || row._clientMessageId === owner) && isPlatedAssistantMessage(row)) return true;
  }
  return false;
}

export type TurnLifecycleOutcome = "completed" | "error" | "interrupted";

/**
 * 显式回合生命周期判别联合状态机（OCV5-1150）。
 *
 * 唯一权威表达单回合从排队 → 服务端受理 → 流式生成 → 恢复宽限 → 终态收敛的全过程：
 * - `idle`：无活跃或刚结束的回合；
 * - `queued`：已进入本地待发队列（`awaitingAdmission: true` 兼容 `OCV5-1157` 受理 ACK 看门狗阶段）；
 * - `admitted`：服务端已受理（`outbound.ack` / `beginTurn`），尚未收到首帧流式输出；
 * - `streaming`：正在接收流式帧（`lastFrameAt` / `hasPlated` 随帧推进）；
 * - `recovering`：终态错误进入恢复宽限窗（收编 `pendingRecoveryErrors`，持有 `graceDeadlineAt` 与 `candidateError`），
 *   窗内若收到 `recovery_adopted` 或新流式帧立即转回 `admitted`/`streaming`，绝不落双失败卡（OCV5-696/OCV5-688）；
 * - `terminal`：原子终态（`completed` / `error` / `interrupted`），右栏与 `TurnActivity` 据此即刻停表并收敛。
 */
export type TurnLifecyclePhase =
  | { kind: "idle" }
  | { kind: "queued"; clientMessageId: string; enqueuedAt: number; awaitingAdmission?: boolean }
  | { kind: "admitted"; clientMessageId: string; startedAt: number }
  | {
      kind: "streaming";
      clientMessageId: string;
      startedAt: number;
      lastFrameAt: number;
      hasPlated: boolean;
    }
  | {
      kind: "recovering";
      clientMessageId: string;
      startedAt: number;
      graceDeadlineAt: number;
      candidateError?: ProblemCardReport;
    }
  | {
      kind: "terminal";
      clientMessageId: string;
      outcome: TurnLifecycleOutcome;
      settledAt: number;
      error?: ProblemCardReport;
    };

export type TurnLifecycleEvent =
  | { type: "enqueue"; clientMessageId: string; enqueuedAt: number }
  | { type: "await_admission"; clientMessageId: string; enqueuedAt: number }
  | { type: "admit"; clientMessageId: string; startedAt: number }
  | { type: "frame"; clientMessageId: string; now: number; hasPlated?: boolean }
  | {
      type: "defer_recovery";
      clientMessageId: string;
      graceDeadlineAt: number;
      now: number;
      candidateError?: ProblemCardReport;
    }
  | { type: "recovery_adopted"; clientMessageId: string; startedAt: number }
  | {
      type: "recovery_settled_error";
      clientMessageId?: string;
      settledAt: number;
      error?: ProblemCardReport;
    }
  | {
      type: "finish";
      clientMessageId?: string;
      outcome: TurnLifecycleOutcome;
      settledAt: number;
      error?: ProblemCardReport;
    }
  | { type: "reset" };

export const IDLE_TURN_PHASE: TurnLifecyclePhase = Object.freeze({ kind: "idle" });

export function isTurnPhaseActive(phase: TurnLifecyclePhase | undefined): boolean {
  return phase !== undefined && phase.kind !== "idle" && phase.kind !== "terminal";
}

export function isTurnPhaseInFlight(phase: TurnLifecyclePhase | undefined): boolean {
  if (!phase) return false;
  if (phase.kind === "admitted" || phase.kind === "streaming" || phase.kind === "recovering") {
    return true;
  }
  return phase.kind === "queued" && phase.awaitingAdmission === true;
}

export function isTurnPhaseTerminal(phase: TurnLifecyclePhase | undefined): boolean {
  return phase?.kind === "terminal";
}

export function turnPhaseClientMessageId(phase: TurnLifecyclePhase | undefined): string | undefined {
  return phase && phase.kind !== "idle" ? phase.clientMessageId : undefined;
}

function startedAtOf(phase: TurnLifecyclePhase, fallback: number): number {
  switch (phase.kind) {
    case "admitted":
    case "streaming":
    case "recovering":
      return phase.startedAt;
    case "queued":
      return phase.enqueuedAt;
    default:
      return fallback;
  }
}

/**
 * 纯函数状态机转移：保证同一 `clientMessageId` 最多进入一次 `terminal(error)`，
 * 杜绝恢复宽限窗与迟到终帧并发造成的双失败卡或运行态叠显（OCV5-696 / OCV5-688）。
 */
export function transitionTurnPhase(
  current: TurnLifecyclePhase,
  event: TurnLifecycleEvent,
): TurnLifecyclePhase {
  switch (event.type) {
    case "reset":
      return IDLE_TURN_PHASE;

    case "enqueue": {
      if (
        isTurnPhaseInFlight(current) &&
        turnPhaseClientMessageId(current) !== event.clientMessageId
      ) {
        return current;
      }
      return {
        kind: "queued",
        clientMessageId: event.clientMessageId,
        enqueuedAt: event.enqueuedAt,
      };
    }

    case "await_admission": {
      return {
        kind: "queued",
        clientMessageId: event.clientMessageId,
        enqueuedAt: event.enqueuedAt,
        awaitingAdmission: true,
      };
    }

    case "admit": {
      if (current.kind === "streaming" && current.clientMessageId === event.clientMessageId) {
        return current;
      }
      return {
        kind: "admitted",
        clientMessageId: event.clientMessageId,
        startedAt: event.startedAt,
      };
    }

    case "frame": {
      if (
        current.kind === "terminal" &&
        current.clientMessageId === event.clientMessageId
      ) {
        return current;
      }
      const sameTurn = turnPhaseClientMessageId(current) === event.clientMessageId;
      const startedAt = sameTurn ? startedAtOf(current, event.now) : event.now;
      const prevPlated = sameTurn && current.kind === "streaming" ? current.hasPlated : false;
      return {
        kind: "streaming",
        clientMessageId: event.clientMessageId,
        startedAt,
        lastFrameAt: event.now,
        hasPlated: prevPlated || Boolean(event.hasPlated),
      };
    }

    case "defer_recovery": {
      if (
        current.kind === "terminal" &&
        current.clientMessageId === event.clientMessageId
      ) {
        return current;
      }
      const sameTurn = turnPhaseClientMessageId(current) === event.clientMessageId;
      const startedAt = sameTurn ? startedAtOf(current, event.now) : event.now;
      return {
        kind: "recovering",
        clientMessageId: event.clientMessageId,
        startedAt,
        graceDeadlineAt: event.graceDeadlineAt,
        ...(event.candidateError ? { candidateError: event.candidateError } : {}),
      };
    }

    case "recovery_adopted": {
      return {
        kind: "admitted",
        clientMessageId: event.clientMessageId,
        startedAt: event.startedAt,
      };
    }

    case "recovery_settled_error": {
      if (current.kind !== "recovering") {
        if (
          current.kind === "terminal" &&
          (!event.clientMessageId || current.clientMessageId === event.clientMessageId)
        ) {
          return current;
        }
        return current;
      }
      if (event.clientMessageId && current.clientMessageId !== event.clientMessageId) {
        return current;
      }
      const error = event.error ?? current.candidateError;
      return {
        kind: "terminal",
        clientMessageId: current.clientMessageId,
        outcome: "error",
        settledAt: event.settledAt,
        ...(error ? { error } : {}),
      };
    }

    case "finish": {
      const currentCmid = turnPhaseClientMessageId(current);
      const targetCmid = event.clientMessageId ?? currentCmid;
      if (!targetCmid) return IDLE_TURN_PHASE;
      if (current.kind === "terminal" && current.clientMessageId === targetCmid) {
        // 终态幂等：若已落定同回合终态，忽略重复 error 防止双失败卡；
        // 但若后到 authoritative completed 覆盖先前的 interrupted/error，允许收敛为 completed。
        if (event.outcome === "completed" && current.outcome !== "completed") {
          return {
            kind: "terminal",
            clientMessageId: targetCmid,
            outcome: "completed",
            settledAt: event.settledAt,
          };
        }
        return current;
      }
      if (
        event.clientMessageId &&
        currentCmid &&
        currentCmid !== event.clientMessageId &&
        isTurnPhaseInFlight(current)
      ) {
        return current;
      }
      return {
        kind: "terminal",
        clientMessageId: targetCmid,
        outcome: event.outcome,
        settledAt: event.settledAt,
        ...(event.error ? { error: event.error } : {}),
      };
    }
  }
}

/** 从会话对象读取权威 `TurnLifecyclePhase`（兼容未显式写入 `_turnPhase` 的历史/单测构造对象）。 */
export function deriveTurnLifecyclePhase(
  sess: Pick<
    ChatSession,
    | "_turnPhase"
    | "_sendingInFlight"
    | "_activeClientMessageId"
    | "_turnStartedAt"
    | "_lastFrameAt"
    | "_deferredTerminalErrorClientMessageId"
    | "messages"
  >,
): TurnLifecyclePhase {
  if (sess._turnPhase) return sess._turnPhase;
  const cmid = sess._activeClientMessageId ?? sess._deferredTerminalErrorClientMessageId;
  if (sess._deferredTerminalErrorClientMessageId && cmid) {
    const startedAt = typeof sess._turnStartedAt === "number" ? sess._turnStartedAt : Date.now();
    return {
      kind: "recovering",
      clientMessageId: cmid,
      startedAt,
      graceDeadlineAt: startedAt,
    };
  }
  if (sess._sendingInFlight && cmid) {
    const startedAt = typeof sess._turnStartedAt === "number" ? sess._turnStartedAt : Date.now();
    if (typeof sess._lastFrameAt === "number") {
      const hasPlated = hasPlatedReply(sess.messages, cmid);
      return {
        kind: "streaming",
        clientMessageId: cmid,
        startedAt,
        lastFrameAt: sess._lastFrameAt,
        hasPlated,
      };
    }
    return {
      kind: "admitted",
      clientMessageId: cmid,
      startedAt,
    };
  }
  return IDLE_TURN_PHASE;
}

/** 原子推进会话 `_turnPhase`，并保持向后兼容字段 `_sendingInFlight` 与状态机同源收敛。 */
export function syncSessionTurnPhase(
  sess: ChatSession,
  event: TurnLifecycleEvent,
): TurnLifecyclePhase {
  const prev = deriveTurnLifecyclePhase(sess);
  const next = transitionTurnPhase(prev, event);
  sess._turnPhase = next;
  if (event.type !== "enqueue") {
    sess._sendingInFlight = isTurnPhaseInFlight(next);
  }
  return next;
}

/** 判断同一回合是否允许再次落盘终态错误卡（防止 OCV5-696/OCV5-688 双失败卡）。 */
export function canEmitTerminalErrorCard(
  phase: TurnLifecyclePhase | undefined,
  clientMessageId: string | undefined,
): boolean {
  if (!phase || !clientMessageId) return true;
  if (phase.kind === "terminal" && phase.clientMessageId === clientMessageId && phase.outcome === "error") {
    return false;
  }
  return true;
}

export type TurnActivitySnapshot = {
  phase: TurnLifecyclePhase;
  /** 回合是否处于进行中（含排队待发或流式/恢复中）；终态恒为 false。 */
  active: boolean;
  /** 是否处于显式终态；TurnActivity 与 InspectorPanel 据此即刻停表并收敛。 */
  terminal: boolean;
  /** 是否正在运行（供 InspectorPanel 跟随态与状态角标消费）。 */
  running: boolean;
  clientMessageId?: string;
  startedAt: number | null;
  lastFrameAt?: number;
  settledAt?: number;
  statusSince?: number;
  detached: boolean;
  progressHint?: string;
  hasPlated: boolean;
  hasVisibleProcess: boolean;
  turnStatus: TurnStatusState | null;
  recoveryStatus: RecoveryStatusState | null;
  coldStart: boolean;
  settledCredits?: string;
  terminalOutcome?: TurnLifecycleOutcome;
  terminalError?: ProblemCardReport;
};

/**
 * `TurnActivity` 与 `InspectorPanel` 共享的单一权威选择器（OCV5-1150）。
 * 终态（`phase.kind === "terminal"`）到来时立即停止计时并收敛阶段/状态，零 `metaVersion` 滞后。
 */
export function selectTurnActivitySnapshot(
  sess: ChatSession | undefined,
  opts?: {
    messages?: readonly ChatMessage[];
    hasPendingDispatch?: boolean;
  },
): TurnActivitySnapshot {
  if (!sess) {
    return {
      phase: IDLE_TURN_PHASE,
      active: false,
      terminal: false,
      running: false,
      startedAt: null,
      detached: false,
      hasPlated: false,
      hasVisibleProcess: false,
      turnStatus: null,
      recoveryStatus: null,
      coldStart: false,
    };
  }

  const messages = opts?.messages ?? sess.messages;
  const phase = deriveTurnLifecyclePhase(sess);
  const terminal = phase.kind === "terminal";
  const inFlight = !terminal && (isTurnPhaseInFlight(phase) || Boolean(sess._sendingInFlight));
  const hasPendingDispatch = Boolean(opts?.hasPendingDispatch);
  const active = !terminal && (inFlight || hasPendingDispatch || phase.kind === "queued");
  const running = !terminal && (inFlight || Boolean(sess._stopSettlement));
  const activeClientId = sess._activeClientMessageId ?? turnPhaseClientMessageId(phase);

  const hasPlated =
    (phase.kind === "streaming" && phase.hasPlated) || hasPlatedReply(messages, activeClientId);

  const hasVisibleProcess =
    sess._liveUnitsPackApplied === true ||
    messages.some(
      (m) =>
        m._liveUnit === true ||
        m.role === "thinking" ||
        m.role === "tool" ||
        m.role === "agent-group" ||
        m.role === "plan",
    );

  const startedAt =
    typeof sess._turnStartedAt === "number"
      ? sess._turnStartedAt
      : phase.kind === "admitted" || phase.kind === "streaming" || phase.kind === "recovering"
        ? phase.startedAt
        : null;

  const lastFrameAt =
    typeof sess._lastFrameAt === "number"
      ? sess._lastFrameAt
      : phase.kind === "streaming"
        ? phase.lastFrameAt
        : undefined;

  return {
    phase,
    active,
    terminal,
    running,
    clientMessageId: activeClientId,
    startedAt,
    lastFrameAt,
    settledAt: phase.kind === "terminal" ? phase.settledAt : undefined,
    statusSince: terminal ? undefined : sess._turnStatusSince,
    detached: !terminal && isTurnDetached(sess),
    progressHint: terminal ? undefined : sess._turnProgressHint,
    hasPlated,
    hasVisibleProcess,
    turnStatus: terminal ? null : activeTurnStatus(sess),
    recoveryStatus: terminal ? null : (sess._recoveryStatus ?? null),
    coldStart: !terminal && Boolean(sess._isFirstTurnAfterReady),
    settledCredits:
      inFlight && sess._turnCredits?.clientMessageId === activeClientId
        ? sess._turnCredits?.settled
        : undefined,
    terminalOutcome: phase.kind === "terminal" ? phase.outcome : undefined,
    terminalError: phase.kind === "terminal" ? phase.error : undefined,
  };
}
