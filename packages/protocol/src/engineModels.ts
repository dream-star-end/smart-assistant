// codex engine 模型归属 —— master(commercial bridge)与容器 gateway 共用的单一权威。
//
// 背景(P0 计费旁路封堵,2026-07-02):
//   - 容器侧 gateway `engine/registry.ts` 的 resolveEngine 按 model 判定底座
//     (codex vs ccb),其 MODEL_ENGINE_MAP 由本表派生;
//   - master 侧 commercial `ws/userChatBridge.ts` 需要在 forward 前做同构判定
//     (codex turn → preCheck / inflight journal / server-owned requestId 注入),
//     判定不同构 = codex turn 绕过计费(免费 codex)或 CCB turn 误走 codex 计费。
//   两处如果各自硬编码 gpt 集合,漂移是必然的 —— 收口在 protocol(双方共同依赖、
//   零依赖 leaf),新增 codex 系模型只改本表一处。
//
// 设计边界:只回答「哪些 model id 由 codex engine 承接」。模型准入(白名单 /
// 授权可见性)与 engine 构造(registry fail-closed)仍在各自消费方收口。

import {
  findRouteProviderForModel,
  OPENCODE_GO_EXTRA_MODELS,
  staticProviderOutputConfigEfforts,
} from './staticKeyProviders.js'

/**
 * v5 对外承诺的统一思考深度枚举。
 *
 * Ultra and Persistent are turn-only choices on eligible personal Codex sessions.
 * Do not expose it as a preference, preheat default or delegated effort.
 */
export const PLATFORM_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const
export type PlatformReasoningEffort = (typeof PLATFORM_REASONING_EFFORTS)[number]

/**
 * agent manifest `model` 字段的特殊值:「不锁模型」。
 *
 * 语义(全链路投影,各消费方见下):
 *   - 会话帧带 model(用户在模型选择器任选)→ 用帧的,与其它 agent 无差别;
 *   - 帧不带 model → 跳过该档,落平台默认链(config 默认 → 平台兜底),与 main 同形。
 * 消费方:
 *   - commercial `marketplace/agentManifest.ts`:validator 放行该字面量(不要求 ∈ 公开模型集);
 *   - commercial `ws/agentModelAuthority.ts`:master 计费权威把 auto 归一为平台默认模型
 *     (与容器侧兜底同构,不产生计费旁路面);
 *   - gateway `resolveExecutionModel` / `decideLocalExecution`:候选阶梯跳过 auto;
 *   - 前端/队长展示:auto → 「任意模型(跟随会话)」。
 */
export const AGENT_MODEL_AUTO = 'auto'

/**
 * Read-only archive of retired models retained for historical session opening,
 * billing settlement, delegate admission, and legacy API compatibility (OCV5-928).
 * Excluded from active selectable catalogs (`CODEX_ENGINE_MODELS` / `CURSOR_ENGINE_MODELS`).
 */
export interface RetiredCodexModelCompatEntry {
  readonly engine: 'codex'; readonly retired: true; readonly id: string; readonly displayName: string
  readonly defaultReasoningEffort: PlatformReasoningEffort; readonly cliModel?: string; readonly longContext: boolean
}
export interface RetiredCursorModelCompatEntry {
  readonly engine: 'cursor'; readonly retired: true; readonly id: string; readonly displayName: string
  readonly upstreamModel: string; readonly family: CursorEngineFamilyId; readonly familyLabel: string
  readonly effort: PlatformReasoningEffort | null; readonly fast: boolean
}
export interface RetiredCcbModelCompatEntry {
  readonly engine: 'ccb'; readonly retired: true; readonly id: string; readonly displayName: string
}
export type RetiredModelCompatEntry =
  | RetiredCodexModelCompatEntry | RetiredCursorModelCompatEntry | RetiredCcbModelCompatEntry

const retiredCodex = <
  const Id extends string, const E extends PlatformReasoningEffort,
  const LC extends boolean, const Cli extends string | undefined = undefined,
>(id: Id, displayName: string, defaultReasoningEffort: E, longContext: LC, cliModel?: Cli) =>
  Object.freeze({ engine: 'codex' as const, retired: true as const, id, displayName, defaultReasoningEffort, longContext, ...(cliModel ? { cliModel } : {}) })

const RETIRED_CODEX_COMPAT_MODELS = [
  retiredCodex('gpt-5.6-sol', 'GPT-5.6-Sol', 'xhigh', false),
  retiredCodex('gpt-5.6-terra', 'GPT-5.6-Terra', 'xhigh', false),
  retiredCodex('gpt-5.6-luna', 'GPT-5.6-Luna', 'medium', false),
  retiredCodex('gpt-5.6-sol-1m', 'GPT-5.6-Sol', 'xhigh', true, 'gpt-5.6-sol'),
  retiredCodex('gpt-5.6-terra-1m', 'GPT-5.6-Terra', 'xhigh', true, 'gpt-5.6-terra'),
  retiredCodex('gpt-5.6-luna-1m', 'GPT-5.6-Luna', 'medium', true, 'gpt-5.6-luna'),
  retiredCodex('gpt-6-sol', 'GPT-6-Sol', 'medium', false),
  retiredCodex('gpt-6-sol-1m', 'GPT-6-Sol', 'medium', true, 'gpt-6-sol'),
] as const

const RETIRED_CURSOR_GROK_45_HIGH = Object.freeze({
  engine: 'cursor' as const, retired: true as const, id: 'cursor-grok-4.5-high' as const,
  displayName: 'Grok 4.5 High', upstreamModel: 'cursor-grok-4.5-high',
  family: 'grok-4.5' as const, familyLabel: 'Grok 4.5', effort: 'high' as const, fast: false,
})
const RETIRED_CURSOR_COMPAT_MODELS = [RETIRED_CURSOR_GROK_45_HIGH] as const

export const RETIRED_MODEL_ENGINE_COMPAT_MAP = Object.freeze({
  'gpt-5.6-sol': RETIRED_CODEX_COMPAT_MODELS[0], 'gpt-5.6-terra': RETIRED_CODEX_COMPAT_MODELS[1],
  'gpt-5.6-luna': RETIRED_CODEX_COMPAT_MODELS[2], 'gpt-5.6-sol-1m': RETIRED_CODEX_COMPAT_MODELS[3],
  'gpt-5.6-terra-1m': RETIRED_CODEX_COMPAT_MODELS[4], 'gpt-5.6-luna-1m': RETIRED_CODEX_COMPAT_MODELS[5],
  'gpt-6-sol': RETIRED_CODEX_COMPAT_MODELS[6], 'gpt-6-sol-1m': RETIRED_CODEX_COMPAT_MODELS[7],
  'cursor-grok-4.5-high': RETIRED_CURSOR_GROK_45_HIGH,
  'cc5-remote-t1555u': Object.freeze({ engine: 'ccb' as const, retired: true as const, id: 'cc5-remote-t1555u' as const, displayName: 'CC5 Remote T1555U' }),
} as const satisfies Readonly<Record<string, RetiredModelCompatEntry>>)

export type RetiredModelCompatId = keyof typeof RETIRED_MODEL_ENGINE_COMPAT_MAP
export function retiredModelCompatEntry(modelId: string | null | undefined): RetiredModelCompatEntry | undefined {
  return typeof modelId === 'string' && Object.hasOwn(RETIRED_MODEL_ENGINE_COMPAT_MAP, modelId)
    ? RETIRED_MODEL_ENGINE_COMPAT_MAP[modelId as RetiredModelCompatId]
    : undefined
}
export function isRetiredCompatModel(modelId: string | null | undefined): modelId is RetiredModelCompatId {
  return retiredModelCompatEntry(modelId) !== undefined
}
export function retiredModelEngine(modelId: string | null | undefined): RetiredModelCompatEntry['engine'] | undefined {
  return retiredModelCompatEntry(modelId)?.engine
}

export const CODEX_ASTRA_400K_ID = 'gpt-6.3-astra-400k'

