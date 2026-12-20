import { supportsAutomaticTurnRecovery } from "@openclaude/protocol/turnErrorTaxonomy";
import {
  applyServerIncremental,
  detectServerTerminalTurns,
  isUnresolvedPermissionPrompt,
  mergeArchivedHistory,
  mergeFullServerWins,
  reconcileLateDelegateAgentGroups,
  reconcileTimelineBashTailAuxiliaries,
  turnOwnerId,
  type ServerTurnTerminal,
} from "../../persist";
import { reconcileOrphanControlPending } from "../controlReceipts";
import { confirmSnapshotDelivery } from "../deliveryConfirm";
import { type ChatMessage, type ChatSession, rebuildIndexes } from "../model";
import { repairPostFinalProcessOrder } from "../order";
import {
  applyPermissionSnapshot,
  expireGenPlaceholdersAgainstServerRows,
  normalizeDelegateCards,
  normalizeGoalCards,
} from "../reducer";
import { carryLegacySizeRequestReferences, freezeErrorCardSnapshots } from "../render";
import { applyRejectedNoticeMetadata } from "../socketRecoveryHelpers";
import { historyUserRow, withHistoryUserRows } from "./historyUserRows";
import type { ServerMessagesArchive, SocketCtx } from "./types";

function filterIncomingServerRows(
  msgs: ChatMessage[],
  hasTimelineGeneration: boolean,
): ChatMessage[] | null {
  if (!hasTimelineGeneration && msgs.some((message) => message?._turnTapeProcess === true)) {
    return null;
  }
  return msgs.filter(
    (message) =>
      message?._turnTapeProcess !== true &&
      !message?.id?.startsWith("projection-") &&
      !message?.id?.startsWith("oc-dispatch-err:"),
  );
}

function mergeUnifiedTimelineUnits(
  existingMessages: ChatMessage[],
  incomingMsgs: ChatMessage[],
): ChatMessage[] {
  const byUnit = new Map<string, ChatMessage>();
  for (const message of existingMessages) {
    if (message._timelineRecord !== true) continue;
    const key = message._timelineUnitKey ?? `id:${message.id}`;
    byUnit.set(key, message);
  }
  for (const message of incomingMsgs) {
    const key = message._timelineUnitKey ?? `id:${message.id}`;
    const previous = byUnit.get(key);
    const keepLoadedFrom = previous?._historyPageLoadedFrom && !message._historyPageLoadedFrom;
    byUnit.set(
      key,
      keepLoadedFrom
        ? {
            ...message,
            _historyPageLoadedFrom: previous._historyPageLoadedFrom,
            _historyPageKey: previous._historyPageKey,
          }
        : message,
    );
  }
  return [...byUnit.values()];
}

function validOrderSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validPositiveTs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasLocalTabActiveDispatch(
  ctx: SocketCtx,
  sessId: string,
  cmid: string | undefined,
): boolean {
  if (typeof cmid !== "string" || cmid.length === 0) return false;
  return (
    ctx.dispatchSlots.get(sessId) === cmid ||
    ctx.offlineQueue.some((item) => item.sessId === sessId && item.msgId === cmid)
  );
}

function claimOpenDispatchOnSync(
  ctx: SocketCtx,
  s: ChatSession,
  msgs: ChatMessage[],
  openDispatch: ServerMessagesArchive["openDispatch"],
): void {
  if (!openDispatch?.clientMessageId) return;
  if (s._sendingInFlight) {
    if (s._activeClientMessageId === openDispatch.clientMessageId) return;
    if (hasLocalTabActiveDispatch(ctx, s.id, s._activeClientMessageId)) return;
    const staleCmid = s._activeClientMessageId;
    if (typeof staleCmid === "string" && staleCmid.length > 0) {
      const staleUser = s.messages.find(
        (m) => m.role === "user" && (m.id === staleCmid || m._clientMessageId === staleCmid),
      );
      if (staleUser && staleUser.status === "sending") {
        staleUser.status = "sent";
      }
      ctx.finishDispatch(s.id, staleCmid);
    }
    s._activeClientMessageId = openDispatch.clientMessageId;
    s._activeAgentId = s._activeAgentId || s.agentId;
    s._streamingAssistant = null;
    s._streamingThinking = null;
    const userRow = msgs.find((m) => m.role === "user" && m.id === openDispatch.clientMessageId);
    s._turnStartedAt =
      validPositiveTs(userRow?.ts)
        ? userRow.ts
        : validPositiveTs(openDispatch.acceptedAt)
          ? openDispatch.acceptedAt
          : Date.now();
    return;
  }
  s._sendingInFlight = true;
  s._activeClientMessageId = openDispatch.clientMessageId;
  s._activeAgentId = s._activeAgentId || s.agentId;
  if (!s._turnStartedAt) {
    const userRow = msgs.find((m) => m.role === "user" && m.id === openDispatch.clientMessageId);
    s._turnStartedAt =
      typeof userRow?.ts === "number" && Number.isFinite(userRow.ts) ? userRow.ts : Date.now();
  }
}

