import { normalizeTurnErrorCode } from "@openclaude/protocol/turnErrorTaxonomy";
import { hasVisibleAssistantContent } from "../../lib/assistantVisibleContent";
import type { ChatMessage } from "../../lib/chat/model";
import { collectRecoveredTurnStatusRecordIds } from "../../lib/chat/manualTaskContinuation";
import { returnStrayRowsToOwnerTurn } from "../../lib/chat/order";
import { isRecoveryControlUserTurn, isSilentTurnErrorCode } from "../../lib/chat/pure";
import {
  collectAutomaticRecoveredSourceIds,
  collectUnpresentedRecoveryOwners,
} from "../../lib/chat/recoveryFailureOutlet";
import {
  collectResolvedDispatchTurnIds,
  collectTurnStatusRecordTurnIds,
  isErrorCardHeld,
  isErrorCardHeldWithAnswer,
  isErrorCardSupersededByTurnStatus,
  isRedundantRuntimeEnvelope,
  isTurnStatusSuppressedByTape,
  messageKind,
} from "../../lib/chat/render";
import {
  isRenderableChatMessage,
  isSyntheticEmptyTurnNotice,
  sanitizeChatMessages,
} from "../../lib/chat/sanitizeChatMessages";
import { readUserError } from "../../lib/userErrorView";
import { projectDetachedTerminals } from "./detachedTerminals";
import {
  collectSuppressedContextRebuiltIds,
  deduplicateAdjacentContextRebuiltDividers,
  reconcileRecoveryGiveUp,
} from "./recoveryTimelineReconcile";
import {
  deduplicateUserStopRows,
  projectVisibleAssistantRows,
  splitStoppedNarration,
  turnLineageRoot,
  turnRecoveryParents,
} from "../../lib/chat/turnSegment";

function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

interface CachedMessageTextStamps {
  text: string | null | undefined;
  textStamp: string;
  output: string | null | undefined;
  outputStamp: string;
  partialJson: string | null | undefined;
  partialJsonStamp: string;
  summary: string | null | undefined;
  summaryStamp: string;
  recoverySkippedNotice: string | null | undefined;
  recoverySkippedNoticeStamp: string;
}

const messageTextStampCache = new WeakMap<ChatMessage, CachedMessageTextStamps>();
const LONG_TEXT_STAMP_RING_SIZE = 256;
const longTextStampRing = new Map<string, string>();

