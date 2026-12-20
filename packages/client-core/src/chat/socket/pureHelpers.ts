import { AUTOMATIC_TURN_RETRY_LIMIT, AUTOMATIC_TURN_RETRY_MAX, assessTurnRecoveryTape, maxAutomaticTurnRetryAttempt, normalizeTurnErrorCode, shouldPauseSilentAutomaticRecovery, supportsAutomaticTurnRecovery, turnRecoveryAttemptIdentity, turnRecoveryIdentity } from "@openclaude/protocol/turnErrorTaxonomy";
import { collabModeToSwarmMode, collabModeToTeamMode, type CollaborationMode } from "@openclaude/protocol/collaboration";
import { isClientMessageId } from "@openclaude/protocol/framesTypes";
import type { MessageReplyQuote } from "@openclaude/protocol/messageReplyTypes";
import type { InboundMessage, OutboundMessageWire } from "../frames";
import type { ChatMessage, ChatRoutingSnapshot, ChatSession } from "../model";
import { isModelSwitchConfirmationReason } from "../recoveryNotices";
import { getRuntimeEnv } from "../../runtimeEnvRegistry";
import {
  QUIET_REPLAY_BLOCK_KEYS,
  QUIET_REPLAY_FRAME_KEYS,
  STREAM_NOTIFY_COST_FACTOR,
  STREAM_NOTIFY_MAX_MS,
  STREAM_NOTIFY_MS,
  type InterruptedContinuationTarget,
} from "./types";

function fnv1a64Base36(input: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(36);
}

/** Stable key for one logical browser send attempt. */
export function messageAttemptIdempotencyKey(clientMessageId: string, attempt: number): string {
  const safeAttempt = Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : 0;
  const readable = `web:${clientMessageId}:${safeAttempt}`;
  if (readable.length <= 128) return readable;
  return `webh:${fnv1a64Base36(clientMessageId)}:${safeAttempt}`;
}

export function stableControlId(kind: "stop" | "permission", identity: string): string {
  const readable = `control:${kind}:${identity}`;
  if (/^[A-Za-z0-9._:-]{1,128}$/.test(readable)) return readable;
  return `control:${kind}:h${fnv1a64Base36(identity)}`;
}

/** Durable browser identity for exactly one continuation of an interrupted turn. */
export function interruptedContinuationIdentity(
  sessionId: string,
  interruptedClientMessageId: string,
): { clientMessageId: string; idempotencyKey: string } {
  return turnRecoveryIdentity(sessionId, interruptedClientMessageId);
}

function baseTurnRecoveryTarget(
  messages: ChatMessage[],
  error: ChatMessage,
): { user: ChatMessage; error: ChatMessage; rows: ChatMessage[] } | undefined {
  const normalizedCode = normalizeTurnErrorCode(error._errorCode);
  if (!supportsAutomaticTurnRecovery(normalizedCode)) return undefined;
  if (error._source !== "server" && !error._turnTapeId) return undefined;
  const interruptedClientMessageId = error._clientMessageId;
  if (!interruptedClientMessageId) return undefined;
  const userIndex = messages.findIndex(
    (message) => message.role === "user" && message.id === interruptedClientMessageId,
  );
  if (userIndex < 0) return undefined;
  const user = messages[userIndex]!;
  if (!user._routing) return undefined;
  const errorIndex = messages.indexOf(error);
  if (errorIndex <= userIndex) return undefined;
  if (messages.slice(userIndex + 1).some((message) => message.role === "user")) {
    return undefined;
  }
  return { user, error, rows: messages.slice(userIndex + 1, errorIndex) };
}

function recoveryIdentityAlreadyExists(
  messages: ChatMessage[],
  identity: { clientMessageId: string; idempotencyKey: string },
): boolean {
  return messages.some(
    (message) => message.id === identity.clientMessageId || message._idem === identity.idempotencyKey,
  );
}

