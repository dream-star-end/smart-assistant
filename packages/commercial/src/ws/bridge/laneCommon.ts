import { WebSocket, type RawData } from "ws";
import { bindAuthorityTurnDispatch } from "../../billing/verificationSponsorship.js";
import type { Logger } from "../../logging/logger.js";
import type { FallbackWireOutcomeHandler } from "../userChatBridgeLocalFallbackTransport.js";
import { sendErrorFrame } from "../userErrorFrames.js";
import {
  resolveAuthorityExecOrReject,
  sealAuthorityFieldsOrReject,
  type SealAuthorityFieldsArgs,
} from "./connectionAuthority.js";
import {
  dispatchAuthorityField,
  failDispatchPreForward,
  lookupAdmittedDispatch,
  trackSealedMigration,
} from "./connectionDispatch.js";
import { matchesAuthorityEngine } from "./enginePolicy.js";
import { attachMasterTurnState } from "./masterTurnState.js";
import type {
  AdmittedDispatch,
  BridgeConnectionCtx,
  ExternalEngineLaneBaseArgs,
  InboundTurnIdentity,
  ResolvedTurnExecution,
} from "./types.js";
import { closeWsSafely } from "./wireHelpers.js";

export type ForwardPreparedFrameFn = (
  frameData: RawData,
  frameIsBinary: boolean,
  frameLength: number,
  dispatchRecord?: AdmittedDispatch,
  onWireOutcome?: FallbackWireOutcomeHandler,
) => boolean | Promise<boolean>;

export type CloseWsSpec = { code: number; reason: string };

export function sendErrorIfOpen(
  ctx: BridgeConnectionCtx,
  code: string,
  message: string,
  turn?: InboundTurnIdentity,
  close?: CloseWsSpec,
): void {
  if (ctx.cleaned || ctx.userWs.readyState !== WebSocket.OPEN) return;
  sendErrorFrame(ctx.userWs, code, message, turn);
  if (close) closeWsSafely(ctx.userWs, close.code, close.reason);
}

export function rejectAndSendErrorIfOpen(
  ctx: BridgeConnectionCtx,
  rejectPromptQueueDispatch: (code: string) => void,
  code: string,
  message: string,
  turn?: InboundTurnIdentity,
  close?: CloseWsSpec,
): void {
  rejectPromptQueueDispatch(code);
  sendErrorIfOpen(ctx, code, message, turn, close);
}

export function sendTurnErrorIfOpen(
  ctx: BridgeConnectionCtx,
  sendTurnErrorFrame: (code: string, message: string) => void,
  code: string,
  message: string,
  close?: CloseWsSpec,
): void {
  if (ctx.cleaned || ctx.userWs.readyState !== WebSocket.OPEN) return;
  sendTurnErrorFrame(code, message);
  if (close) closeWsSafely(ctx.userWs, close.code, close.reason);
}

export async function prepareExternalLaneTurn(args: {
  lane: ExternalEngineLaneBaseArgs;
  turnIdentity: InboundTurnIdentity;
  expectedEngine: "pi";
  expectedModelId: string;
  rejectCode: string;
  onDispatch: (rec: AdmittedDispatch | undefined) => void;
  notifyOnMismatch?: boolean;
}): Promise<{
  enriched: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch | undefined;
  authorityExec: ResolvedTurnExecution | null;
} | null> {
  const { lane, turnIdentity, expectedEngine, expectedModelId, rejectCode } = args;
  const { ctx, logCapture, rejectPromptQueueDispatch } = lane;
  const enriched = await attachMasterTurnState(
    ctx, lane.parsedCapture, logCapture, lane.traceCapture, lane.persistUserRow,
    rejectPromptQueueDispatch, lane.authorityModelCapture, lane.recoveryJob,
    lane.pretrackedEnrichment, false, lane.automaticFailover === true,
  );
  if (enriched === null) return null;
  const dispatchRecord = lookupAdmittedDispatch(ctx, enriched);
  args.onDispatch(dispatchRecord);
  if (!ctx.authorityOn) return { enriched, dispatchRecord, authorityExec: null };
  const authorityExec = await resolveAuthorityExecOrReject(ctx, {
    model: lane.authorityModelCapture,
    classifiedCodex: true,
    log: logCapture,
    onReject: rejectPromptQueueDispatch,
    turn: turnIdentity,
  });
  if (authorityExec === null) {
    failDispatchPreForward(ctx, dispatchRecord, rejectCode);
    return null;
  }
  const modelMismatch =
    authorityExec.canonicalModel !== expectedModelId &&
    !ctx.shared.deps.resolveLogicalModelPoolTarget;
  if (!matchesAuthorityEngine(authorityExec.engine, expectedEngine) || modelMismatch) {
    failDispatchPreForward(ctx, dispatchRecord, rejectCode);
    if (args.notifyOnMismatch) {
      rejectAndSendErrorIfOpen(
        ctx, rejectPromptQueueDispatch, "MODEL_CONFIG_CHANGED_RETRY_TURN",
        "model configuration changed, please resend", turnIdentity,
      );
    }
    return null;
  }
  return { enriched, dispatchRecord, authorityExec };
}

