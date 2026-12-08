/**
 * Queued user message -> Swarm steer ownership lifecycle (`claimQueuedMessageForSteer`,
 * durable cross-tab IDB claim persistence, `commit`, `release`, and `sendQueuedMessageNow`),
 * extracted from `outboundSendAndRetry.ts` for single-responsibility separation (OCV5-945).
 */
import { confirmDispatchDelivery } from "../deliveryConfirm";
import {
  type DeletePendingDispatchOptions,
  parseDispatchAttempt,
  shouldKeepNewerQueuedDispatchRetry,
} from "../dispatchClaimPolicy";
import { type ChatSession, mintMsgId } from "../model";
import { isSystemCallbackClientMessageId } from "../pure";
import { hasSessionSteerHold, tryEnqueueOfflineItem } from "./controlAndOfflineQueue";
import { clearDispatchTimersForItem } from "./dispatchWatchdog";
import { canSteerQueuedMessageToSwarm } from "./pureHelpers";
import type {
  ClaimedQueuedSteer,
  QueuedSteerClaimHandle,
  ReleaseQueuedSteerOptions,
  SocketCtx,
} from "./types";

function bumpSessionPauseEpoch(sess: ChatSession): number {
  const next = (sess._dispatchPauseEpoch ?? 0) + 1;
  sess._dispatchPauseEpoch = next;
  return next;
}

function isLiveMatchingSteerClaim(ctx: SocketCtx, expected: ClaimedQueuedSteer): boolean {
  return (
    ctx.claimedSteerDispatches.get(`${expected.sessId}:${expected.msgId}`) === expected &&
    ctx.sessions.get(expected.sessId) === expected.session &&
    ctx.deps.getAuthEpoch() === expected.authEpoch
  );
}

function settleSteerPauseAndKickPump(ctx: SocketCtx, expected: ClaimedQueuedSteer): void {
  const { sessId, session: sess } = expected;
  const queuedItems = ctx.offlineQueue.filter(
    (item) => item.sessId === sessId && item.state === "queued",
  );
  const stillHeld = hasSessionSteerHold(ctx, sessId);
  const pauseUnchangedSinceClaim = (sess._dispatchPauseEpoch ?? 0) === expected.pauseEpochAtClaim;
  if (
    !stillHeld &&
    ((queuedItems.length === 0 && pauseUnchangedSinceClaim) ||
      (!expected.wasDispatchPaused && pauseUnchangedSinceClaim))
  ) {
    sess._dispatchPaused = false;
  }
  void ctx.deps.persistSession?.(sessId);
  if (!sess._sendingInFlight && !sess._dispatchPaused && !stillHeld && queuedItems.length > 0) {
    ctx.kickDispatchPump();
  }
}

function commitClaimedQueuedSteer(ctx: SocketCtx, expected: ClaimedQueuedSteer): boolean {
  if (!isLiveMatchingSteerClaim(ctx, expected)) return false;
  const { sessId, msgId, session: sess } = expected;
  ctx.claimedSteerDispatches.delete(`${sessId}:${msgId}`);
  const durableClear = ctx.deps.deletePendingDispatch?.(sessId, msgId, { terminal: true });
  if (durableClear) {
    void durableClear.catch((err) => {
      void err;
    });
  }
  sess.messages = sess.messages.filter((message) => message.id !== msgId);
  settleSteerPauseAndKickPump(ctx, expected);
  ctx.maybePromoteToConnected();
  ctx.scheduleNotify();
  return true;
}

function rollbackClaimOnDurablePersistFailure(
  ctx: SocketCtx,
  expected: ClaimedQueuedSteer,
  prevPendingKey: string | undefined,
  opts?: { settledElsewhere?: boolean; ownedByOtherTabChat?: boolean },
): void {
  if (!isLiveMatchingSteerClaim(ctx, expected)) return;
  const { sessId, msgId, session: sess, offlineItem } = expected;
  ctx.claimedSteerDispatches.delete(`${sessId}:${msgId}`);
  if (opts?.settledElsewhere) {
    sess.messages = sess.messages.filter((m) => m.id !== msgId);
    settleSteerPauseAndKickPump(ctx, expected);
    ctx.maybePromoteToConnected();
    ctx.scheduleNotify();
    return;
  }
  const user = sess.messages.find((m) => m.role === "user" && m.id === msgId);
  if (!user) return;
  user._steerClaimed = undefined;
  user._steerPendingKey = prevPendingKey;
  if (!opts?.ownedByOtherTabChat) {
    user.status = "queued";
    offlineItem.state = "queued";
    offlineItem._steerPendingKey = prevPendingKey;
    tryEnqueueOfflineItem(ctx, offlineItem);
  }
  settleSteerPauseAndKickPump(ctx, expected);
  ctx.scheduleNotify();
}

