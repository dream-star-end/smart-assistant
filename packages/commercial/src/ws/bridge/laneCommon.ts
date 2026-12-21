import { WebSocket, type RawData } from "ws";
import type { CursorContextTier } from "@openclaude/protocol";
import { readTotalSpendableBalance } from "../../billing/preCheck.js";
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
import { CLOSE_BRIDGE } from "./constants.js";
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
  expectedEngine: "antigravity" | "cursor" | "pi" | "zcode";
  expectedModelId: string;
  rejectCode: string;
  onDispatch: (rec: AdmittedDispatch | undefined) => void;
  abortAfterAttach?: (rec: AdmittedDispatch | undefined) => Promise<boolean>;
  getContextTier?: (enriched: Record<string, unknown>) => CursorContextTier | null;
  extraMismatch?: (exec: ResolvedTurnExecution) => boolean;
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
  if (args.abortAfterAttach && (await args.abortAfterAttach(dispatchRecord))) return null;
  if (!ctx.authorityOn) return { enriched, dispatchRecord, authorityExec: null };
  const authorityExec = await resolveAuthorityExecOrReject(ctx, {
    model: lane.authorityModelCapture,
    classifiedCodex: true,
    log: logCapture,
    onReject: rejectPromptQueueDispatch,
    turn: turnIdentity,
    ...(args.getContextTier ? { contextTier: args.getContextTier(enriched) } : {}),
  });
  if (authorityExec === null) {
    failDispatchPreForward(ctx, dispatchRecord, rejectCode);
    return null;
  }
  const modelMismatch =
    authorityExec.canonicalModel !== expectedModelId &&
    (!ctx.shared.deps.resolveLogicalModelPoolTarget || args.extraMismatch?.(authorityExec) === true);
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

export async function resolveSpendableBalanceOrReject(args: {
  lane: ExternalEngineLaneBaseArgs;
  turnIdentity: InboundTurnIdentity;
  dispatchRecord: AdmittedDispatch | undefined;
  lookupFailLogMsg: string;
  lookupFailCode: string;
  unavailableCode: string;
  unavailableMessage: string;
  closeOnInsufficientCredits?: boolean;
  failBeforeRejectOnLookupError?: boolean;
}): Promise<bigint | null> {
  const { lane, turnIdentity, dispatchRecord } = args;
  const { ctx, logCapture, rejectPromptQueueDispatch } = lane;
  let spendable: bigint;
  try {
    spendable = await readTotalSpendableBalance(ctx.uid);
  } catch (err) {
    logCapture?.error(args.lookupFailLogMsg, { err });
    if (args.failBeforeRejectOnLookupError) {
      failDispatchPreForward(ctx, dispatchRecord, args.lookupFailCode);
      rejectAndSendErrorIfOpen(ctx, rejectPromptQueueDispatch, args.unavailableCode, args.unavailableMessage, turnIdentity);
    } else {
      rejectPromptQueueDispatch(args.unavailableCode);
      failDispatchPreForward(ctx, dispatchRecord, args.lookupFailCode);
      sendErrorIfOpen(ctx, args.unavailableCode, args.unavailableMessage, turnIdentity);
    }
    return null;
  }
  if (spendable <= 0n) {
    rejectPromptQueueDispatch("ERR_INSUFFICIENT_CREDITS");
    failDispatchPreForward(ctx, dispatchRecord, "insufficient_credits");
    sendErrorIfOpen(
      ctx, "ERR_INSUFFICIENT_CREDITS", `insufficient credits: balance=${spendable} required=1`,
      turnIdentity,
      args.closeOnInsufficientCredits
        ? { code: CLOSE_BRIDGE.BILLING_POLICY, reason: "insufficient_credits" }
        : undefined,
    );
    return null;
  }
  return spendable;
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
    const finalCanonicalModel =
      typeof authorityFields?.model === "string" && authorityFields.model.length > 0
        ? authorityFields.model
        : authorityExec.canonicalModel;
    await bindAuthorityTurnDispatch(ctx.shared.deps.pgPool, {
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
        ? { agentContainerId: ctx.containerId, runtimeKind: ctx.endpoint.desktop ? "desktop" : "docker" }
        : {}),
    });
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

function buildCrossPoolFields(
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
  onTooBig: (rewrittenLen: number, max: number) => void;
}): { buf: Buffer; len: number } | null {
  const str = JSON.stringify(args.frame);
  const len = Buffer.byteLength(str);
  const max = args.ctx.shared.config.maxFrameBytes;
  if (len > max) {
    args.log?.error(args.tooBigLogMsg, { rewrittenLen: len, max });
    args.onTooBig(len, max);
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
