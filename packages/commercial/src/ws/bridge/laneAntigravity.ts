import { WebSocket } from "ws";
import {
  isAntigravityEngineModel,
  isCollaborationMode,
  isHiddenSystemAgentId,
  normalizeCollabMode,
  parseSwarmSlashCommand,
  sanitizeExpertTeamPayload,
  type CollaborationMode,
} from "@openclaude/protocol";
import { describeAntigravityAdmissionError } from "../../account-pool/antigravityAdmission.js";
import { releaseInflight } from "../../account-pool/policy/affinity.js";
import { resolveLocalSwarmAllowedAntigravityModels } from "../../billing/antigravityRouteContext.js";
import {
  abandonAntigravityTurn,
  reconcileStaleAntigravityTurns,
  recordAntigravityTurn,
} from "../../billing/antigravitySettle.js";
import { readTotalSpendableBalance } from "../../billing/preCheck.js";
import { bindAuthorityTurnDispatch } from "../../billing/verificationSponsorship.js";
import { publishZcodeCatalogSettle } from "../../billing/zcodeCatalogSettle.js";
import type { ClaimedRecoveryJob } from "../../dispatch/turnRecoveryStore.js";
import {
  isRoundtableInterceptedAntigravityTurn,
  resolveAntigravitySwarmTurnPolicy,
} from "../userChatBridgeTypes.js";
import { sendErrorFrame } from "../userErrorFrames.js";

