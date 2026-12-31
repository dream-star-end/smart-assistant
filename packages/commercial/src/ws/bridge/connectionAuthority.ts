import { WebSocket } from "ws";
import {
  CODEX_CONTEXT_TIER_CAPABILITY,
  CODEX_ENGINE_MODELS,
  CODEX_PERSISTENT_CAPABILITY,
  REMOTE_CODEX_OPTIONS_CAPABILITY,
  remoteCodexBaseId,
  turnLanePolicy,
  resolveEffectiveTurnServiceTier,
  isClientMessageId,
  isHiddenSystemAgentId,
  type RemoteCodexOptions,
  CODEX_SPEED_TIERS_CAPABILITY,
  codexModelRequiresRuntimeContextTierCapability,
  codexTransportModelId,
  DURABLE_TURN_DISPATCH_CAPABILITY,
  INFERENCE_SERVICE_TIERS,
  isCc5TestModel,
  isCollaborationMode,
  isDisplayableServerMessage,
  MODEL_AUTHORITY_CAPABILITY,
  normalizeCollabMode,
  PLATFORM_REASONING_EFFORTS,
  projectContextWindowForCursorTier,
  SYSTEM_HELP_CAPABILITY,
  SYSTEM_HELP_CAPABILITY_V2,
  type AuthorityPoolMigrationGrant,
  type CursorContextTier,
  type ModelAuthorityBundle,
  type RemoteExecutionBackend,
} from "@openclaude/protocol";
import { getLogicalModelResolutionDiagnostics } from "../../account-pool/remotePool/logicalModelBindingsSync.js";
import { extractInboundPromptText } from "../../billing/codexServiceTierPricing.js";
import type { ModelCatalogSnapshot } from "../../billing/modelCatalog.js";
import { projectContextWindowForRole } from "../../billing/modelRolePolicy.js";
import type { Logger } from "../../logging/logger.js";
import { registerBridgeExecutors } from "../bridgeExecutorRegistration.js";
import {
  DESKTOP_REQUIRES_REMOTE_POOL_MODEL,
  DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE,
  desktopAllowsTurnPlacement,
} from "../containerTransportKind.js";
import {
  resolveRemotePoolBackendAndSeal,
  type LocalFallbackCommittedHandle,
  type PreparedLocalFallbackTransport,
} from "../userChatBridgeRemotePoolSeal.js";
import { sendErrorFrame } from "../userErrorFrames.js";
import { descriptorForSelectedBackend, resolveTurnExecution } from "./authorityCatalog.js";
import {
  beginCronOriginClaim,
  ensureDispatchHeartbeat,
  isEnriching,
  trackEnrichmentDispatch,
} from "./connectionDispatch.js";
import { CLOSE_BRIDGE, ModelNotAvailableError } from "./constants.js";
import { authorityLanePolicy, isNonCcbAuthorityEngine } from "./enginePolicy.js";
import { releaseClaimedRecovery } from "./recoveryScheduler.js";
import type {
  AdmittedDispatch,
  BridgeConnectionCtx,
  CronOriginExecutor,
  InboundTurnIdentity,
  ResolvedTurnExecution,
} from "./types.js";
import { closeWsSafely } from "./wireHelpers.js";

export function failAttestation(ctx: BridgeConnectionCtx, reason: string): void {
  if (ctx.attestState === "failed") return;
  ctx.attestState = "failed";
  if (ctx.attestTimer !== null) {
    clearTimeout(ctx.attestTimer);
    ctx.attestTimer = null;
  }
  ctx.attestQueue.length = 0;
  ctx.attestQueuedBytes = 0;
  ctx.bridgeLog?.error("user-chat-bridge: model authority attestation failed", {
    reason,
    containerId: ctx.containerId,
  });
  if (ctx.containerId !== undefined && ctx.authorityDeps?.recycleContainer !== undefined) {
    try {
      ctx.authorityDeps.recycleContainer(ctx.containerId, reason);
    } catch (err) {
      ctx.bridgeLog?.warn("user-chat-bridge: recycle request failed", { err });
    }
  }
  if (!ctx.cleaned && ctx.userWs.readyState === WebSocket.OPEN) {
    sendErrorFrame(
      ctx.userWs,
      "CONTAINER_OUTDATED",
      ctx.endpoint.desktop
        ? "请更新本地运行时后重连"
        : "运行环境需要更新,已自动重建,请刷新页面后重发",
    );
    closeWsSafely(ctx.userWs, CLOSE_BRIDGE.ENV_RECYCLED, "model_authority_unsupported");
  }
}

