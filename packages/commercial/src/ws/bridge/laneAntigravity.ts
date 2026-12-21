import { isAntigravityEngineModel, type CollaborationMode } from "@openclaude/protocol";
import { describeAntigravityAdmissionError } from "../../account-pool/antigravityAdmission.js";
import { releaseInflight } from "../../account-pool/policy/affinity.js";
import { resolveLocalSwarmAllowedAntigravityModels } from "../../billing/antigravityRouteContext.js";
import {
  abandonAntigravityTurn,
  reconcileStaleAntigravityTurns,
  recordAntigravityTurn,
} from "../../billing/antigravitySettle.js";
import { publishZcodeCatalogSettle } from "../../billing/zcodeCatalogSettle.js";
import type { ClaimedRecoveryJob } from "../../dispatch/turnRecoveryStore.js";
import {
  isRoundtableInterceptedAntigravityTurn,
  resolveAntigravitySwarmTurnPolicy,
} from "../userChatBridgeTypes.js";
import { failDispatchPreForward } from "./connectionDispatch.js";
import {
  bindTurnAuthorityDispatch,
  encodeAndForwardExternalFrame,
  prepareExternalLaneTurn,
  rejectAndSendErrorIfOpen,
  resolveSpendableBalanceOrReject,
  sealLaneAuthorityFields,
} from "./laneCommon.js";
import type {
  AdmittedDispatch,
  BridgeConnectionCtx,
  ExternalEngineLaneBaseArgs,
  InboundTurnIdentity,
  ResolvedTurnExecution,
} from "./types.js";
import { ensureRequestIdServerSide } from "./wireHelpers.js";

export { isRoundtableInterceptedAntigravityTurn, resolveAntigravitySwarmTurnPolicy };

export interface AntigravityLaneArgs extends ExternalEngineLaneBaseArgs {
  antigravityTurnIdentity: InboundTurnIdentity;
}

function triggerBestEffortAntigravityReconcile(ctx: BridgeConnectionCtx): void {
  const { deps } = ctx.shared;
  if (!deps.pgPool || !deps.pricing) return;
  void reconcileStaleAntigravityTurns({ pool: deps.pgPool, pricing: deps.pricing, userId: ctx.uid })
    .then(async (done) => {
      for (const { settled, turn } of done) {
        await publishZcodeCatalogSettle({
          settled, requestId: turn.requestId, userId: ctx.uid.toString(), modelId: turn.modelId,
          sessionId: turn.sessionId, traceId: turn.traceId, turnKey: turn.turnKey ?? null,
          parentTurnKey: turn.parentTurnKey ?? null, persist: deps.appendCostCredits,
          publish: (event) => { ctx.shared.broadcastToUser(ctx.uid, event); },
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
        isAllowedForUser: ctx.modelCheckerHandle ? (id) => ctx.modelCheckerHandle!.isAllowed(id) : null,
        isCatalogRoutableLocal: catalogSnapshot
          ? (id) => {
              if (!catalogSnapshot.isRoutable(id) || !catalogSnapshot.isAntigravityModel(id)) return false;
              const desc = catalogSnapshot.resolve(id);
              return desc !== null && desc.canonicalModel === id && desc.placement !== "remote_pool";
            }
          : null,
        hasPricing: deps.pricing ? (id) => deps.pricing!.get(id) !== null : null,
      })
    : undefined;
  return { allowSwarmMemberModels, forwardedSwarmMode, forwardedCollabMode, swarmAllowedModelIds };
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
      containerId: lane.cid, userId: ctx.uid, requestId, modelId: activeAgyModel, budgetCredits: spendable,
      ...(swarmCfg.swarmAllowedModelIds ? { allowedModelIds: swarmCfg.swarmAllowedModelIds } : {}),
    });
  } catch (err) {
    const isCooling = err instanceof Error && err.message === "ANTIGRAVITY_MODEL_COOLING_DOWN";
    logCapture?.error("user-chat-bridge: Antigravity admission failed", {
      ...describeAntigravityAdmissionError(err), modelId: activeAgyModel,
    });
    failDispatchPreForward(ctx, dispatchRecord, isCooling ? "MODEL_CAPACITY" : "ANTIGRAVITY_UNAVAILABLE");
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
    token: minted.token, modelId: activeAgyModel, sessionId: peerCapture,
    traceId: lane.traceCapture, clientMessageId: lane.antigravityTurnIdentity.clientMessageId,
  });
  await sealAndForwardAntigravityFrame({
    lane, enriched, dispatchRecord, authorityExec, antigravityModelId: args.antigravityModelId,
    requestId, spendable, minted, swarmCfg, dropMinted: args.dropMinted,
  });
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
  const { swarmMode: _droppedSwarmMode, collabMode: _droppedCollabMode, ...enrichedForAntigravity } = enriched;
  void _droppedSwarmMode;
  void _droppedCollabMode;
  const turnFrame = {
    ...enrichedForAntigravity,
    ...(swarmCfg.forwardedSwarmMode !== undefined ? { swarmMode: swarmCfg.forwardedSwarmMode } : {}),
    ...(swarmCfg.forwardedCollabMode !== undefined ? { collabMode: swarmCfg.forwardedCollabMode } : {}),
  };
  const authorityFields = await sealLaneAuthorityFields({
    ctx, authorityExec, billingRequestId: requestId, authorityTurnId: antigravityAuthorityTurnId,
    inboundFrame: turnFrame, log: logCapture, onReject: rejectPromptQueueDispatch,
    turn: antigravityTurnIdentity, dispatchRecord,
    crossPool: {
      sessionId: peerCapture, historicalFrame: enriched,
      excludeClientMessageId: antigravityTurnIdentity.clientMessageId,
      migrationSessionKey: antigravityTurnIdentity.sessionKey,
    },
    failCode: "antigravity_authority_seal_rejected",
  });
  if (authorityFields === null) {
    args.dropMinted();
    return;
  }
  if (!(await bindTurnAuthorityDispatch({
    ctx, log: logCapture, turnIdentity: antigravityTurnIdentity, rejectPromptQueueDispatch,
    authorityExec, authorityFields, enriched, dispatchRecord, authorityTurnId: antigravityAuthorityTurnId,
    failureLogMsg: "user-chat-bridge: antigravity authority turn dispatch binding failed",
    onFailure: args.dropMinted,
  }))) return;
  const forwardedOk = await encodeAndForwardExternalFrame({
    lane, dispatchRecord,
    frame: {
      ...turnFrame, requestId, traceId: lane.traceCapture, _creditBudget: spendable.toString(),
      ...(minted !== null
        ? {
            __oc_antigravity_route: {
              baseUrl: minted.baseUrl, routeToken: minted.token, accessToken: minted.accessToken,
              accessTokenExpiresAt: minted.accessTokenExpiresAt,
              ...(minted.idToken ? { idToken: minted.idToken } : {}),
            },
          }
        : {}),
      ...(minted !== null && swarmCfg.allowSwarmMemberModels
        ? { _antigravitySwarmAllowedModels: minted.allowedModelIds ?? [args.antigravityModelId] }
        : {}),
      ...authorityFields,
    },
  });
  if (!forwardedOk) args.dropMinted();
}

