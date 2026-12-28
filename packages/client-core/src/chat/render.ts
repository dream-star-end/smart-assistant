import { parseIdleRecoveryPending, idleRecoveryPendingMessage, PROMPT_PRIVACY_MESSAGE, SESSION_COMPACT_MESSAGE } from "@openclaude/protocol/idleRecoveryError";
/**
 * P5 渲染层**纯逻辑核心** —— 与 React 无关、可独立单测。
 *
 * 这里集中三类「会引发 UI bug 的隐性规则」，从组件里抽出来用 vitest 钉死：
 *  1. role → 渲染分派 kind（含平台同步的 goal 更新卡）。
 *  2. 单条消息 / 子块 **渲染签名**：reducer 对 message 做**就地 mutation**（同一对象
 *     引用、改字段），React.memo 默认浅比较会把"同引用"当"没变"而漏渲。这里产出一个
 *     仅捕获「影响渲染的字段」的字符串签名，作为 memo 比较键 —— 内容变才变、不变则
 *     稳定，从而复刻现网 vanilla 的 keyed-reconcile + per-child 签名防闪。
 *  3. 折叠态默认值（thinking 完成折叠 / agent-group 运行展开完成折叠），用户显式切换
 *     后由组件本地 state 锁定，不被签名重渲覆盖。
 */
import { attachmentTotalLimitMessage, parseAttachmentTotalExceeded } from "@openclaude/protocol/uploadLimits";
import { isDisplayableServerMessage, normalizeTurnErrorCode, turnErrorSemantics, WAIVED_TURN_ERROR_CODES } from "@openclaude/protocol/turnErrorTaxonomy";
import { REVIEW_VERDICT_NEEDS_FIX, REVIEW_VERDICT_PASS } from "@openclaude/protocol/teamCards";
import { isServerAuthoredRow } from "./model";
import { nativeGroup, nativeOutcome } from "./nativeDelegation";
import type { BashTail, ChatMessage, ChildBlock } from "./model";
import { BRIDGE_ERROR_FALLBACK, friendlyBridgeErrorMessage, insufficientCreditsCopy, isSilentTurnErrorCode, isUnstartedSystemCallback, problemCardPresentation } from "./pure";
import { isRemoteCapacityExhaustedCode, REMOTE_CAPACITY_EXHAUSTED_TITLE } from "./remoteCapacityErrors";
import { isModelSwitchConfirmationReason, modelSwitchConfirmationErrorPresentation } from "./recoveryNotices";
import { readUserError } from "../userErrorView";

/**
 * dispatch 终态错误码(免单语义:受理未执行 = 未计费 / 服务重启中断 = 已退款)。归一化小写。
 * 这些是 **server 权威的稳定协议码**:`dispatch_lost`/`dispatch_not_accepted` 由 reconciler 铸在
 * durable dispatch status 上;`service_restart` 由 gateway 写在**不可变 tape**(boot recovery synthetic
 * crashed)里 —— 不可变行无法回填 master 标记,故按稳定协议码识别(非脆弱的内部 failureCode 枚举)。
 * `durable_dispatch_unavailable` 由 bridge 在 bind 失败后 CAS terminal(executed_error)再发
 * 实时 error 帧;该帧不带 `_dispatchTerminal`,必须靠稳定协议码走铸新 clientMessageId 的重试分流。
 */
export const DISPATCH_LOST_ERROR_CODES = new Set([
  "dispatch_lost",
  "dispatch_not_accepted",
  "prompt_privacy_unavailable",
  "session_compact_in_progress",
  "service_restart",
  "durable_dispatch_unavailable",
]);

/** 归一化后是否命中 dispatch 终态错误码。 */
export function isDispatchLostCode(code: string | undefined | null): boolean {
  return typeof code === "string" && DISPATCH_LOST_ERROR_CODES.has(code.trim().toLowerCase());
}

/**
 * 该行是否证明其 turn 的 dispatch 已终态失败,需要重试铸新 clientMessageId。
 * server 持久标记 `_dispatchTerminal` 是直接状态读的权威；不可变 tape 的
 * service_restart 稳定协议码用于旧数据兼容。
 * 前端**不**再枚举内部 failureCode(codex_pre_forward_abandoned / ERR_FRAME_TOO_BIG …)——那些
 * 都被 ① 一网打尽。
 */
export function isDispatchTerminalRow(
  m: Pick<ChatMessage, "id" | "_dispatchTerminal" | "_errorCode"> | null | undefined,
): boolean {
  if (!m) return false;
  if (m._dispatchTerminal === true) return true;
  return isDispatchLostCode(m._errorCode);
}

/**
 * 收集已有真实 tape 内容的 turn。用于在 full-sync 到达前的极短竞态窗口里
 * 抑制过时的 verified failure 状态，避免「结果已显示 + 失败状态并存」。
 */
export function collectResolvedDispatchTurnIds(messages: readonly ChatMessage[]): Set<string> {
  const resolved = new Set<string>();
  for (const m of messages) {
    const cmid = m?._clientMessageId;
    if (typeof cmid !== "string" || cmid.length === 0) continue;
    if (m._turnStatusRecord) continue;
    if (isTurnTapeProcessControl(m)) {
      resolved.add(cmid);
      continue;
    }
    if (typeof m._errorCode === "string" && m._errorCode.length > 0) continue;
    if (
      isServerAuthoredRow(m) &&
      (m.role === "assistant" || m.role === "thinking" || m.role === "tool")
    ) {
      resolved.add(cmid);
    }
  }
  return resolved;
}

/** 该 verified status 是否应被同轮真实 tape 抑制。 */
export function isTurnStatusSuppressedByTape(
  m: Pick<ChatMessage, "_turnStatusRecord" | "_clientMessageId">,
  resolvedTurnIds: Set<string>,
): boolean {
  return (
    m._turnStatusRecord === true &&
    typeof m._clientMessageId === "string" &&
    resolvedTurnIds.has(m._clientMessageId)
  );
}

/**
 * 同一轮已有服务端核实的 dispatch 失败状态记录(_turnStatusRecord,已确认未计费)时,
 * 该轮另带 _errorCode 的 assistant 红卡是同一次失败的第二张卡:只留状态卡(文案说明未计费、可重试),
 * 红卡隐藏,避免一次失败两张卡、两个重试按钮。红卡带模型已产出的部分回答正文时不隐藏。
 */
export function collectTurnStatusRecordTurnIds(
  messages: readonly ChatMessage[],
  resolvedTurnIds: Set<string> = new Set(),
): Set<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    // 已被同轮真实 tape 抑制的过时状态卡不再渲染,不能再替它收起同轮红卡(否则两张都不显示)。
    if (
      m?._turnStatusRecord === true &&
      typeof m._clientMessageId === "string" &&
      m._clientMessageId.length > 0 &&
      !resolvedTurnIds.has(m._clientMessageId)
    ) {
      ids.add(m._clientMessageId);
    }
  }
  return ids;
}

export function isErrorCardSupersededByTurnStatus(
  m: Pick<
    ChatMessage,
    | "role"
    | "_errorCode"
    | "_errorDetail"
    | "_clientMessageId"
    | "_turnStatusRecord"
    | "text"
    | "usage"
    | "_turnTapeComplete"
    | "_dispatchOutcome"
  >,
  statusTurnIds: Set<string>,
): boolean {
  if (
    m.role !== "assistant" ||
    m._turnStatusRecord === true ||
    !m._errorCode ||
    typeof m._clientMessageId !== "string" ||
    !statusTurnIds.has(m._clientMessageId)
  ) {
    return false;
  }
  if (!(m.text ?? "").trim()) return true;
  // Live bridge error cards store the fallback/code error copy in `m.text`
  // without any model-authored prose; only keep the assistant error row when
  // `errorPresentation` actually extracts a partial model answer (`bodyText`).
  const presented = errorPresentation(
    m._errorCode,
    m.text,
    m._errorDetail,
    m.usage?.waived === true,
    {
      turnTapeComplete: m._turnTapeComplete,
      dispatchOutcome: m._dispatchOutcome,
    },
  );
  return !presented.bodyText;
}

// ═══════════════ immutable turn tape lazy process controls ═══════════════

/** 该行是否为真实过程记录的惰性入口。 */
export function isTurnTapeProcessControl(m: Pick<ChatMessage, "_turnTapeProcess"> | null | undefined): boolean {
  return !!m && m._turnTapeProcess === true;
}

/**
 * 控制行/已加载行的精确定位三元组键。
 * tapeSha 缺省(server 未带)时以空串占位,anchor id 仍保证唯一。
 */
export function turnTapeProcessKey(
  m: Pick<ChatMessage, "id" | "_turnTapeId" | "_turnTapeSha256">,
): string {
  return `${m._turnTapeId ?? ""}::${m._turnTapeSha256 ?? ""}::${m.id}`;
}