/** Manual fallback for a durable interrupted turn. */
export function interruptedContinuationTarget(
  messages: ChatMessage[],
  error: ChatMessage,
  sessionId: string,
): InterruptedContinuationTarget | undefined {
  if (error._recoverySkippedNotice) return undefined;
  const base = baseTurnRecoveryTarget(messages, error);
  if (!base) return undefined;
  const durableRows = base.rows.filter(
    (message) => message._source === "server" || !!message._turnTapeId,
  );
  if (assessTurnRecoveryTape(durableRows).mode !== "checkpoint") return undefined;
  const identity = interruptedContinuationIdentity(sessionId, base.user.id);
  if (recoveryIdentityAlreadyExists(messages, identity)) return undefined;
  return {
    user: base.user,
    error: base.error,
    mode: "checkpoint",
    ...identity,
  };
}

function resolveRecoveryLineageRoot(user: ChatMessage): string | undefined {
  if (isClientMessageId(user._automaticRecoveryRootClientMessageId)) {
    return user._automaticRecoveryRootClientMessageId;
  }
  if (user._automaticRecovery === true && isClientMessageId(user._recoveryOfClientMessageId)) {
    return user._recoveryOfClientMessageId;
  }
  return isClientMessageId(user.id) ? user.id : undefined;
}

function resolveCurrentRecoveryAttempt(
  user: ChatMessage,
  error: ChatMessage,
  durableRows: ChatMessage[],
  rootClientMessageId: string,
): number {
  const validSourceAttempt =
    typeof user._automaticRecoveryAttempt === "number" &&
    Number.isSafeInteger(user._automaticRecoveryAttempt) &&
    user._automaticRecoveryAttempt >= 1;
  const sourceAttempt = validSourceAttempt
    ? user._automaticRecoveryAttempt!
    : user._automaticRecovery === true
      ? 1
      : 0;
  const matchesTerminal =
    error._automaticRetryRootClientMessageId === rootClientMessageId &&
    error._automaticRetryMax === AUTOMATIC_TURN_RETRY_MAX &&
    Number.isSafeInteger(error._automaticRetryAttempt);
  const terminalAttempt = matchesTerminal ? Number(error._automaticRetryAttempt) : 0;
  return Math.max(
    sourceAttempt,
    terminalAttempt,
    maxAutomaticTurnRetryAttempt(durableRows, rootClientMessageId),
  );
}

function isRecoveryAssessmentEligible(
  user: ChatMessage,
  durableRows: ChatMessage[],
  assessment: ReturnType<typeof assessTurnRecoveryTape>,
): boolean {
  const completedTape = durableRows.some(
    (message) => message._turnTapeProcess === true && message._dispatchOutcome === "completed",
  );
  if (!assessment.checkpointSafe && (assessment.mode !== "checkpoint" || !completedTape)) {
    return false;
  }
  if (assessment.mode === "replay") {
    return user._userPayloadDeferred !== true && preciseRetryEligible(user);
  }
  return true;
}

/** Automatic recovery rechecks exact durable rows and advances the shared root budget. */
export function automaticTurnRecoveryTarget(
  messages: ChatMessage[],
  error: ChatMessage,
  sessionId: string,
): InterruptedContinuationTarget | undefined {
  const base = baseTurnRecoveryTarget(messages, error);
  if (!base || base.user._automaticRecoveryAttempted === true) return undefined;
  if (base.user._source !== "server" && !base.user._turnTapeId) return undefined;
  const durableRows = base.rows.filter(
    (message) => message._source === "server" || !!message._turnTapeId,
  );
  const assessment = assessTurnRecoveryTape(durableRows);
  if (!isRecoveryAssessmentEligible(base.user, durableRows, assessment)) return undefined;
  const rootClientMessageId = resolveRecoveryLineageRoot(base.user);
  if (!rootClientMessageId) return undefined;
  const currentAttempt = resolveCurrentRecoveryAttempt(
    base.user,
    error,
    durableRows,
    rootClientMessageId,
  );
  if (
    shouldPauseSilentAutomaticRecovery({
      errorCode: error._errorCode ?? "",
      currentAttempt,
      records: durableRows,
    }) ||
    currentAttempt >= AUTOMATIC_TURN_RETRY_LIMIT
  ) {
    return undefined;
  }
  const attempt = currentAttempt + 1;
  const identity = turnRecoveryAttemptIdentity(sessionId, rootClientMessageId, attempt);
  if (recoveryIdentityAlreadyExists(messages, identity)) return undefined;
  return {
    user: base.user,
    error: base.error,
    mode: assessment.mode,
    ...identity,
    rootClientMessageId,
    attempt,
    max: AUTOMATIC_TURN_RETRY_MAX,
  };
}

