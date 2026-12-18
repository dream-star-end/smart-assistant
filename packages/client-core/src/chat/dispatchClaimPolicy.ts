/**
 * Pure cross-tab exclusive channel claim policy (with owner lease liveness & atomic dead-tab
 * takeover) and hydration journal merge helpers extracted from `sessionIdbStore.ts` (OCV5-945).
 */
import { sessionTitleFromText } from "../sessionTitle";
import type { InboundMessage } from "./frames";
import type { ChatMessage, ChatRoutingSnapshot } from "./model";
import type {
  StoredPendingControl,
  StoredPendingDispatch,
  StoredPendingDispatchRecord,
  StoredSession,
} from "./sessionStoreTypes";

export type DispatchClaimChannel = "chat" | "steer";

export type DispatchClaimResult =
  | {
      readonly status: "acquired";
      readonly payload?: InboundMessage;
      readonly enqueuedAt?: number;
      readonly steerPendingKey?: string;
      readonly hadPriorSteerAttempt?: boolean;
    }
  | { readonly status: "conflict_settled" }
  | { readonly status: "conflict_other_channel"; readonly steerPendingKey?: string };

export interface DispatchOwnerLeaseRecord {
  readonly kind: "tab_lease";
  readonly ownerId: string;
  readonly heartbeatAt: number;
  readonly closed?: boolean;
}

export interface SettledDispatchRecord {
  readonly key: string;
  readonly settledAt: number;
  readonly settledAttempt?: number;
  readonly settledIdempotencyKey?: string;
  readonly terminal?: boolean;
}

export interface DeletePendingDispatchOptions {
  readonly attempt?: number;
  readonly idempotencyKey?: string;
  readonly terminal?: boolean;
}

export const DEFAULT_DISPATCH_LEASE_TTL_MS = 15_000;

export function tabLeaseStorageKey(ownerId: string): string {
  return `lease\0${ownerId}`;
}