function createAttestedCronOriginExecutor(ctx: BridgeConnectionCtx): CronOriginExecutor {
  const canAcceptCronOrigin = (): boolean => {
    if (!ctx.originAuthzReady || ctx.cleaned || ctx.shared.shuttingDown || ctx.cronOriginExecutor === null) {
      return false;
    }
    if (!ctx.userDetached) return true;
    const h = ctx.linkHandle;
    return (
      ctx.drainTimer === null &&
      h !== undefined &&
      h.active &&
      !h.disposed &&
      (h.hasOpenDispatches || h.keepAlive)
    );
  };
  const executor: CronOriginExecutor = async (payload) => {
    if (!canAcceptCronOrigin()) return { kind: "not_claimed" };
    const existing = ctx.admittedDispatches.get(payload.admitted.clientMessageId);
    if (existing !== undefined) {
      if (
        existing.dispatchId === payload.admitted.dispatchId &&
        existing.attemptNo === payload.admitted.attemptNo &&
        existing.leaseEpoch === payload.admitted.leaseEpoch
      ) {
        return ctx.cronOriginClaimWaiters.get(existing.dispatchId)?.promise ?? { kind: "delivery_unknown" };
      }
      return { kind: "delivery_unknown" };
    }
    const claimedAdmitted: AdmittedDispatch = {
      ...payload.admitted,
      admittedAtMs: Date.now(),
      wireSent: false,
    };
    ctx.admittedDispatches.set(claimedAdmitted.clientMessageId, claimedAdmitted);
    const receipt = beginCronOriginClaim(ctx, claimedAdmitted.dispatchId);
    const enrichment = trackEnrichmentDispatch(
      ctx,
      claimedAdmitted,
      "bridge_closed_before_cron_enrichment",
    );
    if (!isEnriching(enrichment)) return { kind: "delivery_unknown" };
    ensureDispatchHeartbeat(ctx);
    ctx.executeAdmittedTurn(
      payload.encoded,
      false,
      "cron_origin",
      undefined,
      undefined,
      Date.now(),
      enrichment,
    );
    return receipt;
  };
  executor.isAvailable = canAcceptCronOrigin;
  if (ctx.containerId !== undefined) {
    executor.agentContainerId = ctx.containerId;
    executor.runtimeKind = ctx.endpoint.desktop ? "desktop" : "docker";
  }
  return executor;
}

function registerAttestedExecutors(ctx: BridgeConnectionCtx): void {
  const { deps } = ctx.shared;
  if (ctx.containerHasDurableDispatch && deps.pgPool && ctx.recoveryExecutor === null) {
    ctx.recoveryExecutor = (job, epoch) => {
      if (epoch !== undefined) ctx.shared.recoveryJobEpochs.set(job, epoch);
      if (!ctx.shared.isRecoveryJobCurrent(job)) {
        ctx.shared.trackRecoveryPromise(releaseClaimedRecovery(ctx.shared, job));
        return;
      }
      ctx.executeAdmittedTurn(Buffer.from(JSON.stringify(job.request), "utf8"), false, "recovery", undefined, job);
    };
  }
  if (ctx.containerHasDurableDispatch && deps.admitUserTurn && ctx.cronOriginExecutor === null) {
    ctx.cronOriginExecutor = createAttestedCronOriginExecutor(ctx);
  }
  if (ctx.unregisterExecutors === null && (ctx.recoveryExecutor || ctx.cronOriginExecutor)) {
    ctx.unregisterExecutors = registerBridgeExecutors(
      ctx.uid,
      ctx.containerWs,
      { recovery: ctx.recoveryExecutor, origin: ctx.cronOriginExecutor },
      { recovery: ctx.shared.uidToRecoveryExecutors, origin: ctx.shared.uidToCronOriginExecutors },
    );
    void ctx.shared.drainDurableRecoveryForUser(ctx.uid);
  }
}

export function formatOutdatedCodexContextTierMessage(args: {
  modelId: string; upstreamModelId?: string | null; modelDisplayName?: string | null; baseDisplayName?: string | null;
}): string {
  const clean = (raw: string | null | undefined, fb: string) =>
    ((typeof raw === "string" ? raw : "").replace(/[\r\n]+/g, " ").trim() || fb).slice(0, 64);
  const labelOf = (id: string, fallbackDisplay?: string | null) =>
    clean(CODEX_ENGINE_MODELS.find((m) => m.id === id)?.displayName ?? fallbackDisplay, id);
  const modelLabel = labelOf(args.modelId, args.modelDisplayName);
  const up = typeof args.upstreamModelId === "string" ? args.upstreamModelId.trim() : "";
  const baseId = up && up !== args.modelId ? up : codexTransportModelId(args.modelId);
  const baseLabel = baseId && baseId !== args.modelId ? labelOf(baseId, args.baseDisplayName) : null;
  const switchHint = baseLabel && baseLabel !== modelLabel ? `请先切换至 ${baseLabel}` : "请先切换其他模型";
  const msg = `当前运行环境尚未升级，暂不支持 ${modelLabel}；${switchHint}，或等其他运行中的会话结束自动升级后再试。`;
  return isDisplayableServerMessage(msg)
    ? msg
    : "当前运行环境尚未升级，暂不支持该上下文档位模型；请先切换其他模型，或等其他运行中的会话结束自动升级后再试。";
}

function isCodexContextTierUnsupportedOnContainer(
  ctx: Pick<BridgeConnectionCtx, "endpoint" | "containerHasCodexContextTiers">,
  exec: Pick<ResolvedTurnExecution, "engine" | "placement" | "canonicalModel" | "upstreamModelId">,
): boolean {
  return (
    authorityLanePolicy(exec).checkCodexContextTier && !ctx.endpoint?.desktop &&
    !ctx.containerHasCodexContextTiers && codexModelRequiresRuntimeContextTierCapability(exec.canonicalModel, exec.upstreamModelId)
  );
}