function persistClaimedSteerDurable(
  ctx: SocketCtx,
  expected: ClaimedQueuedSteer,
  prevPendingKey: string | undefined,
): Promise<boolean> {
  if (!isLiveMatchingSteerClaim(ctx, expected)) return Promise.resolve(false);
  const { sessId, offlineItem, idempotencyKey, claimToken } = expected;
  const itemRecord = {
    msgId: offlineItem.msgId,
    payload: offlineItem.payload,
    enqueuedAt: offlineItem.enqueuedAt,
    _steerPendingKey: idempotencyKey,
    ...(expected.hadPriorAmbiguousAttempt ? { _steerHasPriorAttempt: true } : {}),
  };
  if (ctx.deps.claimPendingDispatch) {
    return ctx.deps.claimPendingDispatch(sessId, itemRecord, { channel: "steer", claimToken }).then(
      (outcome) => {
        if (outcome.status === "conflict_settled") {
          rollbackClaimOnDurablePersistFailure(ctx, expected, prevPendingKey, { settledElsewhere: true });
          return false;
        }
        if (outcome.status !== "acquired") {
          rollbackClaimOnDurablePersistFailure(ctx, expected, outcome.steerPendingKey ?? prevPendingKey, {
            ownedByOtherTabChat: !outcome.steerPendingKey,
          });
          return false;
        }
        if (outcome.steerPendingKey && outcome.steerPendingKey !== expected.idempotencyKey) {
          expected.idempotencyKey = outcome.steerPendingKey;
          expected.offlineItem._steerPendingKey = outcome.steerPendingKey;
          const user = expected.session.messages.find((m) => m.role === "user" && m.id === expected.msgId);
          if (user) user._steerPendingKey = outcome.steerPendingKey;
        }
        if (outcome.hadPriorSteerAttempt) {
          expected.hadPriorAmbiguousAttempt = true;
        }
        return Promise.resolve(ctx.deps.persistSession?.(sessId)).then(() =>
          isLiveMatchingSteerClaim(ctx, expected),
        );
      },
      () => {
        rollbackClaimOnDurablePersistFailure(ctx, expected, prevPendingKey);
        return false;
      },
    );
  }
  const writePending = ctx.deps.persistPendingDispatch
    ? ctx.deps.persistPendingDispatch(sessId, itemRecord)
    : Promise.resolve();
  const writeSession = Promise.resolve(ctx.deps.persistSession?.(sessId));
  return Promise.all([writePending, writeSession]).then(
    () => isLiveMatchingSteerClaim(ctx, expected),
    () => {
      rollbackClaimOnDurablePersistFailure(ctx, expected, prevPendingKey);
      return false;
    },
  );
}

function reconcileLostSteerReleaseOwnership(
  ctx: SocketCtx,
  expected: ClaimedQueuedSteer,
  outcome: { status: "conflict_settled" } | { status: "conflict_other_channel"; steerPendingKey?: string },
): void {
  const { sessId, msgId, offlineItem } = expected;
  const sess = ctx.sessions.get(sessId);
  if (!sess || sess !== expected.session || ctx.deps.getAuthEpoch() !== expected.authEpoch) return;
  if (outcome.status === "conflict_settled") {
    clearDispatchTimersForItem(ctx, sessId, msgId);
    offlineItem._persistEpoch = (offlineItem._persistEpoch ?? 0) + 1;
    const qIdx = ctx.offlineQueue.indexOf(offlineItem);
    if (qIdx >= 0) ctx.offlineQueue.splice(qIdx, 1);
    sess.messages = sess.messages.filter((m) => m.id !== msgId);
    ctx.scheduleNotify();
    return;
  }
  if (outcome.steerPendingKey) {
    offlineItem._steerPendingKey = outcome.steerPendingKey;
    const user = sess.messages.find((m) => m.role === "user" && m.id === msgId);
    if (user) user._steerPendingKey = outcome.steerPendingKey;
    ctx.scheduleNotify();
  }
}

