import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  CODEX_CONTEXT_TIER_CAPABILITY,
  codexModelRequiresRuntimeContextTierCapability,
  codexTransportModelId,
  formatAntigravityFailoverNotice,
  isClientMessageId,
  isGrokEngineModel,
  isRecoverableFailoverError,
  resolveEffectiveTurnServiceTier,
  type AntigravityFailoverReason,
} from "@openclaude/protocol";
import { extractInboundPromptText } from "../../billing/codexServiceTierPricing.js";
import type { Logger } from "../../logging/logger.js";
import { shouldRejectCodexTurnForG7 } from "../modelSwitchCostGuard.js";
import type { PromptQueueDispatchRequest } from "../promptQueueDispatchTypes.js";
import { sendErrorFrame } from "../userErrorFrames.js";
import {
  formatOutdatedCodexContextTierMessage,
  resolveAuthorityExecOrReject,
} from "./connectionAuthority.js";
import {
  expireCodexRouteToken,
  isCurrentCodexTurnState,
  releaseCodexTurnState,
} from "./connectionCodexState.js";
import { failDispatchPreForward, lookupAdmittedDispatch } from "./connectionDispatch.js";
import { CLOSE_BRIDGE } from "./constants.js";
import { authorityLanePolicy, isGrokEngineKind } from "./enginePolicy.js";
import { executeAntigravityTurnLane } from "./laneAntigravity.js";
import {
  createCodexTurnSnapshot,
  prepareCodexBillingAndPreCheck,
  sealAndForwardBilledCodexTurn,
  sealEncodeAndForwardCodexTurn,
  startOrReuseCodexInflightJournal,
  type CodexLaneArgs,
  type ResolvedCodexRouteResult,
} from "./laneCodexBilling.js";
import { sendTurnErrorIfOpen } from "./laneCommon.js";
import {
  isMasterAntigravityFailoverEnabled,
  isMasterEngineLocalTurnExempt,
  masterCodexFailover,
  masterFailoverKey,
} from "../../dispatch/masterCodexFailover.js";
import { attachMasterTurnState } from "./masterTurnState.js";
import type {
  ActiveCodexTurnState,
  AdmittedDispatch,
  BridgeConnectionCtx,
  CodexApiRelayRoute,
  ResolvedTurnExecution,
} from "./types.js";
import { codexPeerKey } from "./wireHelpers.js";

export { isMasterEngineLocalTurnExempt } from "../../dispatch/masterCodexFailover.js";
export type { CodexLaneArgs };

export function reserveCodexTurnSlotOrReject(args: {
  ctx: BridgeConnectionCtx;
  peerId: string | null;
  parsedFrame: Record<string, unknown> | null;
  turnLog: Logger | null;
  isPromptQueueDispatch: boolean;
  dispatchRequest: PromptQueueDispatchRequest | undefined;
  rejectPromptQueueDispatch: (code: string) => void;
}): { state: ActiveCodexTurnState; clientMessageId: string | null } | null {
  const { ctx, peerId, parsedFrame, turnLog, isPromptQueueDispatch } = args;
  const clientMessageId =
    parsedFrame !== null && isClientMessageId(parsedFrame.clientMessageId)
      ? parsedFrame.clientMessageId
      : null;
  const peerKey = codexPeerKey(peerId);
  if (shouldRejectCodexTurnForG7(ctx.activeCodexTurnsByPeer.has(peerKey), isPromptQueueDispatch)) {
    turnLog?.info("user-chat-bridge: codex turn busy, rejecting frame");
    sendErrorFrame(
      ctx.userWs, "CODEX_TURN_BUSY",
      "previous codex turn still in progress, wait for completion", { peerId, clientMessageId },
    );
    return null;
  }
  if (isPromptQueueDispatch && ctx.activeCodexTurnsByPeer.has(peerKey)) {
    turnLog?.info("user-chat-bridge: queue dispatch waiting for live codex owner", { peerId });
    args.rejectPromptQueueDispatch("EXECUTION_OWNER_BUSY");
    return null;
  }
  const state: ActiveCodexTurnState = {
    stateId: randomUUID(), peerKey, peerId, clientMessageId,
    promptQueueGrantId: args.dispatchRequest?.grantId ?? null,
    engine: "codex", acquireInflight: true, acquiredAccountId: null, acquiredSlotId: null,
    apiRelayRouteToken: null, billingRequestId: null, turnForwarded: false,
    releaseTimer: null, slotHeartbeat: null,
  };
  ctx.activeCodexTurnsByPeer.set(peerKey, state);
  return { state, clientMessageId };
}

