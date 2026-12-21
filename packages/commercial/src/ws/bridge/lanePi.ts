import { isPiEngineModel } from "@openclaude/protocol";
import { failDispatchPreForward } from "./connectionDispatch.js";
import {
  bindTurnAuthorityDispatch,
  encodeAndForwardExternalFrame,
  prepareExternalLaneTurn,
  rejectAndSendErrorIfOpen,
  sealLaneAuthorityFields,
} from "./laneCommon.js";
import type { AdmittedDispatch, ExternalEngineLaneBaseArgs, InboundTurnIdentity } from "./types.js";
import { ensureRequestIdServerSide } from "./wireHelpers.js";

export interface PiLaneArgs extends ExternalEngineLaneBaseArgs {
  piTurnIdentity: InboundTurnIdentity;
}

export async function executePiTurnLane(args: PiLaneArgs): Promise<void> {
  const { ctx, logCapture, piTurnIdentity, rejectPromptQueueDispatch } = args;
  let dispatchRecord: AdmittedDispatch | undefined;
  try {
    const modelCapture = args.modelCapture;
    if (!ctx.shared.deps.pgPool || typeof modelCapture !== "string" || !isPiEngineModel(modelCapture)) {
      rejectAndSendErrorIfOpen(ctx, rejectPromptQueueDispatch, "PI_UNAVAILABLE", "Pi is unavailable for this account", piTurnIdentity);
      return;
    }
    const prepared = await prepareExternalLaneTurn({
      lane: args, turnIdentity: piTurnIdentity, expectedEngine: "pi", expectedModelId: modelCapture,
      rejectCode: "pi_authority_rejected", notifyOnMismatch: true,
      onDispatch: (rec) => { dispatchRecord = rec; },
    });
    if (prepared === null) return;
    const { enriched, authorityExec } = prepared;
    const requestId = dispatchRecord ? dispatchRecord.billingRequestId : ensureRequestIdServerSide();
    const piAuthorityTurnId =
      authorityExec !== null && dispatchRecord !== undefined && ctx.authorityDeps !== undefined
        ? ctx.authorityDeps.signer.mintAuthorityTurnId()
        : undefined;
    const authorityFields = await sealLaneAuthorityFields({
      ctx, authorityExec, billingRequestId: requestId, authorityTurnId: piAuthorityTurnId,
      inboundFrame: enriched, log: logCapture, onReject: rejectPromptQueueDispatch,
      turn: piTurnIdentity, dispatchRecord, failCode: "pi_authority_seal_rejected",
    });
    if (authorityFields === null) return;
    if (!(await bindTurnAuthorityDispatch({
      ctx, log: logCapture, turnIdentity: piTurnIdentity, rejectPromptQueueDispatch,
      authorityExec, authorityFields, enriched, dispatchRecord, authorityTurnId: piAuthorityTurnId,
      failureLogMsg: "user-chat-bridge: pi authority turn dispatch binding failed",
    }))) return;
    await encodeAndForwardExternalFrame({
      lane: args, dispatchRecord,
      frame: { ...enriched, requestId, traceId: args.traceCapture, ...authorityFields },
    });
  } catch (err) {
    logCapture?.error("user-chat-bridge: Pi external admission failed", { err });
    failDispatchPreForward(ctx, dispatchRecord, "pi_external_admission_failed");
    rejectAndSendErrorIfOpen(ctx, rejectPromptQueueDispatch, "PI_UNAVAILABLE", "Pi is temporarily unavailable", piTurnIdentity);
  }
}
