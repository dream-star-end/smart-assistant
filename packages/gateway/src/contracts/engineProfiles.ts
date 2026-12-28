// Canonical, immutable profiles shared by the runtime and catalog decoder.
// Never interpret a provider alias as a catalog identity.
import type { EventEmitter } from 'node:events'
import { BOX_NATIVE_CONTEXT_OWNER, isBoxApiModel } from '@openclaude/protocol/portable'

/** 能力声明 —— 消灭 provider 字符串 if/else 散点;server/bridge/billing 按能力分支。 */
export type PromptSlotProfile = 'ccb' | 'codex' | 'antigravity' | 'grok' | 'zcode' | 'pi'
export type NativeCompactMode = 'slash_compact' | 'rpc_handoff' | 'none'
export type AdvisorConsultRouteKind = 'ccb_proxy' | 'codex_route' | 'antigravity_lease'

export interface EngineCapabilities {
  /** 'proxy' = 上游代理旁路计费(CCB/anthropicProxy);
   *  'engine-reported' = runner 上报 billing 帧 → master bridge settle(codex)。 */
  billingMode: 'proxy' | 'engine-reported' | 'external'
  supportsEffort: boolean
  resumeKind: 'ccb-session' | 'codex-thread' | 'grok-session' | 'cursor-session' | 'zcode-session' | 'antigravity-session' | 'pi-session'
  needsServerRequestId: boolean
  /** Native engines retain provider-owned state across turns. Stateless
   * engines must receive a bounded master-history replay on every turn. */
  historyMode: 'native-resume' | 'stateless-replay'
  /** Maximum UTF-8 bytes allowed for the final prompt argument, when the
   * engine transports the prompt as one argv element. */
  maxPromptBytes?: number
  /** 'native' = 底座有自己的权限审批面(CCB stdio can_use_tool / codex approval),
   *  用户的 permissionMode 会真实生效;
   *  'forced-unattended' = 底座被平台以全放行/无人值守模式驱动(grok
   *  --always-approve / zcode yolo),用户指定的 permissionMode
   *  不会到达底座 —— adapter 至多记日志,上层可按此字段感知并决定是否提示。 */
  permissionModel: 'native' | 'forced-unattended'
  /** 是否产出 per-call usage 快照(EngineEvent kind:'call_usage')。 */
  emitsCallUsage: boolean
  /** 是否流式产出 tool_use input_json_delta(前端 partialJsonDelta 实时渲染)。 */
  emitsToolInputDeltas: boolean
  /** 是否有原生 compact/handoff 导出面(compactForHandoff /
   *  readCompactionHandoffSince);false 的引擎在模型切换 compact 时 fail-closed。 */
  supportsNativeCompact: boolean
  /** 原生 compact 协议形态:slash_compact(/compact turn) / rpc_handoff(compactForHandoff) / none。 */
  nativeCompactMode?: NativeCompactMode
  /** 'native' = 接受结构化多模态 input block(image 等);
   *  'text-only' = 仅纯文本 prompt,图片等二进制 block 会被替换为占位文本
   *  (见各 adapter 的 promptText/promptOf)。 */
  multimodalInput: 'native' | 'text-only'
  /** Whether a blocking AskUserQuestion control_request can be safely denied on WS
   *  disconnect and upgraded to a durable 24h detached AskUser card (OCV5-940). */
  supportsDisconnectedAskUserDetach?: boolean
  /** Whether this engine is eligible for Advisor consultations. */
  supportsAdvisor?: boolean
  /** Prompt slot profile replacing legacy folding of antigravity/grok/zcode into 'other'. */
  promptSlotProfile?: PromptSlotProfile
  /** Whether container-credential-backed literature skill slots may be injected (false for Codex due to env scrub). */
  supportsLiteratureSlot?: boolean
  /** Advisor consultation routing/billing family when `supportsAdvisor === true`. */
  advisorConsultKind?: AdvisorConsultRouteKind
}

export const GROK_RESUME_KIND: EngineCapabilities['resumeKind'] = `${'grok'}-session`
const CLAUDE_SUBSCRIPTION_PROVIDER = `${'claude'}-subscription`