function releaseSlotQuietly(
  codexBinding: BridgeConnectionCtx["shared"]["deps"]["codexBinding"],
  accountId: bigint,
  slotId: string,
): void {
  try {
    codexBinding?.release(accountId, slotId);
  } catch (err) {
    void err;
  }
}

async function resolveCodexRouteDecision(
  args: CodexLaneArgs,
  authorityExec: ResolvedTurnExecution | null,
): Promise<{ ok: true; codexRoute: CodexApiRelayRoute | null; officialOAuthGroupId: string | null } | { ok: false }> {
  const { ctx, codexTurnState, cid } = args;
  const { codexBinding, createCodexRoute } = ctx.shared.deps;
  if (createCodexRoute === undefined) {
    return { ok: true, codexRoute: null, officialOAuthGroupId: null };
  }
  if (args.effectiveModelCapture === null) {
    throw new Error("codex route requested without effective model");
  }
  const decision = await createCodexRoute({
    containerId: cid, userId: ctx.uid,
    modelId: authorityExec?.canonicalModel ?? args.effectiveModelCapture,
    ...(args.peerIdForAcquire ? { sessionId: args.peerIdForAcquire } : {}),
  });
  if (!isCurrentCodexTurnState(ctx, codexTurnState)) {
    if (decision !== null && decision.kind !== "official_oauth" && decision.kind !== "unavailable") {
      expireCodexRouteToken(ctx, decision.token, "stale_route_creation");
      if (isGrokEngineKind(decision.engine) && decision.accountId && decision.slotId) {
        releaseSlotQuietly(codexBinding, BigInt(decision.accountId), decision.slotId);
      }
    }
    return { ok: false };
  }
  if (decision === null) return { ok: true, codexRoute: null, officialOAuthGroupId: null };
  if (decision.kind === "official_oauth") {
    return { ok: true, codexRoute: null, officialOAuthGroupId: decision.groupId };
  }
  if (decision.kind === "unavailable") {
    throw Object.assign(new Error(decision.reason), { name: "CodexRouteUnavailable" });
  }
  codexTurnState.engine = decision.engine ?? "codex";
  codexTurnState.apiRelayRouteToken = decision.token;
  return { ok: true, codexRoute: decision, officialOAuthGroupId: null };
}

function armCodexSlotTimersAndBuildRouteFrames(
  ctx: BridgeConnectionCtx,
  codexTurnState: ActiveCodexTurnState,
  codexRoute: CodexApiRelayRoute | null,
  officialOAuthGroupId: string | null,
  acquired: { account_id: bigint; slotId: string } | null,
  routeIsGrok: boolean,
): ResolvedCodexRouteResult {
  if (acquired !== null) {
    codexTurnState.acquiredAccountId = acquired.account_id;
    codexTurnState.acquiredSlotId = acquired.slotId;
  }
  codexTurnState.acquireInflight = false;
  // Active Codex & Grok turns keep their occupied account slot and
  // api_relay route lease alive via heartbeat; terminal/error/cleanup releases.
  codexTurnState.slotHeartbeat = setInterval(() => {
    const { acquiredAccountId: accountId, acquiredSlotId: slotId, apiRelayRouteToken: routeTok } = codexTurnState;
    if (accountId !== null && slotId !== null) ctx.shared.deps.codexBinding?.renew?.(accountId, slotId);
    if (routeTok !== null && !routeIsGrok) {
      void Promise.resolve(ctx.shared.deps.renewCodexRoute?.(routeTok)).catch((err) => { void err; });
    }
  }, ctx.shared.deps.slotHeartbeatMs ?? 60_000);
  codexTurnState.slotHeartbeat.unref?.();
  const codexRouteFrame =
    codexRoute !== null && !routeIsGrok
      ? {
          baseUrl: codexRoute.baseUrl,
          modelProvider: codexRoute.modelProvider,
          providerName: codexRoute.providerName ?? null,
          wireApi: codexRoute.wireApi ?? "responses",
          preferredAuthMethod: codexRoute.preferredAuthMethod ?? "apikey",
          disableResponseStorage: codexRoute.disableResponseStorage ?? true,
        }
      : officialOAuthGroupId !== null
        ? { kind: "official_oauth" as const }
        : null;
  const grokRouteFrame =
    codexRoute !== null && routeIsGrok
      ? { baseUrl: codexRoute.baseUrl, routeToken: codexRoute.token }
      : null;
  return { codexRoute, officialOAuthGroupId, acquired, codexRouteFrame, grokRouteFrame };
}

