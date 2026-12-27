import { assistantRouterEndpointSettings, isEngineLocalTurnExempt } from '../gatewayRuntimeSettings.js'
import { getCatalogEngineCapabilities } from '../engine/engineAdapter.js'
import { createLogger } from '../logger.js'
import { readFile } from 'node:fs/promises'
import { paths } from '@openclaude/storage'
import {
  ASSISTANT_DEFAULT_MODEL_MAP,
  type AssistantComplexityTier,
} from '@openclaude/protocol'
import {
  getLocalCatalogToken,
  getModelCatalogClient,
  type LocalCatalogView,
  type LocalCatalogModel,
} from '../modelCatalogClient.js'
import { resolveConnectorEndpoint } from '../ocConnectorsClient.js'
import { DecisionRouter, type PlatformLlmRouterConfig } from './decisionRouter.js'

// Personal execution policy is separate from the lightweight classifier.
import { ROUTINE_MODEL } from './officeControl.js'

const failureLog = createLogger({ module: 'routerLoader' })

export { ROUTINE_MODEL }
export const PERSONAL_MODELS = Object.freeze({
  ...ASSISTANT_DEFAULT_MODEL_MAP, standard: ROUTINE_MODEL, light: ROUTINE_MODEL,
})

function parseModelMap(raw: unknown): Partial<Record<AssistantComplexityTier, string>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const src = raw as Record<string, unknown>
  const out: Partial<Record<AssistantComplexityTier, string>> = {}
  for (const tier of ['light', 'standard', 'heavy'] as const) {
    const val = src[tier]
    if (typeof val === 'string' && val.trim()) out[tier] = val.trim()
  }
  return out
}

export interface LoadDecisionRouterOptions {
  env?: NodeJS.ProcessEnv
  homeDir?: string
  fetchImpl?: typeof fetch
  localCatalogTokenProvider?: () => Promise<string | undefined>
  catalogViewProvider?: () => Promise<LocalCatalogView | null>
}

function resolvePairedPlatformEndpoint(
  opts: LoadDecisionRouterOptions,
): { baseUrl: string; bearer: string } | null {
  const env = assistantRouterEndpointSettings(opts.env)
  const homeDir = opts.homeDir ?? env.OPENCLAUDE_HOME?.trim() ?? paths.home
  const endpointEnv: NodeJS.ProcessEnv = {
    ...env,
    // Prefer OPENCLAUDE_V3_MASTER_BASE_URL when set so an external ANTHROPIC_BASE_URL cannot
    // cross-mix with OPENCLAUDE_V3_CONTAINER_TOKEN; resolveConnectorEndpoint enforces pairing.
    OPENCLAUDE_V3_MASTER_BASE_URL:
      env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim() || env.ANTHROPIC_BASE_URL?.trim(),
    OPENCLAUDE_HOME: homeDir,
  }
  if (env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE?.trim()) {
    endpointEnv.OPENCLAUDE_V3_CONTAINER_TOKEN = undefined
  }
  try {
    const endpoint = resolveConnectorEndpoint(endpointEnv)
    return { baseUrl: endpoint.masterBaseUrl, bearer: endpoint.containerToken }
  } catch {
    return null
  }
}

// The classifier uses the platform proxy, never an engine-reported or
// external route. Older snapshots may omit available (true by default).
function canRouteClassifier(model: LocalCatalogModel | null): boolean {
  return !!model && getCatalogEngineCapabilities(model.engine)?.billingMode === 'proxy' && model.available !== false
}

function createCcbModelResolver(
  opts: LoadDecisionRouterOptions,
): (preferredModel: string) => Promise<string | null | undefined> {
  return async (preferredModel: string) => {
    let view: LocalCatalogView | null = null
    if (opts.catalogViewProvider) {
      try {
        view = await opts.catalogViewProvider()
      } catch {
        return undefined
      }
    } else {
      try {
        const client = getModelCatalogClient()
        if (!client.configured) return undefined
        view = await client.getView()
      } catch {
        return undefined
      }
    }
    if (!view) return undefined
    const canonical = view.canonicalize(preferredModel)
    if (view.isRoutable(canonical)) {
      const resolved = view.resolve(canonical)
      if (canRouteClassifier(resolved)) {
        return canonical
      }
    }
    const fallback =
      view.models.find(
        m => canRouteClassifier(m) && !m.capabilityZero && view!.isRoutable(m.modelId),
      ) ??
      view.models.find(m => canRouteClassifier(m) && view!.isRoutable(m.modelId))
    return fallback ? fallback.modelId : null
  }
}

async function resolvePlatformLlmConfig(
  opts: LoadDecisionRouterOptions,
): Promise<PlatformLlmRouterConfig | null> {
  const endpoint = resolvePairedPlatformEndpoint(opts)
  if (!endpoint) return null
  const tokenProvider = opts.localCatalogTokenProvider ?? (() => getLocalCatalogToken())
  return {
    baseUrl: endpoint.baseUrl,
    bearer: endpoint.bearer,
    localCatalogTokenProvider: tokenProvider,
    resolveRoutableModel: createCcbModelResolver(opts),
  }
}

export async function loadDecisionRouter(
  path: string,
  baseModelMap: Partial<Record<AssistantComplexityTier, string>> = ASSISTANT_DEFAULT_MODEL_MAP,
  opts: LoadDecisionRouterOptions = {},
): Promise<DecisionRouter> {
  const personal = isEngineLocalTurnExempt(opts.env)
  const defaultMap: Partial<Record<AssistantComplexityTier, string>> = {
    ...(personal ? PERSONAL_MODELS : ASSISTANT_DEFAULT_MODEL_MAP),
    ...(baseModelMap === ASSISTANT_DEFAULT_MODEL_MAP ? {} : baseModelMap),
  }
  let modelMap = defaultMap
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    const api_key = parsed.api_key
    const base_url = parsed.base_url
    modelMap = {
      ...defaultMap,
      ...parseModelMap(parsed.model_map ?? parsed.modelMap),
    }
    if (typeof api_key === 'string' && api_key.trim()) {
      const baseUrl = typeof base_url === 'string' && base_url ? base_url : undefined
      if (baseUrl && new URL(baseUrl).protocol !== 'https:') throw Error('Unsafe decisions endpoint')
      return new DecisionRouter({ apiKey: api_key, baseUrl, modelMap, fetchImpl: opts.fetchImpl })
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') {
      failureLog.debug('decision_router_optional_config_absent', { path })
    } else {
      failureLog.warn('decision_router_configuration_failed', {
        errorType: err instanceof Error ? err.name : typeof err,
        ...(code ? { code } : {}),
      })
    }
  }
  const platformLlm = await resolvePlatformLlmConfig(opts)
  if (platformLlm) {
    if (personal) platformLlm.model = ASSISTANT_DEFAULT_MODEL_MAP.light
    return new DecisionRouter({ platformLlm, modelMap, fetchImpl: opts.fetchImpl })
  }
  return new DecisionRouter({ enabled: false, modelMap, fetchImpl: opts.fetchImpl })
}