/**
 * 识别被服务端最新历史证明已过期的 `_sendingInFlight`（OCV5-969）：
 * 当服务端返回全量历史（含 100 单元截断尾页）且 `openDispatch` 为空，本地 `_activeClientMessageId`
 * 既非本 tab 仍在途的待发/待受理消息、也未被 stop settlement 持有，而服务端历史中已经存在更晚的
 * 耐久非活跃轮（`_orderSeq` 更大或 `ts` 更晚）时，说明缓存里的 `_sendingInFlight` 已陈旧过期，
 * 必须收敛，不能继续作为活跃轮 owner 把更晚的终态轮倒挂到旧用户消息前面。
 */
function detectStaleInFlightClientMessageId(
  ctx: SocketCtx,
  s: ChatSession,
  msgs: ChatMessage[],
  full: boolean,
  archive: ServerMessagesArchive | undefined,
  terminalTurns: Map<string, ServerTurnTerminal>,
): string | undefined {
  if (!full || !s._sendingInFlight || archive?.openDispatch?.clientMessageId) return undefined;
  const sendingCmid = s._activeClientMessageId;
  if (typeof sendingCmid !== "string" || sendingCmid.length === 0) return undefined;
  if (terminalTurns.has(sendingCmid)) return undefined;
  if (hasLocalTabActiveDispatch(ctx, s.id, sendingCmid)) return undefined;
  if (s._stopSettlement?.clientMessageId === sendingCmid) return undefined;

  const activeUserRow =
    msgs.find((m) => m.role === "user" && (m.id === sendingCmid || m._clientMessageId === sendingCmid)) ??
    s.messages.find((m) => m.role === "user" && (m.id === sendingCmid || m._clientMessageId === sendingCmid));
  const activeOrderSeq = validOrderSeq(activeUserRow?._orderSeq) ? activeUserRow._orderSeq : null;
  const activeTs = validPositiveTs(activeUserRow?.ts)
    ? activeUserRow.ts
    : validPositiveTs(s._turnStartedAt)
      ? s._turnStartedAt
      : null;

  const hasNewerDurableTurn = msgs.some((m) => {
    if (!m) return false;
    const rowOwner = turnOwnerId(m);
    if (m.id === sendingCmid || rowOwner === sendingCmid) return false;
    const durable =
      m._source === "server" ||
      validOrderSeq(m._orderSeq) ||
      m._timelineRecord === true ||
      typeof m._turnTapeId === "string";
    if (!durable) return false;
    const isTurnRow =
      m.role === "user" ||
      m.role === "assistant" ||
      m.role === "thinking" ||
      m.role === "tool" ||
      (typeof rowOwner === "string" && terminalTurns.has(rowOwner));
    if (!isTurnRow) return false;
    if (activeOrderSeq !== null && validOrderSeq(m._orderSeq)) {
      return m._orderSeq > activeOrderSeq;
    }
    if (activeTs !== null && validPositiveTs(m.ts)) {
      return m.ts > activeTs;
    }
    return false;
  });

  return hasNewerDurableTurn ? sendingCmid : undefined;
}

/**
 * 服务端统一时间轴返回截断尾页（`timelineHasMore: true`）时，清理已被截断窗口抛在远古、
 * 既无 `_orderSeq` / `_timelineRecord`、又非当前活跃/排队/失败重试/未决权限的本地残片，
 * 避免远古缓存残片悬浮或被拼到最新尾页末尾（用户向上翻页时将由服务端权威历史精确加载）。
 */
