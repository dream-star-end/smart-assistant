import { readTotalSpendableBalance } from "../../billing/preCheck.js";
import { bindAuthorityTurnDispatch } from "../../billing/verificationSponsorship.js";
import type { ClaimedRecoveryJob } from "../../dispatch/turnRecoveryStore.js";
import type { Logger } from "../../logging/logger.js";
import type { PromptQueueDispatchRequest } from "../promptQueueDispatchTypes.js";
import {
  createLocalFallbackWireTracker,
  prepareBridgeLocalFallbackTransport,
} from "../userChatBridgeLocalFallbackTransport.js";
import type { LocalFallbackCommittedHandle } from "../userChatBridgeRemotePoolSeal.js";
import { resolveAuthorityExecOrReject, sealAuthorityFieldsOrReject } from "./connectionAuthority.js";
import {
  expireCodexRouteToken,
  isCurrentCodexTurnState,
  releaseCodexTurnState,
  retryPendingGrokLeaseRelease,
} from "./connectionCodexState.js";
import {
  dispatchAuthorityField as dispatchAuthorityFieldImpl,
  failDispatchPreForward,
  lookupAdmittedDispatch as lookupAdmittedDispatchImpl,
  trackSealedMigration,
} from "./connectionDispatch.js";
import { CLOSE_BRIDGE } from "./constants.js";
import { needsServerBillingRequestId } from "./enginePolicy.js";
import {
  buildAuthorityTurnDispatchArgs,
  buildCrossPoolFields,
  encodeFrameOrFailTooBig,
  sealLaneAuthorityFields,
  sendErrorIfOpen,
  type ForwardPreparedFrameFn,
} from "./laneCommon.js";
import { attachMasterTurnState } from "./masterTurnState.js";
import type {
  AdmittedDispatch,
  BridgeConnectionCtx,
  EnrichmentDispatchState,
  InboundTurnIdentity,
  ResolvedTurnExecution,
} from "./types.js";
import { codexPeerKey, ensureRequestIdServerSide } from "./wireHelpers.js";

export type { ForwardPreparedFrameFn };

export interface AnnotatedImageLaneArgs {
  ctx: BridgeConnectionCtx;
  inboundParsedCapture: Record<string, unknown> | null;
  turnTraceIdCapture: string | null;
  turnLogCapture: Logger | null;
  authorityModelCapture: string | null;
  annotatedTurnIdentity: InboundTurnIdentity;
  persistUserRow: boolean;
  recoveryJob: ClaimedRecoveryJob | undefined;
  pretrackedEnrichment: EnrichmentDispatchState | undefined;
  rejectPromptQueueDispatch: (code: string) => void;
  forwardPreparedFrame: ForwardPreparedFrameFn;
}

async function sealAndForwardAnnotatedFrame(
  args: AnnotatedImageLaneArgs,
  enrichedParsed: Record<string, unknown>,
  dispatchRecordA: AdmittedDispatch | undefined,
  authorityExec: ResolvedTurnExecution | null,
): Promise<void> {
  const { ctx, turnLogCapture, annotatedTurnIdentity, rejectPromptQueueDispatch } = args;
  const requestId = dispatchRecordA ? dispatchRecordA.billingRequestId : ensureRequestIdServerSide();
  const authorityFields = await sealLaneAuthorityFields({
    ctx, authorityExec, billingRequestId: requestId, inboundFrame: enrichedParsed,
    forceNeedsVision: true, log: turnLogCapture, onReject: rejectPromptQueueDispatch,
    turn: annotatedTurnIdentity, dispatchRecord: dispatchRecordA, useRejectCodeAsFailCode: true,
  });
  if (authorityFields === null) return;
  if (ctx.cleaned) {
    failDispatchPreForward(ctx, dispatchRecordA, "bridge_cleaned");
    return;
  }
  const encoded = encodeFrameOrFailTooBig({
    ctx, log: turnLogCapture,
    tooBigLogMsg: "user-chat-bridge: rewritten annotated image frame too big",
    frame: {
      ...enrichedParsed, requestId, traceId: args.turnTraceIdCapture,
      ...authorityFields, ...dispatchAuthorityFieldImpl(ctx, dispatchRecordA),
    },
    onTooBig: (rewrittenLen, maxFrameBytes) => {
      rejectPromptQueueDispatch("ERR_FRAME_TOO_BIG");
      failDispatchPreForward(ctx, dispatchRecordA, "ERR_FRAME_TOO_BIG");
      sendErrorIfOpen(
        ctx, "ERR_FRAME_TOO_BIG",
        `rewritten frame ${rewrittenLen} > max ${maxFrameBytes}`, annotatedTurnIdentity,
        { code: CLOSE_BRIDGE.TOO_BIG, reason: "frame too big" },
      );
    },
  });
  if (encoded === null) return;
  await args.forwardPreparedFrame(encoded.buf, false, encoded.len, dispatchRecordA);
}

