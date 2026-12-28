/** Catalog version shape, route parity and capability checks; no catalog writes or cache activation. */
import { BOX_API_MODELS, STATIC_KEY_PROVIDERS, isBoxApiModelPair } from '@openclaude/protocol'
import type { ModelEngine } from '../billing/modelCatalog.js'
import {
  checkCapabilityWithinCeiling,
  providerCapabilityCeiling,
  selectUpstreamRoute,
} from '../http/proxy/upstream.js'
import {
  CAPABILITY_SCHEMA_VERSION,
  type ModelCapabilityProfile,
  parseCapabilityProfile,
} from '../providers/modelCapability.js'
import { CODEX_PROVIDER_ID } from './modelOps.js'

// ─── provider 机制集(代码事实,0143 有意不 DB 化)────────────────────────────

/** OAuth(Anthropic 官方账号池)虚拟 provider —— 与 0143 fn_model_catalog_provider 的 'anthropic' 同源。 */
export const OAUTH_PROVIDER_ID = 'anthropic'

// Every virtual CCB provider declares its model-pair restriction alongside
// its registration. A plain OAuth provider imposes no additional pair rule.
const virtualCcbProviders = new Map<
  string,
  {
    pairError?: (model: string, upstream: string | null | undefined) => string | null
  }
>([
  [OAUTH_PROVIDER_ID, {}],
  [
    'box_cli',
    {
      pairError: (model: string, upstream: string | null | undefined) =>
        isBoxApiModelPair(model, upstream)
          ? null
          : `box_cli 仅接线 ${BOX_API_MODELS.map((m) => `${m.id} → ${m.upstreamModel}`).join('、')}`,
    },
  ],
])

function catalogPairError(v: CatalogVersionInput): string | null {
  if (v.provider_id === null) return null
  const provider = virtualCcbProviders.get(v.provider_id)
  return provider?.pairError?.(v.model_id, v.upstream_model_id) ?? null
}

/** engine='ccb' 合法 provider_id 集:静态 key、OAuth 与受内部旗门保护的 Box CLI。 */
export function ccbProviderIds(): string[] {
  return [...STATIC_KEY_PROVIDERS.map((p) => p.id), ...virtualCcbProviders.keys()]
}

/** engine='codex' 合法 provider_id 集:codex 虚拟条目(ChatGPT OAuth 池 + 容器 loopback relay)。 */
export function codexProviderIds(): string[] {
  return [CODEX_PROVIDER_ID]
}

export function grokProviderIds(): string[] {
  return ['grok']
}
export function cursorProviderIds(): string[] {
  return ['cursor']
}
export function zcodeProviderIds(): string[] {
  return ['zcode']
}
export function antigravityProviderIds(): string[] {
  return ['antigravity']
}
export function piProviderIds(): string[] {
  return ['pi']
}

// Shape checks and staged/active semantics must select the same provider
// mechanism. Resolve the provider list at validation time, not module loading.
type CatalogMechanism = { providerIds: () => string[]; kind: 'proxy' | 'native' }
const catalogMechanisms = {
  ccb: { providerIds: ccbProviderIds, kind: 'proxy' },
  codex: { providerIds: codexProviderIds, kind: 'native' },
  grok: { providerIds: grokProviderIds, kind: 'native' },
  cursor: { providerIds: cursorProviderIds, kind: 'native' },
  zcode: { providerIds: zcodeProviderIds, kind: 'native' },
  antigravity: { providerIds: antigravityProviderIds, kind: 'native' },
  pi: { providerIds: piProviderIds, kind: 'native' },
} as const satisfies Record<ModelEngine, CatalogMechanism>

function isCatalogEngine(value: unknown): value is ModelEngine {
  return typeof value === 'string' && Object.hasOwn(catalogMechanisms, value)
}

// ─── 入参与校验 ──────────────────────────────────────────────────────────────

/** 建 staged 行 / 切版本的 execution 字段入参(两者形状相同 —— 都是"一个新版本长什么样")。 */
export interface CatalogVersionInput {
  model_id: string
  engine: ModelEngine
  provider_id: string | null
  upstream_model_id: string | null
  context_window: number | null
  /** DB 形状(snake_case JSONB),与 0143 fn_model_catalog_capability 同源。 */
  capability_profile: unknown
  capability_schema_version?: number
}

export interface AdminOpsCtx {
  adminId: number | string | bigint
  ip?: string | null
  userAgent?: string | null
}

export class CatalogConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CatalogConflictError'
  }
}
export class CatalogNotFoundError extends Error {
  constructor(entryId: string) {
    super(`model_catalog entry not found: ${entryId}`)
    this.name = 'CatalogNotFoundError'
  }
}
/** 语义校验失败(HTTP 层 → 422:形状合法但语义上不能激活)。 */
export class CatalogValidationError extends Error {
  readonly violations: readonly string[]
  constructor(violations: readonly string[]) {
    super(`model_catalog validation failed: ${violations.join('; ')}`)
    this.name = 'CatalogValidationError'
    this.violations = violations
  }
}
export class CatalogCutoverRequiredError extends Error {
  constructor() {
    super('model catalog writes are locked until model-authority cutover is committed')
    this.name = 'CatalogCutoverRequiredError'
  }
}

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

