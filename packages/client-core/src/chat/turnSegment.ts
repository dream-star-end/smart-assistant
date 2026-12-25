/**
 * 「当前活跃段」判定 —— 任务归属当前轮的唯一收口。
 *
 * 定义:最后一条 user 消息**之后**的消息区间 = 当前 turn 的产出段(内容轴,而非
 * "是否在发送"的时间轴)。没有 user 消息(如 cron 推送会话)时整个消息流视为一段。
 *
 * 两个消费方必须共用本函数,不许各写一份(否则"HUD 判属当前轮 / transcript 判属历史"
 * 会出现语义分叉):
 *  - PinnedTaskTracker.extractLatestTodos:HUD 任务源只从该段提取 → 几十轮前的旧任务
 *    不会在下一轮无关提问时复活钉在输入框上;
 *  - MessageRenderer:仅该段(且本轮进行中)抑制 TodoWrite / structured plan 的 inline
 *    卡,历史段渲染只读卡 → 翻历史会话仍能看到当时的计划与完成状态。
 */
import { normalizeTurnErrorCode } from "@openclaude/protocol/turnErrorTaxonomy";
import { hasVisibleAssistantContent } from "../assistantVisibleContent";
import { currentTurnStartIndex } from "../turnBoundary";
import type { ChatMessage } from "./model";
import { registerStoppedNarrationSource } from "./stoppedNarrationSource";
import { errorPresentation } from "./render";
import {
  isRecoveryGiveUpMessage,
  resolveExplicitMessageTurnRoot,
  resolveTurnLineageParents,
  resolveTurnLineageRoot,
  selectCurrentTurnSettled,
} from "./turnAggregate";
import {
  EMPTY_COMPLETED_TURN_NOTICE,
  isLegacyVisibleFallbackPlaceholder,
  isSyntheticEmptyTurnNotice,
} from "./sanitizeChatMessages";

/** 当前活跃段的起始下标(最后一条 user 消息的下一条;无 user 消息 → 0)。 */
export { currentTurnStartIndex };

/**
 * 当前 turn 是否已收口(消息层终态证据版,委托 TurnAggregate 投影引擎)。
 */
export function currentTurnSettled(messages: ChatMessage[]): boolean {
  return selectCurrentTurnSettled(messages);
}

/** OCV5-390: one visible turn = the user's message plus every automatic recovery / 从断点继续 child
 * under it (their control user rows are hidden). Maps a row's owner id to that turn's root id. */
export function turnRecoveryParents(messages: readonly ChatMessage[]): Map<string, string> {
  return resolveTurnLineageParents(messages);
}

/** Resolve an owner id to its visible turn. `parents` comes from the full message list: the recovery
 * control user rows are filtered out before rendering, so the rendered rows cannot rebuild it. */
export function turnLineageRoot(
  messages: readonly ChatMessage[],
  parents?: ReadonlyMap<string, string>,
): (id: string) => string {
  return resolveTurnLineageRoot(messages, parents);
}

/**
 * OCV5-390: the action row (copy / like / dislike / more) sits once per turn, on its final answer
 * (turnFinalAssistantFlags). A turn that ended on an error has none: the text before that error is
 * often the line the model wrote before a tool, and the error card carries its own minimal row.
 * Layout (which text is the answer) stays with turnFinalAssistantFlags.
 */
export function turnRatingFlags(
  messages: readonly ChatMessage[],
  finals: readonly boolean[],
  parents?: ReadonlyMap<string, string>,
): boolean[] {
  const rootOf = resolveTurnLineageRoot(messages, parents);
  const flags = finals.slice();
  const finalOf = new Map<string, number>();
  finals.forEach((isFinal, i) => {
    const id = messages[i]?._clientMessageId;
    if (isFinal && typeof id === "string" && id) finalOf.set(rootOf(id), i);
  });
  const later = (a: number, b: number): boolean => {
    const sa = messages[a]?._orderSeq;
    const sb = messages[b]?._orderSeq;
    if (typeof sa === "number" && typeof sb === "number" && sa > 0 && sb > 0 && sa !== sb) return sa > sb;
    return a > b;
  };
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const failure =
      !!m &&
      (isRecoveryGiveUpMessage(m) ||
        (!!m._errorCode &&
          (m.role === "assistant" || (m._turnStatusRecord === true && m._dispatchTerminal === true))));
    if (!failure) continue;
    const ownerRoot = resolveExplicitMessageTurnRoot(m, rootOf);
    if (!ownerRoot) continue;
    const at = finalOf.get(ownerRoot);
    if (at !== undefined && later(i, at)) flags[at] = false;
  }
  return flags;
}