export async function executeAntigravityTurnLane(args: AntigravityLaneArgs): Promise<void> {
  const { ctx, logCapture, antigravityTurnIdentity, rejectPromptQueueDispatch } = args;
  const { deps } = ctx.shared;
  let dispatchRecord: AdmittedDispatch | undefined;
  let mintedToken: string | null = null;
  let mintedRequestId: string | null = null;
  const dropMinted = (): void => {
    if (mintedToken !== null) {
      void Promise.resolve(deps.expireAntigravityRoute?.(mintedToken)).catch((err) => { void err; });
    }
    if (mintedRequestId !== null) {
      ctx.pendingAntigravityRelays.delete(mintedRequestId);
      releaseInflight(mintedRequestId);
      if (deps.pgPool) {
        void abandonAntigravityTurn(deps.pgPool, mintedRequestId, ctx.uid).catch((err) => { void err; });
      }
    }
    mintedToken = null;
    mintedRequestId = null;
  };
  const unavailable = (message: string): void => {
    rejectAndSendErrorIfOpen(ctx, rejectPromptQueueDispatch, "ANTIGRAVITY_UNAVAILABLE", message, antigravityTurnIdentity);
  };
  try {
    const modelCapture = args.modelCapture;
    if (!deps.pgPool || typeof modelCapture !== "string" || !isAntigravityEngineModel(modelCapture) || !deps.admitAntigravityTurn) {
      unavailable("Antigravity is unavailable for this account");
      return;
    }
    triggerBestEffortAntigravityReconcile(ctx);
    const prepared = await prepareExternalLaneTurn({
      lane: args, turnIdentity: antigravityTurnIdentity, expectedEngine: "antigravity",
      expectedModelId: modelCapture, rejectCode: "antigravity_authority_rejected",
      onDispatch: (rec) => { dispatchRecord = rec; },
    });
    if (prepared === null) return;
    const { enriched, authorityExec } = prepared;
    const activeAgyModel = authorityExec?.canonicalModel ?? modelCapture;
    const spendable = await resolveSpendableBalanceOrReject({
      lane: args, turnIdentity: antigravityTurnIdentity, dispatchRecord,
      lookupFailLogMsg: "user-chat-bridge: antigravity spendable lookup failed",
      lookupFailCode: "antigravity_spendable_unavailable",
      unavailableCode: "ANTIGRAVITY_UNAVAILABLE",
      unavailableMessage: "Antigravity billing is temporarily unavailable",
      failBeforeRejectOnLookupError: true,
    });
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
      logCapture?.info("user-chat-bridge: skipping parent Antigravity admission for roundtable turn", {
        requestId, modelId: activeAgyModel,
      });
      await sealAndForwardAntigravityFrame({
        lane: args, enriched, dispatchRecord, authorityExec, antigravityModelId: modelCapture,
        requestId, spendable, minted: null, dropMinted,
        swarmCfg: {
          allowSwarmMemberModels: false, forwardedSwarmMode: policy.forwardedSwarmMode,
          forwardedCollabMode: policy.forwardedCollabMode, swarmAllowedModelIds: undefined,
        },
      });
      return;
    }
    await mintAndForwardAntigravityTurn({
      lane: args, enriched, dispatchRecord, authorityExec, antigravityModelId: modelCapture,
      activeAgyModel, spendable, dropMinted, unavailable,
      onMinted: (token, requestId) => { mintedToken = token; mintedRequestId = requestId; },
    });
  } catch (err) {
    logCapture?.error("user-chat-bridge: Antigravity admission threw", {
      ...describeAntigravityAdmissionError(err), err,
    });
    failDispatchPreForward(ctx, dispatchRecord, "ANTIGRAVITY_UNAVAILABLE");
    dropMinted();
    unavailable("Antigravity is temporarily unavailable");
  }
}