export function onContainerAttest(
  ctx: BridgeConnectionCtx,
  frame: Record<string, unknown>,
): void {
  const caps = Array.isArray(frame.capabilities) ? frame.capabilities : [];
  if (!ctx.authorityOn) {
    if (!ctx.speedTierAttestSeen) {
      ctx.speedTierAttestSeen = true;
      ctx.containerHasCodexSpeedTiers = caps.includes(CODEX_SPEED_TIERS_CAPABILITY);
    }
    if (!ctx.codexContextTierAttestSeen) {
      ctx.codexContextTierAttestSeen = true;
      ctx.containerHasCodexPersistent = caps.includes(CODEX_PERSISTENT_CAPABILITY);
      ctx.containerHasCodexContextTiers = caps.includes(CODEX_CONTEXT_TIER_CAPABILITY);
    }
    return;
  }
  if (ctx.attestState !== "pending") return;
  const challenge = typeof frame.connectionChallenge === "string" ? frame.connectionChallenge : "";
  if (!caps.includes(MODEL_AUTHORITY_CAPABILITY) || challenge === "") {
    failAttestation(ctx, "model_authority_capability_missing");
    return;
  }
  const keyIdsRaw = frame.keyIds;
  const keyIdsUnknown = !Array.isArray(keyIdsRaw);
  const attestedKeyIds = Array.isArray(keyIdsRaw)
    ? keyIdsRaw.filter((k): k is string => typeof k === "string")
    : [];
  if (!keyIdsUnknown && !attestedKeyIds.includes(ctx.authorityDeps!.signer.activeKeyId)) {
    failAttestation(ctx, "model_authority_active_key_missing");
    return;
  }
  ctx.containerChallenge = challenge;
  ctx.containerHasDurableDispatch = caps.includes(DURABLE_TURN_DISPATCH_CAPABILITY);
  ctx.containerHasSystemHelp = caps.includes(SYSTEM_HELP_CAPABILITY);
  ctx.containerHasSystemHelpV2 = ctx.containerHasSystemHelp && caps.includes(SYSTEM_HELP_CAPABILITY_V2);
  ctx.containerHasCodexSpeedTiers = caps.includes(CODEX_SPEED_TIERS_CAPABILITY);
  ctx.codexContextTierAttestSeen = true;
  ctx.containerHasCodexContextTiers = caps.includes(CODEX_CONTEXT_TIER_CAPABILITY);
  ctx.containerHasCodexPersistent = caps.includes(CODEX_PERSISTENT_CAPABILITY);
  ctx.containerHasRemoteCodexOptions = caps.includes(REMOTE_CODEX_OPTIONS_CAPABILITY);
  ctx.attestState = "ok";
  registerAttestedExecutors(ctx);
  if (ctx.attestTimer !== null) {
    clearTimeout(ctx.attestTimer);
    ctx.attestTimer = null;
  }
  ctx.authorityCensus?.record(ctx.connId, {
    uid: Number(ctx.uid),
    containerId: ctx.containerId ?? null,
    keyIds: attestedKeyIds,
    fingerprint: typeof frame.keyringFingerprint === "string" ? frame.keyringFingerprint : "",
    keyIdsUnknown,
    attestedAt: Date.now(),
  });
  const queued = ctx.attestQueue.splice(0, ctx.attestQueue.length);
  ctx.attestQueuedBytes = 0;
  ctx.bridgeLog?.debug("user-chat-bridge: container attested model authority", {
    containerId: ctx.containerId,
    queuedFrames: queued.length,
    keyIds: attestedKeyIds,
    keyIdsUnknown,
  });
  for (const m of queued) {
    ctx.executeAdmittedTurn(m.data, m.isBinary, m.ingress, m.dispatchRequest, m.recoveryJob);
  }
}

export function signAuthorityBundle(
  ctx: BridgeConnectionCtx,
  exec: ResolvedTurnExecution,
  billingRequestId?: string,
  authorityTurnId?: string,
  executionBackend?: RemoteExecutionBackend,
  poolMigration?: AuthorityPoolMigrationGrant,
  verifiedVision?: RemoteExecutionBackend,
): ModelAuthorityBundle {
  if (
    ctx.authorityDeps === undefined ||
    ctx.containerChallenge === null ||
    ctx.containerId === undefined
  ) {
    throw new Error("[model-authority] sign called before attestation (challenge/containerId missing)");
  }
  return ctx.authorityDeps.signer.signBundle({
    uid: Number(ctx.uid),
    containerId: ctx.containerId,
    connectionChallenge: ctx.containerChallenge,
    canonicalModel: exec.canonicalModel,
    engine: exec.engine,
    executionDescriptor: descriptorForSelectedBackend(exec, executionBackend, verifiedVision),
    auxModels: executionBackend ? [] : exec.auxModels,
    ...(executionBackend ? { executionBackend } : {}),
    ...(poolMigration ? { poolMigration } : {}),
    executionRevision: exec.executionRevision,
    securityEpoch: exec.securityEpoch,
    ...(authorityTurnId === undefined ? {} : { authorityTurnId }),
    ...(billingRequestId === undefined ? {} : { billingRequestId }),
  }).bundle;
}

const TRUSTED_TURN_EFFORTS: ReadonlySet<string> = new Set<string>(PLATFORM_REASONING_EFFORTS);
const TRUSTED_SERVICE_TIERS: ReadonlySet<string> = new Set<string>(INFERENCE_SERVICE_TIERS);

function isImageMediaItem(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const obj = item as { kind?: unknown; mimeType?: unknown };
  if (obj.kind === "image") return true;
  return typeof obj.mimeType === "string" && obj.mimeType.toLowerCase().startsWith("image/");
}