export async function executeAnnotatedImageTurnLane(
  args: AnnotatedImageLaneArgs,
): Promise<AdmittedDispatch | undefined> {
  const { ctx, turnLogCapture, annotatedTurnIdentity, rejectPromptQueueDispatch } = args;
  let dispatchRecordA: AdmittedDispatch | undefined;
  try {
    if (args.turnTraceIdCapture === null || args.inboundParsedCapture === null) {
      rejectPromptQueueDispatch("ERR_INTERNAL");
      ctx.bridgeLog?.error("user-chat-bridge: annotated image frame missing trace invariant");
      sendErrorIfOpen(ctx, "ERR_INTERNAL", "trace invariant violated", annotatedTurnIdentity, {
        code: CLOSE_BRIDGE.INTERNAL, reason: "trace invariant",
      });
      return undefined;
    }
    const enrichedParsed = await attachMasterTurnState(
      ctx, args.inboundParsedCapture, turnLogCapture, args.turnTraceIdCapture,
      args.persistUserRow, rejectPromptQueueDispatch, args.authorityModelCapture,
      args.recoveryJob, args.pretrackedEnrichment, true,
    );
    if (enrichedParsed === null) return undefined;
    dispatchRecordA = lookupAdmittedDispatchImpl(ctx, enrichedParsed);
    if (ctx.cleaned) {
      failDispatchPreForward(ctx, dispatchRecordA, "bridge_cleaned");
      return dispatchRecordA;
    }
    let authorityExec: ResolvedTurnExecution | null = null;
    if (ctx.authorityOn) {
      authorityExec = await resolveAuthorityExecOrReject(ctx, {
        model: args.authorityModelCapture, classifiedCodex: true,
        log: turnLogCapture, onReject: rejectPromptQueueDispatch, turn: annotatedTurnIdentity,
      });
      if (authorityExec === null) {
        failDispatchPreForward(ctx, dispatchRecordA, "authority_rejected");
        return dispatchRecordA;
      }
    }
    await sealAndForwardAnnotatedFrame(args, enrichedParsed, dispatchRecordA, authorityExec);
    return dispatchRecordA;
  } catch (err) {
    ctx.bridgeLog?.error("user-chat-bridge: annotated image IIFE unexpected error", { err });
    rejectPromptQueueDispatch("ERR_INTERNAL");
    failDispatchPreForward(ctx, dispatchRecordA, "annotated_image_unexpected_exception");
    sendErrorIfOpen(ctx, "ERR_INTERNAL", "internal error", annotatedTurnIdentity);
    return dispatchRecordA;
  }
}

export interface CcbLaneArgs {
  ctx: BridgeConnectionCtx;
  inboundParsedCapture: Record<string, unknown>;
  turnTraceIdCapture: string;
  turnLogCapture: Logger | null;
  authorityModelCapture: string | null;
  classifiedCodexCapture: boolean;
  classifiedRemoteNativeCapture: boolean;
  ccbTurnIdentity: InboundTurnIdentity;
  agentIdCapture: string | null;
  persistUserRow: boolean;
  dispatchRequest: PromptQueueDispatchRequest | undefined;
  recoveryJob: ClaimedRecoveryJob | undefined;
  pretrackedEnrichment: EnrichmentDispatchState | undefined;
  rejectPromptQueueDispatch: (code: string) => void;
  forwardPreparedFrame: ForwardPreparedFrameFn;
}