export function buildAuthorityTurnDispatchArgs(args: {
  ctx: BridgeConnectionCtx;
  authorityTurnId: string;
  authorityExec: ResolvedTurnExecution;
  authorityFields?: Record<string, unknown>;
  enriched: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch;
}) {
  const { ctx, authorityTurnId, authorityExec, authorityFields, enriched, dispatchRecord } = args;
  const finalCanonicalModel =
    typeof authorityFields?.model === "string" && authorityFields.model.length > 0
      ? authorityFields.model
      : authorityExec.canonicalModel;
  return {
    authorityTurnId,
    dispatchId: dispatchRecord.dispatchId,
    userId: ctx.uid,
    sessionId: dispatchRecord.sessionId,
    dispatchModel: typeof enriched.model === "string" ? enriched.model : null,
    canonicalModel: finalCanonicalModel,
    attemptNo: dispatchRecord.attemptNo,
    ownerId: dispatchRecord.leaseOwnerId,
    leaseEpoch: dispatchRecord.leaseEpoch,
    ...(ctx.containerId !== undefined
      ? { agentContainerId: ctx.containerId, runtimeKind: ctx.endpoint.desktop ? ("desktop" as const) : ("docker" as const) }
      : {}),
  };
}

export async function bindTurnAuthorityDispatch(args: {
  ctx: BridgeConnectionCtx;
  log: Logger | null;
  turnIdentity: InboundTurnIdentity;
  rejectPromptQueueDispatch: (code: string) => void;
  authorityExec: ResolvedTurnExecution | null;
  authorityFields?: Record<string, unknown>;
  enriched: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch | undefined;
  authorityTurnId: string | undefined;
  failureLogMsg: string;
  onFailure?: () => void;
}): Promise<boolean> {
  const { ctx, log, turnIdentity, rejectPromptQueueDispatch, authorityExec, authorityFields, enriched, dispatchRecord, authorityTurnId } = args;
  if (authorityTurnId === undefined || dispatchRecord === undefined || authorityExec === null) return true;
  try {
    if (!ctx.shared.deps.pgPool) throw new Error("authority turn dispatch binding requires pgPool");
    await bindAuthorityTurnDispatch(
      ctx.shared.deps.pgPool,
      buildAuthorityTurnDispatchArgs({ ctx, authorityTurnId, authorityExec, authorityFields, enriched, dispatchRecord }),
    );
    return true;
  } catch (err) {
    log?.error(args.failureLogMsg, { err, dispatchId: dispatchRecord.dispatchId });
    rejectPromptQueueDispatch("DURABLE_DISPATCH_UNAVAILABLE");
    failDispatchPreForward(ctx, dispatchRecord, "authority_turn_dispatch_unavailable");
    args.onFailure?.();
    sendErrorIfOpen(
      ctx, "DURABLE_DISPATCH_UNAVAILABLE",
      "durable dispatch attribution unavailable, retry this turn shortly", turnIdentity,
    );
    return false;
  }
}

export interface CrossPoolSealOpts {
  sessionId?: string | null;
  historicalFrame?: Readonly<Record<string, unknown>>;
  excludeClientMessageId?: string | null;
  migrationSessionKey?: string | null;
}