/**
 * 每条消息是否为其**所在轮次的末条 assistant 正文** —— 评价反馈行(ResponseRatingCard)
 * 唯一可见位。返回按 messages 下标对齐的布尔数组;非「轮末条 assistant 正文」行恒 false。
 *
 * 轮边界权威与 currentTurnStartIndex / coalesceTeam 的 anchorOf **同源**:**user 消息开启
 * 新轮**(client-authored、server 从不重排,最稳定的轮边界)。不另造第二套轮判定。
 *
 * 「assistant 正文」判定 = role==='assistant' 且有非空 text 且非 error(与 AssistantCard 挂载
 * 评价行的门控一致)。工具卡/思考卡/委派卡(agent-group)/user 行都不算正文 —— 一轮里穿插其间
 * 的它们不影响「谁是本轮末条」,故团队模式/thinking 分组下仍精准落在**队长最后一段文本回答**上。
 *
 * 每轮各自的末条都被标记(**不是**"全会话末条"):翻历史会话时每轮末条仍可补评;而一轮内模型
 * 产出的多段中间文本回复不再各自带一行"这条回复怎么样?",消除噪音(boss 07-11)。
 */
const orderTuple = (m: ChatMessage, index: number): [number, number, number] => [
  typeof m._orderSeq === "number" && Number.isSafeInteger(m._orderSeq) && m._orderSeq > 0
    ? m._orderSeq
    : 0,
  typeof m.ts === "number" && Number.isFinite(m.ts) ? m.ts : 0,
  index,
];
const tupleAfter = (a: [number, number, number], b: [number, number, number]): boolean =>
  a[0] > b[0] ||
  (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));


export function turnFinalAssistantFlags(messages: ChatMessage[],
  parents?: ReadonlyMap<string, string>): boolean[] {
  const flags = new Array<boolean>(messages.length).fill(false);
  const isBody = (m: ChatMessage | undefined): boolean =>
    !!m &&
    m.role === "assistant" &&
    !m.cronPush &&
    typeof m.text === "string" &&
    hasVisibleAssistantContent(m.text) &&
    !m._errorCode &&
    !isSyntheticEmptyTurnNotice(m) &&
    !isLegacyVisibleFallbackPlaceholder(m) &&
    // Process control 显式排除:它是终态存在证据，不是末条 assistant 正文，
    // 绝不挂评分卡。其正文尚未展开;展开后由真 tape 展开行(独立行)承接末条评分。
    !m._turnTapeProcess;
  const rootOf = turnLineageRoot(messages, parents);
  // Durable/live rows carry the exact user message id that owns their turn.
  // Grouping on it is independent of a temporarily polluted array order.
  const grouped = new Map<string, { index: number; tuple: [number, number, number] }>();
  // Rolling legacy rows have no _clientMessageId. Keep the user-boundary
  // fallback per array segment, but do not add a second rating when that
  // segment already contains a keyed body. Classify each body only once.
  let lastBody = -1;
  let segmentHasGroupedBody = false;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === "user") {
      // 轮边界:上一轮落幕 → 其最后记录的正文即该轮末条。
      if (lastBody >= 0 && !segmentHasGroupedBody) flags[lastBody] = true;
      lastBody = -1;
      segmentHasGroupedBody = false;
      continue; // user 行本身永不是正文。
    }
    if (!isBody(m)) continue;
    if (typeof m._clientMessageId !== "string" || !m._clientMessageId) {
      lastBody = i;
      continue;
    }
    segmentHasGroupedBody = true;
    const tuple = orderTuple(m, i);
    const owner = rootOf(m._clientMessageId);
    const previous = grouped.get(owner);
    if (!previous || tupleAfter(tuple, previous.tuple)) {
      grouped.set(owner, { index: i, tuple });
    }
  }
  if (lastBody >= 0 && !segmentHasGroupedBody) flags[lastBody] = true;
  for (const winner of grouped.values()) flags[winner.index] = true;
  clearStoppedNarrationFinals(messages, flags);
  return flags;
}