export function parseDispatchAttempt(idempotencyKey: string | undefined): number {
  if (typeof idempotencyKey !== "string") return 0;
  const match = /:(\d+)$/.exec(idempotencyKey);
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function isValidAttemptNum(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function resolveSettlementAckMeta(
  prevSettled: SettledDispatchRecord | undefined,
  existingPending: StoredPendingDispatchRecord | undefined,
  opts?: DeletePendingDispatchOptions,
): { hasExplicitAck: boolean; terminal: boolean; settledAttempt: number; settledIdempotencyKey?: string } {
  const hasExplicitAck = isValidAttemptNum(opts?.attempt) || typeof opts?.idempotencyKey === "string";
  const terminal = Boolean(
    prevSettled?.terminal || opts?.terminal || (!hasExplicitAck && existingPending?._dispatchChannel === "steer"),
  );
  const ackAttempt = isValidAttemptNum(opts?.attempt)
    ? opts.attempt
    : parseDispatchAttempt(hasExplicitAck ? opts?.idempotencyKey : existingPending?.payload?.idempotencyKey);
  const fallbackIdem = hasExplicitAck
    ? prevSettled?.settledIdempotencyKey
    : existingPending?.payload?.idempotencyKey;
  return {
    hasExplicitAck,
    terminal,
    settledAttempt: Math.max(prevSettled?.settledAttempt ?? 0, ackAttempt),
    settledIdempotencyKey: opts?.idempotencyKey ?? fallbackIdem ?? prevSettled?.settledIdempotencyKey,
  };
}

export function shouldKeepNewerQueuedDispatchRetry(
  pendingIdempotencyKey: string | undefined,
  opts?: DeletePendingDispatchOptions,
): boolean {
  if (opts?.terminal) return false;
  const hasExplicitAck = isValidAttemptNum(opts?.attempt) || typeof opts?.idempotencyKey === "string";
  if (!hasExplicitAck || !pendingIdempotencyKey) return false;
  const pendingAttempt = parseDispatchAttempt(pendingIdempotencyKey);
  const ackAttempt = isValidAttemptNum(opts?.attempt)
    ? opts.attempt
    : parseDispatchAttempt(opts?.idempotencyKey);
  return pendingAttempt > ackAttempt && pendingIdempotencyKey !== opts?.idempotencyKey;
}

export function decideDispatchSettlement(
  key: string,
  settledAt: number,
  prevSettled: SettledDispatchRecord | undefined,
  existingPending: StoredPendingDispatchRecord | undefined,
  opts?: DeletePendingDispatchOptions,
): { nextSettled: SettledDispatchRecord; shouldDeletePending: boolean } {
  const meta = resolveSettlementAckMeta(prevSettled, existingPending, opts);
  const keepNewerRetry =
    !meta.terminal &&
    existingPending !== undefined &&
    existingPending._dispatchChannel !== "steer" &&
    shouldKeepNewerQueuedDispatchRetry(existingPending.payload?.idempotencyKey, opts);
  return {
    nextSettled: {
      key,
      settledAt,
      settledAttempt: meta.settledAttempt,
      ...(meta.settledIdempotencyKey ? { settledIdempotencyKey: meta.settledIdempotencyKey } : {}),
      ...(meta.terminal ? { terminal: true } : {}),
    },
    shouldDeletePending: !keepNewerRetry,
  };
}

export function isDispatchItemAlreadySettled(
  settled: SettledDispatchRecord | undefined,
  item: Pick<StoredPendingDispatch, "payload">,
): boolean {
  if (!settled) return false;
  if (settled.terminal === true) return true;
  const idem = item.payload?.idempotencyKey;
  if (settled.settledIdempotencyKey && idem === settled.settledIdempotencyKey) return true;
  const itemAttempt = parseDispatchAttempt(idem);
  const settledAttempt = typeof settled.settledAttempt === "number" ? settled.settledAttempt : 0;
  return itemAttempt <= settledAttempt;
}

export function isOtherDispatchOwnerAlive(
  existing: StoredPendingDispatchRecord | undefined,
  callerOwnerId: string,
  callerClaimToken: string,
  otherLease: DispatchOwnerLeaseRecord | undefined,
  nowMs: number,
  leaseTtlMs: number,
): boolean {
  if (!existing?._dispatchClaimToken || existing._dispatchClaimToken === callerClaimToken) {
    return false;
  }
  const existingOwner = existing._dispatchOwnerId;
  if (!existingOwner) {
    const claimedAt = typeof existing._dispatchClaimedAt === "number" ? existing._dispatchClaimedAt : 0;
    return claimedAt > 0 && nowMs - claimedAt <= leaseTtlMs;
  }
  if (existingOwner === callerOwnerId) {
    return true;
  }
  if (!otherLease || otherLease.closed === true) return false;
  return typeof otherLease.heartbeatAt === "number" && nowMs - otherLease.heartbeatAt <= leaseTtlMs;
}

function conflictOtherChannel(
  existing: StoredPendingDispatchRecord | undefined,
): { result: DispatchClaimResult } {
  return {
    result: {
      status: "conflict_other_channel",
      ...(existing?._steerPendingKey ? { steerPendingKey: existing._steerPendingKey } : {}),
    },
  };
}

function decideChatChannelClaim(
  sessId: string,
  item: StoredPendingDispatch,
  opts: {
    ownerId: string;
    claimToken: string;
    overrideAmbiguousSteer?: boolean;
    nowMs: number;
  },
  existing: StoredPendingDispatchRecord | undefined,
  otherAlive: boolean,
): { result: DispatchClaimResult; nextRecord?: StoredPendingDispatchRecord } {
  const existingChannel = existing?._dispatchChannel;
  const itemAttempt = parseDispatchAttempt(item.payload?.idempotencyKey);
  const existingAttempt = existing ? parseDispatchAttempt(existing.payload?.idempotencyKey) : -1;
  const supersedesOlderChatAttempt = existingChannel === "chat" && itemAttempt > existingAttempt;
  const heldSteer = Boolean(existing?._steerPendingKey) && !opts.overrideAmbiguousSteer;
  const blockedByLivePeer =
    otherAlive &&
    (existingChannel === "steer" || (existingChannel === "chat" && !supersedesOlderChatAttempt));
  if (heldSteer || blockedByLivePeer) {
    return conflictOtherChannel(existing);
  }
  const useIncomingPayload = !existing || itemAttempt >= existingAttempt;
  const effectivePayload = useIncomingPayload ? item.payload : existing.payload;
  const effectiveEnqueuedAt = useIncomingPayload ? item.enqueuedAt : existing.enqueuedAt;
  return {
    result: {
      status: "acquired",
      payload: effectivePayload,
      enqueuedAt: effectiveEnqueuedAt,
    },
    nextRecord: {
      sessId,
      msgId: item.msgId,
      payload: effectivePayload,
      enqueuedAt: effectiveEnqueuedAt,
      _dispatchChannel: "chat",
      _dispatchOwnerId: opts.ownerId,
      _dispatchClaimToken: opts.claimToken,
      _dispatchClaimedAt: opts.nowMs,
    },
  };
}

function decideSteerChannelClaim(
  sessId: string,
  item: StoredPendingDispatch,
  opts: {
    ownerId: string;
    claimToken: string;
    nowMs: number;
  },
  existing: StoredPendingDispatchRecord | undefined,
  otherAlive: boolean,
): { result: DispatchClaimResult; nextRecord?: StoredPendingDispatchRecord } {
  const existingChannel = existing?._dispatchChannel;
  if (existingChannel === "chat" || (existingChannel === "steer" && otherAlive)) {
    return conflictOtherChannel(existing);
  }
  const hadPriorSteerAttempt = Boolean(
    existing?._steerPendingKey || existing?._steerHasPriorAttempt || item._steerHasPriorAttempt,
  );
  const effectiveSteerKey = existing?._steerPendingKey || item._steerPendingKey;
  return {
    result: {
      status: "acquired",
      ...(effectiveSteerKey ? { steerPendingKey: effectiveSteerKey } : {}),
      ...(hadPriorSteerAttempt ? { hadPriorSteerAttempt: true } : {}),
    },
    nextRecord: {
      sessId,
      msgId: item.msgId,
      payload: existing?.payload ?? item.payload,
      enqueuedAt: existing?.enqueuedAt ?? item.enqueuedAt,
      ...(effectiveSteerKey ? { _steerPendingKey: effectiveSteerKey } : {}),
      ...(hadPriorSteerAttempt ? { _steerHasPriorAttempt: true } : {}),
      _dispatchChannel: "steer",
      _dispatchOwnerId: opts.ownerId,
      _dispatchClaimToken: opts.claimToken,
      _dispatchClaimedAt: opts.nowMs,
    },
  };
}

function decideReleaseChannelClaim(
  sessId: string,
  item: StoredPendingDispatch,
  opts: {
    channel: DispatchClaimChannel;
    ownerId: string;
    claimToken: string;
    clearSteerPendingKey?: boolean;
  },
  existing: StoredPendingDispatchRecord | undefined,
): { result: DispatchClaimResult; nextRecord?: StoredPendingDispatchRecord } {
  const ownsRecord =
    existing !== undefined &&
    existing._dispatchOwnerId === opts.ownerId &&
    existing._dispatchClaimToken === opts.claimToken &&
    existing._dispatchChannel === opts.channel;
  if (!ownsRecord) {
    return conflictOtherChannel(existing);
  }
  const allowClear = opts.clearSteerPendingKey === true && !existing._steerHasPriorAttempt;
  const keptSteerKey = allowClear
    ? undefined
    : existing._steerPendingKey || item._steerPendingKey;
  const markPriorAttempt = !allowClear && Boolean(keptSteerKey);
  return {
    result: {
      status: "acquired",
      payload: existing.payload,
      enqueuedAt: existing.enqueuedAt,
      ...(keptSteerKey ? { steerPendingKey: keptSteerKey } : {}),
      ...(markPriorAttempt ? { hadPriorSteerAttempt: true } : {}),
    },
    nextRecord: {
      sessId,
      msgId: item.msgId,
      payload: existing.payload,
      enqueuedAt: existing.enqueuedAt,
      ...(keptSteerKey ? { _steerPendingKey: keptSteerKey } : {}),
      ...(markPriorAttempt ? { _steerHasPriorAttempt: true } : {}),
    },
  };
}

export function decideDispatchChannelClaim(
  sessId: string,
  item: StoredPendingDispatch,
  opts: {
    channel: DispatchClaimChannel;
    ownerId: string;
    claimToken: string;
    action?: "claim" | "release";
    clearSteerPendingKey?: boolean;
    overrideAmbiguousSteer?: boolean;
    nowMs: number;
    leaseTtlMs: number;
  },
  settled: SettledDispatchRecord | undefined,
  existing: StoredPendingDispatchRecord | undefined,
  otherLease: DispatchOwnerLeaseRecord | undefined,
): { result: DispatchClaimResult; nextRecord?: StoredPendingDispatchRecord } {
  if (isDispatchItemAlreadySettled(settled, item)) {
    return { result: { status: "conflict_settled" } };
  }
  if (opts.action === "release") {
    return decideReleaseChannelClaim(sessId, item, opts, existing);
  }
  const otherAlive = isOtherDispatchOwnerAlive(
    existing,
    opts.ownerId,
    opts.claimToken,
    otherLease,
    opts.nowMs,
    opts.leaseTtlMs,
  );
  return opts.channel === "chat"
    ? decideChatChannelClaim(sessId, item, opts, existing, otherAlive)
    : decideSteerChannelClaim(sessId, item, opts, existing, otherAlive);
}

export function stripSessionJournalFields(session: StoredSession): StoredSession {
  const {
    _pendingDispatches: legacyPending,
    _pendingControls: pendingControls,
    _settledDispatchMsgIds: settledMsgIds,
    ...clean
  } = session;
  void legacyPending;
  void pendingControls;
  void settledMsgIds;
  return clean;
}

function buildJournalRouting(payload: InboundMessage): ChatRoutingSnapshot {
  return {
    model: payload.model,
    teamMode: payload.teamMode === true,
    ...(typeof payload.swarmMode === "boolean" ? { swarmMode: payload.swarmMode } : {}),
    ...(payload.swarmAllowCrossFamily === true ? { swarmAllowCrossFamily: true } : {}),
    effortLevel: payload.effortLevel ?? null,
    ...(payload.collabMode ? { collabMode: payload.collabMode } : {}),
    ...(payload.persistentLimits ? { persistentLimits: { ...payload.persistentLimits } } : {}),
    ...(payload.contextTier ? { contextTier: payload.contextTier } : {}),
    ...(payload.serviceTier ? { serviceTier: payload.serviceTier } : {}),
  };
}

function buildJournalRecoveryFields(
  recovery: NonNullable<InboundMessage["content"]["recovery"]>,
): Partial<ChatMessage> {
  return {
    _recoveryOfClientMessageId: recovery.sourceClientMessageId,
    _recoveryMode: recovery.mode,
    _automaticRecovery: recovery.automatic,
    ...("attempt" in recovery
      ? {
          _automaticRecoveryRootClientMessageId: recovery.rootClientMessageId,
          _automaticRecoveryAttempt: recovery.attempt,
          _automaticRecoveryMax: recovery.max,
        }
      : {}),
  };
}

export function reconstructJournalUserMessage(item: StoredPendingDispatch): ChatMessage {
  const payload = item.payload;
  const media = payload.content.media;
  const displayText = payload.content.displayText ?? payload.content.text ?? "";
  const attemptMatch = /:(\d+)$/.exec(payload.idempotencyKey);
  const attempt = attemptMatch ? Number(attemptMatch[1]) : 0;
  const recovery = payload.content.recovery;
  return {
    id: item.msgId,
    role: "user",
    text: displayText,
    ts: payload.ts,
    status: "queued",
    ...(displayText !== payload.content.text ? { _modelText: payload.content.text } : {}),
    ...(media ? { _media: media.filter((entry) => entry.hidden !== true) } : {}),
    ...(payload.content.imageEdit && media ? { _retryMedia: media } : {}),
    ...(payload.content.imageEdit ? { _imageEdit: payload.content.imageEdit } : {}),
    ...(payload.content.replyTo ? { _replyTo: payload.content.replyTo } : {}),
    ...(recovery ? buildJournalRecoveryFields(recovery) : {}),
    ...(typeof item._steerPendingKey === "string" && item._steerPendingKey
      ? { _steerPendingKey: item._steerPendingKey }
      : {}),
    _routing: buildJournalRouting(payload),
    _sendAttempt: Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : 0,
  };
}

export function reconstructDispatchOnlySession(
  sessId: string,
  items: StoredPendingDispatch[],
): StoredSession {
  items.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  const first = items[0]!;
  const messages = items.map(reconstructJournalUserMessage);
  const firstPayload = first.payload;
  const firstText = firstPayload.content.displayText ?? firstPayload.content.text ?? "";
  const routing = messages.at(-1)!._routing!;
  const hasSteerPending = items.some(
    (entry) => typeof entry._steerPendingKey === "string" && entry._steerPendingKey.length > 0,
  );
  return {
    id: sessId,
    agentId: firstPayload.agentId ?? "main",
    title: sessionTitleFromText(firstText),
    messages,
    createdAt: first.enqueuedAt,
    lastAt: items.at(-1)!.enqueuedAt,
    ...(hasSteerPending ? { _dispatchPaused: true } : {}),
    _lastRouting: routing,
    ...(routing.model ? { _selectedModelId: routing.model } : {}),
    _pendingDispatches: items,
  };
}

export function reconstructControlOnlySession(
  sessId: string,
  controls: StoredPendingControl[],
): StoredSession {
  const first = controls[0]!;
  return {
    id: sessId,
    agentId: first.agentId || "main",
    title: "恢复中的会话",
    messages: [],
    createdAt: first.enqueuedAt,
    lastAt: controls.at(-1)!.enqueuedAt,
    ...(first.controlKind === "stop" && first.clientMessageId
      ? {
          _sendingInFlight: true,
          _activeClientMessageId: first.clientMessageId,
        }
      : {}),
    _pendingControls: controls,
  };
}

export function groupPendingJournalsBySession(
  pending: readonly StoredPendingDispatchRecord[],
  pendingControls: readonly StoredPendingControl[],
): {
  bySession: Map<string, StoredPendingDispatch[]>;
  controlsBySession: Map<string, StoredPendingControl[]>;
} {
  const bySession = new Map<string, StoredPendingDispatch[]>();
  for (const item of pending) {
    if (!item || typeof item.sessId !== "string") continue;
    const list = bySession.get(item.sessId) ?? [];
    list.push({
      msgId: item.msgId,
      payload: item.payload,
      enqueuedAt: item.enqueuedAt,
      ...(item._queueWait ? { _queueWait: item._queueWait } : {}),
      ...(typeof item._steerPendingKey === "string" && item._steerPendingKey
        ? { _steerPendingKey: item._steerPendingKey }
        : {}),
      ...(item._dispatchChannel ? { _dispatchChannel: item._dispatchChannel } : {}),
      ...(item._dispatchOwnerId ? { _dispatchOwnerId: item._dispatchOwnerId } : {}),
      ...(item._dispatchClaimToken ? { _dispatchClaimToken: item._dispatchClaimToken } : {}),
      ...(typeof item._dispatchClaimedAt === "number"
        ? { _dispatchClaimedAt: item._dispatchClaimedAt }
        : {}),
    });
    bySession.set(item.sessId, list);
  }
  const controlsBySession = new Map<string, StoredPendingControl[]>();
  for (const control of pendingControls) {
    const list = controlsBySession.get(control.sessId) ?? [];
    list.push(control);
    controlsBySession.set(control.sessId, list);
  }
  return { bySession, controlsBySession };
}

function collectSettledMsgIdsForSession(
  sessId: string,
  settledRecords?: ReadonlyMap<string, SettledDispatchRecord>,
  unresolvedItems?: readonly StoredPendingDispatch[],
): string[] {
  if (!settledRecords || settledRecords.size === 0) return [];
  const prefix = `${sessId}\0`;
  const unresolvedMsgIds = new Set((unresolvedItems ?? []).map((item) => item.msgId));
  const out: string[] = [];
  for (const [key, rec] of settledRecords) {
    if (!key.startsWith(prefix) || key.length <= prefix.length) continue;
    const msgId = key.slice(prefix.length);
    if (rec.terminal === true || !unresolvedMsgIds.has(msgId)) {
      out.push(msgId);
    }
  }
  return out;
}

export function hydrateSessionWithJournals(
  session: StoredSession,
  bySession: Map<string, StoredPendingDispatch[]>,
  controlsBySession: Map<string, StoredPendingControl[]>,
  settledRecords?: ReadonlyMap<string, SettledDispatchRecord>,
): StoredSession {
  const items = bySession.get(session.id);
  const controls = controlsBySession.get(session.id);
  bySession.delete(session.id);
  controlsBySession.delete(session.id);
  const clean = stripSessionJournalFields(session);
  const settledMsgIds = collectSettledMsgIdsForSession(session.id, settledRecords, items);
  if (items?.length) items.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  if (controls?.length) controls.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  return {
    ...clean,
    ...(items?.length ? { _pendingDispatches: items } : {}),
    ...(controls?.length ? { _pendingControls: controls } : {}),
    ...(settledMsgIds.length ? { _settledDispatchMsgIds: settledMsgIds } : {}),
  };
}