function normalizeRoute(b: Record<string, unknown>, engine: ModelEngine) {
  const providerRaw = b.provider_id
  const providerId = providerRaw === undefined || providerRaw === null ? null : String(providerRaw)
  if (providerId !== null && !/^[a-z0-9_-]{1,32}$/.test(providerId)) {
    throw new RangeError('invalid_provider_id')
  }
  if (catalogMechanisms[engine].kind === 'proxy' && providerId === null)
    throw new RangeError('invalid_provider_id')
  const upstreamRaw = b.upstream_model_id
  const upstream = upstreamRaw === undefined || upstreamRaw === null ? null : String(upstreamRaw)
  if (upstream !== null && (upstream.length === 0 || upstream.length > 128)) {
    throw new RangeError('invalid_upstream_model_id')
  }
  return { providerId, upstream }
}

function normalizeContextWindow(value: unknown): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError('invalid_context_window')
  }
  return value
}

/**
 * 形状归一(纯函数)。非法 → RangeError(HTTP 层 translateRangeError → 400)。
 * 只管"字段类型/范围/枚举",跨表跨代码的语义在 validateVersionSemantics。
 */
export function normalizeVersionInput(raw: unknown): CatalogVersionInput & {
  capability: ModelCapabilityProfile
  capability_schema_version: number
} {
  const b = (raw ?? {}) as Record<string, unknown>
  const modelId = b.model_id
  if (typeof modelId !== 'string' || !MODEL_ID_RE.test(modelId)) {
    throw new RangeError('invalid_model_id')
  }
  const engine = b.engine
  if (!isCatalogEngine(engine)) throw new RangeError('invalid_engine')
  const { providerId, upstream } = normalizeRoute(b, engine)
  const contextWindow = normalizeContextWindow(b.context_window)
  const schemaVersion = b.capability_schema_version ?? CAPABILITY_SCHEMA_VERSION
  if (
    typeof schemaVersion !== 'number' ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1 ||
    // 未来版本消费侧 fail-closed(R2-m15)—— 本进程理解不了的 schema 不许写进来
    schemaVersion > CAPABILITY_SCHEMA_VERSION
  ) {
    throw new RangeError('invalid_capability_schema_version')
  }
  // 形状校验复用 catalog 消费侧的同一 parser(单一权威:写进去的和读出来的必须同形)。
  let capability: ModelCapabilityProfile
  try {
    capability = parseCapabilityProfile(modelId, b.capability_profile)
  } catch {
    throw new RangeError('invalid_capability_profile')
  }
  return {
    model_id: modelId,
    engine,
    provider_id: providerId,
    upstream_model_id: upstream,
    context_window: contextWindow,
    capability_profile: b.capability_profile,
    capability_schema_version: schemaVersion,
    capability,
  }
}

/**
 * 激活期语义校验(纯函数;**staged 落库时也跑一遍**——早报错好过等到 activate 才发现)。
 *
 * 返回违规说明数组(空 = 通过)。四条:机制集 / matchesRoute 命中 / capability ⊆ 上限 / 有价格行。
 * `hasPricing=undefined` → 跳过价格行校验(建 staged 时价格可以后补,activate 时必须有)。
 */
export function validateVersionSemantics(
  v: CatalogVersionInput & { capability: ModelCapabilityProfile },
  hasPricing?: boolean,
): string[] {
  const out: string[] = []
  const { model_id: modelId, engine, provider_id: providerId, capability } = v

  // ① provider_id ∈ 机制集。model_id/engine 的合法性由签名 descriptor 驱动，
  // 不再拿 baked CODEX_ENGINE_MODEL_IDS 做第二次审判。
  const mechanism = isCatalogEngine(engine) ? catalogMechanisms[engine] : undefined
  const allowed = (mechanism?.providerIds ?? ccbProviderIds)()
  if (providerId === null || !allowed.includes(providerId)) {
    out.push(
      `provider_id='${providerId ?? 'null'}' ∉ engine='${engine}' 的服务端机制集 [${allowed.join(',')}]`,
    )
  }
  const pairError = catalogPairError(v)
  if (pairError) out.push(pairError)

  // ② capability ⊆ provider 机制上限(codex engine 不走 anthropic proxy 机制,跳过)
  if (mechanism?.kind === 'proxy' && providerId !== null && allowed.includes(providerId)) {
    try {
      const route = selectUpstreamRoute(modelId, {
        providerId,
        upstreamModelId: v.upstream_model_id ?? modelId,
      })
      const violation = checkCapabilityWithinCeiling(
        {
          supportsVision: capability.supportsVision,
          supportedEfforts: capability.reasoning.supported,
        },
        providerCapabilityCeiling(route),
      )
      if (violation) out.push(violation)
    } catch (err) {
      out.push(`upstream 路由不可解析: ${(err as Error).message}`)
    }
    if (capability.reasoning.codexModelDefault !== null) {
      out.push("engine='ccb' 不得声明 codex_model_default(该字段只对 codex 型号有意义)")
    }
  }
  if (mechanism?.kind === 'native') {
    const def = capability.reasoning.codexModelDefault
    if (def !== null && !capability.reasoning.supported.includes(def)) {
      out.push(`codex_model_default='${def}' ∉ reasoning.supported`)
    }
  }

  // ③ 有价格行(activate 前置)
  if (hasPricing === false) {
    out.push(`model_pricing 无 '${modelId}' 行 —— active 却无价 = 计费面 fail-closed 拒服务`)
  }
  return out
}