// Same roles as WORK_ROLES in ProcessDisclosure (not imported: cards → turnSegment would cycle).
const STEP_ROLES = new Set<ChatMessage["role"]>(["tool", "thinking", "plan", "agent-group", "delegate-progress"]);

function isUserStopCode(code: string | undefined): boolean {
  if (!code) return false;
  const normalized = normalizeTurnErrorCode(code);
  return normalized === "stopped" || normalized === "user_cancelled";
}

/** Whether `m` is the user's Stop: the live stop row, the tape segment it was stamped on, or the status record. */
function isUserStopRow(m: ChatMessage | undefined): boolean {
  return !!m && (m.role === "assistant" || m._turnStatusRecord === true) && isUserStopCode(m._errorCode);
}

/** [start, end) of the user turn that holds index `i` in array order (user row = boundary). */
function arraySegment(messages: readonly ChatMessage[], i: number): [number, number] {
  let start = i;
  while (start > 0 && messages[start - 1]?.role !== "user") start--;
  let end = i + 1;
  while (end < messages.length && messages[end]?.role !== "user") end++;
  return [start, end];
}

/**
 * OCV5-459: a turn the user stopped has no answer when work ran after its last text. That text was the
 * model's narration before a tool ("原始提示还在临时文件里，我直接看结尾…"); promoting it put a step
 * outside 已执行 N 个步骤 with its own timestamp. Text with nothing after it (stopped mid-answer) stays
 * the answer.
 */
function clearStoppedNarrationFinals(messages: readonly ChatMessage[], flags: boolean[]): void {
  for (let i = 0; i < flags.length; i++) {
    if (!flags[i]) continue;
    const [start, end] = arraySegment(messages, i);
    const segment = messages.slice(start, end);
    if (!segment.some(isUserStopRow)) continue;
    if (messages.slice(i + 1, end).some((m) => !!m && STEP_ROLES.has(m.role))) flags[i] = false;
  }
}

/**
 * OCV5-459: the tape stamps the user's Stop on the turn's last text segment. When the model kept
 * working after that text, the text is narration and belongs with the steps, while the stop status
 * belongs at the end of the turn. Split such a row into the narration (same id, so find-in-session
 * and hydration keep their anchor) and a text-less stop row (derived id, keeps usage and request ID)
 * placed after the turn's last row.
 *
 * The stop row keeps the turn's copy / more actions like any finished message (OCV5-459 r2): it carries
 * `_stopCopyText` = the turn's last text before the Stop (the stamped narration, or on the device that
 * pressed Stop, where the stop arrives as its own row, the last assistant text before it).
 */
function findLastPriorAssistantCopyText(
  messages: readonly ChatMessage[],
  start: number,
  stopIndex: number,
): string {
  for (let j = stopIndex - 1; j >= start; j--) {
    const row = messages[j];
    if (
      row?.role === "assistant" &&
      !row.cronPush &&
      !row._errorCode &&
      !isSyntheticEmptyTurnNotice(row) &&
      !isLegacyVisibleFallbackPlaceholder(row) &&
      (row.text ?? "").trim()
    ) {
      return row.text ?? "";
    }
  }
  return "";
}

export function splitStoppedNarration(messages: ChatMessage[]): ChatMessage[] {
  const moved = new Map<number, ChatMessage[]>();
  const replaced = new Map<number, ChatMessage>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role !== "assistant" || !isUserStopCode(m._errorCode)) continue;
    const narration = errorPresentation(m._errorCode, m.text, m._errorDetail, m.usage?.waived === true).bodyText;
    if (!narration) continue;
    const [, end] = arraySegment(messages, i);
    if (!messages.slice(i + 1, end).some((row) => !!row && STEP_ROLES.has(row.role))) continue;
    const {
      _errorCode: _code,
      _errorDetail: _detail,
      _errorCardSnapshot: _snapshot,
      error: _error,
      _isError: _isErr,
      usage: _usage,
      _turnKey: _key,
      ...rest
    } = m;
    replaced.set(i, { ...rest, text: narration });
    const stoppedAt = Math.max(...messages.slice(i, end).map((row) =>
      typeof row?.ts === "number" && Number.isFinite(row.ts) ? row.ts : 0));
    const stop: ChatMessage = {
      ...m,
      id: `${m.id}:stopped`,
      text: "",
      _stopCopyText: narration,
      ts: stoppedAt > 0 ? stoppedAt : m.ts,
      ...(m._timelineUnitKey ? { _timelineUnitKey: `${m._timelineUnitKey}:stopped` } : {}),
    };
    registerStoppedNarrationSource(stop, m);
    const at = end - 1;
    moved.set(at, [...(moved.get(at) ?? []), stop]);
  }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role !== "assistant" || !isUserStopCode(m._errorCode) || replaced.has(i)) continue;
    if (errorPresentation(m._errorCode, m.text, m._errorDetail, m.usage?.waived === true).bodyText) continue;
    const [start] = arraySegment(messages, i);
    const copy = findLastPriorAssistantCopyText(messages, start, i);
    if (copy) replaced.set(i, { ...m, _stopCopyText: copy });
  }
  if (replaced.size === 0) return messages;
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    out.push(replaced.get(i) ?? messages[i]!);
    const tail = moved.get(i);
    if (tail) out.push(...tail);
  }
  return out;
}