/**
 * 过程控制的 `_dispatchOutcome` → 终态类别。
 *  - completed / interrupted → 'completed':该轮**有内容**(tape 存在,含被中断的部分产出)→ 清发送态、
 *    user 行置 replied、抑制同轮过时 dispatch status;
 *  - crashed / executed_error / not_accepted → 'error':终态但失败;
 *  - 其余/缺省 → null:非终态(不作终态存在证据,不清发送态)。
 */
export function collapsedAnchorTerminalKind(
  outcome: string | undefined | null,
): "completed" | "error" | null {
  switch ((outcome ?? "").trim().toLowerCase()) {
    case "completed":
    case "interrupted":
      return "completed";
    case "crashed":
    case "executed_error":
    case "not_accepted":
      return "error";
    default:
      return null;
  }
}

/**
 * 过程控制是否构成该轮终态存在证据。它不代表正文；正文始终是独立真实记录。
 * (评分卡/MetaRow 等需正文的门不由它触发;折叠行非"末条 assistant 正文",见 turnSegment)。
 */
export function isCollapsedAnchorTerminalEvidence(
  m: Pick<ChatMessage, "_turnTapeProcess" | "_dispatchOutcome"> | null | undefined,
): boolean {
  return isTurnTapeProcessControl(m) && collapsedAnchorTerminalKind(m?._dispatchOutcome) !== null;
}

/** 字节数 → 人类可读。 */
export function formatTapeBytes(n: number | undefined | null): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

/**
 * 隐藏审查员(平台内置、管理 API 404 隐藏的系统 agent)的 agentId —— 单一权威。
 * 团队卡据此判定「该委派行是否为审查员行」(审查裁决徽记仅审查员行渲染),
 * agentNames.ts 的显示名映射(hidden-reviewer→质量审查员)也复用此常量做键。
 * 放在纯逻辑层:两处消费方(render 裁决守卫 + agentNames 显示名)从此不再各写字面量。
 */
export const HIDDEN_REVIEWER_AGENT_ID = "hidden-reviewer";

export type MessageKind =
  | "user"
  | "assistant"
  | "thinking"
  | "tool"
  | "agent-group"
  | "plan"
  | "goal"
  | "permission"
  | "delegate-progress"
  | "system"
  | "unknown";

/**
 * role → 渲染分派 kind。
 * Unknown/future roles land in `unknown`, keeping rendering fail-safe.
 */
export function messageKind(m: Pick<ChatMessage, "role">): MessageKind {
  switch (m.role) {
    case "user":
    case "assistant":
    case "thinking":
    case "tool":
    case "agent-group":
    case "plan":
    case "goal":
    case "permission":
    case "delegate-progress":
    case "system":
      return m.role;
    default:
      return "unknown";
  }
}

/**
 * Low-level engine transport envelopes are not Agent-authored timeline blocks.
 * The same immutable tape already contains the canonical thinking/tool/plan/
 * delegate/assistant records produced while parsing these envelopes. Rendering
 * both copies turns one short answer into hundreds of generic raw-event cards
 * and can push the real final answer out of the viewport.
 *
 * This is presentation-only: no tape bytes are deleted or rewritten. Unknown
 * future Agent roles remain exact fallback records, while every runtime-event
 * stays an audit/transport row rather than a conversation card. Runtime batches
 * contain only runtime-event rows; standalone Bash output tails are reconciled
 * into their owning Bash tool card while the exact envelope remains in memory
 * and in the immutable tape.
 */
export function isCcbBashOutputTailEnvelope(message: ChatMessage): boolean {
  if (
    message.role !== "runtime-event" ||
    message._runtimeSource !== "ccb" ||
    message._turnTapeProcess ||
    message._turnStatusRecord
  ) return false;
  const event = message._runtimeEvent;
  if (!event || typeof event !== "object" || Array.isArray(event)) return false;
  const raw = event as Record<string, unknown>;
  return raw.type === "system" && raw.subtype === "bash_output_tail";
}

export function isRedundantRuntimeEnvelope(message: ChatMessage): boolean {
  if (
    message.role !== "runtime-event" ||
    message._turnTapeProcess ||
    message._turnStatusRecord
  ) return false;

  if (message._runtimeSource === "codex-jsonrpc") return true;
  if (message._runtimeSource !== "ccb") return false;

  if (isCcbBashOutputTailEnvelope(message)) return true;

  const event = message._runtimeEvent;
  if (!event || typeof event !== "object" || Array.isArray(event)) return false;
  const raw = event as Record<string, unknown>;
  if (["stream_event", "assistant", "user", "result"].includes(String(raw.type))) {
    return true;
  }
  return raw.type === "system" && (raw.subtype === "init" || raw.subtype === "status");
}

/** 文本采样：长度 + 尾 16 字符。就地 append（长度单调增）下，长度即可探测增量；
 *  尾采样兜住"等长替换"这类非 append 编辑（现网 audit 提过的边角）。 */
function textSig(t: unknown): string {
  if (typeof t !== "string" || !t) return t ? "1" : "0";
  return `${t.length}:${t.slice(-16)}`;
}

/** Bash tail 是 replace 快照；相同 totalBytes 也可能带来新的正文/截断态。 */
function bashTailSig(tail: BashTail | undefined): string {
  return tail
    ? `${tail.totalBytes}:${tail.truncatedHead ? 1 : 0}:${tail.tail}`
    : "";
}

/** 子块（agent-group childBlocks 项）渲染签名。per-child 比较的最小充分集。Never throws. */
export function childSignature(ch: ChildBlock): string {
  try {
    const raw = ch as ChildBlock & { error?: unknown };
    const steps = Array.isArray(ch.steps) ? ch.steps : [];
    return [
      ch.kind,
      ch.blockId ?? "",
      textSig(ch.text),
      ch.toolName ?? "",
      ch._partial ? 1 : 0,
      ch._completed ? 1 : 0,
      textSig(ch.output),
      textSig(ch.preview),
      textSig(ch.tail),
      typeof raw.error === "string" ? textSig(raw.error) : raw.error ? 1 : 0,
      typeof ch.partialJson === "string" ? ch.partialJson.length : 0,
      ch._inputRevision ?? 0,
      bashTailSig(ch.bashTail),
      ch.explanation ? textSig(ch.explanation) : "",
      ch.objective ? textSig(ch.objective) : "",
      steps
        .map((step) => {
          if (!step || typeof step !== "object") return "invalid";
          return `${typeof step.status === "string" ? step.status : ""}:${textSig(step.step)}`;
        })
        .join(","),
    ].join("|");
  } catch {
    return `corrupt-child|${typeof ch?.kind === "string" ? ch.kind : ""}`;
  }
}

function childBlocksSignature(message: ChatMessage): string {
  const blocks = Array.isArray(message.childBlocks) ? message.childBlocks : [];
  // Finalized tape payloads are immutable and already hash-addressed. Avoid
  // walking tens of thousands of children on every unrelated UI render; the
  // children are still all present and are progressively mounted by the card.
  if (message._turnTapeComplete && message._turnTapeSha256) {
    return `tape:${message._turnTapeSha256}:${blocks.length}:${message._runtimeBashTailRevision ?? 0}`;
  }
  return blocks.map(childSignature).join(";");
}

/**
 * 单条消息渲染签名。捕获该 role 渲染所读的全部「会变」字段 + 外部上下文（isLast /
 * sending，决定流式光标 / typing / 动作条可见性）。**不含折叠态**（折叠是组件本地
 * state，自身触发重渲，无需进签名）。
 */
