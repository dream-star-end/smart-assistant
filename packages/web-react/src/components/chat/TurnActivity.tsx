/**
 * 「本轮活动指示」—— 取代裸三个点（TypingDots），把模型慢时的**阶段反馈**显性化。
 *
 * 动机（用户报障①）：模型慢时前台只有三个跳动的点、没有任何阶段信息，用户无从判断是
 * 卡死还是仍在思考。lib/chat/pure.ts 早已备好一整套阶段文案（computeTypingLabel：思考中 /
 * 正在生成内容 / 深度思考中 / 处理时间较长仍在思考 / 正在整理对话），却是全仓零消费的
 * 死代码。本组件激活它：自带 1s tick，读会话级 turn 计时（_turnStartedAt / _lastFrameAt /
 * _turnStatus）算出经过秒数与静默时长，渲染对应阶段文案 + 圆点。
 *
 * 两个渲染点复用同一组件（MessageList 末尾的独立指示 + AssistantCard 流式空正文分支），
 * 语义一致、不再各写一份三个点。
 */
import { userFacingError } from "../../lib/userErrorView";
import { useEffect, useRef, useState } from "react";
import type { TodoItem } from "./PinnedTaskTracker";
import {
  isRetryingTurnStatus,
  type RecoveryStatusState,
  type TurnStatusState,
} from "../../lib/chat/model";
import type { TurnLifecyclePhase } from "../../lib/chat/turnLifecycle";
import { type ChatStatusClass, computeTypingLabel, MODEL_THINKING_WORKING_DETAIL } from "../../lib/chat/pure";
import type { DispatchStatus } from "../../lib/chat/socket";
import { cn } from "../../lib/utils";
import { ProcessShellSolarIcon } from "./ProcessShellSolarIcon";

/**
 * 喂给 TurnActivity 的会话级快照（由 App 从当前活跃会话 + 当前 agent 派生）。刻意是「值快照」
 * 而非直接传 ChatSession：组件只读这几个字段，且 startedAt/turnStatus 相对稳定、秒数靠内部
 * tick 推进，无需把整个会话对象拖进渲染依赖。
 */
export type TurnActivityInfo = {
  /** Only the personal desk's own active turn. Never infer this from a display name. */
  personalAssistant?: boolean;
  /** OCV5-428: the turn is not admitted by the server yet (ChatSocket.getDispatchStatus). */
  dispatch?: DispatchStatus | null;
  /** 本轮开始时刻（_turnStartedAt）。null 时退化为无秒数的「思考中」。 */
  startedAt: number | null;
  /** OCV5-704: start of the current compacting phase (_turnStatusSince). */
  statusSince?: number;
  /** 最近一帧到达时刻（_lastFrameAt），用于静默时长升级文案。 */
  lastFrameAt?: number;
  /** Chat transport state (chat.status.cls); "connected" when absent. */
  transport?: ChatStatusClass;
  /** Hello snapshot marked this turn detached and no newer frame has arrived. */
  detached?: boolean;
  /** Cursor keepalive working-detail；展示前会收成中文动作标签，卡住时由 silenceMs 盖过。 */
  progressHint?: string;
  /** This turn already has plated assistant text. Footer must not say 「思考中」. */
  hasPlated?: boolean;
  /** turn 非流式阶段态(判别联合,单一权威 model.ts TurnStatusState):
   *  'compacting' → 「正在整理对话」;{kind:'retrying'} → 「正在自动重试…」,有服务端进度时
   *  「正在自动重试（n/N）」(见 retryStatus.activeTurnStatus)。 */
  turnStatus?: TurnStatusState | null;
  /** Browser/service recovery stays in this existing activity row instead of
   * creating a second card or action surface above the composer. */
  recoveryStatus?: RecoveryStatusState | null;
  /** Units first pack already painted; retrying/waiting-service must not keep
   * the "正在恢复实时内容…" copy. */
  hasVisibleProcess?: boolean;
  /** 容器冷启（sys.cold_start）：typing 文案追加「容器首次加载中」后缀。 */
  coldStart?: boolean;
  /** 显示用 agent 名（如「主助手」「编程助手」）。 */
  agentName: string;
  /** 团队模式：队长当前正在执行的 plan step 文本（非团队模式恒 null，由 App 门控）。 */
  leaderStep?: string | null;
  /** 显式回合状态机阶段（OCV5-1150）：进入 `terminal` 时立即停表收敛。 */
  phase?: TurnLifecyclePhase;
  /** 终态收敛时刻（phase.kind === "terminal"）。 */
  settledAt?: number;
  /** 进行中这一轮已结算的实扣合计，字符串积分。缺省或 0 不显示。 */
  settledCredits?: string;
};