function stopRowAuthorityScore(m: ChatMessage): number {
  let score = 0;
  if (m._source === "server") score += 4;
  if (m._turnTapeComplete === true) score += 4;
  if (typeof m._turnTapeId === "string" && m._turnTapeId.length > 0) score += 2;
  if (m.usage) score += 2;
  if (typeof m.usage?.traceId === "string" && m.usage.traceId.length > 0) score += 1;
  return score;
}

/**
 * OCV5-1020: collapse duplicate user-stop rows within the same visible turn segment
 * (e.g. a server tape stop row plus a local replayed `outbound.error` stop row already
 * cached in local persistence). Keeps one canonical stop notice per turn: if a stop
 * row in the segment carries mid-answer body text, drop extra textless stop rows;
 * otherwise keep the highest-authority (server/tape/usage) textless stop row and
 * preserve `_stopCopyText` if only a dropped duplicate had it.
 */
export function deduplicateUserStopRows(messages: ChatMessage[]): ChatMessage[] {
  const drop = new Set<number>();
  const copyBackfill = new Map<number, string>();
  let segStart = 0;
  while (segStart < messages.length) {
    let segEnd = segStart + 1;
    while (segEnd < messages.length && messages[segEnd]?.role !== "user") segEnd += 1;
    let hasBodyStop = false;
    const textlessStopIndices: number[] = [];
    for (let i = segStart; i < segEnd; i += 1) {
      const m = messages[i];
      if (m?.role !== "assistant" || !isUserStopCode(m._errorCode)) continue;
      const bodyText = errorPresentation(
        m._errorCode,
        m.text,
        m._errorDetail,
        m.usage?.waived === true,
      ).bodyText;
      if (bodyText) hasBodyStop = true;
      else textlessStopIndices.push(i);
    }
    if (hasBodyStop) {
      for (const idx of textlessStopIndices) drop.add(idx);
    } else if (textlessStopIndices.length > 1) {
      let winner = textlessStopIndices[0]!;
      let bestScore = stopRowAuthorityScore(messages[winner]!);
      for (let k = 1; k < textlessStopIndices.length; k += 1) {
        const idx = textlessStopIndices[k]!;
        const score = stopRowAuthorityScore(messages[idx]!);
        if (score >= bestScore) {
          winner = idx;
          bestScore = score;
        }
      }
      let fallbackCopy = messages[winner]?._stopCopyText;
      for (const idx of textlessStopIndices) {
        if (idx === winner) continue;
        if (!fallbackCopy && messages[idx]?._stopCopyText) {
          fallbackCopy = messages[idx]!._stopCopyText;
        }
        drop.add(idx);
      }
      if (!messages[winner]?._stopCopyText && fallbackCopy) {
        copyBackfill.set(winner, fallbackCopy);
      }
    }
    segStart = segEnd;
  }
  if (drop.size === 0) return messages;
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (drop.has(i)) continue;
    const m = messages[i]!;
    const copy = copyBackfill.get(i);
    out.push(copy ? { ...m, _stopCopyText: copy } : m);
  }
  return out;
}

function followsInTimeline(a: ChatMessage, ai: number, b: ChatMessage, bi: number): boolean {
  const ao = a._turnTapeOrdinal ?? a._recordOrdinal;
  const bo = b._turnTapeOrdinal ?? b._recordOrdinal;
  if (a._turnTapeId && a._turnTapeId === b._turnTapeId &&
    typeof ao === "number" && typeof bo === "number" && ao !== bo) return ao > bo;
  return tupleAfter(orderTuple(a, ai), orderTuple(b, bi));
}

