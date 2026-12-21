import { isZcodeEngineModel } from "@openclaude/protocol";
import {
  abortInsertedZcodeAudit,
  insertPendingZcodeAudit,
  rememberZcodePending,
  zcodeAdmissionAbortTerminal,
} from "../../billing/zcodeExternalAudit.js";
import { sendErrorFrame } from "../userErrorFrames.js";
import { failDispatchPreForward } from "./connectionDispatch.js";
import {
  encodeAndForwardExternalFrame,
  prepareExternalLaneTurn,
  resolveSpendableBalanceOrReject,
  sealLaneAuthorityFields,
  sendErrorIfOpen,
} from "./laneCommon.js";
import type {
  AdmittedDispatch,
  BridgeConnectionCtx,
  ExternalEngineLaneBaseArgs,
  InboundTurnIdentity,
  ResolvedTurnExecution,
} from "./types.js";
import { ensureRequestIdServerSide } from "./wireHelpers.js";

export interface ZcodeLaneArgs extends ExternalEngineLaneBaseArgs {
  zcodeTurnIdentity: InboundTurnIdentity;
}

async function abortZcodeAudit(
  ctx: BridgeConnectionCtx,
  insertedRequestId: string | null,
  step: "seal_rejected" | "frame_too_big" | "send_failed",
): Promise<void> {
  const { deps } = ctx.shared;
  if (insertedRequestId !== null) {
    const relay = ctx.pendingZcodeRelays.get(insertedRequestId);
    if (relay) {
      deps.expireZcodeRoute?.(relay.token);
      ctx.pendingZcodeRelays.delete(insertedRequestId);
    }
  }
  if (!deps.pgPool || insertedRequestId === null) return;
  const work = abortInsertedZcodeAudit(deps.pgPool, {
    requestId: insertedRequestId, userId: ctx.uid, pending: ctx.pendingZcodeRequestIds,
    terminalCode: zcodeAdmissionAbortTerminal(step),
  }).then(() => undefined);
  ctx.shared.trackZcodeAuditWork(work);
  await work;
}

async function mintAuditSealAndForwardZcode(args: {
  lane: ZcodeLaneArgs;
  enriched: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch | undefined;
  authorityExec: ResolvedTurnExecution | null;
  activeZcodeModel: string;
  canary: boolean;
  zcodeSpendable: bigint;
  setInsertedRequestId: (id: string) => void;
  abortInserted: (step: "seal_rejected" | "frame_too_big" | "send_failed") => Promise<void>;
}): Promise<void> {
  const { lane, enriched, dispatchRecord, authorityExec, activeZcodeModel, zcodeSpendable } = args;
  const { ctx, logCapture, zcodeTurnIdentity, rejectPromptQueueDispatch } = lane;
  const { deps } = ctx.shared;
  if (!deps.mintZcodeRoute) return;
  const requestId = dispatchRecord ? dispatchRecord.billingRequestId : ensureRequestIdServerSide();
  let minted: { token: string; baseUrl: string };
  try {
    minted = await deps.mintZcodeRoute({
      containerId: lane.cid, userId: ctx.uid, requestId, modelId: activeZcodeModel,
    });
  } catch (err) {
    logCapture?.error("user-chat-bridge: ZCode relay mint failed", { err });
    rejectPromptQueueDispatch("ZCODE_UNAVAILABLE");
    sendErrorFrame(ctx.userWs, "ZCODE_UNAVAILABLE", "ZCode is temporarily unavailable", zcodeTurnIdentity);
    return;
  }
  ctx.pendingZcodeRelays.set(requestId, {
    token: minted.token, modelId: activeZcodeModel, sessionId: lane.peerCapture, traceId: lane.traceCapture,
  });
  args.setInsertedRequestId(requestId);
  if (args.canary) {
    await insertPendingZcodeAudit(deps.pgPool!, {
      requestId, userId: ctx.uid, containerId: lane.cid, sessionId: lane.peerCapture, modelId: activeZcodeModel,
    });
    rememberZcodePending(ctx.pendingZcodeRequestIds, requestId);
    ctx.shared.ensureZcodeStaleReconcile();
  }
  const authorityFields = await sealLaneAuthorityFields({
    ctx, authorityExec, billingRequestId: requestId, inboundFrame: enriched,
    log: logCapture, onReject: rejectPromptQueueDispatch, turn: zcodeTurnIdentity,
    dispatchRecord, failCode: "zcode_authority_seal_rejected",
  });
  if (authorityFields === null) {
    await args.abortInserted("seal_rejected");
    return;
  }
  await encodeAndForwardExternalFrame({
    lane, dispatchRecord,
    frame: {
      ...enriched, requestId, traceId: lane.traceCapture, _creditBudget: zcodeSpendable.toString(),
      __oc_zcode_route: { baseUrl: minted.baseUrl, routeToken: minted.token }, ...authorityFields,
    },
    onTooBig: () => args.abortInserted("frame_too_big"),
  });
}