async function acquireCodexRouteAndSlot(
  args: CodexLaneArgs,
  authorityExec: ResolvedTurnExecution | null,
): Promise<ResolvedCodexRouteResult | null> {
  const { ctx, codexTurnState, cid } = args;
  const { codexBinding } = ctx.shared.deps;
  const routeChoice = await resolveCodexRouteDecision(args, authorityExec);
  if (!routeChoice.ok) return null;
  const { codexRoute, officialOAuthGroupId } = routeChoice;
  const routeIsGrok = isGrokEngineKind(codexRoute?.engine);
  let acquired: { account_id: bigint; slotId: string } | null =
    routeIsGrok && codexRoute?.accountId && codexRoute?.slotId
      ? { account_id: BigInt(codexRoute.accountId), slotId: codexRoute.slotId }
      : null;
  if (codexRoute === null) {
    if (codexBinding === undefined) {
      throw Object.assign(new Error("no enabled Codex API relay group"), { name: "CodexRouteUnavailable" });
    }
    acquired = await codexBinding.acquire(cid, officialOAuthGroupId);
    if (!isCurrentCodexTurnState(ctx, codexTurnState)) {
      if (acquired !== null) releaseSlotQuietly(codexBinding, acquired.account_id, acquired.slotId);
      return null;
    }
    if (officialOAuthGroupId !== null && acquired === null) {
      throw Object.assign(new Error("selected Codex OAuth group unavailable"), { name: "CodexRouteUnavailable" });
    }
  }
  if (!isCurrentCodexTurnState(ctx, codexTurnState)) {
    if (codexRoute !== null) expireCodexRouteToken(ctx, codexRoute.token, "cleanup_during_route_creation");
    if (acquired !== null) releaseSlotQuietly(codexBinding, acquired.account_id, acquired.slotId);
    return null;
  }
  return armCodexSlotTimersAndBuildRouteFrames(
    ctx, codexTurnState, codexRoute, officialOAuthGroupId, acquired, routeIsGrok,
  );
}

function handleCodexLaneException(
  ctx: BridgeConnectionCtx,
  turnLogCapture: Logger | null,
  engineDisplayName: string,
  err: unknown,
  sendTurnErrorFrame: (code: string, message: string) => void,
): void {
  const errName = (err as { name?: string } | null | undefined)?.name ?? "";
  if (errName === "ContainerStaleBindingError") {
    turnLogCapture?.info("user-chat-bridge: codex container stale, recycled", { err: (err as Error)?.message });
    sendTurnErrorIfOpen(
      ctx, sendTurnErrorFrame, "CODEX_CONTAINER_RECYCLED",
      "GPT 账号配置已变更,容器已自动重建,请刷新页面后重发",
      { code: CLOSE_BRIDGE.ENV_RECYCLED, reason: "codex_container_recycled" },
    );
    return;
  }
  if (errName === "CodexRouteUnavailable") {
    turnLogCapture?.info("user-chat-bridge: codex api relay route unavailable");
    sendTurnErrorIfOpen(ctx, sendTurnErrorFrame, "CODEX_ROUTE_UNAVAILABLE", `${engineDisplayName} 服务暂时不可用，请稍后重试。`);
    return;
  }
  if (errName === "AccountPoolBusyError") {
    turnLogCapture?.info("user-chat-bridge: codex pool busy, fast-fail");
    sendTurnErrorIfOpen(ctx, sendTurnErrorFrame, "CODEX_POOL_BUSY", "当前请求较多，请稍后重试。");
    return;
  }
  turnLogCapture?.warn("user-chat-bridge: codex acquire failed", { err });
  sendTurnErrorIfOpen(ctx, sendTurnErrorFrame, "CODEX_UNAVAILABLE", `${engineDisplayName} 服务暂时不可用，请稍后重试。`);
}