function frameHasVisionPayload(
  inboundFrame: Readonly<Record<string, unknown>> | undefined,
  forceNeedsVision?: boolean,
): boolean {
  if (forceNeedsVision === true) return true;
  if (!inboundFrame) return false;
  const content = inboundFrame.content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const contentObj = content as { media?: unknown; imageEdit?: unknown };
    if (contentObj.imageEdit && typeof contentObj.imageEdit === "object") return true;
    if (Array.isArray(contentObj.media) && contentObj.media.some(isImageMediaItem)) return true;
  }
  if (Array.isArray(inboundFrame.images) && inboundFrame.images.length > 0) return true;
  if (Array.isArray(inboundFrame.imageAttachments) && inboundFrame.imageAttachments.length > 0) return true;
  if (Array.isArray(inboundFrame.media) && inboundFrame.media.some(isImageMediaItem)) return true;
  return Array.isArray(inboundFrame.attachments) && inboundFrame.attachments.some(isImageMediaItem);
}

function pickEffortFromFrame(frame: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!frame) return undefined;
  for (const key of ["effortLevel", "reasoningEffort", "effort", "thinkingEffort"] as const) {
    const val = frame[key];
    if (val === null) return undefined;
    if (typeof val === "string" && TRUSTED_TURN_EFFORTS.has(val)) return val;
  }
  return undefined;
}

function pickServiceTierFromFrame(frame: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!frame) return undefined;
  for (const key of ["serviceTier", "speedTier"] as const) {
    const val = frame[key];
    if (val === null) return undefined;
    if (typeof val === "string" && TRUSTED_SERVICE_TIERS.has(val)) return val;
  }
  return undefined;
}

function deriveServerTrustedTurnRequirements(
  inboundFrame: Readonly<Record<string, unknown>> | undefined,
  extra?: {
    readonly forceNeedsVision?: boolean;
    readonly requiredCapabilities?: import("@openclaude/protocol").RequiredTurnCapabilities;
    readonly systemPromptSha256?: string;
  },
): {
  readonly requiredCapabilities?: import("@openclaude/protocol").RequiredTurnCapabilities;
  readonly systemPromptSha256?: string;
} {
  const caps: Record<string, unknown> = { ...(extra?.requiredCapabilities ?? {}) };
  if (frameHasVisionPayload(inboundFrame, extra?.forceNeedsVision)) caps.needsVision = true;
  const effort = pickEffortFromFrame(inboundFrame);
  if (caps.reasoningEffort === undefined && effort !== undefined) caps.reasoningEffort = effort;
  const tier = pickServiceTierFromFrame(inboundFrame);
  if (caps.serviceTier === undefined && tier !== undefined) caps.serviceTier = tier;
  const normalizedCollab = inboundFrame
    ? normalizeCollabMode({
        collabMode: inboundFrame.collabMode,
        teamMode: inboundFrame.teamMode,
        swarmMode: inboundFrame.swarmMode,
      })
    : "solo";
  const rawSwarm = inboundFrame?.swarmMode;
  if (
    normalizedCollab === "swarm" ||
    (!isCollaborationMode(inboundFrame?.collabMode) &&
      typeof rawSwarm === "string" &&
      rawSwarm !== "" &&
      rawSwarm !== "off")
  ) {
    caps.needsSwarm = true;
  }
  if (normalizedCollab === "advisor") caps.consultTurn = true;
  for (const flag of ["readOnly", "consultTurn", "hermeticNoTools"] as const) {
    if (inboundFrame?.[flag] === true) caps[flag] = true;
  }
  const rawSha = extra?.systemPromptSha256 ?? inboundFrame?.systemPromptSha256;
  const sha = typeof rawSha === "string" && /^[a-f0-9]{64}$/.test(rawSha) ? rawSha : undefined;
  return {
    ...(Object.keys(caps).length > 0
      ? { requiredCapabilities: caps as import("@openclaude/protocol").RequiredTurnCapabilities }
      : {}),
    ...(sha !== undefined ? { systemPromptSha256: sha } : {}),
  };
}

export interface SealAuthorityFieldsArgs {
  exec: ResolvedTurnExecution;
  billingRequestId?: string;
  authorityTurnId?: string;
  inboundFrame?: Readonly<Record<string, unknown>>;
  forceNeedsVision?: boolean;
  requiredCapabilities?: import("@openclaude/protocol").RequiredTurnCapabilities;
  systemPromptSha256?: string;
  log: Logger | null;
  onReject?: (code: string) => void;
  turn?: InboundTurnIdentity;
  compensate?: (reason: string) => Promise<void> | void;
  sessionId?: string;
  historicalMessages?: readonly unknown[];
  excludeClientMessageId?: string;
  enableCrossPoolCheckpoint?: boolean;
  prepareLocalFallbackTransport?: (p: {
    readonly localExec: ResolvedTurnExecution;
    readonly dropNativeOptions?: boolean
    readonly billingRequestId?: string;
    readonly authorityTurnId?: string;
  }) => Promise<PreparedLocalFallbackTransport | null>;
  onLocalFallbackCommitted?: (h: LocalFallbackCommittedHandle) => void;
}