const retiredModelAliases = new Map<string, string>();

/** Register a retired-model → replacement-model rewrite (populated by host compat shims). */
export function registerRetiredModelAlias(retiredModel: string, replacementModel: string): void {
  if (retiredModel && replacementModel) {
    retiredModelAliases.set(retiredModel, replacementModel);
  }
}

/** Persisted pre-cutover turns replay on the registered replacement model when present. */
export function normalizeRetiredRouting(
  routing: ChatRoutingSnapshot | undefined,
): ChatRoutingSnapshot | undefined {
  if (!routing?.model) return routing;
  const replacement = retiredModelAliases.get(routing.model);
  if (!replacement) return routing;
  return { ...routing, model: replacement };
}

/** Exact retry CTA eligibility — strictly aligned with fields read by `retryMessage`. */
export function preciseRetryEligible(
  msg: Pick<
    ChatMessage,
    "_routing" | "_media" | "_retryMedia" | "_userPayloadDeferred" | "_deferredRetryEligible"
  >,
): boolean {
  if (!msg._routing) return false;
  if (msg._userPayloadDeferred === true) return msg._deferredRetryEligible === true;
  const hadAttachments = (msg._media?.length ?? 0) > 0 || (msg._retryMedia?.length ?? 0) > 0;
  if (!hadAttachments) return true;
  const source = msg._retryMedia ?? msg._media;
  if (!source || source.length === 0) return false;
  return source.every(
    (r) =>
      (typeof r.url === "string" && r.url.length > 0) ||
      (typeof r.base64 === "string" && r.base64.length > 0),
  );
}

/**
 * Whether a queued user message can be steered onto an active swarm board
 * without losing media, reply quotes, deferred sidecars, or distinct `_modelText` (OCV5-945 B11).
 */
export function canSteerQueuedMessageToSwarm(
  msg: Pick<
    ChatMessage,
    | "role"
    | "status"
    | "text"
    | "_modelText"
    | "_media"
    | "_retryMedia"
    | "_imageEdit"
    | "_routing"
    | "_replyTo"
    | "_userPayloadDeferred"
    | "_payloadDeferred"
  >,
): boolean {
  if (msg.role !== "user" || msg.status !== "queued" || msg._routing?.effortLevel === "persistent") return false;
  const visible = msg.text ?? "";
  if (visible.trim().length === 0) return false;
  if (msg._modelText !== undefined && msg._modelText !== visible) return false;
  if ((msg._media?.length ?? 0) > 0 || (msg._retryMedia?.length ?? 0) > 0) return false;
  if (msg._imageEdit || msg._replyTo) return false;
  if (msg._userPayloadDeferred === true || msg._payloadDeferred === true) return false;
  return true;
}

/**
 * True ONLY when a `sendSwarmSteer` error proves the server rejected the request before
 * appending any board post (HTTP 4xx excluding 408 Request Timeout and 429 Too Many Requests).
 * Timeouts, network disconnects, and 5xx leave outcome unknown so `_steerPendingKey` is preserved.
 */