async function runBilledCodexTurn(args: {
  lane: CodexLaneArgs;
  preparedInbound: Record<string, unknown>;
  authorityExec: ResolvedTurnExecution | null;
  dispatchRecordB: AdmittedDispatch | undefined;
  routeRes: ResolvedCodexRouteResult;
  sendTurnErrorFrame: (code: string, message: string) => void;
  releaseOnFailure: () => void;
}): Promise<boolean> {
  const { lane, preparedInbound, authorityExec, dispatchRecordB, routeRes } = args;
  const billing = await prepareCodexBillingAndPreCheck(
    lane, preparedInbound, authorityExec, dispatchRecordB, args.sendTurnErrorFrame, args.releaseOnFailure,
  );
  if (billing === null) return false;
  const journal = await startOrReuseCodexInflightJournal(
    lane, billing, routeRes, authorityExec, dispatchRecordB, args.sendTurnErrorFrame, args.releaseOnFailure,
  );
  if (journal === null) return false;
  const snap = createCodexTurnSnapshot({
    ctx: lane.ctx, codexTurnState: lane.codexTurnState, requestId: billing.requestId,
    effectiveModel: billing.effectiveModel, accountIdForQuota: journal.accountIdForQuota,
    traceId: lane.turnTraceIdCapture!, codexRouteToken: routeRes.codexRoute?.token ?? null,
    authorityExec, authorityTurnId: billing.authorityTurnId, derivedPricing: journal.derivedPricing,
    reservation: billing.preCheckResult.reservation, dispatchRecordB,
    verificationSponsorship: billing.verificationSponsorship,
  });
  return sealAndForwardBilledCodexTurn({
    lane, preparedInbound, authorityExec, dispatchRecordB, routeRes, billing,
    turnServiceTier: journal.turnServiceTier, snap,
    sendTurnErrorFrame: args.sendTurnErrorFrame, releaseOnFailure: args.releaseOnFailure,
  });
}

async function resolveMasterCatalogRoutableSet(
  ctx: Pick<BridgeConnectionCtx, "authorityDeps">,
  rejectRemoteModels = false,
): Promise<((candidate: string) => boolean) | null> {
  if (!ctx.authorityDeps) return null;
  try {
    const snap = await ctx.authorityDeps.catalog.assertFresh();
    return (candidate: string) => {
      if (rejectRemoteModels && candidate.trim().toLowerCase().endsWith("-remote")) return false;
      const canonical = snap.aliasToCanonical(candidate);
      if (rejectRemoteModels && canonical.trim().toLowerCase().endsWith("-remote")) return false;
      try {
        return Boolean(snap.resolve(canonical));
      } catch {
        return false;
      }
    };
  } catch {
    return null;
  }
}

export async function resolveMasterFailoverRoutable(
  ctx: Pick<BridgeConnectionCtx, "authorityDeps">,
  env?: NodeJS.ProcessEnv,
): Promise<(candidate: string) => boolean> {
  const rejectRemoteModels = !isMasterEngineLocalTurnExempt(env);
  const catalogRoutable = await resolveMasterCatalogRoutableSet(ctx, rejectRemoteModels);
  return catalogRoutable ?? (() => false);
}