// Drop only out-of-scope carryover (e.g. automatic recovery). A valid interactive
// request that loses a capability after selection must not follow this path.
export function shouldDropRemoteCodexEffort(frame: Readonly<Record<string, unknown>>): boolean {
  if (frame.effortLevel !== 'ultra' && frame.effortLevel !== 'persistent') return false
  const content = frame.content as { imageEdit?: unknown; recovery?: { automatic?: unknown } } | undefined
  return frame.serviceTier != null || frame.channel !== 'webchat' ||
    (frame.peer as { kind?: unknown } | undefined)?.kind !== 'dm' || !isClientMessageId(frame.clientMessageId) ||
    isHiddenSystemAgentId(typeof frame.agentId === 'string' ? frame.agentId : 'main') ||
    frame.conversationMode === 'plan' || Boolean(content?.imageEdit || content?.recovery?.automatic) ||
    (frame.collabMode !== 'solo' && frame.collabMode !== 'team' && frame.collabMode !== 'swarm')
}

/** Bind exactly the requested option to this signed V4 turn, not the saved
 * model descriptor. Do not treat native levels as reusable platform efforts. */
export function withRemoteCodexTurnOptions(
  exec: ResolvedTurnExecution,
  frame: Readonly<Record<string, unknown>>,
  options: RemoteCodexOptions,
): ResolvedTurnExecution | null {
  const base = remoteCodexBaseId(exec.canonicalModel);
  if (!base || exec.placement !== "remote_pool" || !turnLanePolicy(exec.engine).remoteCodexOptions ||
      exec.upstreamModelId !== base || frame.model !== exec.canonicalModel) return null;
  if (shouldDropRemoteCodexEffort(frame)) return exec
  const native = frame.effortLevel === 'ultra' || frame.effortLevel === 'persistent' ? frame.effortLevel : null
  // The picker clears unsupported preferences before sending. An exact native
  // option still on an eligible wire turn is a requirement, not a suggestion.
  if (native && !options[native]) return null
  const tier = resolveEffectiveTurnServiceTier({
    model: exec.canonicalModel, serviceTier: frame.serviceTier,
    agentId: typeof frame.agentId === "string" ? frame.agentId : "main",
    collabMode: frame.collabMode, advisorModel: frame.advisorModel,
    text: extractInboundPromptText(frame),
  });
  if (!native && (!tier || !options.service_tiers.includes(tier))) return null;
  return { ...exec, descriptor: { ...exec.descriptor, capabilityProfile: {
    ...exec.descriptor.capabilityProfile,
    ...(native ? { codexTurnEffort: native } : {}),
    ...(tier ? { codexServiceTier: tier } : {}),
  } } };
}