export async function executeZcodeTurnLane(args: ZcodeLaneArgs): Promise<void> {
  const { ctx, logCapture, zcodeTurnIdentity, rejectPromptQueueDispatch } = args;
  const { deps } = ctx.shared;
  let dispatchRecord: AdmittedDispatch | undefined;
  let insertedRequestId: string | null = null;
  const abortInserted = (step: "seal_rejected" | "frame_too_big" | "send_failed"): Promise<void> =>
    abortZcodeAudit(ctx, insertedRequestId, step);
  try {
    const modelCapture = args.modelCapture;
    const canary = typeof modelCapture === "string" && isZcodeEngineModel(modelCapture);
    const publicCanonical = modelCapture === "glm-5.3-zai";
    if (!deps.pgPool || typeof modelCapture !== "string" || (!canary && !publicCanonical)) {
      rejectPromptQueueDispatch("ZCODE_UNAVAILABLE");
      sendErrorFrame(ctx.userWs, "ZCODE_UNAVAILABLE", "ZCode is unavailable for this account", zcodeTurnIdentity);
      return;
    }
    const prepared = await prepareExternalLaneTurn({
      lane: args, turnIdentity: zcodeTurnIdentity, expectedEngine: "zcode", expectedModelId: modelCapture,
      rejectCode: "zcode_authority_rejected",
      onDispatch: (rec) => { dispatchRecord = rec; },
    });
    if (prepared === null) return;
    if (!deps.mintZcodeRoute) {
      rejectPromptQueueDispatch("ZCODE_UNAVAILABLE");
      sendErrorFrame(ctx.userWs, "ZCODE_UNAVAILABLE", "ZCode is unavailable for this account", zcodeTurnIdentity);
      return;
    }
    const zcodeSpendable = await resolveSpendableBalanceOrReject({
      lane: args, turnIdentity: zcodeTurnIdentity, dispatchRecord,
      lookupFailLogMsg: "user-chat-bridge: zcode spendable lookup failed",
      lookupFailCode: "zcode_spendable_unavailable",
      unavailableCode: "ZCODE_UNAVAILABLE",
      unavailableMessage: "ZCode billing is temporarily unavailable",
    });
    if (zcodeSpendable === null) return;
    await mintAuditSealAndForwardZcode({
      lane: args, enriched: prepared.enriched, dispatchRecord, authorityExec: prepared.authorityExec,
      activeZcodeModel: prepared.authorityExec?.canonicalModel ?? modelCapture,
      canary, zcodeSpendable,
      setInsertedRequestId: (id) => { insertedRequestId = id; },
      abortInserted,
    });
  } catch (err) {
    logCapture?.error("user-chat-bridge: ZCode external admission failed", { err });
    failDispatchPreForward(ctx, dispatchRecord, "zcode_external_admission_failed");
    rejectPromptQueueDispatch("ZCODE_UNAVAILABLE");
    await abortInserted("send_failed");
    sendErrorIfOpen(ctx, "ZCODE_UNAVAILABLE", "ZCode is temporarily unavailable", zcodeTurnIdentity);
  }
}