async function handoffCodexToAntigravityLane(args: {
  lane: CodexLaneArgs;
  fromModel: string;
  toModel: string;
  reason: AntigravityFailoverReason;
  sticky: boolean;
}): Promise<AdmittedDispatch | undefined> {
  const { lane, fromModel, toModel, reason, sticky } = args;
  const { ctx, codexTurnState, turnLogCapture, turnIdentity } = lane;
  releaseCodexTurnState(ctx, codexTurnState, "failover_to_antigravity");
  const notice = formatAntigravityFailoverNotice({ fromModel, toModel, reason });
  turnLogCapture?.warn("user-chat-bridge: codex_failover_to_antigravity", {
    fromModel, toModel, reason, sticky, peerId: lane.peerIdForAcquire,
  });
  if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
    try {
      ctx.userWs.send(
        JSON.stringify({
          type: "outbound.turn_status", status: "working", detail: notice,
          ...(lane.peerIdForAcquire ? { peer: { id: lane.peerIdForAcquire, kind: "dm" } } : {}),
          ...(turnIdentity.clientMessageId ? { clientMessageId: turnIdentity.clientMessageId } : {}),
        }),
      );
    } catch {
      /* ignore transient ws write error */
    }
  }
  await executeAntigravityTurnLane({
    ctx,
    parsedCapture: { ...(lane.inboundParsedCapture ?? {}), model: toModel },
    traceCapture: lane.turnTraceIdCapture ?? "",
    logCapture: turnLogCapture,
    authorityModelCapture: toModel,
    modelCapture: toModel,
    peerCapture: lane.peerIdForAcquire,
    cid: lane.cid,
    persistUserRow: lane.persistUserRow,
    recoveryJob: lane.recoveryJob,
    pretrackedEnrichment: lane.pretrackedEnrichment,
    automaticFailover: true,
    rejectPromptQueueDispatch: lane.rejectPromptQueueDispatch,
    forwardPreparedFrame: lane.forwardPreparedFrame,
    antigravityTurnIdentity: turnIdentity,
  });
  return undefined;
}

async function resolveCodexAuthorityOrReject(args: {
  lane: CodexLaneArgs;
  persistent: boolean;
  sendTurnErrorFrame: (code: string, message: string) => void;
}): Promise<{ ok: true; authorityExec: ResolvedTurnExecution | null } | { ok: false }> {
  const { lane, persistent, sendTurnErrorFrame } = args;
  const { ctx, codexTurnState, turnLogCapture, turnIdentity } = lane;
  let authorityExec: ResolvedTurnExecution | null = null;
  if (ctx.authorityOn) {
    authorityExec = await resolveAuthorityExecOrReject(ctx, {
      model: lane.authorityModelCapture, classifiedCodex: true,
      log: turnLogCapture, onReject: lane.rejectPromptQueueDispatch, turn: turnIdentity,
    });
    if (authorityExec === null || !isCurrentCodexTurnState(ctx, codexTurnState)) return { ok: false };
  } else if (
    !ctx.endpoint?.desktop &&
    ctx.codexContextTierAttestSeen &&
    !ctx.containerHasCodexContextTiers &&
    codexModelRequiresRuntimeContextTierCapability(lane.effectiveModelCapture)
  ) {
    const modelId = lane.effectiveModelCapture!;
    const baseId = codexTransportModelId(modelId);
    const upstreamModelId = baseId && baseId !== modelId ? baseId : null;
    const message = formatOutdatedCodexContextTierMessage({
      modelId, upstreamModelId,
      modelDisplayName: ctx.shared.deps.pricing?.get(modelId)?.display_name ?? null,
      baseDisplayName: upstreamModelId ? (ctx.shared.deps.pricing?.get(upstreamModelId)?.display_name ?? null) : null,
    });
    (turnLogCapture ?? ctx.bridgeLog)?.warn(
      "user-chat-bridge: container missing codex context-tier capability (legacy lane)",
      {
        model: modelId, upstreamModelId, requiredCapability: CODEX_CONTEXT_TIER_CAPABILITY,
        containerId: ctx.containerId ?? null, runtimeRelease: ctx.endpoint?.runtimeRelease ?? null,
        userId: ctx.uid.toString(), requestId: turnIdentity.clientMessageId ?? null,
        sessionKey: turnIdentity.sessionKey ?? null,
      },
    );
    if (!ctx.cleaned) sendTurnErrorFrame("CONTAINER_OUTDATED", message);
    else lane.rejectPromptQueueDispatch("CONTAINER_OUTDATED");
    return { ok: false };
  }
  if (
    persistent && authorityExec &&
    (!authorityLanePolicy(authorityExec).permitsPersistentPlacement || authorityExec.canonicalModel !== lane.inboundParsedCapture?.model)
  ) {
    sendTurnErrorFrame("MODEL_NOT_AVAILABLE", "持续模式仅支持选定的本地 GPT-6.3 Astra，未切换到其他模型。");
    return { ok: false };
  }
  return { ok: true, authorityExec };
}