function makeCcbLocalFallbackOption(
  args: CcbLaneArgs,
  authorityExec: ResolvedTurnExecution | null,
  enrichedParsed: Record<string, unknown>,
  dispatchRecordC: AdmittedDispatch | undefined,
  fallbackBox: { current: LocalFallbackCommittedHandle | null },
) {
  const { ctx } = args;
  if (
    authorityExec === null ||
    ctx.endpoint?.desktop ||
    authorityExec.placement !== "remote_pool" ||
    ctx.containerId === undefined
  ) {
    return {};
  }
  const cid = ctx.containerId;
  const { deps, adapters } = ctx.shared;
  return {
    prepareLocalFallbackTransport: (p: {
      readonly localExec: ResolvedTurnExecution;
      readonly dropNativeOptions?: boolean
      readonly billingRequestId?: string;
      readonly authorityTurnId?: string;
    }) =>
      prepareBridgeLocalFallbackTransport({
        ...p,
        uid: ctx.uid,
        containerId: cid,
        peerId: args.ccbTurnIdentity.peerId,
        clientMessageId: args.ccbTurnIdentity.clientMessageId,
        promptQueueGrantId: args.dispatchRequest?.grantId ?? null,
        agentId: args.agentIdCapture,
        traceId: args.turnTraceIdCapture,
        parsedCapture: args.inboundParsedCapture,
        enrichedParsed,
        dispatchRecord: dispatchRecordC,
        recoveryJob: args.recoveryJob,
        containerHasCodexSpeedTiers: ctx.containerHasCodexSpeedTiers,
        codexBillingEnabled: ctx.shared.codexBillingEnabled,
        sessionMaxMs: adapters.readCodexSessionMaxMs(),
        pgPool: deps.pgPool,
        preCheckRedis: deps.preCheckRedis,
        pricing: deps.pricing,
        codexBinding: deps.codexBinding,
        createCodexRoute: deps.createCodexRoute,
        renewCodexRoute: deps.renewCodexRoute,
        slotHeartbeatMs: deps.slotHeartbeatMs,
        admitAntigravityTurn: deps.admitAntigravityTurn,
        expireAntigravityRoute: deps.expireAntigravityRoute,
        activeCodexTurnsByPeer: ctx.activeCodexTurnsByPeer,
        inflightCodexTurns: ctx.inflightCodexTurns,
        pendingAntigravityRelays: ctx.pendingAntigravityRelays,
        codexPeerKey,
        isCurrentCodexTurnState: (s) => isCurrentCodexTurnState(ctx, s),
        releaseCodexTurnState: (s, r, e, pSlot) => releaseCodexTurnState(ctx, s, r, e, pSlot),
        expireCodexRouteToken: (t, r) => expireCodexRouteToken(ctx, t, r),
        retryPendingGrokLeaseRelease: (reqId) => retryPendingGrokLeaseRelease(ctx, reqId),
        modelCheckerHandle: ctx.modelCheckerHandle,
        catalogSnapshot: ctx.authorityDeps?.catalog.peek() ?? null,
        isCleaned: () => ctx.cleaned,
        log: args.turnLogCapture,
      }),
    onLocalFallbackCommitted: (h: LocalFallbackCommittedHandle) => {
      fallbackBox.current = h;
      if (dispatchRecordC) dispatchRecordC.remoteLane = false;
    },
  };
}

export async function executeCcbTurnLane(args: CcbLaneArgs): Promise<AdmittedDispatch | undefined> {
  const { ctx, turnLogCapture, ccbTurnIdentity, rejectPromptQueueDispatch } = args;
  const lookupAdmittedDispatch = (frameObj: Record<string, unknown>) =>
    lookupAdmittedDispatchImpl(ctx, frameObj);
  const signer = ctx.authorityDeps?.signer;
  let dispatchRecordC: AdmittedDispatch | undefined;
  try {
    let authorityExec: ResolvedTurnExecution | null = null;
    if (ctx.authorityOn) {
      authorityExec = await resolveAuthorityExecOrReject(ctx, {
        model: args.authorityModelCapture,
        classifiedCodex: args.classifiedCodexCapture,
        allowRemotePlacement: true,
        classifiedRemoteNative: args.classifiedRemoteNativeCapture,
        log: turnLogCapture,
        onReject: rejectPromptQueueDispatch,
        turn: ccbTurnIdentity,
      });
      if (authorityExec === null) return undefined;
    }
    const enrichedParsed = await attachMasterTurnState(
      ctx, args.inboundParsedCapture, turnLogCapture, args.turnTraceIdCapture,
      args.persistUserRow, rejectPromptQueueDispatch, args.authorityModelCapture,
      args.recoveryJob, args.pretrackedEnrichment,
    );
    if (enrichedParsed === null) return undefined;
    dispatchRecordC = lookupAdmittedDispatch(enrichedParsed);
    if (dispatchRecordC !== undefined) {
      if (typeof ccbTurnIdentity.sessionKey === "string" && ccbTurnIdentity.sessionKey) {
        dispatchRecordC.engineSessionKey = ccbTurnIdentity.sessionKey;
      }
      dispatchRecordC.remoteLane = authorityExec?.placement === "remote_pool";
    }
    const authorityTurnId =
      authorityExec === null || !signer ? undefined : signer.mintAuthorityTurnId();
    const codexFrameRequestId =
      authorityExec !== null && needsServerBillingRequestId(authorityExec.engine)
        ? (dispatchRecordC?.billingRequestId ?? ensureRequestIdServerSide())
        : undefined;
    await sealBindAndForwardCcbTurn({
      lane: args, authorityExec, enrichedParsed, dispatchRecordC, authorityTurnId, codexFrameRequestId,
    });
    return dispatchRecordC;
  } catch (err) {
    ctx.bridgeLog?.error("user-chat-bridge: ccb inbound IIFE unexpected error", { err });
    rejectPromptQueueDispatch("ERR_INTERNAL");
    failDispatchPreForward(ctx, dispatchRecordC, "ccb_inbound_unexpected_exception");
    sendErrorIfOpen(ctx, "ERR_INTERNAL", "internal error", ccbTurnIdentity);
    return dispatchRecordC;
  }
}