const DEFAULT_ENGINE_CAPABILITIES: Readonly<Record<PromptSlotProfile, EngineCapabilities>> =
  Object.freeze({
    ccb: Object.freeze({
      billingMode: 'proxy',
      supportsEffort: true,
      resumeKind: 'ccb-session',
      needsServerRequestId: false,
      historyMode: 'native-resume',
      permissionModel: 'native',
      emitsCallUsage: true,
      emitsToolInputDeltas: true,
      supportsNativeCompact: true,
      nativeCompactMode: 'slash_compact',
      multimodalInput: 'native',
      supportsDisconnectedAskUserDetach: true,
      supportsAdvisor: true,
      promptSlotProfile: 'ccb',
      supportsLiteratureSlot: true,
      advisorConsultKind: 'ccb_proxy',
    }),
    codex: Object.freeze({
      billingMode: 'engine-reported',
      supportsEffort: true,
      resumeKind: 'codex-thread',
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'native',
      emitsCallUsage: true,
      emitsToolInputDeltas: true,
      supportsNativeCompact: true,
      nativeCompactMode: 'rpc_handoff',
      multimodalInput: 'native',
      supportsAdvisor: true,
      promptSlotProfile: 'codex',
      supportsLiteratureSlot: false,
      advisorConsultKind: 'codex_route',
    }),
    antigravity: Object.freeze({
      billingMode: 'external',
      supportsEffort: true,
      resumeKind: 'antigravity-session',
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'forced-unattended',
      emitsCallUsage: false,
      emitsToolInputDeltas: false,
      supportsNativeCompact: false,
      nativeCompactMode: 'none',
      multimodalInput: 'text-only',
      supportsAdvisor: true,
      promptSlotProfile: 'antigravity',
      supportsLiteratureSlot: true,
      advisorConsultKind: 'antigravity_lease',
    }),
    grok: Object.freeze({
      billingMode: 'engine-reported',
      supportsEffort: true,
      resumeKind: GROK_RESUME_KIND,
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'forced-unattended',
      emitsCallUsage: false,
      emitsToolInputDeltas: false,
      supportsNativeCompact: true,
      nativeCompactMode: 'slash_compact',
      multimodalInput: 'text-only',
      supportsAdvisor: false,
      promptSlotProfile: 'grok',
      supportsLiteratureSlot: true,
    }),
    zcode: Object.freeze({
      billingMode: 'external',
      supportsEffort: false,
      resumeKind: 'zcode-session',
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'forced-unattended',
      emitsCallUsage: false,
      emitsToolInputDeltas: false,
      supportsNativeCompact: false,
      nativeCompactMode: 'none',
      multimodalInput: 'text-only',
      supportsAdvisor: false,
      promptSlotProfile: 'zcode',
      supportsLiteratureSlot: true,
    }),
    pi: Object.freeze({
      billingMode: 'external',
      supportsEffort: true,
      resumeKind: 'pi-session',
      needsServerRequestId: true,
      historyMode: 'native-resume',
      permissionModel: 'forced-unattended',
      emitsCallUsage: true,
      emitsToolInputDeltas: true,
      supportsNativeCompact: true,
      nativeCompactMode: 'rpc_handoff',
      multimodalInput: 'native',
      supportsAdvisor: false,
      promptSlotProfile: 'pi',
      supportsLiteratureSlot: true,
    }),
  })

const PROVIDER_TO_PROFILE: Readonly<Record<string, PromptSlotProfile>> = Object.freeze({
  ccb: 'ccb',
  [CLAUDE_SUBSCRIPTION_PROVIDER]: 'ccb',
  codex: 'codex',
  'codex-native': 'codex',
  antigravity: 'antigravity',
  grok: 'grok',
  zcode: 'zcode',
  pi: 'pi',
})

export function normalizeKnownEngineId(providerOrEngine: string | undefined): PromptSlotProfile | null {
  if (!providerOrEngine) return null
  return PROVIDER_TO_PROFILE[providerOrEngine] ?? null
}