export { isRoundtableInterceptedAntigravityTurn, resolveAntigravitySwarmTurnPolicy };
import {
  resolveAuthorityExecOrReject,
  sealAuthorityFieldsOrReject,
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
import { ensureRequestIdServerSide } from "./wireHelpers.js";

export interface AntigravityLaneArgs extends ExternalEngineLaneBaseArgs {
  antigravityTurnIdentity: InboundTurnIdentity;
}

async function preflightAntigravityGate(
  args: AntigravityLaneArgs,
  unavailable: (msg: string) => void,
): Promise<string | null> {
  const { ctx, modelCapture } = args;
  const { deps } = ctx.shared;
  if (
    !deps.pgPool ||
    typeof modelCapture !== "string" ||
    !isAntigravityEngineModel(modelCapture) ||
    !deps.admitAntigravityTurn
  ) {
    unavailable("Antigravity is unavailable for this account");
    return null;
  }
  triggerBestEffortAntigravityReconcile(ctx);
  return modelCapture;
}

function triggerBestEffortAntigravityReconcile(ctx: BridgeConnectionCtx): void {
  const { deps } = ctx.shared;
  if (!deps.pgPool || !deps.pricing) return;
  const pool = deps.pgPool;
  const pricing = deps.pricing;
  void reconcileStaleAntigravityTurns({ pool, pricing, userId: ctx.uid })
    .then(async (done) => {
      for (const { settled, turn } of done) {
        await publishZcodeCatalogSettle({
          settled,
          requestId: turn.requestId,
          userId: ctx.uid.toString(),
          modelId: turn.modelId,
          sessionId: turn.sessionId,
          traceId: turn.traceId,
          turnKey: turn.turnKey ?? null,
          parentTurnKey: turn.parentTurnKey ?? null,
          persist: deps.appendCostCredits,
          publish: (event) => {
            ctx.shared.broadcastToUser(ctx.uid, event);
          },
        });
      }
    })
    .catch((err) => {
      ctx.bridgeLog?.warn("user-chat-bridge: antigravity reconcile failed", { err });
    });
}

function resolveAntigravitySwarmConfig(
  ctx: BridgeConnectionCtx,
  parsedCapture: Record<string, unknown>,
  activeAgyModel: string,
  recoveryJob: ClaimedRecoveryJob | undefined,
): {
  allowSwarmMemberModels: boolean;
  forwardedSwarmMode: boolean | undefined;
  forwardedCollabMode: CollaborationMode | undefined;
  swarmAllowedModelIds: readonly string[] | undefined;
} {
  const { allowSwarmMemberModels, forwardedSwarmMode, forwardedCollabMode } =
    resolveAntigravitySwarmTurnPolicy(parsedCapture, recoveryJob);
  const catalogSnapshot = ctx.authorityDeps?.catalog.peek() ?? null;
  const { deps } = ctx.shared;
  const swarmAllowedModelIds = allowSwarmMemberModels
    ? resolveLocalSwarmAllowedAntigravityModels({
        primaryModelId: activeAgyModel,
        swarmAllowCrossFamily: parsedCapture.swarmAllowCrossFamily === true,
        isAllowedForUser: ctx.modelCheckerHandle
          ? (id) => ctx.modelCheckerHandle!.isAllowed(id)
          : null,
        isCatalogRoutableLocal: catalogSnapshot
          ? (id) => {
              if (!catalogSnapshot.isRoutable(id) || !catalogSnapshot.isAntigravityModel(id)) {
                return false;
              }
              const desc = catalogSnapshot.resolve(id);
              return desc !== null && desc.canonicalModel === id && desc.placement !== "remote_pool";
            }
          : null,
        hasPricing: deps.pricing ? (id) => deps.pricing!.get(id) !== null : null,
      })
    : undefined;
  return { allowSwarmMemberModels, forwardedSwarmMode, forwardedCollabMode, swarmAllowedModelIds };
}

async function resolveAntigravitySpendable(
  args: AntigravityLaneArgs,
  dispatchRecord: AdmittedDispatch | undefined,
  unavailable: (msg: string) => void,
): Promise<bigint | null> {
  const { ctx } = args;
  let spendable: bigint;
  try {
    spendable = await readTotalSpendableBalance(ctx.uid);
  } catch (err) {
    args.logCapture?.error("user-chat-bridge: antigravity spendable lookup failed", { err });
    failDispatchPreForward(ctx, dispatchRecord, "antigravity_spendable_unavailable");
    unavailable("Antigravity billing is temporarily unavailable");
    return null;
  }
  if (spendable <= 0n) {
    args.rejectPromptQueueDispatch("ERR_INSUFFICIENT_CREDITS");
    failDispatchPreForward(ctx, dispatchRecord, "insufficient_credits");
    if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
      sendErrorFrame(
        ctx.userWs,
        "ERR_INSUFFICIENT_CREDITS",
        `insufficient credits: balance=${spendable} required=1`,
        args.antigravityTurnIdentity,
      );
    }
    return null;
  }
  return spendable;
}