export function isDefiniteSteerRejectionError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return (
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

/** Reconstruct one exact user replay body for retry and regenerate. */
export function exactUserReplayPayload(
  msg: Pick<ChatMessage, "text" | "_modelText" | "_media" | "_retryMedia" | "_imageEdit" | "_replyTo">,
): {
  text: string;
  displayText?: string;
  media?: InboundMessage["content"]["media"];
  imageEdit?: NonNullable<InboundMessage["content"]>["imageEdit"];
  replyTo?: MessageReplyQuote;
} {
  const displayText = msg.text ?? "";
  const text = msg._modelText ?? displayText;
  const sourceMedia = msg._retryMedia ?? msg._media;
  const media = sourceMedia && sourceMedia.length > 0 ? sourceMedia : undefined;
  return {
    text,
    ...(displayText !== text ? { displayText } : {}),
    ...(media ? { media } : {}),
    ...(msg._imageEdit ? { imageEdit: msg._imageEdit } : {}),
    ...(msg._replyTo ? { replyTo: msg._replyTo } : {}),
  };
}

/** Adaptive streaming render throttle window based on measured render cost. */
export function streamNotifyWindowMs(renderCostMs: number): number {
  const cost = Number.isFinite(renderCostMs) && renderCostMs > 0 ? renderCostMs : 0;
  return Math.min(
    STREAM_NOTIFY_MAX_MS,
    Math.max(STREAM_NOTIFY_MS, Math.round(cost * STREAM_NOTIFY_COST_FACTOR)),
  );
}

/** Exponential moving average of streaming render cost. */
export function nextStreamRenderCostMs(previous: number, sample: number): number {
  if (!Number.isFinite(sample) || sample < 0) return previous;
  return previous > 0 ? previous * 0.6 + sample * 0.4 : sample;
}

/** Shared helper projecting a `ChatRoutingSnapshot` onto `InboundMessage` top-level fields. */
export function routingWireFields(
  routing: ChatRoutingSnapshot | undefined,
  includeSwitchAuth = true,
): Partial<InboundMessage> {
  if (!routing) return {};
  const out: Partial<InboundMessage> = {};
  if (Object.prototype.hasOwnProperty.call(routing, "effortLevel")) {
    out.effortLevel = routing.effortLevel as InboundMessage["effortLevel"];
  }
  if (routing.model) out.model = routing.model;
  if (includeSwitchAuth && routing.modelSwitchId) out.modelSwitchId = routing.modelSwitchId;
  if (includeSwitchAuth && routing.modelSwitchConsent) {
    out.modelSwitchConsent = routing.modelSwitchConsent;
  }
  if (routing.teamMode) out.teamMode = true;
  if (routing.swarmMode) out.swarmMode = true;
  if (routing.swarmAllowCrossFamily === true && (routing.collabMode === "swarm" ||
      (!routing.collabMode && routing.swarmMode))) out.swarmAllowCrossFamily = true;
  if (routing.collabMode) out.collabMode = routing.collabMode;
  if (routing.advisorModel) out.advisorModel = routing.advisorModel;
  if (routing.collabConfigVersion) out.collabConfigVersion = routing.collabConfigVersion;
  if (routing.expertTeam) out.expertTeam = routing.expertTeam;
  if (routing.roundtableHandoff) out.roundtableHandoff = routing.roundtableHandoff;
  if (routing.contextTier) out.contextTier = routing.contextTier;
  if (routing.serviceTier) out.serviceTier = routing.serviceTier;
  return out;
}

export type ModelSwitchAuthCandidate = {
  model?: string;
  agentId?: string;
  teamMode?: boolean;
  swarmMode?: boolean;
  collabMode?: CollaborationMode;
  advisorModel?: string;
  contextTier?: InboundMessage["contextTier"];
  serviceTier?: InboundMessage["serviceTier"];
  modelSwitchId?: string;
  modelSwitchConsent?: string;
  excludeMsgId?: string;
};

function resolveEffectiveCollabMode(
  collabMode: CollaborationMode | undefined,
  teamMode: boolean | undefined,
  swarmMode: boolean | undefined,
): CollaborationMode {
  if (collabMode) return collabMode;
  if (teamMode) return "team";
  if (swarmMode) return "swarm";
  return "solo";
}

/**
 * Whether a send on `sess` is a verified same-model/same-route continuation that can
 * synchronously bypass `authorizeSwitch` (0ms WS push) without weakening cross-model,
 * cross-agent, collaboration-mode, tier, or pending-switch-gate safety checks.
 */
export function canBypassSameModelSwitchAuthorization(
  sess: ChatSession | undefined,
  candidate: ModelSwitchAuthCandidate,
): boolean {
  if (!sess || !candidate.model || !Array.isArray(sess.messages)) return false;
  if (sess._preparedModelSwitch || candidate.modelSwitchId || candidate.modelSwitchConsent) {
    return false;
  }
  if (sess._dispatchPaused || sess._agentSwitchedAt) return false;
  if (candidate.agentId && sess.agentId && candidate.agentId !== sess.agentId) return false;
  if (sess._selectedModelId && sess._selectedModelId !== candidate.model) return false;

  let priorUser: ChatMessage | undefined;
  for (let i = sess.messages.length - 1; i >= 0; i--) {
    const m = sess.messages[i];
    if (m && m.role === "user" && m.id !== candidate.excludeMsgId) {
      priorUser = m;
      break;
    }
  }
  if (!priorUser) return false;
  if (
    priorUser.status === "error" ||
    priorUser.status === "queued" ||
    priorUser._sendCancelled === true
  ) {
    return false;
  }
  const confirmedPrior =
    priorUser._source === "server" ||
    priorUser.status === "sent" ||
    priorUser.status === "read" ||
    priorUser.status === "replied" ||
    priorUser._deliveryState === "accepted" ||
    priorUser._deliveryState === "admitted";
  if (!confirmedPrior) return false;

  if (
    sess.messages.some(
      (m) =>
        m &&
        m.role === "assistant" &&
        m._clientMessageId === priorUser.id &&
        isModelSwitchConfirmationReason(m._errorCode),
    )
  ) {
    return false;
  }

  const priorRouting =
    priorUser._routing ?? (!candidate.excludeMsgId ? sess._lastRouting : undefined);
  if (!priorRouting?.model || priorRouting.model !== candidate.model) return false;

  const priorTeam =
    priorRouting.collabMode !== undefined
      ? collabModeToTeamMode(priorRouting.collabMode)
      : Boolean(priorRouting.teamMode);
  const nextTeam =
    candidate.collabMode !== undefined
      ? collabModeToTeamMode(candidate.collabMode)
      : Boolean(candidate.teamMode);
  if (priorTeam !== nextTeam) return false;

  const priorSwarm =
    priorRouting.collabMode !== undefined
      ? collabModeToSwarmMode(priorRouting.collabMode)
      : Boolean(priorRouting.swarmMode);
  const nextSwarm =
    candidate.collabMode !== undefined
      ? collabModeToSwarmMode(candidate.collabMode)
      : Boolean(candidate.swarmMode);
  if (priorSwarm !== nextSwarm) return false;

  const priorCollab = resolveEffectiveCollabMode(priorRouting.collabMode, priorTeam, priorSwarm);
  const nextCollab = resolveEffectiveCollabMode(candidate.collabMode, nextTeam, nextSwarm);
  if (priorCollab !== nextCollab) return false;

  if ((priorRouting.advisorModel ?? "") !== (candidate.advisorModel ?? "")) return false;
  if ((priorRouting.contextTier ?? "") !== (candidate.contextTier ?? "")) return false;
  if ((priorRouting.serviceTier ?? "") !== (candidate.serviceTier ?? "")) return false;
  return true;
}

function hasVisibleTextBlock(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false;
  return blocks.some((block) => {
    const candidate = block as { kind?: unknown; text?: unknown };
    return (
      candidate?.kind === "text" &&
      typeof candidate.text === "string" &&
      candidate.text.trim().length > 0
    );
  });
}

/** 宿主注入的「页面隐藏窗口」测量（Web: document.visibilityState 跟踪；Native 可不装）。 */
export interface FirstTextPaintVisibilityHost {
  ensureTracking(): void;
  wasHiddenBetween(startedAt: number, frameAt: number, backgroundAtFrame: boolean): boolean;
}

let visibilityHost: FirstTextPaintVisibilityHost | null = null;

export function setFirstTextPaintVisibilityHost(host: FirstTextPaintVisibilityHost | null): void {
  visibilityHost = host;
}

export function prepareFirstTextPaint(
  sessions: ReadonlyMap<string, ChatSession>,
  firstTextPaintTraceIds: Set<string>,
  frame: OutboundMessageWire,
): NonNullable<ChatMessage["_firstTextPaintProbe"]> | null {
  const traceId = typeof frame.traceId === "string" ? frame.traceId : "";
  const sessionId = frame.peer?.id;
  const clientMessageId = frame.clientMessageId;
  if (
    !/^[0-9a-f]{32}$/.test(traceId) ||
    typeof sessionId !== "string" ||
    typeof clientMessageId !== "string" ||
    firstTextPaintTraceIds.has(traceId)
  ) {
    return null;
  }
  const sess = sessions.get(sessionId);
  if (!sess || sess._activeClientMessageId !== clientMessageId) return null;
  if (!hasVisibleTextBlock(frame.blocks)) return null;
  const alreadyVisible = sess.messages.some(
    (message) =>
      message.role === "assistant" &&
      (message._clientMessageId === clientMessageId || message._turnOwnerId === clientMessageId) &&
      message.text.trim().length > 0,
  );
  if (alreadyVisible) return null;
  const user = sess.messages.find((message) => message.role === "user" && message.id === clientMessageId);
  if (!user || !Number.isFinite(user.ts)) return null;
  const frameAt = Date.now();
  const backgroundAtFrame = getRuntimeEnv().isBackground();
  visibilityHost?.ensureTracking();
  const wasHidden = visibilityHost
    ? visibilityHost.wasHiddenBetween(user.ts, frameAt, backgroundAtFrame)
    : backgroundAtFrame;
  return {
    traceId,
    sessionId,
    clientMessageId,
    startedAt: user.ts,
    backgroundAtFrame,
    frameAt,
    hiddenBeforeFrame: wasHidden,
    ...(user._clientDeviceClass ? { deviceClass: user._clientDeviceClass } : {}),
  };
}

export function attachFirstTextPaintProbe(
  sessions: ReadonlyMap<string, ChatSession>,
  firstTextPaintTraceIds: Set<string>,
  probe: NonNullable<ChatMessage["_firstTextPaintProbe"]>,
): void {
  const sess = sessions.get(probe.sessionId);
  const target = sess?.messages.find(
    (message) =>
      message.role === "assistant" &&
      (message._clientMessageId === probe.clientMessageId ||
        message._turnOwnerId === probe.clientMessageId) &&
      message.text.trim().length > 0,
  );
  if (!target) return;
  if (firstTextPaintTraceIds.size >= 1024) firstTextPaintTraceIds.clear();
  firstTextPaintTraceIds.add(probe.traceId);
  target._firstTextPaintProbe = probe;
}

function isQuietReplayDeltaCandidate(frame: OutboundMessageWire): boolean {
  if (frame.isFinal || frame.meta || !Array.isArray(frame.blocks) || frame.blocks.length === 0) {
    return false;
  }
  if (!Object.keys(frame).every((key) => QUIET_REPLAY_FRAME_KEYS.has(key))) return false;
  return frame.blocks.every(
    (block) =>
      (block?.kind === "text" || block?.kind === "thinking") &&
      Object.keys(block).every((key) => QUIET_REPLAY_BLOCK_KEYS.has(key)),
  );
}

function captureReplaySessionFingerprint(sess: ChatSession, offlineQueueLen: number): unknown[] {
  let textLength = 0;
  let userStatuses = "";
  for (const message of sess.messages) {
    textLength += message.text?.length ?? 0;
    if (message.role === "user") userStatuses += `${message.status ?? ""},`;
  }
  return [
    sess.messages,
    sess.messages.length,
    textLength,
    userStatuses,
    offlineQueueLen,
    sess._preparedModelSwitch,
    sess._streamingAssistant,
    sess._streamingAssistant?.text?.length,
    sess._streamingThinking,
    sess._streamingThinking?.text?.length,
    sess._sendingInFlight,
    sess._activeClientMessageId,
    sess._turnStatus,
  ];
}

export function createTextReplayProbe(
  sessions: ReadonlyMap<string, ChatSession>,
  getOfflineQueueLength: () => number,
  frame: OutboundMessageWire,
): { unchanged: () => boolean } | null {
  if (!isQuietReplayDeltaCandidate(frame)) return null;
  const sess = frame.peer?.id ? sessions.get(frame.peer.id) : undefined;
  if (!sess) return null;
  const before = captureReplaySessionFingerprint(sess, getOfflineQueueLength());
  return {
    unchanged: () => {
      // Live appends normally replace the immutable slice. Its identity
      // alone disproves a replay; keep the full check for in-place updates.
      if (sess.messages !== before[0]) return false;
      const after = captureReplaySessionFingerprint(sess, getOfflineQueueLength());
      return before.every((value, index) => Object.is(value, after[index]));
    },
  };
}