export type SealLaneAuthorityArgs = Omit<
  SealAuthorityFieldsArgs,
  "exec" | "sessionId" | "historicalMessages" | "excludeClientMessageId" | "enableCrossPoolCheckpoint"
> & {
  ctx: BridgeConnectionCtx;
  authorityExec: ResolvedTurnExecution | null;
  dispatchRecord?: AdmittedDispatch;
  crossPool?: CrossPoolSealOpts;
  failCode?: string;
  useRejectCodeAsFailCode?: boolean;
};

export function buildCrossPoolFields(
  crossPool: CrossPoolSealOpts | undefined,
  inboundFrame: Readonly<Record<string, unknown>> | undefined,
): Partial<SealAuthorityFieldsArgs> {
  if (!crossPool) return {};
  const histSource = crossPool.historicalFrame ?? inboundFrame;
  return {
    ...(crossPool.sessionId ? { sessionId: crossPool.sessionId } : {}),
    historicalMessages: Array.isArray(histSource?._masterHistoricalMessages)
      ? (histSource._masterHistoricalMessages as readonly unknown[])
      : undefined,
    ...(crossPool.excludeClientMessageId ? { excludeClientMessageId: crossPool.excludeClientMessageId } : {}),
    enableCrossPoolCheckpoint: true,
  };
}

export async function sealLaneAuthorityFields(
  args: SealLaneAuthorityArgs,
): Promise<Record<string, unknown> | null> {
  const { ctx, authorityExec, dispatchRecord, crossPool, failCode, useRejectCodeAsFailCode, onReject, ...rest } = args;
  if (authorityExec === null) return {};
  const rejectState: { code: string | null } = { code: null };
  const wrappedOnReject = useRejectCodeAsFailCode
    ? (code: string): void => {
        rejectState.code = code;
        onReject?.(code);
      }
    : onReject;
  const sealed = await sealAuthorityFieldsOrReject(ctx, {
    ...rest,
    exec: authorityExec,
    onReject: wrappedOnReject,
    ...buildCrossPoolFields(crossPool, rest.inboundFrame),
  });
  if (sealed === null) {
    const resolvedFail = useRejectCodeAsFailCode
      ? (rejectState.code?.toLowerCase() ?? failCode ?? "authority_seal_rejected")
      : failCode;
    if (resolvedFail !== undefined) failDispatchPreForward(ctx, dispatchRecord, resolvedFail);
    return null;
  }
  if (crossPool) trackSealedMigration(ctx, dispatchRecord, crossPool.migrationSessionKey, sealed);
  return sealed;
}

export function encodeFrameOrFailTooBig(args: {
  ctx: BridgeConnectionCtx;
  frame: Record<string, unknown>;
  log: Logger | null;
  tooBigLogMsg: string;
  onTooBig: (rewrittenLen: number, maxFrameBytes: number) => void;
}): { buf: Buffer; len: number } | null {
  const str = JSON.stringify(args.frame);
  const len = Buffer.byteLength(str);
  const maxFrameBytes = args.ctx.shared.config.maxFrameBytes;
  if (len > maxFrameBytes) {
    args.log?.error(args.tooBigLogMsg, { rewrittenLen: len, max: maxFrameBytes });
    args.onTooBig(len, maxFrameBytes);
    return null;
  }
  return { buf: Buffer.from(str, "utf8"), len };
}

export async function encodeAndForwardExternalFrame(args: {
  lane: ExternalEngineLaneBaseArgs;
  frame: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch | undefined;
  onTooBig?: () => void | Promise<void>;
}): Promise<boolean> {
  const { lane, frame, dispatchRecord } = args;
  const { ctx, rejectPromptQueueDispatch, forwardPreparedFrame } = lane;
  const encoded = JSON.stringify({ ...frame, ...dispatchAuthorityField(ctx, dispatchRecord) });
  const len = Buffer.byteLength(encoded);
  if (len > ctx.shared.config.maxFrameBytes) {
    failDispatchPreForward(ctx, dispatchRecord, "ERR_FRAME_TOO_BIG");
    rejectPromptQueueDispatch("ERR_FRAME_TOO_BIG");
    await args.onTooBig?.();
    return false;
  }
  return forwardPreparedFrame(Buffer.from(encoded, "utf8"), false, len, dispatchRecord);
}