export async function sealAuthorityFieldsOrReject(
  ctx: BridgeConnectionCtx,
  args: SealAuthorityFieldsArgs,
): Promise<Record<string, unknown> | null> {
  const userWs = ctx.userWs;
  const reject = async (code: string, message: string, reason: string): Promise<null> => {
    args.onReject?.(code);
    try {
      await args.compensate?.(reason);
    } catch (err) {
      args.log?.error("user-chat-bridge: authority sign-boundary compensation failed", {
        reason,
        err,
      });
    }
    if (!ctx.cleaned && userWs.readyState === WebSocket.OPEN) {
      sendErrorFrame(userWs, code, message, args.turn);
    }
    return null;
  };
  let exec = args.exec;
  const remoteCodex = exec.placement === 'remote_pool' && turnLanePolicy(exec.engine).remoteCodexOptions
  const frame = args.inboundFrame
  const requested = remoteCodex &&
    (frame?.effortLevel === 'ultra' || frame?.effortLevel === 'persistent' || frame?.serviceTier != null)
  let advancedRemoteCodex = false
  if (requested && frame && !shouldDropRemoteCodexEffort(frame)) {
    if (ctx.endpoint?.desktop || !ctx.containerHasRemoteCodexOptions || !ctx.shared.deps.remoteCodexOptions) {
      return reject("CONTAINER_OUTDATED", "当前运行环境尚未支持远端 Codex 高级参数，请更新后重试。", "remote_codex_unavailable");
    }
    const options = await ctx.shared.deps.remoteCodexOptions(ctx.uid, exec.canonicalModel).catch(err => {
      args.log?.warn("remote Codex capability lookup failed", { err });
      return undefined;
    });
    const admitted = options && withRemoteCodexTurnOptions(exec, frame, options);
    if (!admitted || ctx.cleaned) {
      const option = frame.effortLevel === 'ultra' ? 'Ultra' : frame.effortLevel === 'persistent' ? '持续模式' : '所选速度'
      return reject("MODEL_NOT_AVAILABLE", `当前远端模型暂时无法使用${option}，本轮未启动。请刷新模型列表后重试。`, "remote_codex_option_unavailable");
    }
    // An unchanged execution has no native option bound: ordinary fallback is safe.
    advancedRemoteCodex = admitted !== exec
    exec = admitted
  }
  const dropNative = requested && !advancedRemoteCodex
  const clearedOptions = { effortLevel: undefined, persistentLimits: undefined, serviceTier: undefined }
  let dbEpoch: bigint;
  try {
    dbEpoch = await ctx.readEpochAtSign();
  } catch (err) {
    args.log?.error("user-chat-bridge: sign-boundary epoch read failed", { err });
    return await reject(
      "MODEL_AUTHORITY_UNAVAILABLE",
      "model catalog unavailable, retry shortly",
      "sign_boundary_epoch_read_failed",
    );
  }
  if (Number(dbEpoch) !== args.exec.securityEpoch) {
    args.log?.warn("user-chat-bridge: security epoch changed before signing — refusing turn", {
      fencedEpoch: args.exec.securityEpoch,
      dbEpoch: dbEpoch.toString(),
      model: args.exec.canonicalModel,
    });
    return await reject(
      "MODEL_CONFIG_CHANGED_RETRY_TURN",
      "model configuration changed, please resend",
      "sign_boundary_epoch_changed",
    );
  }
  const { deps } = ctx.shared;
  const effectiveFrame = dropNative ? { ...frame, ...clearedOptions } : frame
  const turnReqs = deriveServerTrustedTurnRequirements(effectiveFrame, {
    forceNeedsVision: args.forceNeedsVision,
    requiredCapabilities: args.requiredCapabilities,
    systemPromptSha256: args.systemPromptSha256,
  });
  const isDesktop = Boolean(ctx.endpoint?.desktop);
  const desktopPublicKeyring = isDesktop ? ctx.authorityDeps?.signer?.publicKeyringEnv() : undefined;
  const prepareLocal = isDesktop ? undefined : args.prepareLocalFallbackTransport
  let verifiedVision: RemoteExecutionBackend | undefined;
  const selectBackend = deps.cc5BackendSelector;
  const sealed = await resolveRemotePoolBackendAndSeal({
    uid: Number(ctx.uid),
    containerId: ctx.containerId,
    sessionKey: args.turn?.sessionKey,
    sessionId: args.sessionId,
    historicalMessages: args.historicalMessages,
    hasLocalHistory: Array.isArray(args.historicalMessages) && args.historicalMessages.length > 0,
    excludeClientMessageId: args.excludeClientMessageId,
    enableCrossPoolCheckpoint: args.enableCrossPoolCheckpoint,
    exec,
    billingRequestId: args.billingRequestId,
    authorityTurnId: args.authorityTurnId,
    ...turnReqs,
    ...(isDesktop ? { isDesktop: true } : {}),
    ...(desktopPublicKeyring ? { publicKeyring: desktopPublicKeyring } : {}),
    log: args.log,
    cc5BackendSelector: selectBackend && exec.legacyCodexVisionTwin
      ? input => selectBackend({ ...input, onVerifiedVision: backend => { verifiedVision = backend; } })
      : selectBackend,
    crossPoolFallbackSelector: isDesktop || advancedRemoteCodex ? undefined : deps.crossPoolFallbackSelector,
    returnToRemoteGrantResolver: deps.returnToRemoteGrantResolver,
    forcedLocalMigrationResolver: isDesktop || advancedRemoteCodex ? undefined : deps.forcedLocalMigrationResolver,
    recordRemotePlacement: deps.recordRemotePlacement,
    prepareLocalFallbackTransport: dropNative && prepareLocal
      ? params => prepareLocal({ ...params, dropNativeOptions: true })
      : prepareLocal,
    onLocalFallbackCommitted: isDesktop ? undefined : args.onLocalFallbackCommitted,
    resolveLocalExec: ctx.authorityDeps
      ? async (canonicalModel) => {
          const localExec = attachUpstreamModelId(
            await resolveTurnExecution(ctx.authorityDeps!.catalog, canonicalModel),
            ctx.authorityDeps!.catalog,
          );
          return isCodexContextTierUnsupportedOnContainer(ctx, localExec) ? null : localExec;
        }
      : undefined,
    isModelAllowed: ctx.modelCheckerHandle
      ? (canonicalModel) => ctx.modelCheckerHandle!.isAllowed(canonicalModel)
      : undefined,
    readEpochAtSign: ctx.readEpochAtSign,
    signAuthorityBundle: (ex, brId, atId, eb, pm) =>
      signAuthorityBundle(ctx, ex, brId, atId, eb, pm, verifiedVision),
    reject,
  })
  return sealed && dropNative ? { ...sealed, ...clearedOptions } : sealed
}

function inspectCatalogEntryForDiagnostic(
  snapshot: ModelCatalogSnapshot | null,
  rawModel: string,
): {
  readonly canonicalModel: string;
  readonly catalogState: string;
  readonly poolKind: "remote_pool" | "local_pool" | null;
  readonly hasPricing: boolean;
} {
  if (!snapshot) {
    return {
      canonicalModel: rawModel,
      catalogState: "unknown",
      poolKind: rawModel.endsWith("-remote") ? "remote_pool" : null,
      hasPricing: false,
    };
  }
  const canonicalModel = snapshot.aliasToCanonical(rawModel);
  const matching = snapshot.entries.filter((e) => e.modelId === canonicalModel);
  const preferred =
    matching.find((e) => e.state === "active") ??
    matching.find((e) => e.state === "disabled") ??
    matching.find((e) => e.state === "staged") ??
    matching[matching.length - 1];
  return {
    canonicalModel,
    catalogState: preferred ? preferred.state : "missing",
    poolKind: preferred
      ? preferred.placement === "remote_pool"
        ? "remote_pool"
        : "local_pool"
      : rawModel.endsWith("-remote")
        ? "remote_pool"
        : null,
    hasPricing: snapshot.pricing.has(canonicalModel),
  };
}

function deriveModelNotAvailableReason(catDiag: {
  readonly catalogState: string;
  readonly hasPricing: boolean;
}): string {
  if (catDiag.catalogState === "missing") return "model_not_in_catalog";
  if (catDiag.catalogState !== "active" && catDiag.catalogState !== "unknown") {
    return "catalog_state_not_active";
  }
  if (!catDiag.hasPricing && catDiag.catalogState === "active") return "pricing_missing";
  return "model_not_available";
}