function computeTextStamp(text: string | null | undefined): string {
  if (!text) return "0";
  const len = text.length;
  if (len >= 64) {
    const hit = longTextStampRing.get(text);
    if (hit !== undefined) return hit;
  }
  let hash = 2166136261;
  for (let i = 0; i < len; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const stamp = `${len}:${(hash >>> 0).toString(36)}`;
  if (len >= 64) {
    if (longTextStampRing.size >= LONG_TEXT_STAMP_RING_SIZE) {
      const oldest = longTextStampRing.keys().next().value;
      if (oldest !== undefined) longTextStampRing.delete(oldest);
    }
    longTextStampRing.set(text, stamp);
  }
  return stamp;
}

function getMessageTextStamps(m: ChatMessage): CachedMessageTextStamps {
  let cached = messageTextStampCache.get(m);
  if (!cached) {
    cached = {
      text: m.text,
      textStamp: computeTextStamp(m.text),
      output: m.output,
      outputStamp: computeTextStamp(m.output),
      partialJson: m.partialJson,
      partialJsonStamp: computeTextStamp(m.partialJson),
      summary: m.summary,
      summaryStamp: computeTextStamp(m.summary),
      recoverySkippedNotice: m._recoverySkippedNotice,
      recoverySkippedNoticeStamp: computeTextStamp(m._recoverySkippedNotice),
    };
    messageTextStampCache.set(m, cached);
    return cached;
  }
  if (cached.text !== m.text) {
    cached.text = m.text;
    cached.textStamp = computeTextStamp(m.text);
  }
  if (cached.output !== m.output) {
    cached.output = m.output;
    cached.outputStamp = computeTextStamp(m.output);
  }
  if (cached.partialJson !== m.partialJson) {
    cached.partialJson = m.partialJson;
    cached.partialJsonStamp = computeTextStamp(m.partialJson);
  }
  if (cached.summary !== m.summary) {
    cached.summary = m.summary;
    cached.summaryStamp = computeTextStamp(m.summary);
  }
  if (cached.recoverySkippedNotice !== m._recoverySkippedNotice) {
    cached.recoverySkippedNotice = m._recoverySkippedNotice;
    cached.recoverySkippedNoticeStamp = computeTextStamp(m._recoverySkippedNotice);
  }
  return cached;
}

type ProjectionFields = (string | number | boolean | null | undefined)[];

// Keep one field order for the public compact fingerprint and the streaming
// prefix check. The latter records primitives, not mutable nested objects, and
// compares actual strings instead of sampling or serializing them on every delta.
function writeProjectionFields(m: ChatMessage, fields: ProjectionFields, compact: boolean): void {
  let i = 0;
  const stamps = compact ? getMessageTextStamps(m) : null;
  fields[i++] = compact ? String(m.id) : m.id;
  fields[i++] = compact ? String(m.role) : m.role;
  fields[i++] = stamps ? stamps.textStamp : m.text;
  fields[i++] = stamps ? stamps.outputStamp : m.output;
  fields[i++] = stamps ? stamps.partialJsonStamp : m.partialJson;
  fields[i++] = stamps ? stamps.summaryStamp : m.summary;
  fields[i++] = m.status;
  fields[i++] = m.toolUseId;
  // A live board can open in place without changing the row id, text or completion flag.
  fields[i++] = compact && m._swarmSnapshot
    ? `${m._completed ? 1 : 0}:${m._swarmSnapshot.revision}`
    : m._completed ? 1 : 0;
  fields[i++] = m._errorCode;
  fields[i++] = m._userError?.code;
  fields[i++] = m._emptyTurn ? 1 : 0;
  fields[i++] = m._errorHeldForRecovery ? 1 : 0;
  fields[i++] = m._hideUnpublishedFallback ? 1 : 0;
  fields[i++] = m._errorCardSnapshot?.disposition;
  fields[i++] = stamps ? stamps.recoverySkippedNoticeStamp : m._recoverySkippedNotice;
  fields[i++] = m._recoverySkippedReason;
  fields[i++] = m._resolved ? 1 : 0;
  fields[i++] = m._behavior;
  fields[i++] = m._turnStatusRecord ? 1 : 0;
  fields[i++] = m._recoveryOfClientMessageId;
  fields[i++] = m._automaticRecovery ? 1 : 0;
  fields[i++] = m._clientMessageId;
  if (compact) {
    fields[i++] = m.role === "assistant" && (m._errorCode || m._errorCardSnapshot || m.usage?.waived)
      ? `${m._turnTapeComplete ? 1 : 0}:${m._turnTapeId ?? ""}:${m._turnKey ?? ""}`
      : "";
  } else {
    fields[i++] = m._turnTapeComplete;
    fields[i++] = m._turnTapeId;
    fields[i++] = m._turnKey;
    fields[i++] = m._turnOwnerId;
    fields[i++] = m._orderSeq;
    fields[i++] = Boolean(m._contextCompaction);
  }
  fields[i++] = m._timelineUnitKey;
  fields[i++] = m._payloadDeferred ? 1 : 0;
  fields[i++] = m._timelineAuxiliary;
  fields[i++] = m._turnTapeProcess ? 1 : 0;
  fields[i++] = m.entries?.length ?? 0;
  fields[i++] = m.childBlocks?.length ?? 0;
  fields[i++] = m.completedAt ?? 0;
  fields[i++] = m.ts ?? 0;
  fields[i++] = m.usage?.costCredits;
  fields[i++] = m.usage?.waived ? 1 : 0;
  fields[i++] = m.usage?.traceId;
  fields[i++] = m._callUsage?.usage?.totalTokens;
}

function snapshotProjectionFields(m: ChatMessage): ProjectionFields {
  const fields: ProjectionFields = [];
  writeProjectionFields(m, fields, false);
  return fields;
}

/** Fallback for callers without a publication revision. Preserve its compact wire format. */
export function timelineMessagesFingerprint(messages: readonly ChatMessage[]): string {
  const len = messages.length;
  if (len === 0) return "0";
  const parts: string[] = [String(len)];
  const fields: ProjectionFields = [];
  for (let i = 0; i < len; i += 1) {
    const m = messages[i];
    if (m) writeProjectionFields(m, fields, true);
    parts.push(m ? fields.join("|") : "null");
  }
  return parts.join("\u0002");
}

export type TimelineProjection = {
  safeMessages: ChatMessage[];
  renderableMessages: ChatMessage[];
  turnLineageParents: Map<string, string>;
  failureIsPresentedBelow: (message: ChatMessage) => boolean;
};

function isDisplayedAssistantErrorRow(message: ChatMessage): boolean {
  if (typeof message._errorCode !== "string" || message._errorCode.length === 0) return false;
  if (isErrorCardHeld(message)) return false;
  const normalized = normalizeTurnErrorCode(message._errorCode);
  if (normalized === "stopped" || normalized === "user_cancelled") return true;
  const disposition = message._errorCardSnapshot?.disposition;
  const isSilent =
    disposition === "silent" || (disposition !== "card" && isSilentTurnErrorCode(normalized));
  if (!isSilent) return true;
  return Boolean(message._recoverySkippedNotice || (message.text ?? "").trim());
}

function isSubstantiveTurnOutcomeRow(message: ChatMessage): boolean {
  if (message._hideUnpublishedFallback === true) return false;
  if (message._turnStatusRecord === true) return true;
  if (message.role !== "assistant" || isSyntheticEmptyTurnNotice(message)) return false;
  if (typeof message._errorCode === "string" && message._errorCode.length > 0) {
    return isDisplayedAssistantErrorRow(message);
  }
  if (readUserError(message._userError) !== undefined) return true;
  if (message._payloadDeferred === true || Boolean(message._truncated)) return true;
  return typeof message.text === "string" && hasVisibleAssistantContent(message.text);
}

function suppressRedundantEmptyTurnNotices(
  messages: ChatMessage[],
  parents: ReadonlyMap<string, string>,
): ChatMessage[] {
  if (!messages.some(isSyntheticEmptyTurnNotice)) return messages;
  const rootOf = turnLineageRoot(messages, parents);
  let segment = "head";
  const ownerKeys = messages.map((message) => {
    if (message.role === "user") {
      segment = rootOf(message.id);
      return segment;
    }
    const explicit =
      (typeof message._turnOwnerId === "string" && message._turnOwnerId) ||
      (typeof message._clientMessageId === "string" && message._clientMessageId) ||
      (typeof message._emptyTurnTargetMsgId === "string" && message._emptyTurnTargetMsgId) ||
      undefined;
    return explicit ? rootOf(explicit) : segment;
  });
  const turnsWithSubstantiveOutcome = new Set<string>();
  for (let i = 0; i < messages.length; i += 1) {
    if (isSubstantiveTurnOutcomeRow(messages[i]!)) {
      turnsWithSubstantiveOutcome.add(ownerKeys[i]!);
    }
  }
  if (turnsWithSubstantiveOutcome.size === 0) return messages;
  const filtered = messages.filter(
    (message, index) =>
      !(isSyntheticEmptyTurnNotice(message) && turnsWithSubstantiveOutcome.has(ownerKeys[index]!)),
  );
  return filtered.length === messages.length ? messages : filtered;
}

function isSuppressedRecoveredErrorRow(
  m: ChatMessage,
  recoveredSourceIds: ReadonlySet<string>,
  manuallyContinuedSourceIds: ReadonlySet<string>,
): boolean {
  if (m.role !== "assistant" || !m._errorCode || typeof m._clientMessageId !== "string") {
    return false;
  }
  if (!recoveredSourceIds.has(m._clientMessageId) || isErrorCardHeldWithAnswer(m)) return false;
  return (
    m._errorCardSnapshot?.disposition !== "card" ||
    manuallyContinuedSourceIds.has(m._clientMessageId)
  );
}

function isInvisibleSilentAssistantErrorRow(m: ChatMessage): boolean {
  if (m.role !== "assistant" || !m._errorCode || m._payloadDeferred === true) return false;
  if (isDisplayedAssistantErrorRow(m) || isErrorCardHeldWithAnswer(m)) return false;
  if (m.cronPush || m._emptyTurn || m._truncated) return false;
  const speakerId = (m.agentId || m._delegateAgentId || "").trim();
  if (speakerId && speakerId !== "main") return false;
  const positiveCharge =
    m.usage?.waived !== true &&
    Boolean(m.usage?.costCredits) &&
    /^\d+$/.test(m.usage?.costCredits ?? "") &&
    m.usage?.costCredits !== "0";
  return !positiveCharge;
}

/**
 * System rows that `SystemCard` suppresses (empty text or silent automatic
 * context compaction receipts) must not mount zero-height virtual shells.
 */
export function isSilentSystemMessage(m: ChatMessage): boolean {
  if (m._genPlaceholder || m._payloadDeferred || m._turnStatusRecord) return false;
  if (messageKind(m) !== "system") return false;
  if (!m.text) return true;
  if (m._contextCompaction) {
    const isManual =
      (typeof m.id === "string" && m.id.includes("-rcompact:")) ||
      !m.text.includes("已自动整理");
    if (!isManual) return true;
  }
  return false;
}

function isRenderableProjectedRow(
  m: ChatMessage,
  opts: {
    recoveredSourceIds: ReadonlySet<string>;
    manuallyContinuedSourceIds: ReadonlySet<string>;
    recoveredStatusRecordIds: ReadonlySet<string>;
    suppressedByGiveUpIds: ReadonlySet<string>;
    suppressedContextRebuiltIds: ReadonlySet<string>;
    resolvedDispatchTurnIds: Set<string>;
    statusRecordTurnIds: Set<string>;
  },
): boolean {
  if ((m as ChatMessage & { _historyProjection?: unknown })._historyProjection) return false;
  if (m._hideUnpublishedFallback === true) return false;
  if (typeof m.id !== "string" || m.id.startsWith("projection-") || m.id.startsWith("oc-dispatch-err:")) {
    return false;
  }
  if (m._turnTapeProcess === true || m._timelineAuxiliary !== undefined || m.role === "runtime-event") {
    return false;
  }
  if (isRecoveryControlUserTurn(m)) return false;
  if (opts.suppressedByGiveUpIds.has(m.id) || opts.suppressedContextRebuiltIds.has(m.id)) {
    return false;
  }
  if (isSuppressedRecoveredErrorRow(m, opts.recoveredSourceIds, opts.manuallyContinuedSourceIds)) {
    return false;
  }
  if (isErrorCardHeld(m) && !isErrorCardHeldWithAnswer(m)) return false;
  if (isInvisibleSilentAssistantErrorRow(m)) return false;
  if (isSilentSystemMessage(m)) return false;
  return (
    !isRedundantRuntimeEnvelope(m) &&
    !opts.recoveredStatusRecordIds.has(m.id) &&
    !isTurnStatusSuppressedByTape(m, opts.resolvedDispatchTurnIds) &&
    !isErrorCardSupersededByTurnStatus(m, opts.statusRecordTurnIds)
  );
}

const PROJECTION_CACHE_MAX_SESSIONS = 4;

type CachedTailProjection = {
  inputLen: number;
  refs: (ChatMessage | undefined)[];
  stamps: (ProjectionFields | null)[];
  tailId: string;
  tailRole: ChatMessage["role"];
  tailStatus: ChatMessage["status"];
  tailCompleted: boolean | undefined;
  tailClientMessageId: string | undefined;
  tailTurnOwnerId: string | undefined;
  tailOrderSeq: number | undefined;
  tailUsage: ChatMessage["usage"];
  tailInputJson: ChatMessage["inputJson"];
  tailHasVisibleContent: boolean;
  tailSafeAtEnd: boolean;
  tailRenderableAtEnd: boolean;
  lastTurnOwnerId: string | undefined;
  lastTurnHasNoStopRow: boolean;
  lastTurnHasNoSyntheticEmpty: boolean;
  lastTurnHasNoErrorRow: boolean;
  projection: TimelineProjection;
};

const projectionTailCache = new Map<string, CachedTailProjection>();

function isCleanStreamingTailRow(m: ChatMessage | undefined): m is ChatMessage {
  if (!m || !isRenderableChatMessage(m)) return false;
  if (m.role !== "assistant" && m.role !== "thinking" && m.role !== "tool") return false;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (m.id.startsWith("projection-") || m.id.startsWith("oc-dispatch-err:") || m.id.startsWith("visible-fallback:")) {
    return false;
  }
  if ((m as ChatMessage & { _historyProjection?: unknown })._historyProjection) return false;
  if (
    m._errorCode ||
    m._userError ||
    m._emptyTurn ||
    m._errorHeldForRecovery ||
    m._hideUnpublishedFallback ||
    m._turnStatusRecord ||
    m._payloadDeferred ||
    m._timelineAuxiliary !== undefined ||
    m._turnTapeProcess ||
    m.cronPush ||
    m._truncated ||
    m._recoverySkippedNotice ||
    m._errorCardSnapshot
  ) {
    return false;
  }
  if (m.role === "assistant" && isSyntheticEmptyTurnNotice(m)) return false;
  return true;
}

function analyzeLastTurnSegment(safeMessages: readonly ChatMessage[]): {
  lastTurnOwnerId: string | undefined;
  lastTurnHasNoStopRow: boolean;
  lastTurnHasNoSyntheticEmpty: boolean;
  lastTurnHasNoErrorRow: boolean;
} {
  let start = safeMessages.length;
  for (let i = safeMessages.length - 1; i >= 0; i -= 1) {
    if (safeMessages[i]?.role === "user") {
      start = i;
      break;
    }
  }
  const owner = start < safeMessages.length ? safeMessages[start]?.id : undefined;
  let hasStop = false;
  let hasSyntheticEmpty = false;
  let hasError = false;
  for (let i = start < safeMessages.length ? start : 0; i < safeMessages.length; i += 1) {
    const m = safeMessages[i];
    if (!m) continue;
    if (m._errorCode) {
      hasError = true;
      const norm = normalizeTurnErrorCode(m._errorCode);
      if (norm === "stopped" || norm === "user_cancelled") hasStop = true;
    }
    if (m._userError || m._turnStatusRecord) hasError = true;
    if (isSyntheticEmptyTurnNotice(m)) hasSyntheticEmpty = true;
  }
  return {
    lastTurnOwnerId: owner,
    lastTurnHasNoStopRow: !hasStop,
    lastTurnHasNoSyntheticEmpty: !hasSyntheticEmpty,
    lastTurnHasNoErrorRow: !hasError,
  };
}

function prefixStampsMatch(
  messages: readonly ChatMessage[],
  refs: readonly (ChatMessage | undefined)[],
  stamps: readonly (ProjectionFields | null)[],
  count: number,
): boolean {
  // One scratch array for the entire publication. Never mutate a cached stamp:
  // a mismatch must still trigger a full projection using the old prefix.
  const fields: ProjectionFields = [];
  for (let i = 0; i < count; i += 1) {
    const m = messages[i];
    if (m !== refs[i]) return false;
    if (!m) continue;
    const saved = stamps[i];
    if (!saved) return false;
    writeProjectionFields(m, fields, false);
    for (let j = 0; j < fields.length; j += 1) {
      if (fields[j] !== saved[j]) return false;
    }
  }
  return true;
}

function tryProjectTailFastPath(
  messages: readonly ChatMessage[],
  sessionId: string | undefined,
): TimelineProjection | null {
  const cacheKey = sessionId ?? "";
  const cached = projectionTailCache.get(cacheKey);
  const len = messages.length;
  if (!cached || len === 0) return null;

  // Case 1: In-place streaming delta on the final active assistant/thinking/tool row.
  if (len === cached.inputLen && cached.tailSafeAtEnd && cached.tailRenderableAtEnd) {
    const tail = messages[len - 1];
    if (
      isCleanStreamingTailRow(tail) &&
      tail.id === cached.tailId &&
      tail.role === cached.tailRole &&
      tail.status === cached.tailStatus &&
      tail._completed === cached.tailCompleted &&
      tail._clientMessageId === cached.tailClientMessageId &&
      tail._turnOwnerId === cached.tailTurnOwnerId &&
      tail._orderSeq === cached.tailOrderSeq &&
      tail.usage === cached.tailUsage &&
      tail.inputJson === cached.tailInputJson &&
      (tail.role !== "assistant" ||
        (cached.lastTurnHasNoStopRow &&
          cached.tailHasVisibleContent &&
          Boolean(tail.text && hasVisibleAssistantContent(tail.text)))) &&
      prefixStampsMatch(messages, cached.refs, cached.stamps, len - 1)
    ) {
      const nextSafe = cached.projection.safeMessages.slice();
      nextSafe[nextSafe.length - 1] = tail;
      const nextRenderable = cached.projection.renderableMessages.slice();
      nextRenderable[nextRenderable.length - 1] = tail;
      const nextProjection: TimelineProjection = {
        safeMessages: nextSafe,
        renderableMessages: nextRenderable,
        turnLineageParents: cached.projection.turnLineageParents,
        failureIsPresentedBelow: cached.projection.failureIsPresentedBelow,
      };
      cached.refs[len - 1] = tail;
      cached.stamps[len - 1] = snapshotProjectionFields(tail);
      cached.projection = nextProjection;
      return nextProjection;
    }
  }

  // Case 2: Clean streaming tail append of a new thinking/tool step in the same active turn.
  if (
    len === cached.inputLen + 1 &&
    cached.lastTurnHasNoStopRow &&
    cached.lastTurnHasNoSyntheticEmpty &&
    cached.lastTurnHasNoErrorRow
  ) {
    const tail = messages[len - 1];
    if (
      isCleanStreamingTailRow(tail) &&
      (tail.role === "thinking" || tail.role === "tool") &&
      tail._turnOwnerId === undefined &&
      (!tail._clientMessageId || tail._clientMessageId === cached.lastTurnOwnerId) &&
      prefixStampsMatch(messages, cached.refs, cached.stamps, cached.inputLen)
    ) {
      const nextSafe = [...cached.projection.safeMessages, tail];
      const nextRenderable = [...cached.projection.renderableMessages, tail];
      const nextProjection: TimelineProjection = {
        safeMessages: nextSafe,
        renderableMessages: nextRenderable,
        turnLineageParents: cached.projection.turnLineageParents,
        failureIsPresentedBelow: cached.projection.failureIsPresentedBelow,
      };
      cached.inputLen = len;
      cached.refs.push(tail);
      cached.stamps.push(snapshotProjectionFields(tail));
      cached.tailId = tail.id;
      cached.tailRole = tail.role;
      cached.tailStatus = tail.status;
      cached.tailCompleted = tail._completed;
      cached.tailClientMessageId = tail._clientMessageId;
      cached.tailTurnOwnerId = tail._turnOwnerId;
      cached.tailOrderSeq = tail._orderSeq;
      cached.tailUsage = tail.usage;
      cached.tailInputJson = tail.inputJson;
      cached.tailHasVisibleContent = false;
      cached.tailSafeAtEnd = true;
      cached.tailRenderableAtEnd = true;
      cached.projection = nextProjection;
      return nextProjection;
    }
  }

  return null;
}

function storeTailProjectionCache(
  messages: readonly ChatMessage[],
  sessionId: string | undefined,
  projection: TimelineProjection,
): void {
  const cacheKey = sessionId ?? "";
  if (messages.length === 0) {
    projectionTailCache.delete(cacheKey);
    return;
  }
  const tail = messages[messages.length - 1];
  const refs = new Array<ChatMessage | undefined>(messages.length);
  const stamps = new Array<ProjectionFields | null>(messages.length);
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    refs[i] = m;
    stamps[i] = m ? snapshotProjectionFields(m) : null;
  }
  const safeLast = projection.safeMessages[projection.safeMessages.length - 1];
  const renderableLast = projection.renderableMessages[projection.renderableMessages.length - 1];
  const lastTurn = analyzeLastTurnSegment(projection.safeMessages);
  if (projectionTailCache.has(cacheKey)) {
    projectionTailCache.delete(cacheKey);
  } else if (projectionTailCache.size >= PROJECTION_CACHE_MAX_SESSIONS) {
    const oldest = projectionTailCache.keys().next().value;
    if (oldest !== undefined) projectionTailCache.delete(oldest);
  }
  projectionTailCache.set(cacheKey, {
    inputLen: messages.length,
    refs,
    stamps,
    tailId: tail?.id ?? "",
    tailRole: tail?.role ?? "system",
    tailStatus: tail?.status,
    tailCompleted: tail?._completed,
    tailClientMessageId: tail?._clientMessageId,
    tailTurnOwnerId: tail?._turnOwnerId,
    tailOrderSeq: tail?._orderSeq,
    tailUsage: tail?.usage,
    tailInputJson: tail?.inputJson,
    tailHasVisibleContent:
      tail?.role === "assistant" && Boolean(tail.text && hasVisibleAssistantContent(tail.text)),
    tailSafeAtEnd: Boolean(tail && safeLast && safeLast.id === tail.id),
    tailRenderableAtEnd: Boolean(tail && renderableLast && renderableLast.id === tail.id),
    lastTurnOwnerId: lastTurn.lastTurnOwnerId,
    lastTurnHasNoStopRow: lastTurn.lastTurnHasNoStopRow,
    lastTurnHasNoSyntheticEmpty: lastTurn.lastTurnHasNoSyntheticEmpty,
    lastTurnHasNoErrorRow: lastTurn.lastTurnHasNoErrorRow,
    projection,
  });
}