/**
 * OCV5-428: activity text before the server admitted the turn. Never 「思考中」:
 * the message may still be in the local queue while the service (re)starts.
 */
export function dispatchActivityLabel(dispatch: DispatchStatus): { text: string; cls: string } {
  const count = `${dispatch.queued} 条待发送`;
  if (dispatch.phase === "connecting") {
    return {
      text: dispatch.serviceStarting
        ? `服务启动中，就绪后自动发送 · ${count}`
        : `正在连接服务… · ${count}`,
      cls: "connecting",
    };
  }
  if (dispatch.phase === "paused") return { text: count, cls: "queued" };
  return {
    text: dispatch.queued > 1 ? `正在发送… · ${count}` : "正在发送…",
    cls: "sending",
  };
}

/**
 * 从任务列表（HUD 同源，PinnedTaskTracker.extractLatestTodos 的产物）推导「当前正在执行的
 * 一步」：优先 in_progress（取 activeForm 进行时文案），否则第一条未完成（即将执行）。
 * 纯函数、无 React，供 App 门控（仅团队模式）与单测复用；**不改 PinnedTaskTracker**。
 */
export function deriveActivePlanStep(todos: TodoItem[]): string | null {
  if (!todos || todos.length === 0) return null;
  const active = todos.find((t) => t.status === "in_progress");
  if (active) return (active.activeForm || active.content || "").trim() || null;
  const next = todos.find((t) => t.status !== "completed");
  return next ? (next.content || "").trim() || null : null;
}

/** 复用叠光运行标志，与后续「处理中」过程条零跳变衔接。 */
function ActivityGlyph({ waiting }: { waiting: boolean }) {
  if (waiting) {
    return (
      <span className="oc-activity-ring" aria-hidden="true" data-testid="activity-ring" data-state="waiting">
        <span className="oc-activity-ring-waiting" />
      </span>
    );
  }
  return (
    <span className="oc-activity-ring" aria-hidden="true" data-testid="activity-ring" data-state="running">
      <ProcessShellSolarIcon name="running" size={16} />
    </span>
  );
}

/** 极简行内自动重试图标：与 ActivityGlyph 同 20×20 占位，状态切换零高度/水平跳变。 */
function RetryActivityGlyph({ scheduled }: { scheduled: boolean }) {
  return (
    <span
      className="oc-activity-ring text-muted"
      aria-hidden="true"
      data-testid="activity-ring"
      data-state={scheduled ? "retry-scheduled" : "retrying"}
    >
      <svg
        width={15}
        height={15}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn(
          "shrink-0",
          scheduled ? "oc-retry-glyph-wait" : "oc-retry-glyph-spin",
        )}
      >
        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
        <path d="M21 3v5.5h-5.5" />
      </svg>
    </span>
  );
}

export type RetryActivityDisplayParts = {
  /** 主阶段文案（默认「正在自动重试」/「等待自动重试」）。 */
  primary: string;
  /** 服务端真实进度（仅当 attempt 与 maxAttempts 均合法时提供，绝不回落兼容常量 max）。 */
  progress: { attempt: number; maxAttempts: number } | null;
  /** 服务端仅给了 attempt 未给 maxAttempts 时的兜底计数文案（如「第 2 次」）。 */
  attemptLabel: string | null;
  /** 是否处于退避等待态（scheduled）。 */
  scheduled: boolean;
};

const STANDARD_RETRY_MESSAGE_RE =
  /^(?:正在等待自动重试|等待自动重试|正在自动重试)(?:（[^）]*）)?(?:，请稍候)?[。…\s]*$/;

/**
 * 将自动重试状态格式化为极简行内态展示分段（W3 说实话原则：只认服务端 `retryStatus` 真实进度，
 * 绝不把旧兼容字段 `_turnStatus.max = 10` 当作上限展示）。
 */