export function messageSignature(
  m: ChatMessage,
  ctx: { isLast: boolean; sending: boolean; turnFinalAssistant?: boolean },
): string {
  // turnFinalAssistant：该行是否为「所在轮末条 assistant 正文」(评价反馈行唯一可见位)。它是
  // **随列表增长而翻转**的外部渲染上下文——后续追加(工具卡/新一段文本/新一轮)会把原末条挤成
  // 非末条,而该行自身字段未变(reducer 就地 mutate 同引用)。必须与 isLast 同放 sig head,否则
  // memo 浅比较判「无变化」漏渲、旧行评价残留。非 assistant 行恒 false(与 isLast 一样对全 role
  // 落进 head,不影响非消费方——只 AssistantCard 读它)。
  // Process control 由 MessageRenderer 拦截渲染 TurnProcessCard(不走 role 分派):其重渲触发字段
  // (_turnTapeProcessExpanded / _turnTapeProcessCursor / _turnTapeTotalBytes / _dispatchOutcome)不在下方 role 分支里,
  // 折进 head 保证展开态翻转、续拉游标变化时穿透 memo 重渲。非折叠行恒空片段,不影响既有签名。
  const collapse = m._turnTapeProcess
    ? `|tc:${m._turnTapeProcessExpanded ? 1 : 0}:${m._turnTapeProcessCursor ?? "n"}:${m._turnTapeTotalBytes ?? 0}:${m._dispatchOutcome ?? ""}`
    : "";
  const background = m._errorCode && isUnstartedSystemCallback(m) ? "|background" : "";
  const head = `${m.role}|${m.id}|${ctx.isLast ? 1 : 0}|${ctx.sending ? 1 : 0}|${m.completedAt ?? 0}|${ctx.turnFinalAssistant ? 1 : 0}${collapse}${background}`;
  switch (m.role) {
    case "assistant":
      return [
        head,
        textSig(m.text),
        m.usage?.traceId ?? "",
        m.usage?.costCredits ?? "",
        m.usage?.waived ? 1 : 0,
        m._truncated ?? "",
        m._errorCode ?? "",
        JSON.stringify([Object.prototype.hasOwnProperty.call(m, "_recoverySkippedNotice"), m._recoverySkippedNotice ?? null, m._recoverySkippedReason ?? null]),
        m._errorCardSnapshot?.disposition ?? "",
        m._errorCardSnapshot?.disposition === "card"
          ? `${m._errorCardSnapshot.tone}:${m._errorCardSnapshot.title}:${m._errorCardSnapshot.message}`
          : "",
        m._errorDetail ? m._errorDetail.length : 0,
        m._mergedFailureCause ? `${m._mergedFailureCause.errorCode ?? ""}:${m._mergedFailureCause.requestId ?? ""}:${m._mergedFailureCause.attemptClientMessageId ?? ""}` : "",
        m._emptyTurn ? 1 : 0,
        m._emptyTurnSoft ? 1 : 0,
        m._emptyTurnTimeout ? 1 : 0,
        m.cronPush ? `cron:${m.cronLabel ?? ""}` : "",
        // OCV5-459: view-only copy / quote text on a user-stop row.
        textSig(m._stopCopyText),
      ].join("|");
    case "user":
      return [
        head,
        textSig(m.text),
        m.status ?? "",
        m._errorCode ?? "",
        m._deliveryState ?? "",
        (m._media?.length ?? 0),
        m._replyTo
          ? `${m._replyTo.messageId}:${m._replyTo.role}:${textSig(m._replyTo.text)}`
          : "",
        m._userPayloadDeferred ? 1 : 0,
        m._userPayloadId ?? "",
        m._payloadSha256 ?? "",
        m._systemCallback ? 1 : 0,
      ].join("|");
    case "thinking":
      return [head, textSig(m.text)].join("|");
    case "tool":
      return [
        head,
        m.toolName ?? "",
        m._partial ? 1 : 0,
        m._completed ? 1 : 0,
        m.output ? m.output.length : 0,
        m.error ? 1 : 0,
        m.partialJson ? m.partialJson.length : 0,
        m.inputJson ? 1 : 0,
        m._inputRevision ?? 0,
        m.inputPreview ? m.inputPreview.length : 0,
        bashTailSig(m.bashTail),
        m._swarmSnapshot
          ? `${m._swarmSnapshot.swarmId}:${m._swarmSnapshot.revision}:${m._swarmSnapshot.phase}:${m._swarmSnapshot.totalPosts}`
          : "",
      ].join("|");
    case "plan":
      return [
        head,
        textSig(m.text),
        m.explanation ? m.explanation.length : 0,
        (Array.isArray(m.steps) ? m.steps : []).map((s) => {
          if (!s || typeof s !== "object") return "invalid";
          const status = typeof s.status === "string" ? s.status : "";
          const step = typeof s.step === "string" ? s.step : "";
          return `${status}:${step.length}`;
        }).join(","),
        m._partial ? 1 : 0,
      ].join("|");
    case "goal":
      return [
        head,
        textSig(m.text),
        m.goalStatus ?? "",
        m.tokenBudget ?? "",
        m.tokensUsed ?? 0,
        m.timeUsedSeconds ?? 0,
        m.updatedAt ?? 0,
        m.cleared ? 1 : 0,
        m.platformGoalId ?? "",
        m.platformStateRevision ?? 0,
      ].join("|");
    case "permission":
      return [
        head,
        m.toolName ?? "",
        m.requestId ?? "",
        m._resolved ? 1 : 0,
        m._behavior ?? "",
        m._settledReason ?? "",
        m._answers ? Object.keys(m._answers).join(",") : "",
        m.inputJson ? 1 : 0,
        m._askUserExpiresAt ?? 0,
      ].join("|");
    case "agent-group":
      return [
        head,
        textSig(m.text),
        // 委派队员标识/目标也是显示字段（AgentGroupCard 头 + TeamPanel 队员行读它们）：
        // reducer 就地 mutate，若后到/修正而签名漏掉，memo 会跳过重渲，名字/任务卡在旧值。
        // 用完整字符串而非 textSig（尾采样）—— goal 可能是较长任务描述，「只改前缀、后缀同长」
        // 会让尾采样碰撞导致漏渲；这俩字段短、逐字符比较成本可忽略。
        m._delegateAgentId ?? "",
        m._delegateGoal ?? "",
        m._agentGroupOrigin ?? "",
        nativeGroup(m)?.revision ?? "",
        m._teamFallback ? 1 : 0,
        m._completed ? 1 : 0,
        m._isError ? 1 : 0,
        m.cancelled ? 1 : 0,
        // 终态三态(server 行区分超时):变则徽记要重渲。
        m._delegateStatus ?? "",
        // 审查裁决(仅审查员行携带):与执行态正交,可能在委派完成后才到达,
        // 漏进签名 → memo 跳过 → PASS/未通过徽记不出现。
        m._reviewVerdict ?? "",
        m._duration ?? 0,
        m._resultPreview ? m._resultPreview.length : 0,
        m._delegate ? 1 : 0,
        childBlocksSignature(m),
      ].join("|");
    case "delegate-progress":
      return [
        head,
        textSig(m.text),
        m._completed ? 1 : 0,
        m._isError ? 1 : 0,
        m.cancelled ? 1 : 0,
        m.summary ? m.summary.length : 0,
        (m.entries ?? []).length,
        m.entries?.length ? m.entries[m.entries.length - 1].phase : "",
        // P5 fix(Codex):reducer 把 legacy 降级帧的流式文本 append 到同一 entry.text(entries
        // 数量/phase 不变),签名必须含 entries 文本量,否则 delegate-progress 流式文本卡住不刷。
        (m.entries ?? []).reduce((n, e) => n + (e.text ? e.text.length : 0), 0),
        childBlocksSignature(m),
        m._adoptedInto ?? "",
      ].join("|");
    default:
      return [head, textSig(m.text), m._errorCode ?? "", m._recoverySkippedNotice ?? "", m._recoverySkippedReason ?? ""].join("|");
  }
}

/** Signature used by list coalescing / per-row memo. Never throws: one malformed
 * nested field must not blank the rest of the timeline. */
export function safeMessageSignature(
  m: ChatMessage,
  ctx: { isLast: boolean; sending: boolean; turnFinalAssistant?: boolean },
): string {
  try {
    return messageSignature(m, ctx);
  } catch {
    return `corrupt|${m.role}|${typeof m.id === "string" ? m.id : ""}`;
  }
}

/**
 * agent-group / 团队队员的**终态徽记**(单一权威,AgentGroupCard 与 TeamPanel 共用)。
 * 三态优先看 server-authored 行的 `_delegateStatus`(区分超时),缺省回退本地富卡的 `_isError`
 * 两态。仅在非运行态(已完成 / server 骨架)使用——运行态由调用方单独渲染"运行中"。
 */
export function agentTerminalStatus(
  m: Pick<ChatMessage, "_isError" | "_delegateStatus" | "cancelled" | "inputJson" | "toolName" | "_delegate">,
): { label: string; tone: "success" | "danger" | "warning" | "neutral" } {
  const observed = nativeOutcome(m);
  if (observed) return observed;
  if (m.cancelled) return { label: "已取消", tone: "neutral" };
  if (m._delegateStatus === "timeout") return { label: "超时", tone: "warning" };
  if (m._isError || m._delegateStatus === "failed") return { label: "失败", tone: "danger" };
  return { label: "完成", tone: "success" };
}