async function mintAndForwardAntigravityTurn(args: {
  lane: AntigravityLaneArgs;
  enriched: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch | undefined;
  authorityExec: ResolvedTurnExecution | null;
  antigravityModelId: string;
  activeAgyModel: string;
  spendable: bigint;
  onMinted: (token: string, requestId: string) => void;
  dropMinted: () => void;
  unavailable: (msg: string) => void;
}): Promise<void> {
  const { lane, enriched, dispatchRecord, authorityExec, activeAgyModel, spendable } = args;
  const { ctx, logCapture, peerCapture } = lane;
  const { deps } = ctx.shared;
  if (!deps.admitAntigravityTurn || !deps.pgPool) return;
  const requestId = dispatchRecord ? dispatchRecord.billingRequestId : ensureRequestIdServerSide();
  const swarmCfg = resolveAntigravitySwarmConfig(ctx, lane.parsedCapture, activeAgyModel, lane.recoveryJob);
  let minted: Awaited<ReturnType<NonNullable<typeof deps.admitAntigravityTurn>>>;
  try {
    minted = await deps.admitAntigravityTurn({
      containerId: lane.cid,
      userId: ctx.uid,
      requestId,
      modelId: activeAgyModel,
      budgetCredits: spendable,
      ...(swarmCfg.swarmAllowedModelIds ? { allowedModelIds: swarmCfg.swarmAllowedModelIds } : {}),
    });
  } catch (err) {
    const isCooling = err instanceof Error && err.message === "ANTIGRAVITY_MODEL_COOLING_DOWN";
    logCapture?.error("user-chat-bridge: Antigravity admission failed", {
      ...describeAntigravityAdmissionError(err),
      modelId: activeAgyModel,
    });
    failDispatchPreForward(
      ctx,
      dispatchRecord,
      isCooling ? "MODEL_CAPACITY" : "ANTIGRAVITY_UNAVAILABLE",
    );
    args.unavailable(
      isCooling
        ? "This Antigravity model has no upstream capacity right now; retry in a few minutes or pick another model"
        : "Antigravity is temporarily unavailable",
    );
    return;
  }
  args.onMinted(minted.token, requestId);
  await recordAntigravityTurn(deps.pgPool, {
    requestId, userId: ctx.uid, modelId: activeAgyModel, sessionId: peerCapture, traceId: lane.traceCapture,
  });
  ctx.pendingAntigravityRelays.set(requestId, {
    token: minted.token,
    modelId: activeAgyModel,
    sessionId: peerCapture,
    traceId: lane.traceCapture,
    clientMessageId: lane.antigravityTurnIdentity.clientMessageId,
  });
  await sealAndForwardAntigravityFrame({
    lane, enriched, dispatchRecord, authorityExec,
    antigravityModelId: args.antigravityModelId,
    requestId, spendable, minted, swarmCfg, dropMinted: args.dropMinted,
  });
}

async function bindAntigravityTurnDispatch(args: {
  lane: AntigravityLaneArgs;
  authorityExec: ResolvedTurnExecution;
  authorityFields: Record<string, unknown>;
  enriched: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch;
  authorityTurnId: string;
  dropMinted: () => void;
}): Promise<boolean> {
  const { lane, authorityExec, authorityFields, enriched, dispatchRecord, authorityTurnId } = args;
  const { ctx, logCapture, antigravityTurnIdentity, rejectPromptQueueDispatch } = lane;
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
    logCapture?.error("user-chat-bridge: antigravity authority turn dispatch binding failed", {
      err,
      dispatchId: dispatchRecord.dispatchId,
    });
    rejectPromptQueueDispatch("DURABLE_DISPATCH_UNAVAILABLE");
    failDispatchPreForward(ctx, dispatchRecord, "authority_turn_dispatch_unavailable");
    args.dropMinted();
    if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
      sendErrorFrame(
        ctx.userWs,
        "DURABLE_DISPATCH_UNAVAILABLE",
        "durable dispatch attribution unavailable, retry this turn shortly",
        antigravityTurnIdentity,
      );
    }
    return false;
  }
}