export function formatRetryActivityDisplay(
  turnStatus: Pick<Extract<TurnStatusState, { kind: "retrying" }>, "retryStatus">,
): RetryActivityDisplayParts {
  const status = turnStatus.retryStatus;
  if (!status || (status.state !== "scheduled" && status.state !== "running")) {
    return {
      primary: "正在自动重试",
      progress: null,
      attemptLabel: null,
      scheduled: false,
    };
  }
  const scheduled = status.state === "scheduled";
  const hasAttempt =
    typeof status.attempt === "number" && Number.isSafeInteger(status.attempt) && status.attempt >= 0;
  const hasMax =
    typeof status.maxAttempts === "number" &&
    Number.isSafeInteger(status.maxAttempts) &&
    status.maxAttempts > 0 &&
    (!hasAttempt || status.attempt! <= status.maxAttempts);
  const progress = hasAttempt && hasMax ? { attempt: status.attempt!, maxAttempts: status.maxAttempts! } : null;
  const attemptLabel = hasAttempt && !hasMax ? `第 ${status.attempt} 次` : null;

  const rawMessage = userFacingError(status.message, "");
  const isStandard = !rawMessage || STANDARD_RETRY_MESSAGE_RE.test(rawMessage);
  const primary = isStandard
    ? scheduled
      ? "等待自动重试"
      : "正在自动重试"
    : rawMessage.replace(/[。…\s]+$/, "") || (scheduled ? "等待自动重试" : "正在自动重试");

  return { primary, progress, attemptLabel, scheduled };
}