async function sealBindAndForwardCcbTurn(args: {
  lane: CcbLaneArgs;
  authorityExec: ResolvedTurnExecution | null;
  enrichedParsed: Record<string, unknown>;
  dispatchRecordC: AdmittedDispatch | undefined;
  authorityTurnId: string | undefined;
  codexFrameRequestId: string | undefined;
}): Promise<void> {
  const { lane, authorityExec, enrichedParsed, dispatchRecordC, authorityTurnId, codexFrameRequestId } = args;
  const { ctx, turnLogCapture, ccbTurnIdentity, rejectPromptQueueDispatch } = lane;
  const authorityBillingRequestId = codexFrameRequestId ?? dispatchRecordC?.billingRequestId;
  const fallbackBox: { current: LocalFallbackCommittedHandle | null } = { current: null };
  const wireTracker = createLocalFallbackWireTracker({
    getHandle: () => fallbackBox.current,
    log: turnLogCapture,
    onWireConfirmed: (fh) => {
      if (lane.dispatchRequest) {
        ctx.promptQueueDispatchCancellations.set(lane.dispatchRequest.grantId, {
          request: lane.dispatchRequest,
          cancel: async (c) => { await fh.compensate(`prompt_queue_${c}`); },
        });
      }
    },
  });
  let forwardAttempted = false;
  let fallbackAbortReason = "local_fallback_not_forwarded";
  try {
    let authorityFields: Record<string, unknown> = {};
    if (authorityExec !== null) {
      const rejectState: { code: string | null } = { code: null };
      const sealed = await sealAuthorityFieldsOrReject(ctx, {
        exec: authorityExec,
        billingRequestId: authorityBillingRequestId,
        authorityTurnId,
        inboundFrame: enrichedParsed,
        log: turnLogCapture,
        onReject: (code) => {
          rejectState.code = code;
          rejectPromptQueueDispatch(code);
        },
        turn: lane.recoveryJob
          ? { ...ccbTurnIdentity, isAutomaticRecovery: true, recoveryRootClientMessageId: lane.recoveryJob.rootClientMessageId }
          : ccbTurnIdentity,
        ...buildCrossPoolFields(
          {
            sessionId: ccbTurnIdentity.peerId,
            excludeClientMessageId: ccbTurnIdentity.clientMessageId,
            migrationSessionKey: ccbTurnIdentity.sessionKey,
          },
          enrichedParsed,
        ),
        ...makeCcbLocalFallbackOption(lane, authorityExec, enrichedParsed, dispatchRecordC, fallbackBox),
      });
      if (sealed === null) {
        failDispatchPreForward(ctx, dispatchRecordC, rejectState.code?.toLowerCase() ?? "authority_seal_rejected");
        return;
      }
      authorityFields = sealed;
      trackSealedMigration(ctx, dispatchRecordC, ccbTurnIdentity.sessionKey, sealed);
    }
    if (authorityTurnId !== undefined && dispatchRecordC !== undefined && authorityExec !== null) {
      try {
        if (!ctx.shared.deps.pgPool) throw new Error("authority turn dispatch binding requires pgPool");
        await bindAuthorityTurnDispatch(
          ctx.shared.deps.pgPool,
          buildAuthorityTurnDispatchArgs({
            ctx, authorityTurnId, authorityExec, authorityFields,
            enriched: enrichedParsed, dispatchRecord: dispatchRecordC,
          }),
        );
      } catch (err) {
        turnLogCapture?.error("user-chat-bridge: authority turn dispatch binding failed", {
          err, dispatchId: dispatchRecordC.dispatchId,
        });
        rejectPromptQueueDispatch("DURABLE_DISPATCH_UNAVAILABLE");
        failDispatchPreForward(ctx, dispatchRecordC, "authority_turn_dispatch_unavailable");
        fallbackAbortReason = "authority_turn_dispatch_unavailable";
        sendErrorIfOpen(
          ctx, "DURABLE_DISPATCH_UNAVAILABLE",
          "durable dispatch attribution unavailable, retry this turn shortly", ccbTurnIdentity,
        );
        return;
      }
    }
    if (ctx.cleaned) {
      fallbackAbortReason = "bridge_disconnect_before_forward";
      failDispatchPreForward(ctx, dispatchRecordC, "bridge_cleaned");
      return;
    }
    const res = await encodeAndForwardCcbFrame({
      lane, authorityExec, enrichedParsed, authorityFields, dispatchRecordC, codexFrameRequestId, fallbackBox, wireTracker,
    });
    if (res.forwarded) forwardAttempted = true;
    if (res.abortReason) fallbackAbortReason = res.abortReason;
  } finally {
    if (!forwardAttempted) await wireTracker.onPreForwardAbort(fallbackAbortReason);
  }
}