async function sealAndForwardAntigravityFrame(args: {
  lane: AntigravityLaneArgs;
  enriched: Record<string, unknown>;
  dispatchRecord: AdmittedDispatch | undefined;
  authorityExec: ResolvedTurnExecution | null;
  antigravityModelId: string;
  requestId: string;
  spendable: bigint;
  minted: Awaited<ReturnType<NonNullable<BridgeConnectionCtx["shared"]["deps"]["admitAntigravityTurn"]>>> | null;
  swarmCfg: ReturnType<typeof resolveAntigravitySwarmConfig>;
  dropMinted: () => void;
}): Promise<void> {
  const { lane, enriched, dispatchRecord, authorityExec, requestId, spendable, minted, swarmCfg } = args;
  const { ctx, logCapture, antigravityTurnIdentity, peerCapture, rejectPromptQueueDispatch } = lane;
  const antigravityAuthorityTurnId =
    authorityExec !== null && dispatchRecord !== undefined && ctx.authorityDeps !== undefined
      ? ctx.authorityDeps.signer.mintAuthorityTurnId()
      : undefined;
  // Selector and gateway must agree on the effective mode, including /swarm
  // and checkpoint recovery. The remote catalog is fixed per generation.
  const {
    swarmMode: _droppedSwarmMode,
    collabMode: _droppedCollabMode,
    ...enrichedForAntigravity
  } = enriched;
  void _droppedSwarmMode;
  void _droppedCollabMode;
  const turnFrame = {
    ...enrichedForAntigravity,
    ...(swarmCfg.forwardedSwarmMode !== undefined ? { swarmMode: swarmCfg.forwardedSwarmMode } : {}),
    ...(swarmCfg.forwardedCollabMode !== undefined ? { collabMode: swarmCfg.forwardedCollabMode } : {}),
  };
  let authorityFields: Record<string, unknown> = {};
  if (authorityExec !== null) {
    const sealed = await sealAuthorityFieldsOrReject(ctx, {
      exec: authorityExec,
      billingRequestId: requestId,
      ...(antigravityAuthorityTurnId === undefined
        ? {}
        : { authorityTurnId: antigravityAuthorityTurnId }),
      inboundFrame: turnFrame,
      log: logCapture,
      onReject: rejectPromptQueueDispatch,
      turn: antigravityTurnIdentity,
      ...(peerCapture ? { sessionId: peerCapture } : {}),
      historicalMessages: Array.isArray(enriched._masterHistoricalMessages)
        ? (enriched._masterHistoricalMessages as readonly unknown[])
        : undefined,
      ...(antigravityTurnIdentity.clientMessageId
        ? { excludeClientMessageId: antigravityTurnIdentity.clientMessageId }
        : {}),
      enableCrossPoolCheckpoint: true,
    });
    if (sealed === null) {
      failDispatchPreForward(ctx, dispatchRecord, "antigravity_authority_seal_rejected");
      args.dropMinted();
      return;
    }
    authorityFields = sealed;
    trackSealedMigration(ctx, dispatchRecord, antigravityTurnIdentity.sessionKey, sealed);
  }
  if (
    antigravityAuthorityTurnId !== undefined &&
    dispatchRecord !== undefined &&
    authorityExec !== null
  ) {
    const bound = await bindAntigravityTurnDispatch({
      lane,
      authorityExec,
      authorityFields,
      enriched,
      dispatchRecord,
      authorityTurnId: antigravityAuthorityTurnId,
      dropMinted: args.dropMinted,
    });
    if (!bound) return;
  }
  const forwarded = {
    ...turnFrame,
    requestId,
    traceId: lane.traceCapture,
    _creditBudget: spendable.toString(),
    ...(minted !== null
      ? {
          __oc_antigravity_route: {
            baseUrl: minted.baseUrl,
            routeToken: minted.token,
            accessToken: minted.accessToken,
            accessTokenExpiresAt: minted.accessTokenExpiresAt,
            ...(minted.idToken ? { idToken: minted.idToken } : {}),
          },
        }
      : {}),
    ...(minted !== null && swarmCfg.allowSwarmMemberModels
      ? { _antigravitySwarmAllowedModels: minted.allowedModelIds ?? [args.antigravityModelId] }
      : {}),
    ...authorityFields,
    ...dispatchAuthorityField(ctx, dispatchRecord),
  };
  const encoded = JSON.stringify(forwarded);
  const len = Buffer.byteLength(encoded);
  if (len > ctx.shared.config.maxFrameBytes) {
    failDispatchPreForward(ctx, dispatchRecord, "ERR_FRAME_TOO_BIG");
    rejectPromptQueueDispatch("ERR_FRAME_TOO_BIG");
    args.dropMinted();
    return;
  }
  const forwardedOk = await lane.forwardPreparedFrame(
    Buffer.from(encoded, "utf8"),
    false,
    len,
    dispatchRecord,
  );
  if (!forwardedOk) {
    args.dropMinted();
  }
}