export function TurnActivity({ info }: { info: TurnActivityInfo }) {
  const isTerminal = info.phase?.kind === "terminal";
  // 自带 1s tick 推进秒数/静默时长；终态（phase.kind === "terminal"）立即停表，零滞后。
  const [now, setNow] = useState(() => info.settledAt ?? Date.now());
  useEffect(() => {
    if (isTerminal) {
      if (typeof info.settledAt === "number") setNow(info.settledAt);
      return;
    }
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isTerminal, info.settledAt]);

  const effectiveNow = isTerminal ? (info.settledAt ?? info.lastFrameAt ?? now) : now;
  const started = info.startedAt ?? info.lastFrameAt ?? effectiveNow;
  const secs = Math.max(0, Math.round((effectiveNow - started) / 1000));
  const silenceMs = info.lastFrameAt ? Math.max(0, effectiveNow - info.lastFrameAt) : 0;
  const kitchenTurnRef = useRef<number | null>(null);
  const kitchenStickyRef = useRef("");
  if (kitchenTurnRef.current !== info.startedAt) {
    kitchenTurnRef.current = info.startedAt;
    kitchenStickyRef.current = "";
  }
  // 「深度思考中」是阶段态不是厨房动作:不进 sticky,思考结束后不得回落成「执行操作」。
  if (info.progressHint && info.progressHint !== MODEL_THINKING_WORKING_DETAIL) {
    kitchenStickyRef.current = info.progressHint;
  }

  // 自动重试软提示优先级最高。所有底座/跨 turn 恢复只呈现这一行，不再各自
  // 插 assistant notice、synthetic user bubble 或倒计时变体。
  const retry = isRetryingTurnStatus(info.turnStatus) ? info.turnStatus : null;
  const recoveryKind = info.recoveryStatus?.kind;

  // OCV5-523: all automatic recovery shares this one place, without warning colour or heavy blue
  // notice box. Styled as the same inline row as 「思考中」 so transitions have zero height jump.
  // W3: 说实话 —— 服务端给了真实进度才渲染进度微点与 `n/N`，绝不捏造兼容常量 max。
  if (retry && recoveryKind !== "stopping") {
    const retryDisplay = formatRetryActivityDisplay(retry);
    const retryStarted = info.statusSince ?? info.startedAt ?? info.lastFrameAt ?? null;
    const retrySecs =
      typeof retryStarted === "number" ? Math.max(0, Math.round((effectiveNow - retryStarted) / 1000)) : 0;
    const deadline = retry.retryStatus?.retryAt;
    const remaining = retryDisplay.scheduled && deadline ? Math.ceil((deadline - effectiveNow) / 1000) : 0;
    const retryElapsed = remaining > 0 ? `${remaining} 秒后重试` : retrySecs >= 1 ? `${retrySecs}s` : null;
    const dotCount =
      retryDisplay.progress && retryDisplay.progress.maxAttempts <= 5 ? retryDisplay.progress.maxAttempts : 0;

    return (
      <div
        className="retrying flex items-center gap-2 py-1.5 text-body text-muted"
        aria-label="生成中"
        aria-live="polite"
        data-testid="automatic-retry-status"
        data-retry-display="inline"
        data-retry-state={retryDisplay.scheduled ? "scheduled" : "running"}
      >
        <RetryActivityGlyph scheduled={retryDisplay.scheduled} />
        <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 break-words">
          <span
            data-activity-phase
            className="font-medium tracking-[-0.005em] oc-live-status-shine"
          >
            {retryDisplay.primary}
          </span>
          {retryDisplay.progress ? (
            <span className="inline-flex items-center gap-1.5 font-mono text-caption tabular-nums text-faint">
              <span aria-hidden="true" className="select-none text-fg/25">·</span>
              {dotCount > 0 ? (
                <span className="oc-retry-dots" aria-hidden="true" data-retry-dots>
                  {Array.from({ length: dotCount }, (_, i) => (
                    <span
                      key={i}
                      className={cn(
                        "oc-retry-dot",
                        i < retryDisplay.progress!.attempt && "oc-retry-dot-active",
                      )}
                    />
                  ))}
                </span>
              ) : null}
              <span data-retry-count>
                {retryDisplay.progress.attempt}/{retryDisplay.progress.maxAttempts}
              </span>
            </span>
          ) : retryDisplay.attemptLabel ? (
            <span className="inline-flex items-baseline gap-1.5 font-mono text-caption tabular-nums text-faint">
              <span aria-hidden="true" className="select-none text-fg/25">·</span>
              <span data-retry-count>{retryDisplay.attemptLabel}</span>
            </span>
          ) : null}
          {retryElapsed ? (
            <span
              aria-hidden="true"
              data-elapsed
              className="inline-flex items-baseline gap-1.5 font-mono text-caption tabular-nums text-faint"
            >
              <span className="select-none text-fg/25">·</span>
              <span>{retryElapsed}</span>
            </span>
          ) : null}
        </span>
      </div>
    );
  }

  let text: string;
  let cls = "";
  if (recoveryKind === "stopping") {
    text = "正在停止…";
    cls = "stopping";
  } else if (info.dispatch) {
    ({ text, cls } = dispatchActivityLabel(info.dispatch));
  } else if (
    (recoveryKind === "waiting-service" || recoveryKind === "retrying") &&
    !info.hasVisibleProcess
  ) {
    text = "正在同步进展…";
    cls = "recovering";
  } else if (info.turnStatus === "engine_starting" || info.turnStatus === "engine_resuming") {
    // 引擎冷启动可见化:进程 spawn / 会话恢复期间不再显示误导性的「思考中」。
    ({ text, cls } = computeTypingLabel({
      name: info.agentName,
      secs,
      silenceMs,
      turnStatus: info.turnStatus,
      transport: info.transport,
      detached: info.detached,
    }));
  } else if (info.turnStatus === "compacting") {
    // 压缩上下文（即便团队模式）：computeTypingLabel 产出「正在整理对话 (Xs)」。
    // OCV5-704: seconds of this compaction, not of the whole turn.
    const compactSecs =
      typeof info.statusSince === "number" ? Math.max(0, Math.round((now - info.statusSince) / 1000)) : secs;
    ({ text, cls } = computeTypingLabel({ name: info.agentName, secs: compactSecs, silenceMs, turnStatus: "compacting" }));
  } else if (info.turnStatus === "waiting_for_user") {
    text = "等待你确认后继续";
    cls = "waiting-for-user";
  } else if (info.leaderStep) {
    // 团队模式：消息区常长时间纯空白（队长在委派/编排），用队长当前 step 填充等待文案。
    text = `队长正在执行:${info.leaderStep}${secs >= 5 ? ` (${secs}s)` : ""}`;
  } else {
    const hint = info.coldStart ? "（容器首次加载中）" : "";
    ({ text, cls } = computeTypingLabel({
      name: info.agentName,
      secs,
      silenceMs,
      hint,
      progressHint: info.progressHint,
      kitchenStickyHint: kitchenStickyRef.current,
      hasPlated: info.hasPlated === true,
      transport: info.transport,
      detached: info.detached,
    }));
  }

  // 读屏播报只跟**阶段文案**走:每秒变化的计时段单独包进 aria-hidden 的 span —— 它不在
  // 无障碍树里,秒数跳动不产生 live region 变更;阶段文案(正在准备 → 思考中 → 深度思考中…)
  // 的文本节点只在阶段真的切换时才变,读屏此时才播报一次。
  const display = formatActivityDisplay(text, info.agentName, cls);
  // Use the existing live region. No synthetic answer, timer-based progress or
  // claim that a worker has accepted the request. A real phase always wins.
  if (
    info.personalAssistant && !isTerminal && !info.hasPlated && !info.hasVisibleProcess &&
    !info.dispatch && !info.detached && !info.coldStart && !info.turnStatus &&
    !info.progressHint && !kitchenStickyRef.current && !info.leaderStep &&
    !recoveryKind && (!info.transport || info.transport === "connected") &&
    (cls === "" || cls === "generating" || cls === "long-thinking")
  ) {
    display.primary = "等待助理回复";
    display.tail = secs >= 5 ? "可随时停止" : null;
  }
  const waiting = info.turnStatus === "waiting_for_user";

  return (
    <div
      className={cn("flex items-center gap-2 py-1.5 text-body text-muted", cls)}
      aria-label="生成中"
      aria-live="polite"
    >
      <ActivityGlyph waiting={waiting} />
      <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5 break-words">
        <span
          data-activity-phase
          className={cn(
            "font-medium tracking-[-0.005em]",
            !waiting && "oc-live-status-shine",
          )}
        >
          {display.primary}
        </span>
        {display.elapsed ? (
          <span
            aria-hidden="true"
            data-elapsed
            className="inline-flex items-baseline gap-1.5 font-mono text-caption tabular-nums text-faint"
          >
            <span className="select-none text-fg/25">·</span>
            <span>{display.elapsed}</span>
          </span>
        ) : null}
        {display.tail ? (
          <span data-activity-tail className="text-meta text-faint">
            {display.tail}
          </span>
        ) : null}
      </span>
    </div>
  );
}