function forwardUnbilledCodexTurn(args: {
  lane: CodexLaneArgs;
  preparedInbound: Record<string, unknown>;
  authorityExec: ResolvedTurnExecution | null;
  dispatchRecordB: AdmittedDispatch | undefined;
  routeRes: ResolvedCodexRouteResult;
  sendTurnErrorFrame: (code: string, message: string) => void;
  releaseOnFailure: () => void;
}): Promise<boolean> {
  const { lane, preparedInbound, authorityExec, dispatchRecordB, routeRes, sendTurnErrorFrame, releaseOnFailure } = args;
  const { ctx, codexTurnState } = lane;
  return sealEncodeAndForwardCodexTurn({
    lane, preparedInbound, authorityExec, dispatchRecordB, routeRes,
    resolveServiceTier: () =>
      ctx.containerHasCodexSpeedTiers
        ? resolveEffectiveTurnServiceTier({
            model: authorityExec?.canonicalModel ?? lane.effectiveModelCapture,
            serviceTier: preparedInbound.serviceTier,
            agentId: lane.inboundAgentIdCapture ?? "main",
            collabMode: preparedInbound.collabMode,
            advisorModel: preparedInbound.advisorModel,
            text: extractInboundPromptText(preparedInbound),
          })
        : null,
    tooBigLogMsg: "user-chat-bridge: rewritten codex frame too big (no billing)",
    sendTurnErrorFrame,
    compensate: releaseOnFailure,
    onStaleBeforeForward: releaseOnFailure,
    onTooBig: releaseOnFailure,
    cancelOnPromptQueue: async (reasonCode) => {
      releaseCodexTurnState(ctx, codexTurnState, `prompt_queue_${reasonCode}`);
    },
  });
}

async function tryRuntimeCodexFailover(
  args: CodexLaneArgs,
  failoverSessionKey: string | undefined,
  err: unknown,
  onHandoff: () => void,
): Promise<boolean> {
  const cls = isRecoverableFailoverError(err);
  if (!args.effectiveModelCapture || !cls.recoverable) return false;
  const isRoutable = await resolveMasterFailoverRoutable(args.ctx);
  const sel = masterCodexFailover.selectRuntimeFailover({
    sessionKey: failoverSessionKey, failedModel: args.effectiveModelCapture,
    reason: cls.reason, immediateTrip: cls.immediateTrip, isRoutable,
  });
  if (!sel) return false;
  onHandoff();
  args.codexTurnState.acquireInflight = false;
  await handoffCodexToAntigravityLane({ lane: args, ...sel });
  return true;
}