function releaseClaimedQueuedSteer(
  ctx: SocketCtx,
  expected: ClaimedQueuedSteer,
  opts?: ReleaseQueuedSteerOptions,
): boolean {
  const key = `${expected.sessId}:${expected.msgId}`;
  if (ctx.claimedSteerDispatches.get(key) !== expected) return false;
  ctx.claimedSteerDispatches.delete(key);
  const { sessId, msgId, session: claimedSession, offlineItem } = expected;
  const sess = ctx.sessions.get(sessId);
  if (!sess || sess !== claimedSession || ctx.deps.getAuthEpoch() !== expected.authEpoch) {
    return false;
  }
  const user = sess.messages.find((message) => message.role === "user" && message.id === msgId);
  if (!user) return false;
  user._steerClaimed = undefined;
  user.status = "queued";
  offlineItem.state = "queued";
  const canClearPendingKey =
    opts?.definitelyNotDelivered === true && !expected.hadPriorAmbiguousAttempt;
  if (canClearPendingKey) {
    user._steerPendingKey = undefined;
    offlineItem._steerPendingKey = undefined;
  } else {
    user._steerPendingKey = expected.idempotencyKey;
    offlineItem._steerPendingKey = expected.idempotencyKey;
  }
  sess._dispatchPaused = true;
  bumpSessionPauseEpoch(sess);
  tryEnqueueOfflineItem(ctx, offlineItem);
  const releaseRecord = {
    msgId: offlineItem.msgId,
    payload: offlineItem.payload,
    enqueuedAt: offlineItem.enqueuedAt,
    ...(offlineItem._steerPendingKey ? { _steerPendingKey: offlineItem._steerPendingKey } : {}),
  };
  if (ctx.deps.claimPendingDispatch) {
    void ctx.deps
      .claimPendingDispatch(sessId, releaseRecord, {
        channel: "steer",
        claimToken: expected.claimToken,
        action: "release",
        clearSteerPendingKey: canClearPendingKey,
      })
      .then((outcome) => {
        if (outcome.status !== "acquired") {
          reconcileLostSteerReleaseOwnership(ctx, expected, outcome);
        }
      })
      .catch((err) => {
        void err;
      });
  } else {
    void ctx.deps.persistPendingDispatch?.(sessId, releaseRecord)?.catch((err) => {
      void err;
    });
  }
  void ctx.deps.persistSession?.(sessId);
  ctx.scheduleNotify();
  return true;
}

function resolvePreSteerPausedMeta(
  ctx: SocketCtx,
  sess: ChatSession,
): { wasDispatchPaused: boolean; pauseEpochAtClaim: number } {
  for (const existing of ctx.claimedSteerDispatches.values()) {
    if (existing.sessId === sess.id) {
      return {
        wasDispatchPaused: existing.wasDispatchPaused,
        pauseEpochAtClaim: existing.pauseEpochAtClaim,
      };
    }
  }
  return {
    wasDispatchPaused: Boolean(sess._dispatchPaused),
    pauseEpochAtClaim: sess._dispatchPauseEpoch ?? 0,
  };
}

/**
 * Atomically claim ownership of a queued user message `(sessId, msgId)` BEFORE sending an async
 * swarm steer request, awaiting durable `_steerPendingKey` commit before HTTP write (OCV5-945 B11).
 */