/** View-only: input predictions belong to the Composer. Keep the terminal aggregate usage on the
 * visible answer, while preserving its own call usage, identity and immutable tape coordinates.
 * Raw rows remain untouched for persistence, recovery/terminal evidence and input prediction. */
export function projectVisibleAssistantRows(messages: ChatMessage[],
  parents?: ReadonlyMap<string, string>): ChatMessage[] {
  // Only hidden control rows need an owner lookup and a second final-answer
  // pass. The downstream renderer computes its own flags after projection.
  const controls: number[] = [];
  messages.forEach((message, index) => {
    if (message.role !== "assistant" || message._errorCode || message.error ||
      message._payloadDeferred || message._turnStatusRecord || message._dispatchTerminal ||
      message._turnTapeProcess || hasVisibleAssistantContent(message.text) || !message.text.trim()) return;
    controls.push(index);
  });
  if (controls.length === 0) return messages.slice();
  const finalFlags = turnFinalAssistantFlags(messages, parents);
  const rootOf = turnLineageRoot(messages, parents);
  let segment = "head";
  const ownerKeys = messages.map((message) => {
    if (message.role === "user") segment = message.id;
    return message._clientMessageId ? rootOf(message._clientMessageId) : segment;
  });
  const finalByOwner = new Map<string, number>();
  finalFlags.forEach((isFinal, index) => {
    if (isFinal) finalByOwner.set(ownerKeys[index]!, index);
  });
  const projected = messages.slice();
  const hidden = new Set<number>();
  const latestUsage = new Map<number, number>();
  const latestTruncation = new Map<number, number>();
  const noticeByOwner = new Map<string, number>();
  controls.forEach((index) => {
    const message = messages[index]!;
    const answerIndex = finalByOwner.get(ownerKeys[index]!);
    if (answerIndex === undefined) {
      // A streamed prefix is not proof that the turn ended without an answer.
      // Keep the raw control for Composer, replay and billing; only project a
      // notice for a sealed, otherwise empty turn, never a replacement answer.
      if (!message._turnTapeComplete && !message.completedAt) return;
      const owner = ownerKeys[index]!;
      const previous = noticeByOwner.get(owner);
      if (previous === undefined || followsInTimeline(message, index, messages[previous]!, previous)) {
        noticeByOwner.set(owner, index);
      }
      return;
    }
    hidden.add(index);
    if (!followsInTimeline(message, index, messages[answerIndex]!, answerIndex)) return;
    if (message.usage) {
      const previous = latestUsage.get(answerIndex);
      if (previous === undefined || followsInTimeline(message, index, messages[previous]!, previous)) {
        latestUsage.set(answerIndex, index);
      }
    }
    if (message._truncated) {
      const previous = latestTruncation.get(answerIndex);
      if (previous === undefined || followsInTimeline(message, index, messages[previous]!, previous)) {
        latestTruncation.set(answerIndex, index);
      }
    }
  });
  if (noticeByOwner.size) {
    messages.forEach((row, index) => {
      if (row.role !== "assistant" && !row._turnStatusRecord) return;
      if (row._turnStatusRecord || row._errorCode || row.error || row._userError || row._isError ||
          row._truncated || row._payloadDeferred || row._automaticRecoveryDecisionPending ||
          row.cronPush || isSyntheticEmptyTurnNotice(row) ||
          (row._dispatchOutcome && row._dispatchOutcome !== "completed")) {
        noticeByOwner.delete(ownerKeys[index]!);
      }
    });
    for (const index of noticeByOwner.values()) {
      projected[index] = { ...messages[index]!, text: EMPTY_COMPLETED_TURN_NOTICE };
    }
  }
  for (const [answerIndex, sourceIndex] of latestUsage) {
    const answer = projected[answerIndex]!;
    projected[answerIndex] = { ...answer, usage: { ...answer.usage, ...messages[sourceIndex]!.usage } };
  }
  for (const [answerIndex, sourceIndex] of latestTruncation) {
    projected[answerIndex] = { ...projected[answerIndex]!, _truncated: messages[sourceIndex]!._truncated };
  }
  return projected.filter((_, index) => !hidden.has(index));
}

export function explicitRowTurnRoot(
  message: ChatMessage | undefined,
  rootOf: (id: string) => string,
): string | undefined {
  return resolveExplicitMessageTurnRoot(message, rootOf);
}
