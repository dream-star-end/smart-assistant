// Canonical, immutable profiles shared by the runtime and catalog decoder.
// Never interpret a provider alias as a catalog identity.
import { BOX_NATIVE_CONTEXT_OWNER, isBoxApiModel } from '@openclaude/protocol'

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