/**
 * 隐藏审查员委派行的**质量审查裁决徽记**(单一权威,AgentGroupCard 与 TeamPanel 共用)。
 * 仅 `_delegateAgentId === 'hidden-reviewer'` 的行渲染;普通成员委派行(protocol 契约上
 * 不携带 `_reviewVerdict`)恒返回 null。
 *
 * ⚠️ 裁决(`_reviewVerdict`)与执行态(`_delegateStatus` ok/failed/timeout)**正交**:
 * 一次成功执行(status='ok')的审查照样可裁决 NEEDS_FIX。因此 PASS/未通过必须读
 * `_reviewVerdict`,禁止从执行态反推。裁决缺省(审查未产出/降级)→ null(执行态徽记照常)。
 *
 * tone 语义:PASS→success(通过态);NEEDS_FIX→warning(需修改的负向裁决,不用 danger 以
 * 免与「执行失败」的红色徽记混淆——审查本身执行成功,只是内容需返工)。未知裁决值 fail-safe 返回 null。
 */
export function reviewVerdictBadge(
  m: Pick<ChatMessage, "_delegateAgentId" | "_reviewVerdict">,
): { label: string; tone: "success" | "warning" } | null {
  if (m._delegateAgentId !== HIDDEN_REVIEWER_AGENT_ID) return null;
  if (m._reviewVerdict === REVIEW_VERDICT_PASS) return { label: "通过", tone: "success" };
  if (m._reviewVerdict === REVIEW_VERDICT_NEEDS_FIX) return { label: "未通过", tone: "warning" };
  return null;
}

/**
 * 一条 thinking/assistant/agent-group 是否处于"实时流式"态。
 * thinking/assistant：仅当它是末条且本轮 in-flight（后续 text/tool 块到达会把它挤下
 * 末位 → 自动转完成态）。agent-group：以 _completed 为准（与末位无关，可并行多个）。
 */
export function isLive(
  m: Pick<ChatMessage, "role" | "_completed" | "cronPush">,
  ctx: { isLast: boolean; sending: boolean },
): boolean {
  if (m.cronPush) return false;
  if (m.role === "agent-group" || m.role === "delegate-progress") return !m._completed;
  return ctx.isLast && ctx.sending;
}

/**
 * 折叠态默认值（用户未显式切换前）。
 *  - agent-group：运行中展开（看实时进度）、完成折叠（收成一行摘要）。
 *  - thinking：实时展开（"思考中…"）、完成折叠（💭 收起）。
 * 用户点击表头后由组件本地 state 锁定，不再走本默认。
 */
export function defaultCollapsed(
  m: Pick<ChatMessage, "role" | "_completed">,
  ctx: { isLast: boolean; sending: boolean },
): boolean {
  if (m.role === "agent-group") return !!m._completed;
  if (m.role === "thinking") return !isLive(m, ctx);
  return false;
}

/** 截断续写的中性提示词（不绑定话题，避免触发模型重做总结）。现网同款。 */
export const CONTINUE_PROMPT =
  "请接着上一条回复被截断的位置继续完成，不要重复已写过的内容，直接续写。";

/**
 * 归一化错误码 → 用户可读中文**标题**表。**key 集合与 protocol TURN_ERROR_TAXONOMY 对齐**
 * (契约测试 turnErrorTaxonomy.contract 锁死每码有标题,防漂移);正文在 pure.ts
 * BRIDGE_ERROR_MESSAGES(同源同 key,另一权威)。标题=类别,「怎么办」在正文。未知码回退「出错了」。
 */
const ERROR_LABELS: Record<string, string> = {
  // ── 计费/配额 ──
  insufficient_credits: insufficientCreditsCopy(false).title,
  rate_limited: "请求过于频繁，请稍后再试",
  // ── 上游模型服务 ──
  model_capacity: "模型繁忙",
  upstream_failed: "模型服务暂时中断",
  upstream_timeout: "模型响应超时",
  network_error: "网络异常，请重试",
  context_too_long: "会话内容超出模型上限",
  request_too_large: "资料暂未处理完成",
  bad_request: "请求无法处理",
  // ── 引擎/平台执行 ──
  engine_error: "任务执行失败",
  internal_error: "服务内部错误",
  auth_error: "认证状态异常",
  antigravity_start_observation_failed: "执行进度同步失败",
  platform_credential_expired: "平台临时凭证已过期",
  box_capacity_held: "前一步仍在收尾",
  service_restart: "服务重启，本轮已中断",
  admission_restart_unexecuted: "任务尚未开始",
  session_persist_unavailable: "消息暂未安全送达",
  session_deleted: "会话已删除",
  new_session_required: "需要新开对话",
  durable_dispatch_unavailable: "派发未能接入执行通道",
  prompt_privacy_unavailable: "助手隐私设置核验失败",
  session_compact_in_progress: "正在整理长对话",
  project_context_unavailable: "项目信息暂未加载",
  stopped: "已停止本轮生成",
  user_cancelled: "已取消本轮",
  system_interrupt: "系统已中断本轮",
  runner_crashed: "执行环境异常中断",
  remote_lease_expired: "远端执行凭证已过期",
  remote_lease_revoked: "远程任务已中断",
  remote_billing_pending: "正在核对远端回执",
  remote_receipt_conflict: "远端回执不一致",
  remote_disallowed_item: "受限工具调用已拦截",
  remote_catalog_drift_on_lane: "工具配置已更新",
  // ── 免单类 ──
  model_authority_expired: "任务暂时中断",
  liveness_timeout: "本轮已自动免单",
  idle_timeout: "本轮已自动免单",
  no_response: "本轮已自动免单",
  phantom_turn: "本轮已自动免单",
  turn_limit: "本轮已自动免单",
  // ── 模型权威 gate 拒帧(方案 §4 R3-m12)──
  model_config_changed_retry_turn: "模型配置已更新，请重发",
  antigravity_unavailable: "Antigravity 模型暂不可用",
  model_not_available: "模型暂不可用",
  unresolved_agent_model: "未能确定模型",
  model_authority_unavailable: "模型服务暂时不可用",
  model_catalog_unavailable: "模型服务暂时不可用",
  unauthorized_model: "模型未开通",
  // ── 连接/环境 ──
  unauthorized: "登录已失效",
  maintenance: "服务维护中",
  conn_kicked: "连接已断开",
  container_outdated: "运行环境已更新，请刷新页面",
  err_container: "运行环境异常",
  err_container_timeout: "运行环境响应超时",
  err_internal: "服务内部错误",
  forbidden: "操作被拒绝",
  err_frame_too_big: "内容过大",
  bad_json: "数据格式异常",
  bad_sequence: "消息时序异常",
  unknown_control: "未知控制指令",
  // ── 媒体/子系统 ──
  image_upstream_rejected: "图片生成被拒绝",
  image_server_busy: "图片服务繁忙",
  voice_upstream_error: "语音识别失败",
  voice_timeout: "语音识别超时",
  // ── 远端节点容量 ──
  remote_node_profile_capacity_exhausted: REMOTE_CAPACITY_EXHAUSTED_TITLE,
  remote_lane_capacity_exhausted: REMOTE_CAPACITY_EXHAUSTED_TITLE,
  // ── 遗留兼容 ──
  codex_turn_busy: "上一轮仍在进行",
  codex_pool_busy: "账号池繁忙",
  codex_route_unavailable: "服务暂时不可用",
  codex_container_recycled: "环境已重建",
  codex_billing: "计费服务暂时不可用",
  upstream_error: "模型服务暂时不可用",
};
export function errorLabel(code: string | undefined): string {
  // 归一化(legacy 大写码经 normalizeTurnErrorCode → 语义码)后查表;未知码回退友好「出错了」
  // (不再把裸码 err_xxx 抛给用户;原始码/消息在「查看详情」)。
  return ERROR_LABELS[normalizeTurnErrorCode(code)] ?? "出错了";
}

/**
 * 卡片正文写着这一轮计费事实的码(W3):错误目录的人话说不出来,沿用按码文案。
 * model_config_changed_retry_turn 2026-10-06 一轮 22 次调用后被拒,卡片曾误写「不计费」。
 */
const BILLING_FACT_CODES = new Set([
  "model_config_changed_retry_turn",
  "project_context_unavailable",
  "new_session_required",
]);

/** 免单类错误码集合:**从 protocol 单一权威派生**(TURN_ERROR_TAXONOMY 中 waivable===true)。 */
const WAIVED_ERROR_CODES = WAIVED_TURN_ERROR_CODES;

export function requestReference(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (!value) continue;
    const labelled = /(?:请求|request|trace)[ _-]?(?:id)?[：:=\s]+([A-Za-z0-9_-]{8,64})/i.exec(value)?.[1];
    if (labelled) return labelled;
    const trace = /\b[0-9a-f]{32}\b/i.exec(value)?.[0];
    if (trace) return trace;
  }
  return undefined;
}

/** 引擎/路由内部码(ANTIGRAVITY_PROMPT_TOO_LARGE、CURSOR_SAND_SESSION_EXPIRED …)与字节对比。 */
const INTERNAL_CODE_RE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;
const BYTE_COMPARISON_RE = /\b\d+\s*bytes?\s*[<>]=?\s*\d+/i;