function prunePreWindowLocalFragments(
  ctx: SocketCtx,
  s: ChatSession,
  authoritativeMessages: ChatMessage[],
  activeClientMessageId: string | undefined,
): ChatMessage[] {
  if (s.messages.length === 0 || authoritativeMessages.length === 0) return s.messages;
  const authoritativeIds = new Set<string>();
  let earliestAuthoritativeTs: number | null = null;
  for (const m of authoritativeMessages) {
    if (!m) continue;
    if (m.id) authoritativeIds.add(m.id);
    const durable =
      m._timelineRecord === true || m._source === "server" || validOrderSeq(m._orderSeq);
    if (durable && validPositiveTs(m.ts)) {
      if (earliestAuthoritativeTs === null || m.ts < earliestAuthoritativeTs) {
        earliestAuthoritativeTs = m.ts;
      }
    }
  }
  if (earliestAuthoritativeTs === null) return s.messages;

  const prunedUserIds = new Set<string>();
  for (const m of s.messages) {
    if (!m || m.role !== "user") continue;
    if (m.id && authoritativeIds.has(m.id)) continue;
    if (m._timelineRecord === true || m._source === "server" || validOrderSeq(m._orderSeq)) continue;
    if (
      typeof activeClientMessageId === "string" &&
      (m.id === activeClientMessageId || m._clientMessageId === activeClientMessageId)
    ) {
      continue;
    }
    if (hasLocalTabActiveDispatch(ctx, s.id, m.id)) continue;
    if (m.status === "error" || m.status === "queued") continue;
    if (validPositiveTs(m.ts) && m.ts < earliestAuthoritativeTs) {
      if (m.id) prunedUserIds.add(m.id);
    }
  }

  let changed = false;
  const next = s.messages.filter((m) => {
    if (!m) return false;
    if (m.id && authoritativeIds.has(m.id)) return true;
    if (m._timelineRecord === true || m._source === "server" || validOrderSeq(m._orderSeq)) {
      return true;
    }
    if (m.role === "user") {
      const drop = Boolean(m.id && prunedUserIds.has(m.id));
      if (drop) changed = true;
      return !drop;
    }
    if (isUnresolvedPermissionPrompt(m)) return true;
    const owner = turnOwnerId(m);
    if (typeof activeClientMessageId === "string" && owner === activeClientMessageId) return true;
    if (hasLocalTabActiveDispatch(ctx, s.id, owner)) return true;
    const ownedByPrunedUser = typeof owner === "string" && prunedUserIds.has(owner);
    const olderThanWindow = validPositiveTs(m.ts) && m.ts < earliestAuthoritativeTs;
    if (ownedByPrunedUser || olderThanWindow) {
      changed = true;
      return false;
    }
    return true;
  });

  return changed ? next : s.messages;
}

function applyTimelineCursorWatermarks(
  s: ChatSession,
  archive: ServerMessagesArchive,
  timelineGenerationChanged: boolean,
): void {
  if (typeof archive.timelineGeneration !== "number") return;
  const hadOlderPages = (s._historyPageSerial ?? 0) > 0 && !timelineGenerationChanged;
  s._timelineGeneration = archive.timelineGeneration;
  if (!hadOlderPages) {
    s._timelineCursor = typeof archive.timelineCursor === "string" ? archive.timelineCursor : null;
    s._timelineHasMore = archive.timelineHasMore === true;
  }
  if (timelineGenerationChanged) s._historyPageSerial = 0;
  if (
    typeof archive.timelineSnapshotMaxSeq === "number" &&
    Number.isSafeInteger(archive.timelineSnapshotMaxSeq)
  ) {
    s._timelineSnapshotMaxSeq = archive.timelineSnapshotMaxSeq;
  }
}