export type ActivityDisplayParts = {
  primary: string;
  elapsed: string | null;
  tail: string | null;
};

/**
 * 将底层状态文案格式化为展示分层：
 * - 剥离单助手场景冗余的 `${agentName} ` 前缀（保留团队模式「队长正在执行:」等）；
 * - 剥离括号计时 `(6s)` 外壳为洁净等宽计时字符串 `6s`；
 * - 将冷启态「正在准备中…」精简为干净的「正在准备」（动效已由光环与流光表达，不再缀多余省略号）。
 */
export function formatActivityDisplay(
  text: string,
  agentName?: string,
  cls?: string,
): ActivityDisplayParts {
  const segments = splitElapsedSeconds(text);
  const elapsedIdx = segments.findIndex((s) => s.elapsed);
  let before = (elapsedIdx >= 0 ? segments.slice(0, elapsedIdx) : segments)
    .map((s) => s.text)
    .join("");
  const elapsedRaw = elapsedIdx >= 0 ? segments[elapsedIdx].text : "";
  let after = (elapsedIdx >= 0 ? segments.slice(elapsedIdx + 1) : [])
    .map((s) => s.text)
    .join("");

  const trimmedAgent = agentName?.trim();
  if (trimmedAgent && before.startsWith(`${trimmedAgent} `)) {
    before = before.slice(trimmedAgent.length + 1);
  }

  // 冷启态原串形如 `正在准备中 (6s)…` 或 `正在准备中…`：切出 `(6s)` 后 after 仅剩孤立省略号。
  if (cls === "engine-starting") {
    before = before.replace(/…+$/, "").replace(/^正在准备中$/, "正在准备");
    after = after.replace(/^\s*…+\s*/, "");
  }

  const primary = before.trim();
  const elapsed = elapsedRaw ? elapsedRaw.trim().replace(/^\(/, "").replace(/\)$/, "").trim() : null;
  const tail = after.trim() || null;

  return { primary, elapsed: elapsed || null, tail };
}

/** 文案里每秒变化的经过秒数段,形如 ` (12s)` / ` (40s · 35s 无新数据)`(computeTypingLabel 产出)。 */
const ELAPSED_RE = /\s*\((?:已发送 )?\d+(?:s| 分钟)(?:\s*·\s*\d+s 无新数据)?\)/g;

export type ActivityTextSegment = { text: string; elapsed: boolean };

/** 把活动文案切成「阶段文案」与「经过秒数」两类片段;拼回去逐字等于原文。 */
export function splitElapsedSeconds(text: string): ActivityTextSegment[] {
  const out: ActivityTextSegment[] = [];
  let last = 0;
  ELAPSED_RE.lastIndex = 0;
  for (let m = ELAPSED_RE.exec(text); m !== null; m = ELAPSED_RE.exec(text)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), elapsed: false });
    out.push({ text: m[0], elapsed: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), elapsed: false });
  return out;
}

/** 剥掉文案里的经过秒数,得到读屏实际播报的稳定阶段文案(供单测 / 调用方对照)。 */
export function stripElapsedSeconds(text: string): string {
  return splitElapsedSeconds(text)
    .filter((segment) => !segment.elapsed)
    .map((segment) => segment.text)
    .join("")
    .replace(/\s{2,}/g, " ")
    .trim();
}