function attachUpstreamModelId(
  exec: ResolvedTurnExecution,
  catalog: NonNullable<BridgeConnectionCtx["authorityDeps"]>["catalog"],
  preloadedSnapshot?: ModelCatalogSnapshot | null,
): ResolvedTurnExecution {
  if (exec.upstreamModelId !== undefined) return exec;
  const snap = preloadedSnapshot ?? (typeof catalog.peek === "function" ? catalog.peek() : null);
  const upstreamModelId = snap?.resolve(exec.canonicalModel)?.upstreamModelId ?? null;
  return upstreamModelId !== null ? { ...exec, upstreamModelId } : exec;
}

async function resolveModelThroughPool(
  ctx: BridgeConnectionCtx,
  rawModel: string,
  turn: InboundTurnIdentity | undefined,
  log: Logger | null,
  reject: (code: string, message: string) => null,
): Promise<ResolvedTurnExecution | null> {
  const authorityDeps = ctx.authorityDeps!;
  const deps = ctx.shared.deps;
  const sessionKey = turn?.sessionKey ?? null;
  let modelToResolve = rawModel;
  let preloadedSnapshot: ModelCatalogSnapshot | null = null;
  if (deps.resolveLogicalModelPoolTarget) {
    const snap = await authorityDeps.catalog.assertFresh();
    preloadedSnapshot = snap;
    if (ctx.modelCheckerHandle !== null && ctx.modelCheckerHandle.epoch() < snap.securityEpoch) {
      await ctx.modelCheckerHandle.reloadAtLeast(snap.securityEpoch);
    }
    const poolRes = await deps.resolveLogicalModelPoolTarget({
      rawModelId: rawModel,
      catalogSnapshot: snap,
      isModelAllowed: ctx.modelCheckerHandle
        ? (m) => ctx.modelCheckerHandle!.isAllowed(m)
        : undefined,
      uid: Number(ctx.uid),
      sessionKey,
    });
    if (!poolRes.ok) {
      const diag = getLogicalModelResolutionDiagnostics(poolRes);
      const catDiag = inspectCatalogEntryForDiagnostic(snap, rawModel);
      const logger = log ?? ctx.bridgeLog;
      const fields = {
        modelId: rawModel,
        canonicalModel: catDiag.canonicalModel,
        catalogState: diag?.catalogState ?? catDiag.catalogState,
        bindingEnabled: diag?.bindingEnabled ?? null,
        adminDisabled: diag?.adminDisabled ?? null,
        poolKind: diag?.poolKind ?? catDiag.poolKind,
        reason: diag?.reason ?? poolRes.code,
        poolCode: poolRes.code,
        requestId: turn?.clientMessageId ?? null,
        sessionKey,
        userId: ctx.uid.toString(),
      };
      if (poolRes.code === "MODEL_POOL_BINDING_READ_FAILED") {
        logger?.error("user-chat-bridge: model pool binding read failed", fields);
      } else {
        logger?.warn("user-chat-bridge: model pool binding rejected", fields);
      }
      const code =
        poolRes.code === "MODEL_POOL_BINDING_READ_FAILED"
          ? "MODEL_AUTHORITY_UNAVAILABLE"
          : "MODEL_NOT_AVAILABLE";
      const msg =
        poolRes.code === "MODEL_POOL_BINDING_READ_FAILED"
          ? "model routing unavailable, retry shortly"
          : `model not available: ${rawModel}`;
      return reject(code, msg);
    }
    modelToResolve = poolRes.canonicalModelId;
  }
  const exec = await resolveTurnExecution(authorityDeps.catalog, modelToResolve);
  return attachUpstreamModelId(exec, authorityDeps.catalog, preloadedSnapshot);
}

async function verifyGrantsAtEpoch(
  ctx: BridgeConnectionCtx,
  exec: ResolvedTurnExecution,
  log: Logger | null,
  reject: (code: string, message: string) => null,
): Promise<boolean> {
  if (ctx.modelCheckerHandle === null) return true;
  const wantEpoch = BigInt(exec.securityEpoch);
  if (ctx.modelCheckerHandle.epoch() < wantEpoch) {
    try {
      await ctx.modelCheckerHandle.reloadAtLeast(wantEpoch);
    } catch (err) {
      log?.error("user-chat-bridge: grants checker reload failed (fail-closed)", {
        wantEpoch: wantEpoch.toString(),
        err,
      });
      reject("MODEL_AUTHORITY_UNAVAILABLE", "authorization unavailable, retry shortly");
      return false;
    }
    if (ctx.cleaned) return false;
  }
  if (!ctx.modelCheckerHandle.isAllowed(exec.canonicalModel)) {
    log?.info("user-chat-bridge: model authorization revoked mid-connection", {
      model: exec.canonicalModel,
      epoch: wantEpoch.toString(),
    });
    reject("UNAUTHORIZED_MODEL", `model not authorized for current user: ${exec.canonicalModel}`);
    return false;
  }
  return true;
}