function applyTimelineAndSeqWatermarks(
  s: ChatSession,
  maxSeq: number | undefined,
  archivedThroughSeq: number,
  archive: ServerMessagesArchive | undefined,
  hasTimelineGeneration: boolean,
  timelineGenerationChanged: boolean,
): void {
  const serverUpdatedAt = archive?.serverUpdatedAt;
  if (typeof serverUpdatedAt === "number" && Number.isFinite(serverUpdatedAt)) {
    s._lastServerSyncUpdatedAt = serverUpdatedAt;
  }
  const rev = archive?.historyRevision;
  if (typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0) {
    s._historyRevision = rev;
  }
  if (hasTimelineGeneration && archive) {
    applyTimelineCursorWatermarks(s, archive, timelineGenerationChanged);
  }
  if (archivedThroughSeq > 0) s._archivedThroughSeq = archivedThroughSeq;
  if (typeof archive?.archivedCount === "number" && Number.isFinite(archive.archivedCount)) {
    s._archivedCount = archive.archivedCount;
  }
  if (typeof maxSeq === "number" && (s._maxSeq === undefined || maxSeq > s._maxSeq)) {
    s._maxSeq = maxSeq;
  }
}

function mergePreparedServerMessages(
  ctx: SocketCtx,
  s: ChatSession,
  authoritativeMessages: ChatMessage[],
  rawMsgs: ChatMessage[],
  full: boolean,
  archivedThroughSeq: number,
  archive: ServerMessagesArchive | undefined,
  terminalTurns: Map<string, ServerTurnTerminal>,
  flags: {
    hasVersion: boolean;
    adoptingUnifiedTimeline: boolean;
    timelineGenerationChanged: boolean;
    staleInFlightCmid?: string;
    truncatedUnifiedTail: boolean;
  },
): boolean {
  const sendingCmid = s._sendingInFlight ? s._activeClientMessageId : undefined;
  const settlingSendingCmid = Boolean(
    sendingCmid && (terminalTurns.has(sendingCmid) || flags.staleInFlightCmid === sendingCmid),
  );
  const activeClientMessageId = settlingSendingCmid ? undefined : sendingCmid;
  const localMessages =
    full && flags.truncatedUnifiedTail
      ? prunePreWindowLocalFragments(ctx, s, authoritativeMessages, activeClientMessageId)
      : s.messages;
  const unpublishedCompleted =
    typeof archive?.completedClientMessageId === "string" &&
    rawMsgs.some(
      (message) =>
        message._clientMessageId === archive.completedClientMessageId &&
        message._displayDegradeReason === "records_unpublished",
    );
  const completedCmid = unpublishedCompleted ? undefined : archive?.completedClientMessageId;
  const invalidateHistoryCache =
    flags.adoptingUnifiedTimeline ||
    flags.timelineGenerationChanged ||
    (full && archive?.invalidateHistoryCache === true);
  s.messages = full
    ? mergeFullServerWins(authoritativeMessages, localMessages, archivedThroughSeq, completedCmid, {
        deletionAuthority: flags.hasVersion,
        activeClientMessageId,
        invalidateHistoryCache,
        adoptUnifiedTimeline: flags.adoptingUnifiedTimeline,
      })
    : applyServerIncremental(localMessages, authoritativeMessages, completedCmid, {
        activeClientMessageId,
      });
  s.messages = reconcileTimelineBashTailAuxiliaries(s.messages);
  s.messages = reconcileLateDelegateAgentGroups(s.messages);
  return settlingSendingCmid;
}

function refreshIndexesAfterServerMerge(
  s: ChatSession,
  msgs: ChatMessage[],
  settlingActiveTurn: boolean,
  openDispatch: ServerMessagesArchive["openDispatch"],
): void {
  const preserveStreaming =
    !settlingActiveTurn &&
    Boolean(s._sendingInFlight) &&
    typeof s._activeClientMessageId === "string" &&
    !msgs.some(
      (message) =>
        message && (message as { _clientMessageId?: unknown })._clientMessageId === s._activeClientMessageId,
    );
  if (!preserveStreaming) {
    s._streamingAssistant = null;
    s._streamingThinking = null;
  }
  s._blockIdToMsgId = new Map();
  s._agentGroups = new Map();
  rebuildIndexes(s);
  normalizeDelegateCards(s);
  normalizeGoalCards(s);
  confirmSnapshotDelivery(s, openDispatch);
  if (!s._sendingInFlight || settlingActiveTurn) {
    s.messages = repairPostFinalProcessOrder(s.messages);
  }
}