export async function executeCodexTurnLane(
  args: CodexLaneArgs,
): Promise<AdmittedDispatch | undefined> {
  const { ctx, codexTurnState, turnLogCapture, turnIdentity } = args;
  const sendTurnErrorFrame = (code: string, message: string): void => {
    args.rejectPromptQueueDispatch(code);
    sendErrorFrame(ctx.userWs, code, message, turnIdentity);
  };
  const releaseOnFailure = (): void => {
    releaseCodexTurnState(ctx, codexTurnState, "failure");
  };
  const engineDisplayName = isGrokEngineModel(args.effectiveModelCapture) ? "Grok Build" : "GPT";
  // Persistent is an explicit one-shot native turn; another engine cannot honor it.
  const persistent = args.inboundParsedCapture?.effortLevel === "persistent";
  const canFailoverToAgy =
    !persistent &&
    isMasterAntigravityFailoverEnabled() &&
    typeof args.effectiveModelCapture === "string" &&
    args.effectiveModelCapture.length > 0 &&
    Boolean(ctx.shared.deps.pgPool && ctx.shared.deps.admitAntigravityTurn);
  const frame = args.inboundParsedCapture;
  const failoverSessionKey = args.peerIdForAcquire
    ? masterFailoverKey(ctx.uid.toString(), args.inboundAgentIdCapture, args.peerIdForAcquire,
        frame?.channel, (frame?.peer as { kind?: string } | undefined)?.kind)
    : undefined;

  // OCV5-1090 Pre-flight sticky/breaker check: 0ms Antigravity failover to preserve KV cache & avoid timeout waits
  if (canFailoverToAgy && args.effectiveModelCapture) {
    const isRoutable = await resolveMasterFailoverRoutable(ctx);
    const preflight = masterCodexFailover.selectPreflightFailover({
      sessionKey: failoverSessionKey, requestedModel: args.effectiveModelCapture, isRoutable,
    });
    if (preflight) {
      codexTurnState.acquireInflight = false;
      return handoffCodexToAntigravityLane({ lane: args, ...preflight });
    }
  }

  let turnForwarded = false;
  let handedOffToAntigravity = false;
  let dispatchRecordB: AdmittedDispatch | undefined;
  try {
    if (args.turnTraceIdCapture === null || args.inboundParsedCapture === null) {
      ctx.bridgeLog?.error("user-chat-bridge: codex frame missing trace invariant");
      sendTurnErrorIfOpen(ctx, sendTurnErrorFrame, "ERR_INTERNAL", "trace invariant violated", {
        code: CLOSE_BRIDGE.INTERNAL, reason: "trace invariant",
      });
      return undefined;
    }
    const preparedInbound = await attachMasterTurnState(
      ctx, args.inboundParsedCapture, turnLogCapture, args.turnTraceIdCapture,
      args.persistUserRow, args.rejectPromptQueueDispatch, args.authorityModelCapture,
      args.recoveryJob, args.pretrackedEnrichment,
    );
    if (preparedInbound === null || !isCurrentCodexTurnState(ctx, codexTurnState)) return undefined;
    dispatchRecordB = lookupAdmittedDispatch(ctx, preparedInbound);
    const auth = await resolveCodexAuthorityOrReject({
      lane: args, persistent, sendTurnErrorFrame,
    });
    if (!auth.ok) return dispatchRecordB;
    const routeRes = await acquireCodexRouteAndSlot(args, auth.authorityExec);
    if (routeRes === null) return dispatchRecordB;
    const forwardArgs = {
      lane: args, preparedInbound, authorityExec: auth.authorityExec, dispatchRecordB, routeRes,
      sendTurnErrorFrame, releaseOnFailure,
    };
    turnForwarded = ctx.shared.codexBillingEnabled
      ? await runBilledCodexTurn(forwardArgs)
      : await forwardUnbilledCodexTurn(forwardArgs);
    if (turnForwarded && args.effectiveModelCapture) {
      masterCodexFailover.recordSuccess(args.effectiveModelCapture);
    }
    return dispatchRecordB;
  } catch (err) {
    if (
      !turnForwarded &&
      canFailoverToAgy &&
      (await tryRuntimeCodexFailover(args, failoverSessionKey, err, () => { handedOffToAntigravity = true; }))
    ) {
      return undefined;
    }
    handleCodexLaneException(ctx, turnLogCapture, engineDisplayName, err, sendTurnErrorFrame);
    return dispatchRecordB;
  } finally {
    codexTurnState.acquireInflight = false;
    if (!turnForwarded && !handedOffToAntigravity) {
      releaseCodexTurnState(ctx, codexTurnState, "not_forwarded");
      failDispatchPreForward(ctx, dispatchRecordB, "codex_pre_forward_abandoned");
    }
  }
}