export function claimQueuedMessageForSteer(
  ctx: SocketCtx,
  sessId: string,
  msgId: string,
): QueuedSteerClaimHandle | null {
  const key = `${sessId}:${msgId}`;
  if (ctx.claimedSteerDispatches.has(key)) return null;
  const sess = ctx.sessions.get(sessId);
  if (!sess) return null;
  const user = sess.messages.find((message) => message.role === "user" && message.id === msgId);
  if (!user || user._steerClaimed || !canSteerQueuedMessageToSwarm(user)) return null;
  if (ctx.dispatchSlots.get(sessId) === msgId || sess._activeClientMessageId === msgId) return null;
  const queueIdx = ctx.offlineQueue.findIndex(
    (item) => item.sessId === sessId && item.msgId === msgId,
  );
  if (queueIdx < 0 || ctx.offlineQueue[queueIdx]!.state !== "queued") return null;

  const [offlineItem] = ctx.offlineQueue.splice(queueIdx, 1);
  if (!offlineItem) return null;
  clearDispatchTimersForItem(ctx, sessId, msgId);
  offlineItem._persistEpoch = (offlineItem._persistEpoch ?? 0) + 1;
  offlineItem.localTabOrigin = false;
  const prevPendingKey =
    (typeof user._steerPendingKey === "string" && user._steerPendingKey.trim()) ||
    (typeof offlineItem._steerPendingKey === "string" && offlineItem._steerPendingKey.trim()) ||
    undefined;
  const idempotencyKey = prevPendingKey ?? `steer-queued:${sessId}:${msgId}`;
  const { wasDispatchPaused, pauseEpochAtClaim } = resolvePreSteerPausedMeta(ctx, sess);
  user._steerClaimed = true;
  user._steerPendingKey = idempotencyKey;
  offlineItem._steerPendingKey = idempotencyKey;
  sess._dispatchPaused = true;
  const trimmedText = (user.text ?? "").trim();
  const claimEntry: ClaimedQueuedSteer = {
    sessId,
    msgId,
    text: trimmedText,
    idempotencyKey,
    claimToken: `steer:${mintMsgId()}`,
    hadPriorAmbiguousAttempt: Boolean(prevPendingKey),
    authEpoch: ctx.deps.getAuthEpoch(),
    wasDispatchPaused,
    pauseEpochAtClaim,
    session: sess,
    offlineItem,
  };
  ctx.claimedSteerDispatches.set(key, claimEntry);
  const durablePromise = persistClaimedSteerDurable(ctx, claimEntry, prevPendingKey);
  ctx.scheduleNotify();
  return {
    text: trimmedText,
    get idempotencyKey() {
      return claimEntry.idempotencyKey;
    },
    ensureDurable: () => durablePromise,
    commit: () => commitClaimedQueuedSteer(ctx, claimEntry),
    release: (opts?: ReleaseQueuedSteerOptions) =>
      releaseClaimedQueuedSteer(ctx, claimEntry, opts),
  };
}

export function sendQueuedMessageNow(ctx: SocketCtx, sessId: string, msgId: string): void {
  const sess = ctx.sessions.get(sessId);
  if (!sess) return;
  const queuedItem = ctx.offlineQueue.find(
    (item) => item.sessId === sessId && item.msgId === msgId && item.state === "queued",
  );
  const user = sess.messages.find((message) => message.role === "user" && message.id === msgId);
  if (!queuedItem || !user || user.status !== "queued" || user._steerClaimed) return;
  queuedItem._steerPendingKey = undefined;
  queuedItem._overrideSteerHold = true;
  user._steerPendingKey = undefined;
  if (sess._sendingInFlight && sess._activeClientMessageId !== msgId) {
    ctx.stopTurn(sessId);
  }
  sess._dispatchPaused = false;
  bumpSessionPauseEpoch(sess);
  ctx.scheduleNotify();
  ctx.kickDispatchPump();
}

export function shouldIgnoreStaleTurnAck(
  ctx: SocketCtx,
  sessId: string,
  clientMessageId: string,
  ackIdempotencyKey: string | undefined,
): boolean {
  if (!ackIdempotencyKey) return false;
  const pending = ctx.offlineQueue.find(
    (item) => item.sessId === sessId && item.msgId === clientMessageId,
  );
  if (!pending || pending._steerPendingKey) return false;
  return shouldKeepNewerQueuedDispatchRetry(pending.payload.idempotencyKey, {
    idempotencyKey: ackIdempotencyKey,
  });
}