export function mergeServerHistoryPreliminary(
  ctx: SocketCtx,
  sessId: string,
  agentId: string,
  rawMsgs: ChatMessage[],
  full: boolean,
  maxSeq: number | undefined,
  archive: ServerMessagesArchive | undefined,
): {
  session: ChatSession;
  acceptedMsgs: ChatMessage[];
  terminalTurns: Map<string, ServerTurnTerminal>;
} | null {
  const s = ctx.ensureSession(sessId, agentId || ctx.deps.defaultAgentId || "main");
  const incomingTimelineGen = archive?.timelineGeneration;
  const hasTimelineGeneration =
    typeof incomingTimelineGen === "number" &&
    Number.isSafeInteger(incomingTimelineGen) &&
    incomingTimelineGen >= 1;
  const filtered = filterIncomingServerRows(rawMsgs, hasTimelineGeneration);
  if (!filtered) return null;
  const serverUpdatedAt = archive?.serverUpdatedAt;
  const hasVersion = typeof serverUpdatedAt === "number" && Number.isFinite(serverUpdatedAt);
  if (hasVersion && serverUpdatedAt < (s._lastServerSyncUpdatedAt ?? 0)) return null;

  let msgs = applyRejectedNoticeMetadata(s, filtered);
  msgs = carryLegacySizeRequestReferences(msgs, s.messages);
  if (typeof archive?.modelId === "string" && archive.modelId) s._selectedModelId = archive.modelId;
  claimOpenDispatchOnSync(ctx, s, msgs, archive?.openDispatch);

  const terminalTurns = detectServerTerminalTurns(msgs);
  const staleInFlightCmid = detectStaleInFlightClientMessageId(
    ctx,
    s,
    msgs,
    full,
    archive,
    terminalTurns,
  );
  const timelineGenerationChanged =
    hasTimelineGeneration &&
    s._timelineGeneration !== undefined &&
    incomingTimelineGen !== s._timelineGeneration;
  const adoptingUnifiedTimeline = hasTimelineGeneration && s._timelineGeneration === undefined;
  const hadOlderPages = (s._historyPageSerial ?? 0) > 0 && !timelineGenerationChanged;
  const truncatedUnifiedTail =
    hasTimelineGeneration &&
    (hadOlderPages ? s._timelineHasMore === true : archive?.timelineHasMore === true);
  const authoritativeMessages =
    hasTimelineGeneration && !timelineGenerationChanged
      ? mergeUnifiedTimelineUnits(s.messages, msgs)
      : msgs;
  const archivedThroughSeq =
    typeof archive?.archivedThroughSeq === "number" && Number.isFinite(archive.archivedThroughSeq)
      ? archive.archivedThroughSeq
      : 0;

  const settlingActiveTurn = mergePreparedServerMessages(
    ctx,
    s,
    authoritativeMessages,
    msgs,
    full,
    archivedThroughSeq,
    archive,
    terminalTurns,
    {
      hasVersion,
      adoptingUnifiedTimeline,
      timelineGenerationChanged,
      staleInFlightCmid,
      truncatedUnifiedTail,
    },
  );
  applyTimelineAndSeqWatermarks(
    s,
    maxSeq,
    archivedThroughSeq,
    archive,
    hasTimelineGeneration,
    timelineGenerationChanged,
  );
  refreshIndexesAfterServerMerge(s, msgs, settlingActiveTurn, archive?.openDispatch);
  if (staleInFlightCmid && s._sendingInFlight && s._activeClientMessageId === staleInFlightCmid) {
    const staleUser = s.messages.find(
      (m) => m.role === "user" && (m.id === staleInFlightCmid || m._clientMessageId === staleInFlightCmid),
    );
    if (staleUser && staleUser.status === "sending") {
      staleUser.status = "sent";
    }
    ctx.clearSendingState(s);
    ctx.finishDispatch(s.id, staleInFlightCmid);
  }
  return { session: s, acceptedMsgs: msgs, terminalTurns };
}

function collectActiveRecoverySources(
  s: ChatSession,
  archive: ServerMessagesArchive | undefined,
): Set<string> | undefined {
  const recoveries = archive?.automaticRecoveries;
  if (!Array.isArray(recoveries) || recoveries.length === 0) return undefined;
  const cancelled = s._cancelledAutomaticRecoveryIds;
  const sources = new Set<string>();
  for (const job of recoveries) {
    const sourceId = job?.sourceClientMessageId;
    if (typeof sourceId !== "string" || sourceId.length === 0) continue;
    if (cancelled?.[sourceId] === true) continue;
    if (typeof job.rootClientMessageId === "string" && cancelled?.[job.rootClientMessageId] === true) {
      continue;
    }
    sources.add(sourceId);
  }
  return sources.size > 0 ? sources : undefined;
}