/** Active selectable Codex engine catalog. Retired GPT-5.6 & GPT-6 Sol live in `RETIRED_MODEL_ENGINE_COMPAT_MAP`. */
export const CODEX_ENGINE_MODELS = [
  { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', defaultReasoningEffort: 'xhigh', longContext: false },
  { id: 'gpt-6-astra-1m', displayName: 'GPT-6-Astra', defaultReasoningEffort: 'xhigh', cliModel: 'gpt-6-astra', longContext: true },
  { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', defaultReasoningEffort: 'medium', longContext: false },
  { id: 'gpt-6.1-sol-1m', displayName: 'GPT-6.1-Sol', defaultReasoningEffort: 'medium', cliModel: 'gpt-6.1-sol', longContext: true },
  { id: 'gpt-6-luna', displayName: 'GPT-6-Luna', defaultReasoningEffort: 'medium', longContext: false },
  { id: 'gpt-6-luna-1m', displayName: 'GPT-6-Luna', defaultReasoningEffort: 'medium', cliModel: 'gpt-6-luna', longContext: true },
  { id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', defaultReasoningEffort: 'xhigh', longContext: false },
  { id: 'gpt-6.2-astra-1m', displayName: 'GPT-6.2-Astra', defaultReasoningEffort: 'xhigh', cliModel: 'gpt-6.2-astra', longContext: true },
  { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', defaultReasoningEffort: 'medium', longContext: false },
  { id: 'gpt-6.2-sol-1m', displayName: 'GPT-6.2-Sol', defaultReasoningEffort: 'medium', cliModel: 'gpt-6.2-sol', longContext: true },
  { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', defaultReasoningEffort: 'xhigh', longContext: false },
  { id: CODEX_ASTRA_400K_ID, displayName: 'GPT-6.3-Astra 400K', defaultReasoningEffort: 'xhigh', cliModel: 'gpt-6.3-astra', longContext: true },
  { id: 'gpt-6.3-astra-1m', displayName: 'GPT-6.3-Astra', defaultReasoningEffort: 'xhigh', cliModel: 'gpt-6.3-astra', longContext: true },
] as const satisfies readonly { id: string; displayName: string; defaultReasoningEffort: PlatformReasoningEffort; cliModel?: string; longContext?: boolean }[]

export const ACTIVE_CODEX_ENGINE_MODEL_IDS = CODEX_ENGINE_MODELS.map((m) => m.id)

/** Exact offline qualification cohort only. Not an effort, catalog, service
 * tier or deployment grant. New variants must never inherit these results. */
export function isCodexManagedProbeModel(model: unknown): model is CodexEngineModelId {
  return (model === 'gpt-6.3-astra' || model === 'gpt-6.2-sol') && ACTIVE_CODEX_ENGINE_MODEL_IDS.includes(model)
}

/** Personal local Codex Ultra cohort (standard Astra/Sol plus Astra 400K/1M tiers). */
export function isCodexLocalUltraModel(model: unknown): model is CodexEngineModelId {
  return (
    model === 'gpt-6.3-astra' ||
    model === CODEX_ASTRA_400K_ID ||
    model === 'gpt-6.3-astra-1m' ||
    model === 'gpt-6.2-sol'
  ) && ACTIVE_CODEX_ENGINE_MODEL_IDS.includes(model)
}

export function isCodexLocalPersistentModel(model: unknown): model is CodexEngineModelId {
  return (model === 'gpt-6.3-astra' || model === CODEX_ASTRA_400K_ID || model === 'gpt-6.3-astra-1m') &&
    ACTIVE_CODEX_ENGINE_MODEL_IDS.includes(model)
}

/** Only commissioned V4 twins inherit option metadata. Never a local engine/route alias. */
export function remoteCodexBaseId(id: unknown): string | undefined {
  switch (id) {
    case 'gpt-6.3-astra-remote': return 'gpt-6.3-astra'
    case 'gpt-6.2-sol-remote': return 'gpt-6.2-sol'
    case 'gpt-6-luna-remote': return 'gpt-6-luna'
    default: return undefined
  }
}

export const REMOTE_CODEX_OPTIONS_CAPABILITY = 'remote-codex-options-v1'
export const CODEX_PERSISTENT_CAPABILITY = 'codex-persistent-v2'

export const RETIRED_CODEX_ENGINE_MODEL_IDS = RETIRED_CODEX_COMPAT_MODELS.map((m) => m.id)
export const CODEX_ENGINE_MODEL_IDS = [...ACTIVE_CODEX_ENGINE_MODEL_IDS, ...RETIRED_CODEX_ENGINE_MODEL_IDS] as const
export type CodexEngineModelId = (typeof CODEX_ENGINE_MODEL_IDS)[number]
export type CodexEngineModel = (typeof CODEX_ENGINE_MODELS)[number] | (typeof RETIRED_CODEX_COMPAT_MODELS)[number]

/**
 * 标准/可选 400K/1M 上下文家族，实际可选档位由授权目录决定。`collapsedByDefault` 是选择器的展示语义:为 true 的家族默认
 * 收进「更多 GPT 模型」折叠组。个人版目录下线的 GPT-5.6 不据此删除商业兼容映射;GPT-6 Sol 不进该家族表;
 * GPT-6.2 Astra / GPT-6.2 Sol / GPT-6 Astra / GPT-6.1 Sol / Luna 都直接展示,不进「更多」。切流冒烟 C2 选可见模型,
 * 不再依赖折叠组。商业仍启用的 GPT-5.6/6.0/6.1 家族保留原上下文与折叠合同，目录决定可见性。
 * 当前选中模型落在折叠组时该组自动展开。不影响准入、计费与路由。
 */
export const CONTEXT_TIER_FAMILIES = [
  {
    family: 'gpt-6.3-astra',
    familyLabel: 'GPT-6.3-Astra',
    standardId: 'gpt-6.3-astra',
    middleId: CODEX_ASTRA_400K_ID,
    longId: 'gpt-6.3-astra-1m',
    collapsedByDefault: false,
  },
  {
    family: 'gpt-6.2-astra',
    familyLabel: 'GPT-6.2-Astra',
    standardId: 'gpt-6.2-astra',
    longId: 'gpt-6.2-astra-1m',
    collapsedByDefault: false,
  },
  {
    family: 'gpt-6.2-sol',
    familyLabel: 'GPT-6.2-Sol',
    standardId: 'gpt-6.2-sol',
    longId: 'gpt-6.2-sol-1m',
    collapsedByDefault: false,
  },
  {
    family: 'gpt-6-astra',
    familyLabel: 'GPT-6-Astra',
    standardId: 'gpt-6-astra',
    longId: 'gpt-6-astra-1m',
    collapsedByDefault: false,
  },
  {
    family: 'gpt-6.1-sol',
    familyLabel: 'GPT-6.1-Sol',
    standardId: 'gpt-6.1-sol',
    longId: 'gpt-6.1-sol-1m',
    collapsedByDefault: false,
  },
  {
    family: 'gpt-6-luna',
    familyLabel: 'GPT-6-Luna',
    standardId: 'gpt-6-luna',
    longId: 'gpt-6-luna-1m',
    collapsedByDefault: false,
  },
  {
    family: 'gpt-5.6-sol',
    familyLabel: 'GPT-5.6-Sol',
    standardId: 'gpt-5.6-sol',
    longId: 'gpt-5.6-sol-1m',
    collapsedByDefault: false,
  },
  {
    family: 'gpt-5.6-terra',
    familyLabel: 'GPT-5.6-Terra',
    standardId: 'gpt-5.6-terra',
    longId: 'gpt-5.6-terra-1m',
    collapsedByDefault: true,
  },
  {
    family: 'gpt-5.6-luna',
    familyLabel: 'GPT-5.6-Luna',
    standardId: 'gpt-5.6-luna',
    longId: 'gpt-5.6-luna-1m',
    collapsedByDefault: true,
  },
  {
    family: 'kimi-k3',
    familyLabel: 'Kimi K3',
    standardId: 'k3-256k',
    longId: 'kimi-k3',
    collapsedByDefault: false,
  },
] as const

export type ContextTierFamily = (typeof CONTEXT_TIER_FAMILIES)[number]
export type ContextTierFamilyId = ContextTierFamily['family']

/**
 * 选择器折叠组标题(单一权威,前端与测试共用)。组内是 collapsedByDefault 的上下文家族
 * 与 `isMorePickerModelId` 的模型。
 */
export const COLLAPSED_CONTEXT_FAMILY_GROUP_LABEL = '更多模型'

/**
 * OCV5-425: models the picker lists only inside the collapsed「更多模型」group (OpenCode Go
 * models added alongside the main list). Display only; admission, billing and routing ignore it.
 */
export function isMorePickerModelId(modelId: string): boolean {
  return Object.hasOwn(OPENCODE_GO_EXTRA_MODELS, modelId)
}

export function contextFamilyCollapsedByDefault(family: ContextTierFamilyId): boolean {
  return CONTEXT_TIER_FAMILIES.some((row) => row.family === family && row.collapsedByDefault)
}

export function contextFamilyByModelId(
  modelId: string | null | undefined,
): ContextTierFamily | undefined {
  if (typeof modelId !== 'string') return undefined
  return CONTEXT_TIER_FAMILIES.find(
    (family) => family.standardId === modelId || family.longId === modelId ||
      ('middleId' in family && family.middleId === modelId),
  )
}

export function contextFamilyDefaultLong(_family: ContextTierFamilyId): boolean {
  return false
}

function findCodexEngineModelCompat(modelId: string): CodexEngineModel | undefined {
  return (
    CODEX_ENGINE_MODELS.find((model) => model.id === modelId) ??
    RETIRED_CODEX_COMPAT_MODELS.find((model) => model.id === modelId)
  )
}
export function isCodexLongContextModel(modelId: string | null | undefined): boolean {
  return typeof modelId === 'string' && findCodexEngineModelCompat(modelId)?.longContext === true
}
/** Canonical OpenClaude id → model name Codex CLI / app-server accepts. */
export function codexTransportModelId(modelId: string | undefined): string | undefined {
  if (!modelId) return modelId
  const row = findCodexEngineModelCompat(modelId)
  return row && 'cliModel' in row && typeof row.cliModel === 'string' && row.cliModel ? row.cliModel : modelId
}

/** Hello attestation capability confirming gateway resolves newer Codex context-tier aliases (e.g. 400K). */
export const CODEX_CONTEXT_TIER_CAPABILITY = 'codex-context-tiers-v1'

/** Legacy Codex `-1m` aliases already baked into older container runtimes before `codex-context-tiers-v1`. */
const LEGACY_CODEX_LONG_CONTEXT_MODEL_IDS: ReadonlySet<string> = new Set([
  'gpt-5.6-sol-1m',
  'gpt-5.6-terra-1m',
  'gpt-5.6-luna-1m',
  'gpt-6-sol-1m',
  'gpt-6-astra-1m',
  'gpt-6.1-sol-1m',
  'gpt-6-luna-1m',
  'gpt-6.2-astra-1m',
  'gpt-6.2-sol-1m',
  'gpt-6.3-astra-1m',
])

/**
 * Returns `true` when dispatching a local Codex model requires a container runtime
 * advertising `CODEX_CONTEXT_TIER_CAPABILITY` (so `codexTransportModelId` maps the
 * tier alias to its upstream base model instead of forwarding the literal alias).
 */
export function codexModelRequiresRuntimeContextTierCapability(
  modelId: string | null | undefined,
  upstreamModelId?: string | null,
): boolean {
  if (typeof modelId !== 'string') return false
  const normalizedModelId = modelId.trim()
  if (!normalizedModelId) return false
  if (normalizedModelId === CODEX_ASTRA_400K_ID) return true
  if (LEGACY_CODEX_LONG_CONTEXT_MODEL_IDS.has(normalizedModelId)) return false
  const normalizedUpstream = typeof upstreamModelId === 'string' ? upstreamModelId.trim() : ''
  if (normalizedUpstream && normalizedUpstream !== normalizedModelId) return true
  const transport = codexTransportModelId(normalizedModelId)
  return typeof transport === 'string' && transport !== '' && transport !== normalizedModelId
}

/** xAI 官方 Grok CLI 的编码产品型号。 */
export const GROK_ENGINE_MODELS = [
  { id: 'grok-build', displayName: 'Grok 4.7', upstreamModel: 'grok-4.7' },
  { id: 'grok-build-fast', displayName: 'Grok 4.7 Fast', upstreamModel: 'grok-4.7-build-fast' },
] as const

export const GROK_ENGINE_MODEL_IDS = GROK_ENGINE_MODELS.map((m) => m.id)
export type GrokEngineModelId = (typeof GROK_ENGINE_MODELS)[number]['id']
export const DEFAULT_GROK_ENGINE_MODEL: GrokEngineModelId = GROK_ENGINE_MODELS[0].id

export function isGrokEngineModel(modelId: string | null | undefined): boolean {
  return (
    typeof modelId === 'string' &&
    (GROK_ENGINE_MODEL_IDS as readonly string[]).includes(modelId)
  )
}

/**
 * Experimental community ZCode CLI engine (bundled `zcode.cjs` 0.16.3 from
 * official desktop AppImage 3.8.1). Not an official standalone CLI product.
 * `id` is the hidden canary. Public `glm-5.3-zai` stays a catalog row and is
 * only mapped here for CLI transport after an audited engine switch.
 * `upstreamModel` is the provider/model string 0.16.3 accepts via config
 * `model.main` (no `--model` flag). User-supplied upstream ids are rejected.
 */
export const ZCODE_CLI_UPSTREAM_MODEL = 'zai-coding-plan/glm-5.3'
export const ZCODE_ENGINE_MODELS = [
  {
    id: 'zcode-experimental',
    displayName: 'ZCode Experimental',
    upstreamModel: ZCODE_CLI_UPSTREAM_MODEL,
    experimental: true,
    communityCliVersion: '0.18.4',
  },
] as const

export const ZCODE_ENGINE_MODEL_IDS = ZCODE_ENGINE_MODELS.map((m) => m.id)
export type ZcodeEngineModelId = (typeof ZCODE_ENGINE_MODELS)[number]['id']
export const DEFAULT_ZCODE_ENGINE_MODEL: ZcodeEngineModelId = ZCODE_ENGINE_MODELS[0].id
/** Canonical ids that may be mapped to the pinned CLI upstream. Public
 * `glm-5.3-zai` is intentionally absent from ZCODE_ENGINE_MODEL_IDS so the
 * pre-cutover catalog engine (ccb) still wins. */
export const ZCODE_TRANSPORT_CANONICAL_IDS = [
  'zcode-experimental',
  'glm-5.3-zai',
] as const
/** Headless permission mode locked from live 0.16.3 help: build/plan ask; edit
 * has no command execution; yolo is the only unattended all-tools mode. */
export const ZCODE_HOSTED_PERMISSION_MODE = 'yolo' as const

export function isZcodeEngineModel(modelId: string | null | undefined): boolean {
  return (
    typeof modelId === 'string' &&
    (ZCODE_ENGINE_MODEL_IDS as readonly string[]).includes(modelId)
  )
}

export function zcodeTransportModelId(modelId: string | undefined): string | undefined {
  if (!modelId) return undefined
  if ((ZCODE_TRANSPORT_CANONICAL_IDS as readonly string[]).includes(modelId)) {
    return ZCODE_CLI_UPSTREAM_MODEL
  }
  return undefined
}

/**
 * Official Google Antigravity CLI (`agy`/`antigravity`) engine (OCV5-415).
 *
 * The CLI runs signed in with a Google AI subscription account (consumer
 * OAuth). Every `/v1internal:*` call goes through the master relay via
 * `CLOUD_CODE_URL`; the relay injects the account's full-scope token. The
 * values below were read from the pinned 1.3.4 binary through that relay
 * (every id is still present in the 1.4.0 binary, OCV5-470 strings probe)
 * (docs/ocv5-415-antigravity-cli.md), not from secondary docs.
 *
 * - `cliModels` maps an effort (or `default` for single-level models) to the
 *   exact `agy models` id passed to `--model`. The CLI's own `--effort` flag
 *   is not used: with a family id it silently picks the maximum budget.
 * - The upstream request's `model` field equals that CLI id. A relay accepts
 *   only the route model's CLI ids plus ANTIGRAVITY_AUX_UPSTREAM_MODELS and
 *   meters every call it forwards.
 */
export const ANTIGRAVITY_CLI_VERSION = '1.6.4'
/** Title generation (`requestType: checkpoint`) the CLI makes on every new
 * conversation. It is NOT included in the CLI's own `result.usage`, so CLI
 * usage alone under-bills. */
export const ANTIGRAVITY_AUX_UPSTREAM_MODELS = ['gemini-3.5-flash-lite'] as const
/** Internal Hydrogen execution worker (`MODEL_PLACEHOLDER_M669`) dispatched by
 * `--model gemini-pro-orchestrator` when offloading routine steps (OCV5-783 live probe).
 * Allowed on the Orchestrator relay route, but not a standalone `fetchAvailableModels` entry. */
export const ANTIGRAVITY_ORCHESTRATOR_WORKER_UPSTREAM_MODELS = ['gemini-flash-worker-agy'] as const
export const ANTIGRAVITY_ENGINE_MODELS = [
  {
    id: 'antigravity-gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash (Antigravity)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    cliModels: {
      low: 'gemini-3.8-flash-low',
      medium: 'gemini-3.8-flash-medium',
      high: 'gemini-3.8-flash-high',
    },
    experimental: true,
  },
  {
    id: 'antigravity-gemini-4-argon',
    displayName: 'Gemini 4 Argon (Antigravity)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    cliModels: {
      low: 'gemini-4-argon-low',
      medium: 'gemini-4-argon-medium',
      high: 'gemini-4-argon-high',
    },
    experimental: true,
  },
  {
    id: 'antigravity-gemini-4-carbon',
    displayName: 'Gemini 4 Carbon (Antigravity)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    cliModels: {
      low: 'gemini-4-carbon-low',
      medium: 'gemini-4-carbon-medium',
      high: 'gemini-4-carbon-high',
    },
    experimental: true,
  },
  {
    id: 'antigravity-gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen (Antigravity)',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    cliModels: {
      low: 'gemini-4-hydrogen-low',
      medium: 'gemini-4-hydrogen-medium',
      high: 'gemini-4-hydrogen-high',
      xhigh: 'gemini-4-hydrogen-xhigh',
    },
    experimental: true,
  },
  {
    id: 'antigravity-gemini-4-neon',
    displayName: 'Gemini 4 Neon (Antigravity)',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    cliModels: {
      low: 'gemini-4-neon-low',
      medium: 'gemini-4-neon-medium',
      high: 'gemini-4-neon-high',
      xhigh: 'gemini-4-neon-xhigh',
    },
    experimental: true,
  },
  {
    id: 'antigravity-gemini-helium',
    displayName: 'Gemini Helium (Antigravity)',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    cliModels: {
      low: 'gemini-helium-low',
      medium: 'gemini-helium-medium',
      high: 'gemini-helium-high',
      xhigh: 'gemini-helium-xhigh',
    },
    experimental: true,
  },
  {
    id: 'antigravity-orchestrator-carbon',
    displayName: 'Orchestrator Carbon (Antigravity)',
    efforts: [],
    defaultEffort: 'default',
    cliModels: { default: 'gemini-pro-orchestrator' },
    workerModels: ANTIGRAVITY_ORCHESTRATOR_WORKER_UPSTREAM_MODELS,
    experimental: true,
  },
  {
    id: 'antigravity-orchestrator-neon',
    displayName: 'Orchestrator Neon (Antigravity)',
    efforts: [],
    defaultEffort: 'default',
    cliModels: { default: 'gemini-pro-orchestrator-neon' },
    workerModels: ANTIGRAVITY_ORCHESTRATOR_WORKER_UPSTREAM_MODELS,
    experimental: true,
  },
  {
    id: 'antigravity-claude-sonnet-5.5',
    displayName: 'Claude Sonnet 5.5 (Antigravity)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    cliModels: { low: 'claude-sonnet-5-5-low', medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' },
    experimental: true,
  },
  {
    id: 'antigravity-claude-opus-5.5',
    displayName: 'Claude Opus 5.5 (Antigravity)',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    cliModels: { low: 'claude-opus-5-5-low', medium: 'claude-opus-5-5-medium', high: 'claude-opus-5-5-high' },
    experimental: true,
  },
  {
    id: 'antigravity-gpt-oss-120b',
    displayName: 'GPT-OSS 120B (Antigravity)',
    efforts: [],
    defaultEffort: 'default',
    cliModels: { default: 'gpt-oss-120b-medium' },
    experimental: true,
  },
] as const

export const ANTIGRAVITY_ENGINE_MODEL_IDS = ANTIGRAVITY_ENGINE_MODELS.map((m) => m.id)
export type AntigravityEngineModelId = (typeof ANTIGRAVITY_ENGINE_MODELS)[number]['id']
export const DEFAULT_ANTIGRAVITY_ENGINE_MODEL: AntigravityEngineModelId = ANTIGRAVITY_ENGINE_MODELS[0].id

export function isAntigravityEngineModel(modelId: string | null | undefined): boolean {
  return (
    typeof modelId === 'string' &&
    (ANTIGRAVITY_ENGINE_MODEL_IDS as readonly string[]).includes(modelId)
  )
}

/** Exact `--model` value for a canonical id. Unknown efforts fall back to the
 * model default; unknown models return undefined (callers fail closed). */
export function antigravityCliModelId(
  modelId: string | undefined,
  effort: string | undefined,
): string | undefined {
  const entry = ANTIGRAVITY_ENGINE_MODELS.find((m) => m.id === modelId)
  if (!entry) return undefined
  const cliModels = entry.cliModels as Readonly<Record<string, string>>
  const efforts = entry.efforts as readonly string[]
  const level = effort && efforts.includes(effort) ? effort : entry.defaultEffort
  return cliModels[level]
}

/** Directory-listed upstream model ids in `fetchAvailableModels` required for pool eligibility. */
export function antigravityDirectoryUpstreamModels(modelId: string | undefined): readonly string[] {
  const entry = ANTIGRAVITY_ENGINE_MODELS.find((m) => m.id === modelId)
  if (!entry) return []
  return Object.values(entry.cliModels as Readonly<Record<string, string>>)
}

/** Upstream model names a relay may forward for this canonical id. */
export function antigravityAllowedUpstreamModels(modelId: string | undefined): readonly string[] {
  const entry = ANTIGRAVITY_ENGINE_MODELS.find((m) => m.id === modelId)
  if (!entry) return []
  const workerModels =
    'workerModels' in entry ? (entry.workerModels as readonly string[]) : []
  return [
    ...Object.values(entry.cliModels as Readonly<Record<string, string>>),
    ...workerModels,
    ...ANTIGRAVITY_AUX_UPSTREAM_MODELS,
  ]
}

const ANTIGRAVITY_UPSTREAM_TO_CANONICAL: ReadonlyMap<string, AntigravityEngineModelId> = (() => {
  const map = new Map<string, AntigravityEngineModelId>()
  for (const entry of ANTIGRAVITY_ENGINE_MODELS) {
    for (const cliId of Object.values(entry.cliModels as Readonly<Record<string, string>>)) {
      map.set(cliId, entry.id)
    }
  }
  return map
})()

/**
 * Map a concrete Antigravity CLI upstream model id (e.g. `gemini-4-carbon-high`,
 * `claude-opus-5-5-medium`, `gemini-pro-orchestrator`) back to its unique canonical
 * catalog id. Returns null for aux models (`gemini-3.5-flash-lite`), shared internal
 * orchestrator workers (`gemini-flash-worker-agy`), or unknown ids.
 */
export function antigravityCanonicalModelForUpstream(
  upstreamModel: string | null | undefined,
): AntigravityEngineModelId | null {
  if (typeof upstreamModel !== 'string' || !upstreamModel) return null
  return ANTIGRAVITY_UPSTREAM_TO_CANONICAL.get(upstreamModel) ?? null
}

/**
 * True when `modelId` is a built-in Antigravity model that can be safely assigned
 * to an additional local native swarm member without shared-worker attribution
 * ambiguity (excludes composite orchestrators that share `gemini-flash-worker-agy`).
 */
export function isAntigravitySwarmMemberModel(modelId: string | null | undefined): boolean {
  if (typeof modelId !== 'string' || !modelId) return false
  const entry = ANTIGRAVITY_ENGINE_MODELS.find((m) => m.id === modelId)
  if (!entry) return false
  return !('workerModels' in entry)
}

/**
 * Union of upstream model ids a relay route may forward when a local native
 * Antigravity swarm turn allows per-member built-in Antigravity models.
 * When `extraModelIds` is empty/undefined, returns the exact single-model allowlist.
 * Extra models must pass `isAntigravitySwarmMemberModel` so shared orchestrator
 * worker upstreams (`gemini-flash-worker-agy`) never lose unambiguous attribution.
 */
export function antigravitySwarmAllowedUpstreamModels(
  primaryModelId: string | undefined,
  extraModelIds?: readonly string[] | null,
): readonly string[] {
  const primary = antigravityAllowedUpstreamModels(primaryModelId)
  if (!extraModelIds || extraModelIds.length === 0) return primary
  const seen = new Set<string>(primary)
  for (const candidate of extraModelIds) {
    if (candidate === primaryModelId || !isAntigravitySwarmMemberModel(candidate)) continue
    for (const upstream of antigravityAllowedUpstreamModels(candidate)) {
      seen.add(upstream)
    }
  }
  return [...seen]
}

/**
 * Pi Coding Agent CLI (`@earendil-works/pi-coding-agent`) engine backed by
 * local DPoP OAuth (`google-ai-ultra` provider / Google Interactions API).
 */
export const PI_ENGINE_MODEL_IDS = [
  'pi-gemini-4-neon',
  'pi-gemini-4-carbon',
  'pi-gemini-4-hydrogen',
  'pi-gemini-3.5-flash-lite',
] as const

export type PiEngineModelId = (typeof PI_ENGINE_MODEL_IDS)[number]

export interface PiEngineModelSpec {
  readonly id: PiEngineModelId
  readonly displayName: string
  readonly upstreamModelId: string
  readonly providerId: 'google-ai-ultra'
  readonly contextWindow: 500_000
  readonly supportsVision: true
  readonly reasoningSupported: readonly PlatformReasoningEffort[]
  readonly defaultEffort: PlatformReasoningEffort
}

export const PI_ENGINE_MODELS = [
  {
    id: 'pi-gemini-4-neon',
    displayName: 'Gemini 4 Neon (Pi)',
    upstreamModelId: 'gemini-4-neon',
    providerId: 'google-ai-ultra',
    contextWindow: 500_000,
    supportsVision: true,
    reasoningSupported: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
  },
  {
    id: 'pi-gemini-4-carbon',
    displayName: 'Gemini 4 Carbon (Pi)',
    upstreamModelId: 'gemini-4-carbon',
    providerId: 'google-ai-ultra',
    contextWindow: 500_000,
    supportsVision: true,
    reasoningSupported: ['low', 'medium', 'high'],
    defaultEffort: 'high',
  },
  {
    id: 'pi-gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen (Pi)',
    upstreamModelId: 'gemini-4-hydrogen',
    providerId: 'google-ai-ultra',
    contextWindow: 500_000,
    supportsVision: true,
    reasoningSupported: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'medium',
  },
  {
    id: 'pi-gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash Lite (Pi)',
    upstreamModelId: 'gemini-3.5-flash-lite',
    providerId: 'google-ai-ultra',
    contextWindow: 500_000,
    supportsVision: true,
    reasoningSupported: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
] as const satisfies readonly PiEngineModelSpec[]

export const DEFAULT_PI_ENGINE_MODEL: PiEngineModelId = 'pi-gemini-4-neon'

export function isPiEngineModel(model: string | null | undefined): model is PiEngineModelId {
  return (
    typeof model === 'string' &&
    (PI_ENGINE_MODEL_IDS as readonly string[]).includes(model)
  )
}

export function piTransportModelId(model: string): string {
  const entry = PI_ENGINE_MODELS.find((m) => m.id === model)
  if (entry) return entry.upstreamModelId
  return model.startsWith('pi-') ? model.slice(3) : model
}

export function piTransportProviderId(_model?: string): string {
  return 'google-ai-ultra'
}

/**
 * Pinned official Cursor Agent CLI model allowlist.
 *
 * `id` is the OpenClaude-facing canonical model. `upstreamModel` is either the
 * exact value reported by the pinned CLI's `--list-models`, or null for Auto
 * (where the adapter deliberately omits `--model`). User input is never used
 * as a CLI argument.
 *
 * Effort and Fast are encoded in the canonical id (Cursor CLI has no separate
 * `--effort` flag we control). The picker groups by `family` and remaps to a
 * catalog row; `modelReasoningPolicy` stays empty so inbound.message.effort
 * is not sent for Cursor turns.
 */
export type CursorEngineFamilyId =
  | 'auto'
  | 'grok-4.7'
  | 'grok-4.6'
  | 'composer-2.5'
  | 'opus-5'
  | 'opus-4.8'
  | 'fable-5'
  | 'fable-5.1'
  | 'sonnet-5'
  | 'gemini-3.8-flash'
  | 'gemini-3.1-pro'
  | 'gpt-5.6-luna-sand'
  | 'grok-4.5'
  | 'haiku-4.5'
  | 'box-claude-opus'
  | 'box-claude-sonnet'
  | 'box-claude-haiku'
  | 'box-claude-haiku-5-5'
  | 'box-gpt-6-astra-pro'

export const CURSOR_ENGINE_MODELS = [
  {
    id: 'cursor-auto',
    displayName: 'Cursor Auto',
    upstreamModel: null,
    family: 'auto',
    familyLabel: 'Cursor Auto',
    effort: null,
    fast: false,
  },
  {
    id: 'cursor-grok-4.7-low',
    displayName: 'Grok 4.7 Low',
    upstreamModel: 'grok-4.7-low',
    family: 'grok-4.7',
    familyLabel: 'Grok 4.7',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-grok-4.7-low-fast',
    displayName: 'Grok 4.7 Low Fast',
    upstreamModel: 'grok-4.7-low-fast',
    family: 'grok-4.7',
    familyLabel: 'Grok 4.7',
    effort: 'low',
    fast: true,
  },
  {
    id: 'cursor-grok-4.7-medium',
    displayName: 'Grok 4.7 Medium',
    upstreamModel: 'grok-4.7-medium',
    family: 'grok-4.7',
    familyLabel: 'Grok 4.7',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-grok-4.7-medium-fast',
    displayName: 'Grok 4.7 Medium Fast',
    upstreamModel: 'grok-4.7-medium-fast',
    family: 'grok-4.7',
    familyLabel: 'Grok 4.7',
    effort: 'medium',
    fast: true,
  },
  {
    id: 'cursor-grok-4.7-high',
    displayName: 'Grok 4.7 High',
    upstreamModel: 'grok-4.7-high',
    family: 'grok-4.7',
    familyLabel: 'Grok 4.7',
    effort: 'high',
    fast: false,
  },
  {
    id: 'cursor-grok-4.7-high-fast',
    displayName: 'Grok 4.7 High Fast',
    upstreamModel: 'grok-4.7-high-fast',
    family: 'grok-4.7',
    familyLabel: 'Grok 4.7',
    effort: 'high',
    fast: true,
  },
  {
    id: 'cursor-grok-4.7-xhigh',
    displayName: 'Grok 4.7 Extra High',
    upstreamModel: 'grok-4.7-xhigh',
    family: 'grok-4.7',
    familyLabel: 'Grok 4.7',
    effort: 'xhigh',
    fast: false,
  },
  {
    id: 'cursor-grok-4.7-xhigh-fast',
    displayName: 'Grok 4.7 Extra High Fast',
    upstreamModel: 'grok-4.7-xhigh-fast',
    family: 'grok-4.7',
    familyLabel: 'Grok 4.7',
    effort: 'xhigh',
    fast: true,
  },
  {
    id: 'cursor-grok-4.6-low',
    displayName: 'Grok 4.6 Low',
    upstreamModel: 'cursor-grok-4.6-low',
    family: 'grok-4.6',
    familyLabel: 'Grok 4.6',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-grok-4.6-low-fast',
    displayName: 'Grok 4.6 Low Fast',
    upstreamModel: 'cursor-grok-4.6-low-fast',
    family: 'grok-4.6',
    familyLabel: 'Grok 4.6',
    effort: 'low',
    fast: true,
  },
  {
    id: 'cursor-grok-4.6-medium',
    displayName: 'Grok 4.6 Medium',
    upstreamModel: 'cursor-grok-4.6-medium',
    family: 'grok-4.6',
    familyLabel: 'Grok 4.6',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-grok-4.6-medium-fast',
    displayName: 'Grok 4.6 Medium Fast',
    upstreamModel: 'cursor-grok-4.6-medium-fast',
    family: 'grok-4.6',
    familyLabel: 'Grok 4.6',
    effort: 'medium',
    fast: true,
  },
  {
    id: 'cursor-grok-4.6-high',
    displayName: 'Grok 4.6 High',
    upstreamModel: 'cursor-grok-4.6-high',
    family: 'grok-4.6',
    familyLabel: 'Grok 4.6',
    effort: 'high',
    fast: false,
  },
  {
    id: 'cursor-grok-4.6-high-fast',
    displayName: 'Grok 4.6 High Fast',
    upstreamModel: 'cursor-grok-4.6-high-fast',
    family: 'grok-4.6',
    familyLabel: 'Grok 4.6',
    effort: 'high',
    fast: true,
  },
  {
    id: 'cursor-grok-4.6-xhigh',
    displayName: 'Grok 4.6 Extra High',
    upstreamModel: 'cursor-grok-4.6-xhigh',
    family: 'grok-4.6',
    familyLabel: 'Grok 4.6',
    effort: 'xhigh',
    fast: false,
  },
  {
    id: 'cursor-grok-4.6-xhigh-fast',
    displayName: 'Grok 4.6 Extra High Fast',
    upstreamModel: 'cursor-grok-4.6-xhigh-fast',
    family: 'grok-4.6',
    familyLabel: 'Grok 4.6',
    effort: 'xhigh',
    fast: true,
  },
  {
    id: 'cursor-composer-2.5',
    displayName: 'Composer 2.5',
    upstreamModel: 'composer-2.5',
    family: 'composer-2.5',
    familyLabel: 'Composer 2.5',
    effort: null,
    fast: false,
  },
  {
    id: 'cursor-composer-2.5-fast',
    displayName: 'Composer 2.5 Fast',
    upstreamModel: 'composer-2.5-fast',
    family: 'composer-2.5',
    familyLabel: 'Composer 2.5',
    effort: null,
    fast: true,
  },

  {
    id: 'cursor-opus-4.8-low',
    displayName: 'Opus 4.8 Low',
    upstreamModel: 'claude-opus-4-8-thinking-low',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-opus-4.8-low-fast',
    displayName: 'Opus 4.8 Low Fast',
    upstreamModel: 'claude-opus-4-8-thinking-low-fast',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'low',
    fast: true,
  },
  {
    id: 'cursor-opus-4.8-medium',
    displayName: 'Opus 4.8 Medium',
    upstreamModel: 'claude-opus-4-8-thinking-medium',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-opus-4.8-medium-fast',
    displayName: 'Opus 4.8 Medium Fast',
    upstreamModel: 'claude-opus-4-8-thinking-medium-fast',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'medium',
    fast: true,
  },
  {
    id: 'cursor-opus-4.8-high',
    displayName: 'Opus 4.8 High',
    upstreamModel: 'claude-opus-4-8-thinking-high',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'high',
    fast: false,
  },
  {
    id: 'cursor-opus-4.8-high-fast',
    displayName: 'Opus 4.8 High Fast',
    upstreamModel: 'claude-opus-4-8-thinking-high-fast',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'high',
    fast: true,
  },
  {
    id: 'cursor-opus-4.8-xhigh',
    displayName: 'Opus 4.8 Extra High',
    upstreamModel: 'claude-opus-4-8-thinking-xhigh',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'xhigh',
    fast: false,
  },
  {
    id: 'cursor-opus-4.8-xhigh-fast',
    displayName: 'Opus 4.8 Extra High Fast',
    upstreamModel: 'claude-opus-4-8-thinking-xhigh-fast',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'xhigh',
    fast: true,
  },
  {
    id: 'cursor-opus-4.8-max',
    displayName: 'Opus 4.8 Max',
    upstreamModel: 'claude-opus-4-8-thinking-max',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'max',
    fast: false,
  },
  {
    id: 'cursor-opus-4.8-max-fast',
    displayName: 'Opus 4.8 Max Fast',
    upstreamModel: 'claude-opus-4-8-thinking-max-fast',
    family: 'opus-4.8',
    familyLabel: 'Opus 4.8',
    effort: 'max',
    fast: true,
  },
  {
    id: 'cursor-opus-5-low',
    displayName: 'Opus 5 Low',
    upstreamModel: 'claude-opus-5-thinking-low',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-opus-5-low-fast',
    displayName: 'Opus 5 Low Fast',
    upstreamModel: 'claude-opus-5-thinking-low-fast',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'low',
    fast: true,
  },
  {
    id: 'cursor-opus-5-medium',
    displayName: 'Opus 5 Medium',
    upstreamModel: 'claude-opus-5-thinking-medium',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-opus-5-medium-fast',
    displayName: 'Opus 5 Medium Fast',
    upstreamModel: 'claude-opus-5-thinking-medium-fast',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'medium',
    fast: true,
  },
  {
    id: 'cursor-opus-5-high',
    displayName: 'Opus 5 High',
    upstreamModel: 'claude-opus-5-thinking-high',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'high',
    fast: false,
  },
  {
    id: 'cursor-opus-5-high-fast',
    displayName: 'Opus 5 High Fast',
    upstreamModel: 'claude-opus-5-thinking-high-fast',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'high',
    fast: true,
  },
  {
    id: 'cursor-opus-5-xhigh',
    displayName: 'Opus 5 Extra High',
    upstreamModel: 'claude-opus-5-thinking-xhigh',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'xhigh',
    fast: false,
  },
  {
    id: 'cursor-opus-5-xhigh-fast',
    displayName: 'Opus 5 Extra High Fast',
    upstreamModel: 'claude-opus-5-thinking-xhigh-fast',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'xhigh',
    fast: true,
  },
  {
    id: 'cursor-opus-5-max',
    displayName: 'Opus 5 Max',
    upstreamModel: 'claude-opus-5-thinking-max',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'max',
    fast: false,
  },
  {
    id: 'cursor-opus-5-max-fast',
    displayName: 'Opus 5 Max Fast',
    upstreamModel: 'claude-opus-5-thinking-max-fast',
    family: 'opus-5',
    familyLabel: 'Opus 5',
    effort: 'max',
    fast: true,
  },
  {
    id: 'cursor-fable-5-low',
    displayName: 'Fable 5 Low (Non-ZDR)',
    upstreamModel: 'claude-fable-5-thinking-low',
    family: 'fable-5',
    familyLabel: 'Fable 5',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-fable-5-medium',
    displayName: 'Fable 5 Medium (Non-ZDR)',
    upstreamModel: 'claude-fable-5-thinking-medium',
    family: 'fable-5',
    familyLabel: 'Fable 5',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-fable-5-high',
    displayName: 'Fable 5 High (Non-ZDR)',
    upstreamModel: 'claude-fable-5-thinking-high',
    family: 'fable-5',
    familyLabel: 'Fable 5',
    effort: 'high',
    fast: false,
  },
  {
    id: 'cursor-fable-5-xhigh',
    displayName: 'Fable 5 Extra High (Non-ZDR)',
    upstreamModel: 'claude-fable-5-thinking-xhigh',
    family: 'fable-5',
    familyLabel: 'Fable 5',
    effort: 'xhigh',
    fast: false,
  },
  {
    id: 'cursor-fable-5-max',
    displayName: 'Fable 5 Max (Non-ZDR)',
    upstreamModel: 'claude-fable-5-thinking-max',
    family: 'fable-5',
    familyLabel: 'Fable 5',
    effort: 'max',
    fast: false,
  },
  {
    id: 'cursor-fable-5.1-low',
    displayName: 'Fable 5.1 Low (Non-ZDR)',
    upstreamModel: 'claude-fable-5-1-thinking-low',
    family: 'fable-5.1',
    familyLabel: 'Fable 5.1',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-fable-5.1-medium',
    displayName: 'Fable 5.1 Medium (Non-ZDR)',
    upstreamModel: 'claude-fable-5-1-thinking-medium',
    family: 'fable-5.1',
    familyLabel: 'Fable 5.1',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-fable-5.1-high',
    displayName: 'Fable 5.1 High (Non-ZDR)',
    upstreamModel: 'claude-fable-5-1-thinking-high',
    family: 'fable-5.1',
    familyLabel: 'Fable 5.1',
    effort: 'high',
    fast: false,
  },
  {
    id: 'cursor-fable-5.1-xhigh',
    displayName: 'Fable 5.1 Extra High (Non-ZDR)',
    upstreamModel: 'claude-fable-5-1-thinking-xhigh',
    family: 'fable-5.1',
    familyLabel: 'Fable 5.1',
    effort: 'xhigh',
    fast: false,
  },
  {
    id: 'cursor-fable-5.1-max',
    displayName: 'Fable 5.1 Max (Non-ZDR)',
    upstreamModel: 'claude-fable-5-1-thinking-max',
    family: 'fable-5.1',
    familyLabel: 'Fable 5.1',
    effort: 'max',
    fast: false,
  },
  // Sonnet 5: pinned CLI `--list-models` (2026-09-05) thinking variants
  // claude-sonnet-5-thinking-{low,medium,high,xhigh,max}; no Fast variant, so
  // none are catalogued (Claude-family policy: thinking upstreams only).
  {
    id: 'cursor-sonnet-5-low',
    displayName: 'Sonnet 5 Low',
    upstreamModel: 'claude-sonnet-5-thinking-low',
    family: 'sonnet-5',
    familyLabel: 'Sonnet 5',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-sonnet-5-medium',
    displayName: 'Sonnet 5 Medium',
    upstreamModel: 'claude-sonnet-5-thinking-medium',
    family: 'sonnet-5',
    familyLabel: 'Sonnet 5',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-sonnet-5-high',
    displayName: 'Sonnet 5 High',
    upstreamModel: 'claude-sonnet-5-thinking-high',
    family: 'sonnet-5',
    familyLabel: 'Sonnet 5',
    effort: 'high',
    fast: false,
  },
  {
    id: 'cursor-sonnet-5-xhigh',
    displayName: 'Sonnet 5 Extra High',
    upstreamModel: 'claude-sonnet-5-thinking-xhigh',
    family: 'sonnet-5',
    familyLabel: 'Sonnet 5',
    effort: 'xhigh',
    fast: false,
  },
  {
    id: 'cursor-sonnet-5-max',
    displayName: 'Sonnet 5 Max',
    upstreamModel: 'claude-sonnet-5-thinking-max',
    family: 'sonnet-5',
    familyLabel: 'Sonnet 5',
    effort: 'max',
    fast: false,
  },
  // Gemini 3.8 Flash: pinned CLI `--list-models` (2026-09-04) exposes exactly
  // gemini-3.8-flash-{low,medium,high}; no Fast, xhigh or max variants exist,
  // so none are catalogued.
  {
    id: 'cursor-gemini-3.8-flash-low',
    displayName: 'Gemini 3.8 Flash Low',
    upstreamModel: 'gemini-3.8-flash-low',
    family: 'gemini-3.8-flash',
    familyLabel: 'Gemini 3.8 Flash',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-gemini-3.8-flash-medium',
    displayName: 'Gemini 3.8 Flash Medium',
    upstreamModel: 'gemini-3.8-flash-medium',
    family: 'gemini-3.8-flash',
    familyLabel: 'Gemini 3.8 Flash',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-gemini-3.8-flash-high',
    displayName: 'Gemini 3.8 Flash High',
    upstreamModel: 'gemini-3.8-flash-high',
    family: 'gemini-3.8-flash',
    familyLabel: 'Gemini 3.8 Flash',
    effort: 'high',
    fast: false,
  },
  // Claude Haiku 4.5 via Cursor Sand (probed live 2026-09-08 against
  // InferenceService: `claude-haiku-4-5` streams; the `-thinking-*` spellings
  // return ERROR_BAD_MODEL_NAME). Single tier, no thinking axis — same shape
  // as composer-2.5, so its public id is just `haiku-4.5`. Fills Claude Code's
  // ANTHROPIC_DEFAULT_HAIKU_MODEL slot (title generation, background
  // classifiers) on deployments that have no Anthropic-direct account.
  {
    id: 'cursor-haiku-4.5',
    displayName: 'Haiku 4.5',
    upstreamModel: 'claude-haiku-4-5',
    family: 'haiku-4.5',
    familyLabel: 'Haiku 4.5',
    effort: null,
    fast: false,
  },
  // GPT-5.6 Luna via Cursor Sand (probed 2026-09-17: family PASS). Official
  // AvailableModels exposes none/low/medium/high/xhigh/max × fast at 272k.
  // Skip `none` (not in PLATFORM_REASONING_EFFORTS). Family id is
  // `gpt-5.6-luna-sand` so family-level public ids cannot collide with Codex
  // `gpt-5.6-luna`.
  {
    id: 'cursor-gpt-5.6-luna-low',
    displayName: 'GPT-5.6 Luna Low',
    upstreamModel: 'gpt-5.6-luna-low',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'low',
    fast: false,
  },
  {
    id: 'cursor-gpt-5.6-luna-low-fast',
    displayName: 'GPT-5.6 Luna Low Fast',
    upstreamModel: 'gpt-5.6-luna-low-fast',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'low',
    fast: true,
  },
  {
    id: 'cursor-gpt-5.6-luna-medium',
    displayName: 'GPT-5.6 Luna Medium',
    upstreamModel: 'gpt-5.6-luna-medium',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'medium',
    fast: false,
  },
  {
    id: 'cursor-gpt-5.6-luna-medium-fast',
    displayName: 'GPT-5.6 Luna Medium Fast',
    upstreamModel: 'gpt-5.6-luna-medium-fast',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'medium',
    fast: true,
  },
  {
    id: 'cursor-gpt-5.6-luna-high',
    displayName: 'GPT-5.6 Luna High',
    upstreamModel: 'gpt-5.6-luna-high',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'high',
    fast: false,
  },
  {
    id: 'cursor-gpt-5.6-luna-high-fast',
    displayName: 'GPT-5.6 Luna High Fast',
    upstreamModel: 'gpt-5.6-luna-high-fast',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'high',
    fast: true,
  },
  {
    id: 'cursor-gpt-5.6-luna-xhigh',
    displayName: 'GPT-5.6 Luna Extra High',
    upstreamModel: 'gpt-5.6-luna-xhigh',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'xhigh',
    fast: false,
  },
  {
    id: 'cursor-gpt-5.6-luna-xhigh-fast',
    displayName: 'GPT-5.6 Luna Extra High Fast',
    upstreamModel: 'gpt-5.6-luna-xhigh-fast',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'xhigh',
    fast: true,
  },
  {
    id: 'cursor-gpt-5.6-luna-max',
    displayName: 'GPT-5.6 Luna Max',
    upstreamModel: 'gpt-5.6-luna-max',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'max',
    fast: false,
  },
  {
    id: 'cursor-gpt-5.6-luna-max-fast',
    displayName: 'GPT-5.6 Luna Max Fast',
    upstreamModel: 'gpt-5.6-luna-max-fast',
    family: 'gpt-5.6-luna-sand',
    familyLabel: 'GPT-5.6 Luna Sand',
    effort: 'max',
    fast: true,
  },
  // Gemini 3.1 Pro via Cursor Sand (probed 2026-09-17: family PASS). Official
  // directory has a single slug `gemini-3.1-pro` (no effort/Fast axis).
  {
    id: 'cursor-gemini-3.1-pro',
    displayName: 'Gemini 3.1 Pro',
    upstreamModel: 'gemini-3.1-pro',
    family: 'gemini-3.1-pro',
    familyLabel: 'Gemini 3.1 Pro',
    effort: null,
    fast: false,
  },
  // Official Claude Code inside the account Grok Bot box. These ids are not
  // Cursor Sand slugs; upstreamModel is the id the box CLI accepts.
  // runner: the interactive terminal + oc-bridge mod. Box logins never serve
  // these rows through `claude -p` (operator rule 2026-10-11, OCV5-378).
  // One family each: the picker collapses a family to a single effort row,
  // and these names are different models, not effort levels.
  {
    id: 'box-claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    upstreamModel: 'claude-opus-5-5',
    family: 'box-claude-opus',
    familyLabel: 'Claude Opus 5.5',
    effort: null,
    fast: false,
    runner: 'interactive',
  },
  {
    id: 'box-claude-sonnet-5',
    displayName: 'Claude Sonnet 5',
    upstreamModel: 'claude-sonnet-5',
    family: 'box-claude-sonnet',
    familyLabel: 'Claude Sonnet 5',
    effort: null,
    fast: false,
    runner: 'interactive',
  },
  {
    id: 'box-claude-haiku-4-5',
    displayName: 'Claude Haiku 4.5',
    upstreamModel: 'claude-haiku-4-5',
    family: 'box-claude-haiku',
    familyLabel: 'Claude Haiku 4.5',
    effort: null,
    fast: false,
    runner: 'interactive',
  },
  {
    id: 'box-claude-haiku-5-5',
    displayName: 'Claude Haiku 5.5',
    upstreamModel: 'claude-haiku-5-5',
    family: 'box-claude-haiku-5-5',
    familyLabel: 'Claude Haiku 5.5',
    effort: null,
    fast: false,
    runner: 'interactive',
  },
  {
    id: 'box-gpt-6-astra-pro',
    displayName: 'GPT-6 Astra Pro (Box Web)',
    upstreamModel: 'gpt-6-astra-pro',
    family: 'box-gpt-6-astra-pro',
    familyLabel: 'GPT-6 Astra Pro (Box Web)',
    effort: null,
    fast: false,
    runner: 'interactive',
  },
] as const

export const ACTIVE_CURSOR_ENGINE_MODEL_IDS = CURSOR_ENGINE_MODELS.map((m) => m.id)
export const RETIRED_CURSOR_ENGINE_MODEL_IDS = RETIRED_CURSOR_COMPAT_MODELS.map((m) => m.id)
export const CURSOR_ENGINE_MODEL_IDS = [...ACTIVE_CURSOR_ENGINE_MODEL_IDS, ...RETIRED_CURSOR_ENGINE_MODEL_IDS] as const
export type CursorEngineModelId = (typeof CURSOR_ENGINE_MODEL_IDS)[number]
export type CursorEngineModel = (typeof CURSOR_ENGINE_MODELS)[number] | (typeof RETIRED_CURSOR_COMPAT_MODELS)[number]
export const DEFAULT_CURSOR_ENGINE_MODEL: CursorEngineModelId = CURSOR_ENGINE_MODELS[0].id
const ALL_CURSOR_COMPAT_MODELS: readonly CursorEngineModel[] = [...CURSOR_ENGINE_MODELS, ...RETIRED_CURSOR_COMPAT_MODELS]

export function isCursorEngineModel(modelId: string | null | undefined): boolean {
  return typeof modelId === 'string' && (CURSOR_ENGINE_MODEL_IDS as readonly string[]).includes(modelId)
}
/** How the Box runs a box-claude-* row (`interactive` only; undefined for other models). */
export type BoxClaudeRunner = 'p' | 'interactive'
export function boxClaudeRunner(modelId: string | null | undefined): BoxClaudeRunner | undefined {
  const model = cursorModelById(modelId)
  return model && 'runner' in model ? model.runner : undefined
}
export function cursorModelById(modelId: string | null | undefined): CursorEngineModel | undefined {
  return typeof modelId === 'string' ? ALL_CURSOR_COMPAT_MODELS.find((model) => model.id === modelId) : undefined
}

/**
 * External-facing id for a cursor engine model. Third-party clients that reach
 * the platform through the API-key endpoint (`/api/anthropic/*`) never see the
 * engine name: `cursor-fable-5.1-high` is presented as `fable-5.1-high`. The
 * internal id stays the billing / catalog / log key. Non-cursor ids are
 * returned unchanged so callers can map mixed lists without branching.
 */
export const CURSOR_ENGINE_ID_PREFIX = 'cursor-'

export function publicCursorModelId(modelId: string): string {
  // Box Claude catalog ids do not use the cursor- prefix. Slicing them would
  // turn box-claude-opus-5-5 into laude-opus-5-5 and break the public round-trip.
  if (!isCursorEngineModel(modelId) || !modelId.startsWith(CURSOR_ENGINE_ID_PREFIX)) return modelId
  return modelId.slice(CURSOR_ENGINE_ID_PREFIX.length)
}

/**
 * Inverse of {@link publicCursorModelId}: accept either the public id or the
 * internal `cursor-*` id and return the internal id, or `null` when the input
 * names no cursor engine model. Only exact catalog ids match — no fuzzy
 * prefixing — so `cursor-auto --force` style garbage still fails closed.
 */
export function cursorModelIdFromPublic(modelId: string | null | undefined): CursorEngineModelId | null {
  if (typeof modelId !== 'string' || modelId.length === 0) return null
  if (isCursorEngineModel(modelId)) return modelId as CursorEngineModelId
  const prefixed = `${CURSOR_ENGINE_ID_PREFIX}${modelId}`
  return isCursorEngineModel(prefixed) ? (prefixed as CursorEngineModelId) : null
}

// ── Family-level public ids (external API-key surface, 2026-09-08) ───────────
//
// The internal catalog pins the thinking depth inside the id
// (`cursor-fable-5.1-high`). For third-party clients that is the wrong axis:
// Claude Code lets the user pick effort per session (`/effort`, `--effort`,
// `CLAUDE_CODE_EFFORT_LEVEL`, the `/model` slider) and sends it as
// `output_config.effort`; a model id that hard-codes `-high` silently ignores
// that choice. So the external surface advertises **family-level** ids
// (`fable-5.1`, `sonnet-5`, `grok-4.6-fast`, …) and the proxy resolves
// family + requested effort → internal variant per request. Effort-suffixed
// public ids stay accepted (and pin the level) so existing client configs keep
// working; families without an effort axis (`auto`, `composer-2.5`) keep their
// single public id.

const FAST_SUFFIX = '-fast'

/** Family ids that carry an effort axis (every variant has `effort !== null`). */
export const CURSOR_EFFORT_FAMILIES: readonly CursorEngineFamilyId[] = Array.from(
  new Set(
    CURSOR_ENGINE_MODELS.filter((model) => model.effort !== null).map((model) => model.family),
  ),
)

export function cursorFamilyHasEffortAxis(family: CursorEngineFamilyId): boolean {
  return CURSOR_EFFORT_FAMILIES.includes(family)
}

/**
 * Family-level public id for a cursor engine model:
 * `cursor-fable-5.1-high` → `fable-5.1`, `cursor-grok-4.6-xhigh-fast` → `grok-4.6-fast`,
 * `cursor-auto` → `auto`, `cursor-composer-2.5-fast` → `composer-2.5-fast`.
 * Non-cursor ids pass through unchanged (same contract as {@link publicCursorModelId}).
 */
export function publicCursorFamilyModelId(modelId: string): string {
  const model = cursorModelById(modelId)
  if (!model) return modelId
  if (model.effort === null) return publicCursorModelId(modelId)
  return `${model.family}${model.fast ? FAST_SUFFIX : ''}`
}

const ALL_CURSOR_EFFORT_FAMILIES: readonly CursorEngineFamilyId[] = Array.from(
  new Set(
    ALL_CURSOR_COMPAT_MODELS.filter((model) => model.effort !== null).map((model) => model.family),
  ),
)

/** Human label for a family-level public id (`Fable 5.1`, `Grok 4.6 Fast`). */
export function cursorFamilyPublicLabel(family: CursorEngineFamilyId, fast: boolean): string {
  const row = ALL_CURSOR_COMPAT_MODELS.find((model) => model.family === family)
  const label = row?.familyLabel ?? family
  return fast ? `${label} Fast` : label
}

/**
 * Parse a family-level public id (`fable-5.1`, `grok-4.6-fast`). Only families
 * with an effort axis are family-addressable; `-fast` is accepted only where the
 * family actually has fast variants. Returns null for anything else.
 */
export function parseCursorFamilyPublicId(
  modelId: string | null | undefined,
): { family: CursorEngineFamilyId; fast: boolean } | null {
  if (typeof modelId !== 'string' || modelId.length === 0) return null
  const fast = modelId.endsWith(FAST_SUFFIX)
  const base = fast ? modelId.slice(0, -FAST_SUFFIX.length) : modelId
  const family = ALL_CURSOR_EFFORT_FAMILIES.find((candidate) => candidate === base)
  if (!family) return null
  if (fast && !cursorFamilySupportsFast(family)) return null
  return { family, fast }
}

export type CursorEffortSource =
  /** Effort-suffixed (or internal) id: the id itself fixes the level; client effort ignored. */
  | 'pinned'
  /** Client asked for a level the family offers → honoured verbatim. */
  | 'request'
  /** Client asked for a level the family does not offer (or it is disabled) → nearest offered. */
  | 'clamped'
  /** Client sent no effort → family default. */
  | 'default'
  /** Request recognised as a Claude Code side-query (auto-mode safety classifier) → lowest offered level. */
  | 'classifier'

/**
 * Claude Code's auto-mode permission classifier is a *side query*: before
 * running Bash / Agent / Write it asks the model "is this action safe?" and
 * expects an immediate `<block>yes|no</block>` (yoloClassifier.ts stage 1:
 * `max_tokens: 64`, `stop_sequences: ['</block>']`, `temperature: 0`, no
 * tools). It reuses the *main* model id, so on the external API-key surface it
 * inherited the family default (`high`) and spent 13–52 s "thinking" to emit
 * 7 tokens — long enough for Claude Code to declare the classifier unavailable
 * and refuse Bash / sub-agents ("fable-5.1 is temporarily unavailable (timed
 * out), so auto mode cannot determine the safety of Agent"; 2026-09-08).
 *
 * Shape-based detection (no header from the client identifies it): tiny
 * `max_tokens`, a `stop_sequences` list, zero tools. Ordinary chat turns send
 * 4k–32k `max_tokens` and Claude Code never sets `stop_sequences` on them, so
 * a false positive requires a deliberately odd client request — and the only
 * consequence would be a cheaper, faster answer.
 */
export const CLASSIFIER_SIDE_QUERY_MAX_TOKENS = 512

export function isClassifierSideQuery(body: {
  max_tokens?: unknown
  stop_sequences?: unknown
  tools?: unknown
  temperature?: unknown
}): boolean {
  if (typeof body.max_tokens !== 'number' || body.max_tokens > CLASSIFIER_SIDE_QUERY_MAX_TOKENS) return false
  if (!Array.isArray(body.stop_sequences) || body.stop_sequences.length === 0) return false
  if (Array.isArray(body.tools) && body.tools.length > 0) return false
  return true
}

export interface CursorPublicModelResolution {
  internalId: CursorEngineModelId
  family: CursorEngineFamilyId
  effort: PlatformReasoningEffort | null
  fast: boolean
  effortSource: CursorEffortSource
}

export function parsePlatformReasoningEffort(value: unknown): PlatformReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return (PLATFORM_REASONING_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as PlatformReasoningEffort)
    : undefined
}

/**
 * Resolve what a third-party client asked for — a public model id plus the
 * optional `output_config.effort` it sent — to one internal cursor variant.
 *
 * Order:
 *   1. exact public/internal id (`fable-5.1-high`, `cursor-auto`) → that variant,
 *      effort **pinned** by the id (a request effort never overrides an explicit id);
 *   2. family id (`fable-5.1`, `grok-4.6-fast`) → effort = client value if the family
 *      offers it, else the highest offered level at or below it (Claude Code's own
 *      fallback rule), else the lowest offered; no client value → family default
 *      (`cursorFamilyDefaultEffort`, currently `high`) with the same fallback.
 *
 * `isAvailable` lets the caller hide variants the deployment has disabled
 * (catalog `enabled=false`) so a request for `max` on a family whose `max` row is
 * off lands on `xhigh` instead of a confusing "model not enabled". Returns null
 * when the id names no cursor model or every variant of the family is unavailable
 * (callers fall through to their existing unknown-model handling).
 *
 * `options.sideQuery` (see {@link isClassifierSideQuery}): a family-addressed
 * request recognised as a Claude Code classifier side-query takes the **lowest
 * offered** level regardless of client effort / family default — a yes/no
 * answer must come back in seconds. Effort-pinned ids are still honoured
 * verbatim (an explicit `fable-5.1-high` means exactly that).
 */
export function resolveCursorPublicModel(
  modelId: string | null | undefined,
  requestedEffort: unknown,
  isAvailable: (internalId: CursorEngineModelId) => boolean = () => true,
  options: { sideQuery?: boolean } = {},
): CursorPublicModelResolution | null {
  const exact = cursorModelIdFromPublic(modelId)
  if (exact) {
    const model = cursorModelById(exact)!
    return {
      internalId: exact,
      family: model.family,
      effort: model.effort,
      fast: model.fast,
      effortSource: 'pinned',
    }
  }
  const parsed = parseCursorFamilyPublicId(modelId)
  if (!parsed) return null
  const { family, fast } = parsed
  const ladder = cursorFamilyEfforts(family).filter((effort) => {
    const variant = findCursorEngineModel(family, effort, fast)
    return variant !== undefined && isAvailable(variant.id)
  })
  if (ladder.length === 0) return null

  if (options.sideQuery) {
    const lowest = ladder[0]!
    const variant = findCursorEngineModel(family, lowest, fast)!
    return { internalId: variant.id, family, effort: lowest, fast, effortSource: 'classifier' }
  }

  const requested = parsePlatformReasoningEffort(requestedEffort)
  const target = requested ?? cursorFamilyDefaultEffort(family) ?? 'high'
  const rank = (effort: PlatformReasoningEffort): number => PLATFORM_REASONING_EFFORTS.indexOf(effort)
  let picked: PlatformReasoningEffort
  if (ladder.includes(target)) {
    picked = target
  } else {
    const below = ladder.filter((effort) => rank(effort) < rank(target))
    picked = below.length > 0 ? below[below.length - 1]! : ladder[0]!
  }
  const variant = findCursorEngineModel(family, picked, fast)!
  const effortSource: CursorEffortSource =
    requested === undefined ? 'default' : picked === requested ? 'request' : 'clamped'
  return { internalId: variant.id, family, effort: picked, fast, effortSource }
}

export type CursorCredentialModelFamily = 'cursor_models' | 'other_models'

/** Cursor's account pool has separate quota eligibility for built-in Cursor
 * Models versus Other Models. Accept canonical platform ids or the pinned
 * CLI upstream ids so wrapper learning and gateway credential refresh consume
 * one classification contract. */
export function cursorCredentialModelFamily(
  modelId: string | null | undefined,
): CursorCredentialModelFamily {
  const raw = typeof modelId === 'string' ? modelId.trim() : ''
  const known = cursorModelById(raw)
  const upstream = known ? known.upstreamModel ?? 'auto' : raw
  if (!upstream || upstream === 'auto') return 'cursor_models'
  return /^(?:cursor-grok-4\.[56]|grok-4\.7|composer-2\.5)(?:-|$)/.test(upstream)
    ? 'cursor_models'
    : 'other_models'
}

export function cursorFamilyDefaultEffort(
  family: CursorEngineFamilyId,
): PlatformReasoningEffort | null {
  if (
    family === 'auto' ||
    family === 'composer-2.5' ||
    family === 'haiku-4.5' ||
    family === 'gemini-3.1-pro' ||
    family === 'box-claude-opus' ||
    family === 'box-claude-sonnet' ||
    family === 'box-claude-haiku' ||
    family === 'box-claude-haiku-5-5' ||
    family === 'box-gpt-6-astra-pro'
  ) {
    return null
  }
  return 'high'
}

export function cursorFamilyDefaultFast(_family: CursorEngineFamilyId): boolean {
  return false
}

export function cursorFamilySupportsFast(family: CursorEngineFamilyId): boolean {
  return ALL_CURSOR_COMPAT_MODELS.some((model) => model.family === family && model.fast)
}

export function cursorFamilyEfforts(
  family: CursorEngineFamilyId,
): readonly PlatformReasoningEffort[] {
  const present = new Set(
    ALL_CURSOR_COMPAT_MODELS.filter((model) => model.family === family && model.effort !== null).map(
      (model) => model.effort,
    ),
  )
  return PLATFORM_REASONING_EFFORTS.filter((effort) => present.has(effort))
}

export function findCursorEngineModel(
  family: CursorEngineFamilyId,
  effort: PlatformReasoningEffort | null,
  fast: boolean,
): CursorEngineModel | undefined {
  return ALL_CURSOR_COMPAT_MODELS.find(
    (model) => model.family === family && model.effort === effort && model.fast === fast,
  )
}

// ── Cursor Opus/Fable turn-level context tier ────────────────────────────────
// Upstream Cursor Opus 5 / Opus 4.8 / Fable 5 / Fable 5.1 SKUs run a 1M
// context window. The platform exposes two execution tiers per turn without
// minting new canonical ids: the tier only narrows the signed
// executionDescriptor.contextWindow the master hands to the CCB harness
// (auto-compact threshold), so switching tiers never recycles the CCB process
// or changes the Cursor Sand resume id. Catalog context_window for these rows
// must be the mechanism ceiling (1,000,000); `300k` is the product default
// because compaction at ~267k keeps per-turn input cost bounded.
export const CURSOR_CONTEXT_TIERS = ['300k', '1m'] as const
export type CursorContextTier = (typeof CURSOR_CONTEXT_TIERS)[number]
export const DEFAULT_CURSOR_CONTEXT_TIER: CursorContextTier = '300k'
export const CURSOR_CONTEXT_TIER_WINDOW: Readonly<Record<CursorContextTier, number>> = {
  '300k': 300_000,
  '1m': 1_000_000,
}
export const CURSOR_CONTEXT_TIER_FAMILIES: readonly CursorEngineFamilyId[] = [
  'opus-5',
  'opus-4.8',
  'fable-5',
  'fable-5.1',
  'sonnet-5',
]

export function isCursorContextTier(value: unknown): value is CursorContextTier {
  return typeof value === 'string' &&
    (CURSOR_CONTEXT_TIERS as readonly string[]).includes(value)
}

export function cursorFamilySupportsContextTier(family: CursorEngineFamilyId): boolean {
  return CURSOR_CONTEXT_TIER_FAMILIES.includes(family)
}

/** True when the canonical id belongs to a Cursor family that offers the
 * 300k/1M tier choice. Any other model ignores `contextTier` entirely. */
export function cursorModelSupportsContextTier(modelId: string | null | undefined): boolean {
  const model = cursorModelById(modelId)
  return model !== undefined && cursorFamilySupportsContextTier(model.family)
}

/**
 * Pure projection shared by every consumer that narrows an execution window by
 * tier. `contextWindow` is the catalog mechanism ceiling (null = no window
 * semantics → passthrough). Non-tier models or unknown tiers return the input
 * unchanged; the tier can only narrow (min), never widen past the ceiling.
 */
export function projectContextWindowForCursorTier(
  modelId: string | null | undefined,
  contextWindow: number | null,
  tier: CursorContextTier | null | undefined,
): number | null {
  if (contextWindow === null) return contextWindow
  if (!cursorModelSupportsContextTier(modelId)) return contextWindow
  const effective = tier ?? DEFAULT_CURSOR_CONTEXT_TIER
  return Math.min(contextWindow, CURSOR_CONTEXT_TIER_WINDOW[effective])
}

/** codex seed agent(id='codex')的固定模型 —— entrypoint desiredCodexAgent 同值。 */
export const DEFAULT_CODEX_ENGINE_MODEL: CodexEngineModelId = 'gpt-6.3-astra'
export const DEFAULT_CODEX_ENGINE_MODEL_DISPLAY_NAME: string =
  CODEX_ENGINE_MODELS.find((model) => model.id === DEFAULT_CODEX_ENGINE_MODEL)!.displayName

export interface ModelReasoningPolicy {
  /** 该模型在 v5 可接受/展示的思考档位；空数组 = 本模型不支持该功能。 */
  supported: readonly PlatformReasoningEffort[]
  /** 仅 Codex 型号有值；用户未覆盖时 runner 必须沿用这个模型自身默认。 */
  codexModelDefault: PlatformReasoningEffort | null
}

/**
 * model → 思考能力的单一权威。
 *
 * - Codex:型号目录给出的默认值 + v5 平台公共五档；
 * - 静态 provider:沿用其 allowedOutputConfigEfforts / stripBodyFields 声明；
 * - 其它可透传模型:统一五档。
 *
 * API、admin 校验、gateway 与前端都必须消费本函数或其 API 投影,不得另抄清单。
 *
 * Cursor 思考档编码在 canonical model id 里(见 CURSOR_ENGINE_MODELS.effort/fast),
 * 不走 inbound.message.effort,故 supported 保持空数组。
 */
export function modelReasoningPolicy(modelId: string): ModelReasoningPolicy {
  const codex = findCodexEngineModelCompat(remoteCodexBaseId(modelId) ?? modelId)
  if (codex) {
    return {
      supported: PLATFORM_REASONING_EFFORTS,
      codexModelDefault: codex.defaultReasoningEffort,
    }
  }

  if (isGrokEngineModel(modelId)) {
    return {
      supported: ['low', 'medium', 'high'],
      codexModelDefault: null,
    }
  }

  if (isCursorEngineModel(modelId)) {
    return { supported: [], codexModelDefault: null }
  }

  if (isZcodeEngineModel(modelId)) {
    return { supported: [], codexModelDefault: null }
  }

  // A remote twin has the same CLI effort variants. Only share the metadata:
  // a remote id must never be accepted as a local engine or relay route.
  const antigravity = ANTIGRAVITY_ENGINE_MODELS.find(
    (m) => m.id === modelId || `${m.id}-remote` === modelId,
  )
  if (antigravity) {
    return { supported: antigravity.efforts, codexModelDefault: null }
  }

  const pi = PI_ENGINE_MODELS.find((m) => m.id === modelId)
  if (pi) {
    return { supported: pi.reasoningSupported, codexModelDefault: null }
  }

  const provider = findRouteProviderForModel(modelId)
  const efforts = provider
    ? staticProviderOutputConfigEfforts(
        provider,
        provider.upstreamModelForRequest?.(modelId) ?? modelId,
      )
    : null
  if (efforts !== null) {
    const platformSet = new Set<string>(PLATFORM_REASONING_EFFORTS)
    return {
      supported: efforts.filter(
        (effort): effort is PlatformReasoningEffort => platformSet.has(effort),
      ),
      codexModelDefault: null,
    }
  }
  return { supported: PLATFORM_REASONING_EFFORTS, codexModelDefault: null }
}

/** 该 model id 是否由 codex engine 承接（精确匹配，大小写敏感，防 gpt- 前缀误分类破坏 master/容器同构）。 */
export function isCodexEngineModel(modelId: string | null | undefined): boolean {
  return typeof modelId === 'string' && (CODEX_ENGINE_MODEL_IDS as readonly string[]).includes(modelId)
}
/** Default Google Gemini multimodal embedding model (Phase 1.1 unified vector base). */
export const GEMINI_EMBEDDING_2_MODEL = 'gemini-embedding-2'
/** Dedicated Decisions endpoint, not a chat/engine registration. */
export const GEMINI_DECISION_2_MODEL = 'gemini-decision-2'
/** Default Google Decisions API classifier model for Assistant Mode fast routing (OCV5-1228). */
export const DEFAULT_DECISION_ROUTER_MODEL = 'gemini-decision-1' as const
/** Default model tier map for Assistant Mode DecisionRouter (OCV5-1233, allowlisted in engineModels.ts). */
export const ASSISTANT_DEFAULT_MODEL_MAP = Object.freeze({
  light: 'deepseek-v4-flash',
  standard: 'antigravity-gemini-4-carbon',
  heavy: 'gpt-6.3-astra',
} as const)

/**
 * Preferred models and default effort for the Personal Assistant primary session
 * (`web-assistant-*`, `assistant_orchestrator`), where the model/effort selector is
 * intentionally hidden: prefer the stable standard GPT-6.3-Astra by default;
 * the 400K tier remains available only when explicitly selected or already
 * persisted on a session, at medium reasoning effort.
 */
export const ASSISTANT_PRIMARY_MODEL_PREFERENCE = [
  'gpt-6.3-astra',
  'gpt-6.3-astra-400k',
] as const

export const ASSISTANT_PRIMARY_DEFAULT_MODEL = 'gpt-6.3-astra' as const
export const ASSISTANT_PRIMARY_DEFAULT_EFFORT = 'medium' as const

/** Shared by the CCB child launcher and the master's auxiliary-model set.
 * Keep the two choices independent even when they point at the same model. */
export const DEFAULT_SECONDARY_UTILITY_MODEL = 'deepseek-v4-flash'
export const DEFAULT_CCB_SUBAGENT_MODEL = 'deepseek-v4-flash'

/** Rollback-compatible Auto-Dream engine bindings. This is an exact lookup,
 * not permission to use a model: the catalog and runtime admission still apply. */
export const TERRA_AUTO_DREAM_MODEL = 'gpt-5.6-terra'
export const DEEPSEEK_AUTO_DREAM_MODEL = 'deepseek-v4-flash'
export const MINIMAX_AUTO_DREAM_MODEL = 'MiniMax-M3'
// The organizer is always session-owned. Optimizer requests choose exactly
// one admission path; a master-admitted run must not inherit a session user.
export const AUTO_DREAM_ORGANIZER_RUNTIME = Object.freeze({ engine: 'ccb', admission: 'session' } as const)
const MASTER_ADMITTED_DREAM = Object.freeze({ engine: 'codex', admission: 'master' } as const)
type AutoDreamRuntime = typeof AUTO_DREAM_ORGANIZER_RUNTIME | typeof MASTER_ADMITTED_DREAM
const AUTO_DREAM_OPTIMIZER_RUNTIMES = new Map<string, AutoDreamRuntime>([
  [TERRA_AUTO_DREAM_MODEL, MASTER_ADMITTED_DREAM],
  [DEEPSEEK_AUTO_DREAM_MODEL, AUTO_DREAM_ORGANIZER_RUNTIME],
  [MINIMAX_AUTO_DREAM_MODEL, AUTO_DREAM_ORGANIZER_RUNTIME],
])

export function autoDreamOptimizerRuntime(modelId: string): AutoDreamRuntime | undefined {
  return AUTO_DREAM_OPTIMIZER_RUNTIMES.get(modelId)
}