export const resolveAuthorityExecOrReject = async (
  ctx: BridgeConnectionCtx,
  args: {
    model: string | null;
    classifiedCodex: boolean;
    log: Logger | null;
    onReject?: (code: string) => void;
    turn?: InboundTurnIdentity;
    allowRemotePlacement?: boolean;
    classifiedRemoteNative?: boolean;
    contextTier?: CursorContextTier | null;
  },
): Promise<ResolvedTurnExecution | null> => {
  const userWs = ctx.userWs;
  const reject = (code: string, message: string): null => {
    args.onReject?.(code);
    if (!ctx.cleaned && userWs.readyState === WebSocket.OPEN) {
      sendErrorFrame(userWs, code, message, args.turn);
    }
    return null;
  };
  if (ctx.authorityDeps === undefined) return null;
  if (args.model === null) {
    args.log?.info("user-chat-bridge: model authority unresolved model");
    return reject(
      "UNRESOLVED_AGENT_MODEL",
      "cannot resolve execution model for this turn — retry shortly or specify a model",
    );
  }
  let exec: ResolvedTurnExecution | null;
  try {
    exec = await resolveModelThroughPool(ctx, args.model, args.turn, args.log, reject);
    if (exec === null) return null;
  } catch (err) {
    const logger = args.log ?? ctx.bridgeLog;
    if (err instanceof ModelNotAvailableError) {
      const catDiag = inspectCatalogEntryForDiagnostic(ctx.authorityDeps.catalog.peek(), args.model);
      logger?.warn("user-chat-bridge: model not available", {
        model: args.model,
        modelId: args.model,
        canonicalModel: catDiag.canonicalModel,
        catalogState: catDiag.catalogState,
        bindingEnabled: null,
        adminDisabled: null,
        poolKind: catDiag.poolKind,
        reason: deriveModelNotAvailableReason(catDiag),
        requestId: args.turn?.clientMessageId ?? null,
        sessionKey: args.turn?.sessionKey ?? null,
        userId: ctx.uid.toString(),
      });
      return reject("MODEL_NOT_AVAILABLE", `model not available: ${args.model}`);
    }
    logger?.error("user-chat-bridge: model authority fence failed", {
      modelId: args.model,
      requestId: args.turn?.clientMessageId ?? null,
      sessionKey: args.turn?.sessionKey ?? null,
      userId: ctx.uid.toString(),
      err,
    });
    return reject("MODEL_AUTHORITY_UNAVAILABLE", "model catalog unavailable, retry shortly");
  }
  if (ctx.cleaned) return null;
  if (isCc5TestModel(exec.canonicalModel)) {
    return reject("UNAUTHORIZED_MODEL", "model not authorized for current user");
  }
  if (!desktopAllowsTurnPlacement(!!ctx.endpoint?.desktop, exec.placement)) {
    args.log?.info("user-chat-bridge: desktop rejects non-remote-pool model", {
      model: exec.canonicalModel,
      engine: exec.engine,
      placement: exec.placement,
    });
    return reject(
      DESKTOP_REQUIRES_REMOTE_POOL_MODEL,
      DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE,
    );
  }
  const execIsCodex = isNonCcbAuthorityEngine(exec.engine);
  const placementDrift =
    (exec.placement === "remote_pool" && !args.allowRemotePlacement) ||
    (exec.placement !== "remote_pool" && args.classifiedRemoteNative === true);
  if (execIsCodex !== args.classifiedCodex || placementDrift) {
    args.log?.warn("user-chat-bridge: engine reclassified mid-turn", {
      model: args.model,
      canonicalModel: exec.canonicalModel,
      engine: exec.engine,
      classifiedCodex: args.classifiedCodex,
    });
    return reject("MODEL_CONFIG_CHANGED_RETRY_TURN", "model configuration changed, please resend");
  }
  if (!(await verifyGrantsAtEpoch(ctx, exec, args.log, reject))) return null;
  if (isCodexContextTierUnsupportedOnContainer(ctx, exec)) {
    const snap = typeof ctx.authorityDeps.catalog.peek === "function" ? ctx.authorityDeps.catalog.peek() : null;
    const up = exec.upstreamModelId && exec.upstreamModelId !== exec.canonicalModel ? exec.upstreamModelId : null;
    const message = formatOutdatedCodexContextTierMessage({
      modelId: exec.canonicalModel, upstreamModelId: exec.upstreamModelId,
      modelDisplayName: exec.pricing.display_name,
      baseDisplayName: up ? (snap?.billingPricingFor(up)?.display_name ?? null) : null,
    });
    (args.log ?? ctx.bridgeLog)?.warn("user-chat-bridge: container missing codex context-tier capability", {
      model: exec.canonicalModel, upstreamModelId: exec.upstreamModelId ?? null,
      requiredCapability: CODEX_CONTEXT_TIER_CAPABILITY, containerId: ctx.containerId ?? null,
      runtimeRelease: ctx.endpoint?.runtimeRelease ?? null, userId: ctx.uid.toString(),
      requestId: args.turn?.clientMessageId ?? null, sessionKey: args.turn?.sessionKey ?? null,
    });
    return reject("CONTAINER_OUTDATED", message);
  }
  const roleProjectedWindow = projectContextWindowForRole(
    exec.canonicalModel,
    exec.descriptor.contextWindow,
    ctx.userRole,
  );
  const projectedWindow = projectContextWindowForCursorTier(
    exec.canonicalModel,
    roleProjectedWindow,
    args.contextTier ?? null,
  );
  if (projectedWindow !== exec.descriptor.contextWindow) {
    exec = { ...exec, descriptor: { ...exec.descriptor, contextWindow: projectedWindow } };
  }
      return exec;
    };