async function encodeAndForwardCcbFrame(args: {
  lane: CcbLaneArgs;
  authorityExec: ResolvedTurnExecution | null;
  enrichedParsed: Record<string, unknown>;
  authorityFields: Record<string, unknown>;
  dispatchRecordC: AdmittedDispatch | undefined;
  codexFrameRequestId: string | undefined;
  fallbackBox: { current: LocalFallbackCommittedHandle | null };
  wireTracker: ReturnType<typeof createLocalFallbackWireTracker>;
}): Promise<{ forwarded: boolean; abortReason?: string }> {
  const { lane, authorityExec, enrichedParsed, authorityFields, dispatchRecordC, codexFrameRequestId, fallbackBox, wireTracker } = args;
  const { ctx, turnLogCapture, ccbTurnIdentity, forwardPreparedFrame } = lane;
  const uid = ctx.uid;
  const dispatchAuthorityField = (rec: AdmittedDispatch | undefined) => dispatchAuthorityFieldImpl(ctx, rec);
  let ccbSpendable: bigint | null = null;
  if (ctx.shared.deps.pgPool && fallbackBox.current === null) {
    try {
      ccbSpendable = await readTotalSpendableBalance(uid);
    } catch (err) {
      turnLogCapture?.warn("user-chat-bridge: ccb spendable lookup failed, fail-open", { err });
    }
  }
  const encoded = encodeFrameOrFailTooBig({
    ctx, log: turnLogCapture, tooBigLogMsg: "user-chat-bridge: rewritten inbound frame too big",
    frame: {
      ...enrichedParsed,
      ...(codexFrameRequestId !== undefined ? { requestId: codexFrameRequestId } : {}),
      traceId: lane.turnTraceIdCapture,
      ...(ccbSpendable !== null ? { _creditBudget: ccbSpendable.toString() } : {}),
      ...authorityFields,
      ...dispatchAuthorityField(dispatchRecordC),
    },
    onTooBig: (rewrittenLen, maxFrameBytes) => {
      failDispatchPreForward(ctx, dispatchRecordC, "ERR_FRAME_TOO_BIG");
      sendErrorIfOpen(
        ctx, "ERR_FRAME_TOO_BIG",
        `rewritten frame ${rewrittenLen} > max ${maxFrameBytes}`, ccbTurnIdentity,
        { code: CLOSE_BRIDGE.TOO_BIG, reason: "frame too big" },
      );
    },
  });
  if (encoded === null) return { forwarded: false, abortReason: "rewritten_frame_too_big" };
  const accepted = await forwardPreparedFrame(
    encoded.buf, false, encoded.len, dispatchRecordC,
    fallbackBox.current ? wireTracker.onWireOutcome : undefined,
  );
  if (accepted && authorityExec?.placement === "remote_pool" && fallbackBox.current === null) {
    const remoteRequestId = codexFrameRequestId ?? dispatchRecordC?.billingRequestId ?? null;
    const remoteModel =
      typeof authorityFields.model === "string" && authorityFields.model.length > 0
        ? authorityFields.model
        : authorityExec.canonicalModel;
    if (remoteRequestId !== null && remoteRequestId.length > 0) {
      ctx.remoteUpstreamPerformanceTracker.begin({
        traceId: lane.turnTraceIdCapture,
        clientMessageId: dispatchRecordC?.clientMessageId ?? ccbTurnIdentity.clientMessageId,
        sessionId: dispatchRecordC?.sessionId ?? ccbTurnIdentity.peerId,
        requestId: remoteRequestId,
        dispatchId: dispatchRecordC?.dispatchId ?? null,
        userId: ctx.uid,
        model: remoteModel,
        startedAtMs: Date.now(),
      });
    }
  }
  await wireTracker.onSyncForwardResult(accepted, "container_forward_rejected");
  return { forwarded: accepted };
}