function updateUserRowStatusOnConverge(
  s: ChatSession,
  userRow: ChatMessage,
  cmid: string,
  kind: ServerTurnTerminal,
  activeRecoverySources?: ReadonlySet<string>,
): void {
  if (kind === "completed") {
    userRow.status = "replied";
    return;
  }
  if (userRow.status === "replied") return;
  if (kind === "error") {
    const automaticChild =
      activeRecoverySources?.has(cmid) === true ||
      s.messages.some(
        (m) =>
          m.role === "user" &&
          m._automaticRecovery === true &&
          (m._recoveryOfClientMessageId === cmid || m._continuationOfClientMessageId === cmid),
      );
    userRow.status = automaticChild ? "sent" : "error";
    return;
  }
  userRow.status = "sent";
}

export function convergeTerminalTurnsInSession(
  ctx: SocketCtx,
  s: ChatSession,
  terminalTurns: Map<string, ServerTurnTerminal>,
  activeRecoverySources?: ReadonlySet<string>,
): void {
  if (terminalTurns.size === 0) return;
  const settle = () => {
    for (const [cmid, kind] of terminalTurns) {
      if (s._deferredTerminalErrorClientMessageId === cmid) continue;
      const userRow = historyUserRow(s.messages, cmid);
      if (userRow) updateUserRowStatusOnConverge(s, userRow, cmid, kind, activeRecoverySources);
      if (s._sendingInFlight && s._activeClientMessageId === cmid) {
        ctx.clearSendingState(s);
      }
      const stopSettlement = s._stopSettlement;
      if (stopSettlement?.clientMessageId === cmid && stopSettlement.controlId) {
        ctx.settleControl(stopSettlement.controlId, "terminal");
      }
      ctx.finishDispatch(s.id, cmid);
    }
  };
  if (terminalTurns.size === 1) settle();
  else withHistoryUserRows(s.messages, settle);
}

export function finalizeServerMessagesTail(
  ctx: SocketCtx,
  s: ChatSession,
  archive: ServerMessagesArchive | undefined,
  terminalTurns: Map<string, ServerTurnTerminal>,
  adoptFromHistory: (ctx: SocketCtx, sess: ChatSession) => void,
): void {
  const activeRecoverySources = collectActiveRecoverySources(s, archive);
  freezeErrorCardSnapshots(
    s.messages,
    s._deferredTerminalErrorClientMessageId,
    new Set(Object.keys(s._cancelledAutomaticRecoveryIds ?? {})),
    activeRecoverySources,
  );
  expireGenPlaceholdersAgainstServerRows(s);
  if (archive?.permissionPrompts) {
    const lookupIds = applyPermissionSnapshot(s, archive.permissionPrompts);
    if (lookupIds.length > 0) ctx.deps.lookupPermissionPrompts?.(s.id, lookupIds);
  }
  reconcileOrphanControlPending(s, ctx.controlQueue);
  convergeTerminalTurnsInSession(ctx, s, terminalTurns, activeRecoverySources);
  if (!s._sendingInFlight) ctx.clearLiveJournalDegraded(s);
  ctx.reconcileUnpublishedTapeRetry(s.id);
  ctx.scheduleNotify();

  const tailRecoverableError = [...s.messages].reverse().find(
    (message) =>
      message.role === "assistant" &&
      typeof message._errorCode === "string" &&
      Boolean(message._errorCode) &&
      (message._source === "server" || Boolean(message._turnTapeId)) &&
      supportsAutomaticTurnRecovery(message._errorCode),
  );
  const recoveryDecisionKey = tailRecoverableError?._clientMessageId ?? "tail";
  if (
    !ctx.masterOwnsAutomaticRecovery &&
    tailRecoverableError &&
    ctx.pendingRecoveryErrors.get(s.id)?.masterOwned !== true &&
    s._automaticRecoveryDecisions?.[recoveryDecisionKey] !== true
  ) {
    setTimeout(
      () => void ctx.autoRecoverTerminalTurn(s.id, tailRecoverableError._clientMessageId),
      0,
    );
  }
  if (ctx.masterOwnsAutomaticRecovery) adoptFromHistory(ctx, s);
  ctx.subscribeSession(s.id);
}