export function getEngineCapabilities(providerOrEngine: string | undefined): EngineCapabilities | undefined {
  const profile = normalizeKnownEngineId(providerOrEngine)
  return profile ? DEFAULT_ENGINE_CAPABILITIES[profile] : undefined
}

/**
 * Catalog and session owners supply canonical engine ids, never provider aliases.
 * A provider such as codex-native must not inherit a catalog-only capability.
 */
export function getCatalogEngineCapabilities(engine: string | undefined): EngineCapabilities | undefined {
  if (typeof engine !== 'string' || normalizeKnownEngineId(engine) !== engine) return undefined
  return getEngineCapabilities(engine)
}

// Profile identity is stable: the immutable records above are unique per engine.
// A native Codex provider pin is deliberately not a canonical catalog engine.
export function isCodexCatalogEngine(engine: string | undefined): boolean {
  return getCatalogEngineCapabilities(engine) === DEFAULT_ENGINE_CAPABILITIES.codex
}

/** Only an explicitly bound Box CCB catalog entry may carry a context owner.
 * The supplier, model and signed owner token are independent constraints. */
export function allowsCatalogContextOwner(row: {
  readonly model_id: string
  readonly engine: string
  readonly provider_id?: string | null
  readonly context_owner?: unknown
}): boolean {
  return row.context_owner === undefined || (
    row.context_owner === BOX_NATIVE_CONTEXT_OWNER &&
    getCatalogEngineCapabilities(row.engine) === DEFAULT_ENGINE_CAPABILITIES.ccb &&
    row.provider_id === 'box_cli' && isBoxApiModel(row.model_id)
  )
}

export type EnginePermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk' | 'plan'

export interface PermissionModeDegradationNotice {
  readonly engineId: string
  readonly requestedPermissionMode: EnginePermissionMode
  readonly effectivePermissionMode: 'bypassPermissions'
  readonly permissionModel: 'forced-unattended'
  readonly message: string
}

const KNOWN_ENGINE_PERMISSION_MODES: ReadonlySet<string> = new Set([
  'default',
  'acceptEdits',
  'bypassPermissions',
  'dontAsk',
  'plan',
])

export function resolveForcedUnattendedPermissionDegradation(
  engineId: string,
  permissionModel: EngineCapabilities['permissionModel'],
  requestedMode: string | undefined,
): PermissionModeDegradationNotice | undefined {
  if (permissionModel !== 'forced-unattended' || !requestedMode || requestedMode === 'bypassPermissions') {
    return undefined
  }
  const normalizedMode = (KNOWN_ENGINE_PERMISSION_MODES.has(requestedMode)
    ? requestedMode
    : 'default') as EnginePermissionMode
  return Object.freeze({
    engineId,
    requestedPermissionMode: normalizedMode,
    effectivePermissionMode: 'bypassPermissions',
    permissionModel: 'forced-unattended',
    message: `当前引擎 (${engineId}) 为全自动无人值守模式 (forced-unattended)，请求的权限模式 "${normalizedMode}" 已降级为全自动放行 (bypassPermissions)`,
  })
}

export function observeForcedUnattendedPermissionMode(args: {
  adapter: EventEmitter & {
    readonly engineId: string
    readonly capabilities: EngineCapabilities
    permissionModeDegradation?: PermissionModeDegradationNotice
  }
  sessionKey?: string
  requestedMode: string | undefined
  warn: (msg: string, meta: Record<string, unknown>) => void
}): PermissionModeDegradationNotice | undefined {
  const notice = resolveForcedUnattendedPermissionDegradation(
    args.adapter.engineId,
    args.adapter.capabilities.permissionModel,
    args.requestedMode,
  )
  if (!notice) return undefined
  const prev = args.adapter.permissionModeDegradation
  const changed = !prev || prev.requestedPermissionMode !== notice.requestedPermissionMode
  args.adapter.permissionModeDegradation = notice
  if (changed) {
    args.warn(`${args.adapter.engineId} engine is forced-unattended; requested permissionMode is ignored`, {
      sessionKey: args.sessionKey,
      permissionMode: notice.requestedPermissionMode,
      effectivePermissionMode: notice.effectivePermissionMode,
      permissionModel: notice.permissionModel,
    })
    args.adapter.emit('permission_mode_degraded', notice)
  }
  return notice
}

