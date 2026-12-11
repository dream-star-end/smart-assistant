import { WebSocket } from "ws";
import { isPiEngineModel } from "@openclaude/protocol";
import { bindAuthorityTurnDispatch } from "../../billing/verificationSponsorship.js";
import { sendErrorFrame } from "../userErrorFrames.js";
import {
  resolveAuthorityExecOrReject,
  sealAuthorityFieldsOrReject,
} from "./connectionAuthority.js";
import {
  dispatchAuthorityField,
  failDispatchPreForward,
  lookupAdmittedDispatch,
} from "./connectionDispatch.js";
import { matchesAuthorityEngine } from "./enginePolicy.js";
import { attachMasterTurnState } from "./masterTurnState.js";
import type {
  AdmittedDispatch,
  ExternalEngineLaneBaseArgs,
  InboundTurnIdentity,
  ResolvedTurnExecution,
} from "./types.js";
import { ensureRequestIdServerSide } from "./wireHelpers.js";

export interface PiLaneArgs extends ExternalEngineLaneBaseArgs {
  piTurnIdentity: InboundTurnIdentity;
}

async function bindPiTurnDispatch(args: {
  lane: PiLaneArgs;
  authorityExec: ResolvedTurnExecution;
  authorityFields: Record<string, unknown>;
  enriched: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch;
  authorityTurnId: string;
}): Promise<boolean> {
  const { lane, authorityExec, authorityFields, enriched, dispatchRecord, authorityTurnId } = args;
  const { ctx, logCapture, piTurnIdentity, rejectPromptQueueDispatch } = lane;
  try {
    if (!ctx.shared.deps.pgPool) throw new Error("authority turn dispatch binding requires pgPool");
    const finalCanonicalModel =
      typeof authorityFields.model === "string" && authorityFields.model.length > 0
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
    logCapture?.error("user-chat-bridge: pi authority turn dispatch binding failed", {
      err,
      dispatchId: dispatchRecord.dispatchId,
    });
    rejectPromptQueueDispatch("DURABLE_DISPATCH_UNAVAILABLE");
    failDispatchPreForward(ctx, dispatchRecord, "authority_turn_dispatch_unavailable");
    if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
      sendErrorFrame(
        ctx.userWs,
        "DURABLE_DISPATCH_UNAVAILABLE",
        "durable dispatch attribution unavailable, retry this turn shortly",
        piTurnIdentity,
      );
    }
    return false;
  }
}

export async function executePiTurnLane(args: PiLaneArgs): Promise<void> {
  const { ctx, logCapture, piTurnIdentity, rejectPromptQueueDispatch } = args;
  const { deps } = ctx.shared;
  let dispatchRecord: AdmittedDispatch | undefined;
  try {
    const modelCapture = args.modelCapture;
    if (!deps.pgPool || typeof modelCapture !== "string" || !isPiEngineModel(modelCapture)) {
      rejectPromptQueueDispatch("PI_UNAVAILABLE");
      if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
        sendErrorFrame(ctx.userWs, "PI_UNAVAILABLE", "Pi is unavailable for this account", piTurnIdentity);
      }
      return;
    }
    const piModelId = modelCapture;
    const enriched = await attachMasterTurnState(
      ctx,
      args.parsedCapture,
      logCapture,
      args.traceCapture,
      args.persistUserRow,
      rejectPromptQueueDispatch,
      args.authorityModelCapture,
      args.recoveryJob,
      args.pretrackedEnrichment,
    );
    if (enriched === null) return;
    dispatchRecord = lookupAdmittedDispatch(ctx, enriched);

    let authorityExec: ResolvedTurnExecution | null = null;
    if (ctx.authorityOn) {
      authorityExec = await resolveAuthorityExecOrReject(ctx, {
        model: args.authorityModelCapture,
        classifiedCodex: true,
        log: logCapture,
        onReject: rejectPromptQueueDispatch,
        turn: piTurnIdentity,
      });
      if (authorityExec === null) {
        failDispatchPreForward(ctx, dispatchRecord, "pi_authority_rejected");
        return;
      }
      if (
        !matchesAuthorityEngine(authorityExec.engine, "pi") ||
        (!deps.resolveLogicalModelPoolTarget && authorityExec.canonicalModel !== piModelId)
      ) {
        failDispatchPreForward(ctx, dispatchRecord, "pi_authority_rejected");
        rejectPromptQueueDispatch("MODEL_CONFIG_CHANGED_RETRY_TURN");
        if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
          sendErrorFrame(
            ctx.userWs,
            "MODEL_CONFIG_CHANGED_RETRY_TURN",
            "model configuration changed, please resend",
            piTurnIdentity,
          );
        }
        return;
      }
    }

    const requestId = dispatchRecord ? dispatchRecord.billingRequestId : ensureRequestIdServerSide();
    const piAuthorityTurnId =
      authorityExec !== null && dispatchRecord !== undefined && ctx.authorityDeps !== undefined
        ? ctx.authorityDeps.signer.mintAuthorityTurnId()
        : undefined;
    let authorityFields: Record<string, unknown> = {};
    if (authorityExec !== null) {
      const sealed = await sealAuthorityFieldsOrReject(ctx, {
        exec: authorityExec,
        billingRequestId: requestId,
        ...(piAuthorityTurnId === undefined ? {} : { authorityTurnId: piAuthorityTurnId }),
        inboundFrame: enriched,
        log: logCapture,
        onReject: rejectPromptQueueDispatch,
        turn: piTurnIdentity,
      });
      if (sealed === null) {
        failDispatchPreForward(ctx, dispatchRecord, "pi_authority_seal_rejected");
        return;
      }
      authorityFields = sealed;
    }
    if (piAuthorityTurnId !== undefined && dispatchRecord !== undefined && authorityExec !== null) {
      const bound = await bindPiTurnDispatch({
        lane: args,
        authorityExec,
        authorityFields,
        enriched,
        dispatchRecord,
        authorityTurnId: piAuthorityTurnId,
      });
      if (!bound) return;
    }

    const forwarded = {
      ...enriched,
      requestId,
      traceId: args.traceCapture,
      ...authorityFields,
      ...dispatchAuthorityField(ctx, dispatchRecord),
    };
    const encoded = JSON.stringify(forwarded);
    const len = Buffer.byteLength(encoded);
    if (len > ctx.shared.config.maxFrameBytes) {
      failDispatchPreForward(ctx, dispatchRecord, "ERR_FRAME_TOO_BIG");
      rejectPromptQueueDispatch("ERR_FRAME_TOO_BIG");
      return;
    }
    await args.forwardPreparedFrame(Buffer.from(encoded, "utf8"), false, len, dispatchRecord);
  } catch (err) {
    logCapture?.error("user-chat-bridge: Pi external admission failed", { err });
    failDispatchPreForward(ctx, dispatchRecord, "pi_external_admission_failed");
    rejectPromptQueueDispatch("PI_UNAVAILABLE");
    if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
      sendErrorFrame(ctx.userWs, "PI_UNAVAILABLE", "Pi is temporarily unavailable", piTurnIdentity);
    }
  }
}