export function prependArchivedMessagesToSession(
  ctx: SocketCtx,
  sessId: string,
  msgs: ChatMessage[],
): void {
  const s = ctx.sessions.get(sessId);
  if (!s || !Array.isArray(msgs) || msgs.length === 0) return;
  const next = mergeArchivedHistory(s.messages, msgs);
  if (next === s.messages) return;
  s.messages = next;
  s._blockIdToMsgId = new Map();
  s._agentGroups = new Map();
  rebuildIndexes(s);
  normalizeDelegateCards(s);
  normalizeGoalCards(s);
  s.messages = repairPostFinalProcessOrder(s.messages);
  freezeErrorCardSnapshots(
    s.messages,
    s._deferredTerminalErrorClientMessageId,
    new Set(Object.keys(s._cancelledAutomaticRecoveryIds ?? {})),
  );
  ctx.scheduleNotify();
}

function isBashOutputTailRuntimeRecord(message: ChatMessage): boolean {
  if (message.role !== "runtime-event") return false;
  const event = message._runtimeEvent;
  if (!event || typeof event !== "object" || Array.isArray(event)) return false;
  const raw = event as Record<string, unknown>;
  return (
    raw.type === "system" &&
    raw.subtype === "bash_output_tail" &&
    typeof raw.tool_use_id === "string" &&
    raw.tool_use_id.length > 0
  );
}

export function resolveTimelineAuxiliaryInSession(
  ctx: SocketCtx,
  sessId: string,
  unitKey: string,
  records: ChatMessage[],
): void {
  const s = ctx.sessions.get(sessId);
  if (!s) return;
  const index = s.messages.findIndex(
    (message) =>
      message._timelineUnitKey === unitKey &&
      message._timelineAuxiliary === "bash-tail" &&
      message._payloadDeferred === true,
  );
  if (index < 0) return;
  const locator = s.messages[index]!;
  const exact = records.find(isBashOutputTailRuntimeRecord);
  const next = [...s.messages];
  if (!exact) {
    next.splice(index, 1);
  } else {
    next[index] = {
      ...exact,
      _source: "server",
      _orderSeq: locator._orderSeq,
      _seq: locator._seq,
      _turnTapeId: locator._turnTapeId,
      _turnTapeOrdinal: locator._turnTapeOrdinal,
      _recordOrdinal: locator._recordOrdinal,
      _turnTapeSha256: locator._turnTapeSha256,
      _turnTapeComplete: true,
      _turnKey: locator._turnKey,
      _dispatchOutcome: locator._dispatchOutcome,
      _clientMessageId: exact._clientMessageId ?? locator._clientMessageId,
      _timelineRecord: true,
      _timelineAuxiliary: "bash-tail",
      _timelineUnitKey: unitKey,
      _historyPageLoadedFrom: locator._historyPageLoadedFrom,
      _historyPageKey: locator._historyPageKey,
      _payloadDeferred: undefined,
      _payloadBytes: undefined,
      _payloadSha256: undefined,
    };
  }
  s.messages = reconcileTimelineBashTailAuxiliaries(next);
  s.messages = reconcileLateDelegateAgentGroups(s.messages);
  s._blockIdToMsgId = new Map();
  s._agentGroups = new Map();
  rebuildIndexes(s);
  ctx.scheduleNotify();
}

export function computeArchiveBeforeSeq(
  sessions: ReadonlyMap<string, ChatSession>,
  sessId: string,
): number {
  const s = sessions.get(sessId);
  if (!s) return 0;
  let min: number | null = null;
  for (const m of s.messages) {
    const orderSeq = typeof m._orderSeq === "number" ? m._orderSeq : m._seq;
    if (typeof orderSeq === "number" && Number.isFinite(orderSeq) && (min === null || orderSeq < min)) {
      min = orderSeq;
    }
  }
  if (min !== null) return min;
  return typeof s._archivedThroughSeq === "number" && s._archivedThroughSeq > 0
    ? s._archivedThroughSeq + 1
    : 0;
}