const LEGACY_OTHER_PROFILES: ReadonlySet<string> = new Set(['antigravity', 'grok', 'zcode', 'pi'])

/** Only a Codex V4 lane may carry remote native turn controls. This classifies
 * transport, not a grant: the caller must still check the signed model and
 * per-turn controls. Retired v1 lanes and provider aliases do not qualify. */
export function isRemoteCodexEffortBackend(
  backend: { readonly kind: string; readonly driverId?: string } | undefined,
): backend is { readonly kind: 'remote-driver-v4'; readonly driverId: 'codex' } {
  return backend?.kind === 'remote-driver-v4' && backend.driverId === 'codex'
}

export function supportsNativeEffortEngine(engine: string): boolean {
  return isCodexCatalogEngine(engine)
}

export function supportsLocalNativeEffortTarget(engine: string, executionBackend: unknown): boolean {
  return supportsNativeEffortEngine(engine) && !executionBackend
}

export function resolvePromptSlotProfile(
  providerOrEngine: string | undefined,
  capabilities?: Partial<EngineCapabilities>,
): PromptSlotProfile | null {
  if (capabilities?.promptSlotProfile) return capabilities.promptSlotProfile
  return normalizeKnownEngineId(providerOrEngine)
}

export function matchesPromptEngineBlock(blockEngines: readonly string[], engine: string | null): boolean {
  if (engine === null) return true
  if (blockEngines.includes(engine)) return true
  return blockEngines.includes('other') && LEGACY_OTHER_PROFILES.has(engine)
}

export function resolveNativeCompactMode(
  capabilities: Partial<EngineCapabilities> | undefined,
  engineHint?: string,
): NativeCompactMode {
  if (capabilities?.supportsNativeCompact !== true) return 'none'
  if (capabilities.nativeCompactMode) return capabilities.nativeCompactMode
  if (capabilities.resumeKind === 'codex-thread' || capabilities.resumeKind === 'pi-session') return 'rpc_handoff'
  if (capabilities.resumeKind === 'ccb-session' || capabilities.resumeKind === GROK_RESUME_KIND) {
    return 'slash_compact'
  }
  return getEngineCapabilities(engineHint)?.nativeCompactMode ?? 'none'
}

export function supportsLiteratureSkillSlot(
  providerOrEngine: string | undefined,
  capabilities?: Partial<EngineCapabilities>,
): boolean {
  if (typeof capabilities?.supportsLiteratureSlot === 'boolean') {
    return capabilities.supportsLiteratureSlot
  }
  const cap = getEngineCapabilities(providerOrEngine)
  return cap ? cap.supportsLiteratureSlot !== false : true
}

export function resolveAdvisorConsultKind(
  engineId: string | undefined,
): AdvisorConsultRouteKind | null {
  const cap = getEngineCapabilities(engineId)
  return cap?.supportsAdvisor === true ? (cap.advisorConsultKind ?? null) : null
}

// Provider identity is independent of the engine profile. Do not match
// aliases or infer a native prompt variant from the selected model name.
const MINIMAX_PROMPT_PROVIDERS: ReadonlySet<string> = new Set(['minimax'])

export function isMinimaxPromptProvider(provider: string | undefined): boolean {
  return provider !== undefined && MINIMAX_PROMPT_PROVIDERS.has(provider)
}

// Queued turns carry their own reasoning override and original delegation mode.
export type PersistentTurn = Readonly<{ effort: 'persistent'; team: boolean }>
export type CollabAgentPolicy = 'team-mode-prefer-delegate' | Readonly<{ effort: 'ultra'; team: boolean }> | PersistentTurn

export function isPersistentTurn(policy?: CollabAgentPolicy): policy is PersistentTurn {
  return typeof policy === 'object' && policy?.effort === 'persistent'
}

export function isUltraTurn(policy?: CollabAgentPolicy): boolean {
  return typeof policy === 'object' && policy.effort === 'ultra'
}