/**
 * Pure sanitization, recovery-lineage resolution, and renderable-row projection
 * for MessageList. Extracted from MessageRenderer.tsx so it can be cleanly
 * memoized and keep MessageRenderer within its file-size ceiling.
 */
export function projectTimelineMessages(
  messages: ChatMessage[],
  sessionId: string | undefined,
): TimelineProjection {
  const fastHit = tryProjectTailFastPath(messages, sessionId);
  if (fastHit) return fastHit;

  const safeMessages = sanitizeChatMessages(messages, sessionId);
  const resolvedDispatchTurnIds = collectResolvedDispatchTurnIds(safeMessages);
  const statusRecordTurnIds = collectTurnStatusRecordTurnIds(safeMessages, resolvedDispatchTurnIds);
  const recoveredStatusRecordIds = collectRecoveredTurnStatusRecordIds(safeMessages);
  const recoveredSourceIds = new Set(
    safeMessages
      .filter(isRecoveryControlUserTurn)
      .map((message) => message._recoveryOfClientMessageId)
      .filter(isNonEmptyId),
  );
  const automaticRecoveredSourceIds = collectAutomaticRecoveredSourceIds(safeMessages);
  const childErrorIds = new Set(
    safeMessages
      .filter((message) => message.role === "assistant" && !!message._errorCode)
      .map((message) => message._clientMessageId)
      .filter(isNonEmptyId),
  );
  const manuallyContinuedSourceIds = new Set(
    safeMessages
      .filter(
        (message) =>
          isRecoveryControlUserTurn(message) &&
          message._automaticRecovery !== true &&
          (message.status !== "error" || childErrorIds.has(message.id)),
      )
      .map((message) => message._recoveryOfClientMessageId)
      .filter(isNonEmptyId),
  );
  const turnLineageParents = turnRecoveryParents(safeMessages);
  const rootOf = turnLineageRoot(safeMessages, turnLineageParents);
  const giveUpRec = reconcileRecoveryGiveUp(safeMessages, rootOf);
  const suppressedContextRebuiltIds = collectSuppressedContextRebuiltIds(safeMessages, rootOf);
  const continuationViewMessages = safeMessages.map((message): ChatMessage => {
    const mergedCause = giveUpRec.mergedCauseByGiveUpId.get(message.id);
    if (mergedCause) {
      return {
        ...message,
        ...(mergedCause.requestId && !message.usage?.traceId
          ? { usage: { ...message.usage, traceId: mergedCause.requestId } }
          : {}),
        _mergedFailureCause: mergedCause,
      };
    }
    if (
      giveUpRec.heldWithAnswerIds.has(message.id) ||
      (message.role === "assistant" &&
        !!message._errorCode &&
        typeof message._clientMessageId === "string" &&
        manuallyContinuedSourceIds.has(message._clientMessageId))
    ) {
      return { ...message, _errorHeldForRecovery: true, _errorCardSnapshot: { disposition: "silent" } };
    }
    return message;
  });
  const filterOpts = {
    recoveredSourceIds,
    manuallyContinuedSourceIds,
    recoveredStatusRecordIds,
    suppressedByGiveUpIds: giveUpRec.suppressedRowIds,
    suppressedContextRebuiltIds,
    resolvedDispatchTurnIds,
    statusRecordTurnIds,
  };
  const renderableMessages = deduplicateAdjacentContextRebuiltDividers(
    projectVisibleAssistantRows(
      deduplicateUserStopRows(
        splitStoppedNarration(
          returnStrayRowsToOwnerTurn(
            suppressRedundantEmptyTurnNotices(
              projectDetachedTerminals(continuationViewMessages, (m) => isRenderableProjectedRow(m, filterOpts)),
              turnLineageParents,
            ),
          ),
        ),
      ),
      turnLineageParents,
    ),
  );
  const visibleUserIds = new Set(
    renderableMessages.filter((message) => message.role === "user").map((message) => message.id),
  );
  const visibleErrorTurnId = (clientMessageId: string) => {
    let current = clientMessageId;
    const visited = new Set<string>();
    while (!visibleUserIds.has(current) && !visited.has(current)) {
      visited.add(current);
      const parent = turnLineageParents.get(current);
      if (!parent) break;
      current = parent;
    }
    return current;
  };
  const presentedErrorTurnIds = new Set(
    renderableMessages
      .filter(
        (message) =>
          typeof message._clientMessageId === "string" &&
          message._clientMessageId.length > 0 &&
          (message._turnStatusRecord === true ||
            (message.role === "assistant" &&
              ((!!message._errorCode && !isErrorCardHeld(message)) ||
                readUserError(message._userError) !== undefined))),
      )
      .map((message) => visibleErrorTurnId(message._clientMessageId as string)),
  );
  for (const sourceId of manuallyContinuedSourceIds) {
    presentedErrorTurnIds.add(visibleErrorTurnId(sourceId));
  }
  // Project ownership once per publication, not for every row signature and
  // every paint-window movement. Rebuild even for in-place terminal updates.
  const unpresented = collectUnpresentedRecoveryOwners({
    automaticRecoveredSourceIds, safeMessages, renderableMessages, visibleErrorTurnId,
  });
  const failureIsPresentedBelow = (message: ChatMessage): boolean =>
    message.role === "user" &&
    (presentedErrorTurnIds.has(message.id) ||
      (automaticRecoveredSourceIds.has(message.id) && !unpresented.has(message.id)));

  const projection: TimelineProjection = {
    safeMessages,
    renderableMessages,
    turnLineageParents,
    failureIsPresentedBelow,
  };
  storeTailProjectionCache(messages, sessionId, projection);
  return projection;
}