export async function executeAntigravityTurnLane(args: AntigravityLaneArgs): Promise<void> {
  const { ctx, logCapture, antigravityTurnIdentity, rejectPromptQueueDispatch } = args;
  const { deps } = ctx.shared;
  let dispatchRecord: AdmittedDispatch | undefined;
  let mintedToken: string | null = null;
  let mintedRequestId: string | null = null;
  const dropMinted = (): void => {
    if (mintedToken !== null) {
      void Promise.resolve(deps.expireAntigravityRoute?.(mintedToken)).catch((err) => {
        void err;
      });
    }
    if (mintedRequestId !== null) {
      ctx.pendingAntigravityRelays.delete(mintedRequestId);
      releaseInflight(mintedRequestId);
      if (deps.pgPool) {
        void abandonAntigravityTurn(deps.pgPool, mintedRequestId, ctx.uid).catch((err) => {
          void err;
        });
      }
    }
    mintedToken = null;
    mintedRequestId = null;
  };
  const unavailable = (message: string): void => {
    rejectPromptQueueDispatch("ANTIGRAVITY_UNAVAILABLE");
    if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
      sendErrorFrame(ctx.userWs, "ANTIGRAVITY_UNAVAILABLE", message, antigravityTurnIdentity);
    }
  };
  try {
    const antigravityModelId = await preflightAntigravityGate(args, unavailable);
    if (antigravityModelId === null) return;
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
      false,
      args.automaticFailover === true,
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
        turn: antigravityTurnIdentity,
      });
      if (
        authorityExec === null ||
        !matchesAuthorityEngine(authorityExec.engine, "antigravity") ||
        (!deps.resolveLogicalModelPoolTarget && authorityExec.canonicalModel !== antigravityModelId)
      ) {
        failDispatchPreForward(ctx, dispatchRecord, "antigravity_authority_rejected");
        return;
      }
    }
    const activeAgyModel = authorityExec?.canonicalModel ?? antigravityModelId;
    const spendable = await resolveAntigravitySpendable(args, dispatchRecord, unavailable);
    if (spendable === null) return;
    if (
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: args.parsedCapture,
        agentId: typeof args.parsedCapture.agentId === "string" ? args.parsedCapture.agentId : null,
        sessionKey: antigravityTurnIdentity.sessionKey,
        recoveryJob: args.recoveryJob,
      })
    ) {
      const requestId = dispatchRecord ? dispatchRecord.billingRequestId : ensureRequestIdServerSide();
      const policy = resolveAntigravitySwarmTurnPolicy(args.parsedCapture, args.recoveryJob);
      logCapture?.info(
        "user-chat-bridge: skipping parent Antigravity admission for roundtable turn",
        { requestId, modelId: activeAgyModel },
      );
      await sealAndForwardAntigravityFrame({
        lane: args,
        enriched,
        dispatchRecord,
        authorityExec,
        antigravityModelId,
        requestId,
        spendable,
        minted: null,
        swarmCfg: {
          allowSwarmMemberModels: false,
          forwardedSwarmMode: policy.forwardedSwarmMode,
          forwardedCollabMode: policy.forwardedCollabMode,
          swarmAllowedModelIds: undefined,
        },
        dropMinted,
      });
      return;
    }
    await mintAndForwardAntigravityTurn({
      lane: args,
      enriched,
      dispatchRecord,
      authorityExec,
      antigravityModelId,
      activeAgyModel,
      spendable,
      onMinted: (token, requestId) => {
        mintedToken = token;
        mintedRequestId = requestId;
      },
      dropMinted,
      unavailable,
    });
  } catch (err) {
    logCapture?.error("user-chat-bridge: Antigravity admission threw", {
      ...describeAntigravityAdmissionError(err),
      err,
    });
    failDispatchPreForward(ctx, dispatchRecord, "ANTIGRAVITY_UNAVAILABLE");
    dropMinted();
    unavailable("Antigravity is temporarily unavailable");
  }
}