export function clearPendingDispatchForSocket(
  ctx: SocketCtx,
  sessId: string,
  clientMessageId: string,
  opts?: DeletePendingDispatchOptions,
): boolean {
  const index = ctx.offlineQueue.findIndex(
    (item) => item.sessId === sessId && item.msgId === clientMessageId,
  );
  const queued = index >= 0 ? ctx.offlineQueue[index] : undefined;
  const keepNewerQueued =
    queued !== undefined &&
    !queued._steerPendingKey &&
    shouldKeepNewerQueuedDispatchRetry(queued.payload.idempotencyKey, opts);
  if (keepNewerQueued) {
    const ackAttempt =
      typeof opts?.attempt === "number" ? opts.attempt : parseDispatchAttempt(opts?.idempotencyKey);
    void ctx.deps
      .deletePendingDispatch?.(sessId, clientMessageId, { ...opts, attempt: ackAttempt })
      ?.catch(() => undefined);
    return false;
  }
  const removed = index >= 0 ? ctx.offlineQueue.splice(index, 1)[0] : undefined;
  if (removed) {
    clearDispatchTimersForItem(ctx, removed.sessId, removed.msgId);
    removed._persistEpoch = (removed._persistEpoch ?? 0) + 1;
    removed._persistAuthorized = undefined;
    removed._admissionWatchAttempt = 0;
    ctx.maybePromoteToConnected();
  }
  const user = ctx.sessions
    .get(sessId)
    ?.messages.find((message) => message.role === "user" && message.id === clientMessageId);
  const idem = opts?.idempotencyKey ?? removed?.payload.idempotencyKey;
  const attempt = opts?.attempt ?? (idem ? parseDispatchAttempt(idem) : user?._sendAttempt);
  if (!removed && !opts && attempt === undefined) return false;
  void ctx.deps
    .deletePendingDispatch?.(sessId, clientMessageId, { ...opts, idempotencyKey: idem, attempt })
    ?.catch(() => undefined);
  if (removed) ctx.deps.persistSession?.(sessId);
  return Boolean(removed);
}

export function confirmDispatchAdmissionForSocket(
  ctx: SocketCtx,
  sessId: string,
  clientMessageId: string,
  accepted = true,
  ackIdempotencyKey?: string,
): boolean {
  const sess = ctx.sessions.get(sessId);
  if (!sess) return false;
  if (shouldIgnoreStaleTurnAck(ctx, sessId, clientMessageId, ackIdempotencyKey)) {
    ctx.clearPendingDispatch(sessId, clientMessageId, { idempotencyKey: ackIdempotencyKey });
    return false;
  }
  const pending = ctx.offlineQueue.find(
    (item) => item.sessId === sessId && item.msgId === clientMessageId,
  );
  const systemCallback =
    !sess._sendingInFlight && isSystemCallbackClientMessageId(clientMessageId);
  const ownsTurn =
    sess._activeClientMessageId === clientMessageId || pending !== undefined || systemCallback;
  if (!ownsTurn) return false;
  if (sess._stopSettlement?.clientMessageId === clientMessageId) return true;
  if (sess._deferredTerminalErrorClientMessageId === clientMessageId) return true;

  let changed = pending !== undefined || ctx.dispatchSlots.get(sessId) !== clientMessageId;
  ctx.clearPendingDispatch(
    sessId,
    clientMessageId,
    ackIdempotencyKey ? { idempotencyKey: ackIdempotencyKey } : undefined,
  );
  ctx.dispatchSlots.set(sessId, clientMessageId);
  const user = sess.messages.find(
    (message) => message.role === "user" && message.id === clientMessageId,
  );
  changed = confirmDispatchDelivery(sess, clientMessageId, accepted) || changed;
  if (
    user?._routing?.modelSwitchId &&
    sess._preparedModelSwitch?.id === user._routing.modelSwitchId
  ) {
    sess._preparedModelSwitch = undefined;
    changed = true;
  }
  if (!sess._sendingInFlight) {
    changed = true;
    ctx.beginTurn(sess, clientMessageId, pending?.payload.agentId);
  }
  ctx.clearTransientNotice(sess.id);
  if (changed) ctx.scheduleNotify();
  return true;
}

export function finishDispatchForSocket(
  ctx: SocketCtx,
  sessId: string,
  clientMessageId: string | undefined,
  ackIdempotencyKey?: string,
): void {
  if (!clientMessageId) return;
  if (shouldIgnoreStaleTurnAck(ctx, sessId, clientMessageId, ackIdempotencyKey)) {
    ctx.clearPendingDispatch(sessId, clientMessageId, { idempotencyKey: ackIdempotencyKey });
    return;
  }
  ctx.clearPendingDispatch(
    sessId,
    clientMessageId,
    ackIdempotencyKey ? { idempotencyKey: ackIdempotencyKey } : undefined,
  );
  if (ctx.dispatchSlots.get(sessId) === clientMessageId) ctx.dispatchSlots.delete(sessId);
  ctx.kickDispatchPump();
}