function looksLikeInternalError(value: string | undefined): boolean {
  if (!value) return false;
  return (
    /^\s*[\[{]/.test(value) ||
    /MODEL_AUTHORITY_INVALID|API Error|"(?:error|errors|status|code)"\s*:|\bat\s+\S+\s*\(/i.test(value)
  );
}

/** CCB 把上游错误写进助手正文的行:`API Error: 409 {…}` / `API Error: Connection error.` / `API Error (…) · Retrying`。 */
const API_ERROR_LINE = /^\s*API Error\s*(?::|\()/i;
/**
 * 行首就是内部标记的一行(代码块、行内代码之外):`{`、不是 markdown 链接的 `[`、API Error 行、栈帧
 * (`at x (…)` / `at async x (…)` / `at /a.js:1:2`)、JSON 错误键、MODEL_AUTHORITY_INVALID。
 */
const INTERNAL_LINE = /^\s*(?:\{|\[(?!.*\]\()|API Error\s*(?::|\()|at\s+(?:async\s+)?(?:new\s+)?\S+(?:\s*\(|:\d+))|"(?:error|errors|status|code)"\s*:|MODEL_AUTHORITY_INVALID/i;

function isJsonContainer(value: string): boolean {
  if (!/^\s*[\[{]/.test(value)) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
}

/** API Error 信封:一行,或 `API Error: [状态码]` 后跟整段 JSON。 */
function isApiErrorEnvelope(value: string): boolean {
  if (!API_ERROR_LINE.test(value)) return false;
  return !value.trim().includes("\n") || isJsonContainer(value.replace(/^\s*API Error\s*:?\s*(?:\d{3}\b)?/i, ""));
}

/** 代码块和行内代码之外的非空行(模型引用的代码、JSON、栈帧不算它自己的内部串)。 */
function linesOutsideCode(body: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of body.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (fence === null || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence === null ? mark : null;
      continue;
    }
    if (fence !== null) continue;
    const prose = line.replace(/`[^`\n]*`/g, "");
    if (prose.trim()) out.push(prose);
  }
  return out;
}

/**
 * OCV5-645:失败轮里模型已写出的部分回答。先切掉尾部 tape 终止器和 CCB 的 `API Error` 信封。
 * 旧的全文子串判断(looksLikeInternalError)没命中的照旧保留;命中时,只要代码块 / 行内代码之外
 * 还有正文、且这些行没有一行以内部标记开头,就仍是答复 —— 长任务的正常答复常在句中提到
 * `API Error`、`at handler (…)`,带 JSON 代码块,或以 markdown 链接开头,旧判断会把整段答复丢掉。
 * 比基线只多放过这一类,JSON / 信封 / 栈帧本身照旧不进正文。detail 仍走 sanitizeErrorDetail(R7)。
 */
function partialAnswerBody(text: string | undefined): string {
  let body = splitTrailingTerminator(text?.trim() ?? "").body;
  for (;;) {
    const lines = body.split("\n");
    let at = lines.length - 1;
    while (at >= 0 && !API_ERROR_LINE.test(lines[at])) at--;
    if (at < 0 || !isApiErrorEnvelope(lines.slice(at).join("\n"))) break;
    body = lines.slice(0, at).join("\n").trim();
  }
  if (!body || !looksLikeInternalError(body)) return body;
  const prose = linesOutsideCode(body);
  return prose.length > 0 && !prose.some((line) => INTERNAL_LINE.test(line)) ? body : "";
}

function interruptedPartialAnswer(
  text: string | undefined,
  code: string | undefined,
  detail: string | undefined,
  normalized: string,
  cardMessage?: string,
): string {
  const body = text?.trim() ?? "";
  if (!body) return "";
  const cleaned = partialAnswerBody(body);
  if (
    !cleaned ||
    cleaned === code?.trim() ||
    cleaned === detail?.trim() ||
    cleaned === cardMessage ||
    cleaned === friendlyBridgeErrorMessage(normalized) ||
    /^idle timeout \(\d+s no output\)$/i.test(cleaned)
  ) {
    return "";
  }
  return cleaned;
}

/** OCV5-620: end-of-turn 409 BOX_REPLAY_PENDING after work/charge — not a hard failure. */
function isBoxReplayPendingDetail(...values: Array<string | undefined>): boolean {
  return values.some((v) => typeof v === "string" && /BOX_REPLAY_PENDING/.test(v));
}

/**
 * 「查看详情」detail 统一守卫(Codex 审计 R7)。新 tape 码(model_capacity 等)可能携带 Codex 的
 * JSON errorDetail;若无条件透传就会绕过 engine_error 特判直接进 <pre> 外泄。规则:
 *   - 内部码 / 字节对比(任意位置,含终止器内)→ 脱敏,只保留可提取的请求 ID;
 *   - 终止器短 prose([turn failed: …] / [error] …)是可读排查线索 → 保留;
 *   - JSON 信封 / 堆栈 / 内部串(looksLikeInternalError)→ 脱敏,只保留可提取的请求 ID;
 *   - 其余普通说明(白名单服务端 message 亦属此类,非内部串)→ 原样保留(不受影响)。
 */
function sanitizeErrorDetail(detail: string | undefined): string | undefined {
  const d = detail?.trim();
  if (!d) return undefined;
  const internalCode = INTERNAL_CODE_RE.test(d) || BYTE_COMPARISON_RE.test(d);
  if (!internalCode && /^\[(?:turn failed|error)\b/i.test(d)) return d;
  if (internalCode || looksLikeInternalError(d)) {
    const ref = requestReference(d);
    return ref ? `请求 ID：${ref}` : undefined;
  }
  return d;
}

/**
 * 从正文尾部切出 tape 兼容终止器([turn failed: …] / [error] …)。tape 把它作为兼容 final
 * 追加到最后一个 assistant segment 的 text 尾,合法部分回答与终止器常同串:
 *   "…正常部分回答…\n\n[turn failed: …]\n"
 * 返回 { body: 终止器前的正文(trim), terminator: 终止器串(trim) };无终止器 → body=原串、terminator=""。
 */
function splitTrailingTerminator(text: string): { body: string; terminator: string } {
  const m = /\n*[ \t]*(\[(?:turn failed|error)\b[^\n]*)\s*$/i.exec(text);
  if (!m) return { body: text, terminator: "" };
  return { body: text.slice(0, m.index).trim(), terminator: m[1].trim() };
}

export type ErrorPresentation = {
  /** 展示用的归一化错误码(含 MODEL_AUTHORITY / ANTIGRAVITY 超限这类按正文改判后的码),查错误目录用。 */
  code: string;
  title: string;
  message: string;
  /**
   * message 带着错误码说不出的这一轮的事实(免单 / 未计费 / 结果收尾 / 服务端白名单原因 / 开通引导),
   * 卡片正文用它;否则正文用错误目录的人话(userError.message)。
   */
  fixedMessage?: boolean;
  /**
   * 失败轮里模型已产出的**合法部分回答**正文(Codex 审计 R6)。tape 水合把 _errorCode 挂在最后一个
   * assistant segment,其 text 可能同时携带正常部分回答;此字段承载那段正文,由 AssistantCard 用
   * Markdown 正常渲染,红卡(message=按码文案)在其下方,复刻 live 双卡形态。无部分回答时缺省。
   */
  bodyText?: string;
  detail?: string;
  waived: boolean;
  /** True when the presentation should be absorbed silently (e.g. unsealed BOX_REPLAY_PENDING). */
  silent?: boolean;
};

/** Only the old SDK's complete fixed diagnostic may bypass a stale error card. */
export function isLegacyRequestTooLargeDiagnostic(code: string | undefined, text?: string): boolean {
  return typeof code === "string" && code.length > 0
    && normalizeTurnErrorCode(code) === "engine_error"
    && typeof text === "string"
    && /^Request too large \(max 20MB\)\. (?:Try with a smaller file\.|Double press esc to go back and try with a smaller file\.)$/i.test(text.trim());
}

/** Carry only a safe legacy request ID; never replace a committed snapshot. */
export function carryLegacySizeRequestReferences(current: ChatMessage[], cached: readonly ChatMessage[]): ChatMessage[] {
  if (!Array.isArray(cached)) return current;
  const references = new Map<string, Set<string>>();
  for (const row of cached) {
    if (!row || row.role !== "assistant" || typeof row._clientMessageId !== "string" || !row._clientMessageId.trim() || !isLegacyRequestTooLargeDiagnostic(row._errorCode, row.text)) continue;
    const ids = references.get(row._clientMessageId) ?? new Set<string>();
    for (const detail of [row._errorDetail, row._errorCardSnapshot?.disposition === "card" ? row._errorCardSnapshot.detail : undefined]) {
      const ref = typeof detail === "string" ? requestReference(detail) : undefined;
      if (ref) ids.add(ref);
    }
    references.set(row._clientMessageId, ids);
  }
  let changed = false;
  const result = current.map((row) => {
    if (!row || row.role !== "assistant" || typeof row._clientMessageId !== "string" || !row._clientMessageId.trim() || !isLegacyRequestTooLargeDiagnostic(row._errorCode, row.text)) return row;
    if (requestReference(row._errorDetail, row._errorCardSnapshot?.disposition === "card" ? row._errorCardSnapshot.detail : undefined)) return row;
    const ids = references.get(row._clientMessageId);
    if (!ids || ids.size !== 1) return row;
    changed = true;
    return { ...row, _errorDetail: [row._errorDetail, `请求 ID：${[...ids][0]}`].filter(Boolean).join("\n") };
  });
  return changed ? result : current;
}

/** Title of the OCV5-620 soft card. A sealed failure must not keep this promise. */
export const BOX_REPLAY_PENDING_SOFT_TITLE = "结果正在收尾";

export type BoxReplayPresentationContext = {
  /** `_turnTapeComplete` on the row being rendered. */
  turnTapeComplete?: boolean;
  /** Dispatch header status. Only an error terminal skips the soft card. */
  dispatchOutcome?: string | null;
};

/**
 * Sealed lossless tape whose dispatch outcome is a failure terminal
 * (`crashed` / `executed_error` / `not_accepted`). `completed` and
 * `interrupted` stay on the soft card when the detail still says the Box
 * call is resolving.
 */
export function isSealedDispatchFailure(
  message: { _turnTapeComplete?: boolean; _dispatchOutcome?: string | null } | null | undefined,
): boolean {
  return message?._turnTapeComplete === true
    && collapsedAnchorTerminalKind(message._dispatchOutcome) === "error";
}

/** Only a frozen soft title may be recomputed, and only on a sealed failure. */
export function isStaleSoftBoxReplaySnapshot(
  snapshot: ChatMessage["_errorCardSnapshot"] | null | undefined,
): boolean {
  return snapshot?.disposition === "card" && snapshot.title === BOX_REPLAY_PENDING_SOFT_TITLE;
}

/** Render-time privacy/UX boundary for both new and already-persisted errors. */
export function errorPresentation(
  code: string | undefined,
  text: string | undefined,
  detail: string | undefined,
  waiverApplied = false,
  context?: BoxReplayPresentationContext,
): ErrorPresentation {
  let normalized = normalizeTurnErrorCode(code);
  if (normalized === "session_compact_in_progress") {
    return { code: normalized, fixedMessage: true, title: ERROR_LABELS.session_compact_in_progress,
      message: SESSION_COMPACT_MESSAGE, waived: false };
  }
  if (/MODEL_AUTHORITY_INVALID|MODEL_AUTHORITY_EXPIRED/i.test(`${code ?? ""}\n${text ?? ""}\n${detail ?? ""}`)) {
    normalized = "model_authority_expired";
  }
  // 网关已把 Antigravity 超限归为 context_too_long;旧 tape 里它仍是 ENGINE_ERROR + 原文。
  if (
    (normalized === "engine_error" || normalized === "upstream_failed") &&
    /\bANTIGRAVITY_PROMPT_TOO_LARGE\b/.test(`${text ?? ""}\n${detail ?? ""}`)
  ) {
    normalized = "context_too_long";
  }
  const waiverEligible = WAIVED_ERROR_CODES.has(normalized);
  const ref = requestReference(detail, text);
  // durable turn dispatch failure-status 文案。三者恒免单 tone(waived:true → 温和
  // ShieldCheck 卡):dispatch_lost / dispatch_not_accepted = 受理成功但从未开始执行(durable
  // not_accepted 证明,未计费);service_restart = 服务重启掐断，但 master 的
  // durable live-frame journal 保留此前所有已展示过程。
  // 均非平台内部错误,不甩堆栈。dispatch_not_accepted 是 reconciler 对「容器 rejected tombstone」
  // 铸的精确码(MIN2),与 dispatch_lost 同免单文案。
  if (normalized === "prompt_privacy_unavailable") {
    return { code: normalized, fixedMessage: true, title: ERROR_LABELS.prompt_privacy_unavailable,
      message: PROMPT_PRIVACY_MESSAGE, waived: true };
  }
  const idleMinutes = parseIdleRecoveryPending(code);
  if (idleMinutes) {
    return { code: "idle_recovery_pending", fixedMessage: true, title: "正在整理长对话",
      message: idleRecoveryPendingMessage(idleMinutes), waived: true };
  }
  const attachmentTotal = parseAttachmentTotalExceeded(code);
  if (attachmentTotal) {
    return {
      code: "attachment_total_exceeded",
      fixedMessage: true,
      title: "附件超过上限",
      message: attachmentTotalLimitMessage(attachmentTotal.totalBytes),
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: true,
    };
  }
  if (normalized === "dispatch_lost" || normalized === "dispatch_not_accepted") {
    return {
      code: normalized,
      fixedMessage: true,
      title: "消息未开始处理",
      message: "消息未能开始处理，已确认未计费，请重试。",
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: true,
    };
  }
  if (isModelSwitchConfirmationReason(normalized)) {
    return modelSwitchConfirmationErrorPresentation(normalized, ref);
  }
  if (normalized === "remote_lease_expired" || normalized === "remote_lease_revoked" ||
    normalized === "remote_billing_pending" || normalized === "remote_receipt_conflict" ||
    normalized === "remote_disallowed_item") {
    const message = friendlyBridgeErrorMessage(normalized);
    const bodyText = interruptedPartialAnswer(text, code, detail, normalized, message);
    return {
      code: normalized, title: ERROR_LABELS[normalized], message, fixedMessage: true, waived: false,
      ...(bodyText ? { bodyText } : {}),
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
    };
  }
  if (normalized === "service_restart") {
    // OCV5-646: master folds what the dispatch streamed into the restart tape;
    // the answer it holds stays above the card. A bare tape carries only the
    // errorDetail (or the code) as text, which is not an answer.
    const message = "此前已生成的过程已完整保留。你可以从现有进度继续；本轮未计费，如已扣除，积分已原路退回。";
    const partialAnswer = interruptedPartialAnswer(text, code, detail, normalized, message);
    return {
      code: normalized,
      fixedMessage: true,
      title: "任务已中断",
      message,
      ...(partialAnswer ? { bodyText: partialAnswer } : {}),
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: true,
    };
  }
  if (waiverEligible && waiverApplied) {
    const message = normalized === "turn_limit"
      ? "任务达到 12 小时运行上限，系统已中断。本轮不收费；如已扣除，积分已原路退回，并已发送站内信说明。"
      : normalized === "liveness_timeout" || normalized === "idle_timeout"
        ? "任务长时间没有新输出，系统已中断。本轮不收费；如已扣除，积分已原路退回，并已发送站内信说明。"
        : normalized === "no_response" || normalized === "phantom_turn"
          ? "任务未能产生有效回复。本轮未扣费，并已发送站内信说明。"
          : "长任务的执行凭证未能继续。本轮不收费；如已扣除，积分已原路退回，并已发送站内信说明。你可以继续。";
    const keepBody =
      normalized === "model_authority_expired" ||
      normalized === "turn_limit" ||
      normalized === "liveness_timeout" ||
      normalized === "idle_timeout";
    const partialAnswer = keepBody ? interruptedPartialAnswer(text, code, detail, normalized, message) : "";
    return {
      code: normalized,
      fixedMessage: true,
      title: "本轮已自动免单",
      message,
      ...(partialAnswer ? { bodyText: partialAnswer } : {}),
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: true,
    };
  }
  if (normalized === "model_authority_expired" || normalized === "turn_limit") {
    const message = "已有进度已保留。可以从断点继续；已完成的调用按实际用量计费。";
    const partialAnswer = interruptedPartialAnswer(text, code, detail, normalized, message);
    return {
      code: normalized,
      fixedMessage: true,
      title: "任务暂时中断",
      message,
      ...(partialAnswer ? { bodyText: partialAnswer } : {}),
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: false,
    };
  }
  if (waiverEligible) {
    const message = normalized === "turn_limit"
      ? "任务达到 12 小时运行上限，系统已中断。你可以继续。"
      : normalized === "liveness_timeout" || normalized === "idle_timeout"
        ? "任务长时间没有新输出，系统已中断。你可以继续。"
        : normalized === "no_response" || normalized === "phantom_turn"
          ? "任务未能产生有效回复。你可以继续。"
          : "长任务的执行凭证未能继续。你的消息已保留，可以继续。";
    const keepBody = normalized === "liveness_timeout" || normalized === "idle_timeout";
    const partialAnswer = keepBody ? interruptedPartialAnswer(text, code, detail, normalized, message) : "";
    return {
      code: normalized,
      title: "任务未正常完成",
      message,
      ...(partialAnswer ? { bodyText: partialAnswer } : {}),
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: false,
    };
  }
  if (normalized === "auth_error") {
    return {
      code: normalized,
      title: ERROR_LABELS.auth_error,
      message: "认证状态异常，本轮未正常完成。可以继续。",
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: false,
    };
  }
  // OCV5-620 (#dc9288ca): BOX_REPLAY_PENDING means the prior Box call is still
  // settling / billing-gated — work and charge may already be done. Prefer a
  // soft card (keep any partial answer) over pink「任务执行失败」.
  // A sealed failure tape is the crashed record itself, not a call still
  // resolving. Skip the "refresh for the full result" promise and use the
  // normal failure card. Open tapes and non-error outcomes stay soft.
  if (
    isBoxReplayPendingDetail(text, detail) &&
    !isSealedDispatchFailure({
      _turnTapeComplete: context?.turnTapeComplete,
      _dispatchOutcome: context?.dispatchOutcome,
    })
  ) {
    const partialAnswer = partialAnswerBody(text);
    return {
      code: normalized,
      fixedMessage: true,
      title: BOX_REPLAY_PENDING_SOFT_TITLE,
      message: "结果正在自动同步，已生成的内容已保留，不会重复扣费。",
      ...(partialAnswer ? { bodyText: partialAnswer } : {}),
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: false,
      silent: true,
    };
  }
  // Old tapes used ENGINE_ERROR for the SDK's fixed size diagnostic.
  // Reclassify only that exact diagnostic; keep genuine partial answers.
  if (isLegacyRequestTooLargeDiagnostic(normalized, text)) {
    return errorPresentation("request_too_large", text, detail, false);
  }
  // engine_error 且**正文本身**是 JSON/堆栈内部串 → 收敛为友好内部错误文案(把内部转储当"答复"
  // 甩给用户是最刺眼的一类)。**只看 text**(不再因 detail 内部就命中):若 text 是合法部分回答、
  // 仅 detail 是内部串,应落到下方 R6 分支保住部分回答(detail 交由 sanitizeErrorDetail 脱敏)。
  // OCV5-645:text 里切得出部分回答(partialAnswerBody)时也落到 R6,不因答复里带 JSON/栈帧就整段丢。
  if (normalized === "engine_error" && looksLikeInternalError(text) && !partialAnswerBody(text)) {
    return {
      code: normalized,
      title: ERROR_LABELS.engine_error,
      message: "任务执行时遇到内部错误。你的消息已保留，可以直接重试。",
      ...(ref ? { detail: `请求 ID：${ref}` } : {}),
      waived: false,
    };
  }
  // ── 兜底分支:区分「终止器/内部串」「合法部分回答」「空」三类 text(任务②ﾠ+ Codex 审计 R6)──
  // 历史上这里直接把 msg.text 当正文,tape 终止器(「[turn failed: …]」/「[error] server shutting
  // down」)、平台内部串会原样甩给用户;更早的整改又把**合法部分回答**一并降进 detail(刷新后消失)。
  // 现在:仅当 text 正是**该码已知友好文案**或**白名单服务端 message**时原样作正文;否则切出尾部终止
  // 器,前半段若是合法部分回答 → 进 bodyText(AssistantCard 正常 Markdown 渲染)、红卡正文用按码文案;
  // 终止器/内部串按 R7 守卫决定去留,detail 一律过 sanitizeErrorDetail。
  // A size diagnostic is not a partial model answer. Preserve any genuine
  // earlier answer, but do not render the old fixed-English SDK hint beneath it.
  const diagnostic = /(?:^|\n)\s*(?:Request too large \([^\n)]*\)\. (?:Try with a smaller file\.|Double press esc to go back and try with a smaller file\.)|本轮资料未能完整处理，文件和对话均已保留。)\s*$/i;
  const t = normalized === "request_too_large"
    ? (text?.trim() ?? "").replace(diagnostic, "").trim()
    : text?.trim() ?? "";
  const byCode = friendlyBridgeErrorMessage(normalized); // 纯按码正文(不喂 message,避免 server-msg 自反)
  const safeDetail = normalized === "request_too_large"
    ? (ref ? `请求 ID：${ref}` : undefined)
    : sanitizeErrorDetail(detail); // R7:统一守卫 _errorDetail(JSON/堆栈脱敏,保留请求 ID)
  // [turn failed …] / [error] … 是 tape 终止器(以 [ 开头,已被 looksLikeInternalError 命中),显式列出
  // 仅为可读;serverMsgOk = 该码白名单且 message 过展示守卫(必非 [ 开头,故与 raw 互斥)。
  // 无正文的失败轮,tape 把 errorDetail 原样写进 text:正文 == detail 时它是诊断,不是部分回答。
  const echoesDetail = !!t && t === detail?.trim();
  const isLegacyFallback = t === BRIDGE_ERROR_FALLBACK;
  const isRaw = !t || echoesDetail || isLegacyFallback || looksLikeInternalError(t) || /^\[(?:turn failed|error)\b/i.test(t);
  const sem = turnErrorSemantics(normalized);
  const serverMsgOk = sem.allowPublicServerMessage === true && isDisplayableServerMessage(t);
  const keepText = !isRaw && (t === byCode || serverMsgOk);
  if (keepText) {
    return {
      code: normalized,
      // 服务端白名单原因(容器更新指路、图片审核说明)、积分开通引导、计费事实是这一轮特有的说法。
      fixedMessage: t !== byCode || normalized === "insufficient_credits" || BILLING_FACT_CODES.has(normalized),
      title: errorLabel(normalized),
      message: t,
      ...(safeDetail ? { detail: safeDetail } : {}),
      waived: false,
    };
  }
  // R6:切出尾部终止器,前半段若是合法部分回答(非空、非内部串) → 作 bodyText 正常渲染,红卡在其下方。
  const { terminator } = splitTrailingTerminator(t);
  const partialAnswer = echoesDetail || isLegacyFallback ? "" : partialAnswerBody(t);
  // detail 优先级:已脱敏的原 _errorDetail > 终止器排查线索 > 无。真正的 JSON 信封/堆栈已被 R7 隐去。
  const detailOut = normalized === "request_too_large"
    ? safeDetail : safeDetail ?? sanitizeErrorDetail(terminator);
  return {
    code: normalized,
    fixedMessage: normalized === "insufficient_credits" || BILLING_FACT_CODES.has(normalized),
    title: errorLabel(normalized),
    message: byCode,
    ...(partialAnswer ? { bodyText: partialAnswer } : {}),
    ...(detailOut ? { detail: detailOut } : {}),
    waived: false,
  };
}

export type FrozenErrorCardSnapshot = NonNullable<ChatMessage["_errorCardSnapshot"]>;

const SILENT_ERROR_SNAPSHOT: FrozenErrorCardSnapshot = Object.freeze({ disposition: "silent" });

/**
 * Pure snapshot resolver (OCV5-1185 P0-4B): computes the frozen `_errorCardSnapshot`
 * without mutating `message`. Existing frozen snapshots stay immutable except for
 * the narrow sealed-failure `BOX_REPLAY_PENDING` upgrade rule.
 */
export function resolveErrorCardSnapshot(
  message: Readonly<ChatMessage>,
  messageOverride?: string,
): FrozenErrorCardSnapshot | undefined {
  const replaceStaleSoft =
    isSealedDispatchFailure(message) &&
    (isStaleSoftBoxReplaySnapshot(message._errorCardSnapshot) ||
      (message._errorCardSnapshot?.disposition === "silent" &&
        isBoxReplayPendingDetail(message.text, message._errorDetail)));
  if (message._errorCardSnapshot && !replaceStaleSoft) return message._errorCardSnapshot;
  if (typeof message._errorCode !== "string" || message._errorCode.length === 0) return undefined;
  if (isSilentTurnErrorCode(message._errorCode)) return SILENT_ERROR_SNAPSHOT;
  const presented = errorPresentation(
    message._errorCode,
    message.text,
    message._errorDetail,
    message.usage?.waived === true,
    {
      turnTapeComplete: message._turnTapeComplete,
      dispatchOutcome: message._dispatchOutcome,
    },
  );
  const override = typeof messageOverride === "string" && messageOverride.length > 0;
  if (presented.silent && !override) return SILENT_ERROR_SNAPSHOT;
  const tone: "red" | "yellow" =
    presented.waived || problemCardPresentation(message._errorCode, false) === "yellow"
      ? "yellow"
      : "red";
  const isUnwaivedAssistantEmptyNoReply =
    !override &&
    message._turnStatusRecord !== true &&
    !presented.waived &&
    (presented.code === "no_response" || presented.code === "phantom_turn");
  const title = isUnwaivedAssistantEmptyNoReply ? "这轮没有回复" : presented.title;
  const body = override
    ? messageOverride
    : isUnwaivedAssistantEmptyNoReply
      ? "模型没有生成新回复。可以在当前会话继续，已完成的调用按实际用量计费。"
      : presented.message;
  const fixedCopy = override || presented.fixedMessage || isUnwaivedAssistantEmptyNoReply;
  const rawUserError = fixedCopy ? undefined : readUserError(message._userError);
  const userError =
    rawUserError && !(rawUserError.code === "unexpected_error" && isRemoteCapacityExhaustedCode(presented.code))
      ? rawUserError
      : undefined;
  const catalog = fixedCopy
    ? {}
    : userError
      ? { userError }
      : { catalogCode: presented.code };
  return Object.freeze({
    disposition: "card" as const,
    tone,
    title,
    message: body,
    ...(presented.detail ? { detail: presented.detail } : {}),
    ...catalog,
  });
}

/**
 * Pure copy-on-write snapshot projection for a single `ChatMessage`.
 * Never mutates the caller's `ChatMessage` object in place.
 */
export function projectCommittedErrorCardSnapshot(
  message: Readonly<ChatMessage>,
  messageOverride?: string,
): { readonly message: ChatMessage; readonly disposition: "card" | "silent" | undefined } {
  const nextSnapshot = resolveErrorCardSnapshot(message, messageOverride);
  if (nextSnapshot === message._errorCardSnapshot) {
    return { message: message as ChatMessage, disposition: nextSnapshot?.disposition };
  }
  return {
    message: { ...(message as ChatMessage), _errorCardSnapshot: nextSnapshot },
    disposition: nextSnapshot?.disposition,
  };
}

/**
 * 第一次看到这条错误时写死展示。已有快照则原样返回，禁止按新错误码重算。
 * 静默终态写 `silent`，渲染器不出错误卡。对只读/已冻结消息零就地修改。
 */
export function commitErrorCardSnapshot(
  message: ChatMessage,
  messageOverride?: string,
): "card" | "silent" | undefined {
  const nextSnapshot = resolveErrorCardSnapshot(message, messageOverride);
  if (nextSnapshot !== message._errorCardSnapshot && !Object.isFrozen(message)) {
    message._errorCardSnapshot = nextSnapshot;
  }
  return nextSnapshot?.disposition;
}

/** 等自动恢复决定时挂起的错误卡(freezeErrorCardSnapshots 打的 _errorHeldForRecovery,尚未提交快照)。 */
export function isErrorCardHeld(message: Readonly<ChatMessage>): boolean {
  return message._errorHeldForRecovery === true && message._errorCardSnapshot?.disposition !== "card";
}

/**
 * OCV5-645:挂起的只是错误卡,不是这一行。模型已写出的部分回答照常显示(AssistantCard 只藏卡);
 * 否则恢复子轮拿不到结果时,用户连已生成的正文都看不到,快照只在本机,换设备后一直藏着。
 */
export function isErrorCardHeldWithAnswer(message: Readonly<ChatMessage>): boolean {
  return isErrorCardHeld(message) && !!errorPresentation(
    message._errorCode, message.text, message._errorDetail, message.usage?.waived === true,
  ).bodyText;
}

function collectRecoveringSourceIds(
  messages: readonly ChatMessage[],
  deferredClientMessageId?: string,
  activeRecoverySourceClientMessageIds?: ReadonlySet<string>,
): Set<string> {
  const recoveringSources = new Set<string>();
  if (deferredClientMessageId) recoveringSources.add(deferredClientMessageId);
  if (activeRecoverySourceClientMessageIds) {
    for (const sourceId of activeRecoverySourceClientMessageIds) {
      if (typeof sourceId === "string" && sourceId.length > 0) {
        recoveringSources.add(sourceId);
      }
    }
  }
  for (const message of messages) {
    if (
      message?.role === "user" &&
      message._automaticRecovery === true &&
      typeof message._recoveryOfClientMessageId === "string" &&
      message._recoveryOfClientMessageId.length > 0
    ) {
      recoveringSources.add(message._recoveryOfClientMessageId);
    }
  }
  return recoveringSources;
}

function projectSingleFrozenErrorRow(
  message: ChatMessage,
  recoveringSources: ReadonlySet<string>,
  cancelledClientMessageIds?: ReadonlySet<string>,
): ChatMessage {
  let next = message;
  if (next.role === "user" && recoveringSources.has(next.id) && next.status === "error") {
    next = { ...next, status: "sent" };
  }
  if (next._errorCardSnapshot?.disposition === "card") {
    if (next._errorHeldForRecovery !== undefined) {
      next = { ...next, _errorHeldForRecovery: undefined };
    }
    if (isSealedDispatchFailure(next) && isStaleSoftBoxReplaySnapshot(next._errorCardSnapshot)) {
      return projectCommittedErrorCardSnapshot(next).message;
    }
    return next;
  }
  if (
    next._errorCardSnapshot?.disposition === "silent" &&
    isSealedDispatchFailure(next) &&
    isBoxReplayPendingDetail(next.text, next._errorDetail)
  ) {
    return projectCommittedErrorCardSnapshot(next).message;
  }
  if (
    cancelledClientMessageIds &&
    typeof next._clientMessageId === "string" &&
    cancelledClientMessageIds.has(next._clientMessageId) &&
    next._errorCode
  ) {
    if (
      next._errorCardSnapshot?.disposition === "silent" &&
      next._errorHeldForRecovery === undefined
    ) {
      return next;
    }
    return { ...next, _errorCardSnapshot: SILENT_ERROR_SNAPSHOT, _errorHeldForRecovery: undefined };
  }
  if (
    typeof next._clientMessageId === "string" &&
    recoveringSources.has(next._clientMessageId) &&
    next._errorCode
  ) {
    return next._errorHeldForRecovery === true ? next : { ...next, _errorHeldForRecovery: true };
  }
  return projectCommittedErrorCardSnapshot(next).message;
}

/**
 * Strictly immutable copy-on-write error snapshot projection (OCV5-1185 P0-4B).
 * Never mutates either the input array or any caller `ChatMessage` object; returns
 * the exact `messages` reference when no row changed.
 */
export function projectFrozenErrorCardSnapshots(
  messages: readonly ChatMessage[],
  deferredClientMessageId?: string,
  cancelledClientMessageIds?: ReadonlySet<string>,
  activeRecoverySourceClientMessageIds?: ReadonlySet<string>,
): ChatMessage[] {
  const recoveringSources = collectRecoveringSourceIds(
    messages,
    deferredClientMessageId,
    activeRecoverySourceClientMessageIds,
  );
  let cloned: ChatMessage[] | null = null;
  for (let i = 0; i < messages.length; i += 1) {
    const current = messages[i]!;
    const projected = projectSingleFrozenErrorRow(
      current,
      recoveringSources,
      cancelledClientMessageIds,
    );
    if (projected !== current) {
      if (!cloned) cloned = messages.slice();
      cloned[i] = projected;
    }
  }
  return cloned ?? (messages as ChatMessage[]);
}

export function freezeErrorCardSnapshots(
  messages: readonly ChatMessage[],
  deferredClientMessageId?: string,
  cancelledClientMessageIds?: ReadonlySet<string>,
  activeRecoverySourceClientMessageIds?: ReadonlySet<string>,
): ChatMessage[] {
  const projected = projectFrozenErrorCardSnapshots(
    messages,
    deferredClientMessageId,
    cancelledClientMessageIds,
    activeRecoverySourceClientMessageIds,
  );
  if (projected === messages || Object.isFrozen(messages)) {
    return projected;
  }
  const target = messages as ChatMessage[];
  for (let i = 0; i < projected.length; i += 1) {
    const current = target[i]!;
    const next = projected[i]!;
    if (current === next) continue;
    if (Object.isFrozen(current)) {
      target[i] = next;
      continue;
    }
    if (current.status !== next.status) current.status = next.status;
    if (current._errorCardSnapshot !== next._errorCardSnapshot) {
      current._errorCardSnapshot = next._errorCardSnapshot;
    }
    if (current._errorHeldForRecovery !== next._errorHeldForRecovery) {
      current._errorHeldForRecovery = next._errorHeldForRecovery;
    }
    projected[i] = current;
  }
  return target;
}

/**
 * 轻量 markdown → 纯文本（"复制纯文本"用）。只剥常见标记，不追求完备：
 * 去围栏/行内 code 反引号、强调符、标题井号、列表符、引用符，链接取可见文字。
 */
export function stripMarkdown(md: string): string {
  if (!md) return "";
  return md
    .replace(/```[\s\S]*?```/g, (b) => b.replace(/```[^\n]*\n?/g, "").replace(/```$/, ""))
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$2")
    .trim();
}
