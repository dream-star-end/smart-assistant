// Gateway-to-master request inputs. Use only in the gateway; never spread a
// request identity into a child environment. Fallback and normalization stay
// with the protocol-specific consumer, including token-file precedence.
import { homedir } from 'node:os'
import { join } from 'node:path'

type Env = NodeJS.ProcessEnv

/** Vision prefers the injected token file even when a stale bearer exists.
 * Only the static vision backend uses the Anthropic proxy base. The connector
 * still owns fallback to the complete on-disk endpoint. */
export function visionEndpointSettings(backend: 'minimax' | 'grok', env: Env = process.env) {
  const tokenFile = env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE
  return {
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    HOME: env.HOME,
    OPENCLAUDE_V3_MASTER_BASE_URL: backend === 'minimax'
      ? env.ANTHROPIC_BASE_URL ?? env.OPENCLAUDE_V3_MASTER_BASE_URL
      : env.OPENCLAUDE_V3_MASTER_BASE_URL,
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: tokenFile,
    OPENCLAUDE_V3_CONTAINER_TOKEN: tokenFile?.trim() ? undefined : env.OPENCLAUDE_V3_CONTAINER_TOKEN,
  }
}

export function directContainerToken(env: Env = process.env) {
  return env.OPENCLAUDE_V3_CONTAINER_TOKEN
}

export function masterRequestSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_V3_MASTER_BASE_URL: env.OPENCLAUDE_V3_MASTER_BASE_URL,
    OPENCLAUDE_V3_CONTAINER_TOKEN: env.OPENCLAUDE_V3_CONTAINER_TOKEN,
  }
}

export function boxLoginSettings(env: Env = process.env) {
  return {
    OC_BOX_LOGIN_URL: env.OC_BOX_LOGIN_URL,
    OPENCLAUDE_V3_CONTAINER_TOKEN: env.OPENCLAUDE_V3_CONTAINER_TOKEN,
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE,
  }
}

export function boxProxySettings(env: Env = process.env) {
  return {
    ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
    OPENCLAUDE_V3_MASTER_BASE_URL: env.OPENCLAUDE_V3_MASTER_BASE_URL,
    OPENCLAUDE_V3_CONTAINER_TOKEN: env.OPENCLAUDE_V3_CONTAINER_TOKEN,
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE,
  }
}

export function hostIdentitySettings(env: Env = process.env) {
  return {
    OC_CONTAINER_ID: env.OC_CONTAINER_ID,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
  }
}

export function internalBridgeSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_TRUST_BRIDGE_IP: env.OPENCLAUDE_TRUST_BRIDGE_IP,
    OC_CONTAINER_ID: env.OC_CONTAINER_ID,
    OC_BRIDGE_NONCE: env.OC_BRIDGE_NONCE,
  }
}

export function inboundChannelSettings(env: Env = process.env) {
  return {
    TRUST_BRIDGE_IP: env.OPENCLAUDE_TRUST_BRIDGE_IP || '',
    OC_CONTAINER_ID: env.OC_CONTAINER_ID || '',
    INBOUND_NONCE: env.OPENCLAUDE_INBOUND_NONCE || '',
  }
}

export function localBridgeSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_LOCAL_BRIDGE_TOKEN: env.OPENCLAUDE_LOCAL_BRIDGE_TOKEN,
  }
}

export function containerBindingSettings(env: Env = process.env) {
  return {
    OC_USER_ID: env.OC_USER_ID,
    OC_CONTAINER_ID: env.OC_CONTAINER_ID,
  }
}

export function containerRuntimeSettings(env: Env = process.env) {
  return {
    OC_RUNTIME_CHANNEL: env.OC_RUNTIME_CHANNEL,
    OC_SLOT: env.OC_SLOT,
    OC_INSTANCE_ID: env.OC_INSTANCE_ID,
  }
}

export function gatewayListenSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_GATEWAY_BIND: env.OPENCLAUDE_GATEWAY_BIND,
    OPENCLAUDE_GATEWAY_PORT: env.OPENCLAUDE_GATEWAY_PORT,
  }
}

export function personalBrowserSettings(env: Env = process.env) {
  return {
    OC_USER_ID: env.OC_USER_ID,
    OC_SELFHOST_ENGINE_LOCAL_TURNS: env.OC_SELFHOST_ENGINE_LOCAL_TURNS,
    OC_FLOW_POOL_BROWSER_ENABLED: env.OC_FLOW_POOL_BROWSER_ENABLED,
  }
}

export function skillUsageSettings(env: Env = process.env) {
  return {
    OC_MARKET_SKILL_USAGE: env.OC_MARKET_SKILL_USAGE,
  }
}

export function toolFailureSettings(env: Env = process.env) {
  return {
    OC_TOOL_FAILURE_AUDIT: env.OC_TOOL_FAILURE_AUDIT,
  }
}

export function skillShadowSettings(env: Env = process.env) {
  return {
    OC_SKILL_SHADOW_SAMPLE_RATE: env.OC_SKILL_SHADOW_SAMPLE_RATE,
  }
}

export function gatewayContainerId(env: Env = process.env) {
  return env.OC_CONTAINER_ID
}

export function tapeRuntimeBatching(env: Env = process.env) {
  return env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING
}

export function oauthCliVersion(env: Env = process.env) {
  return env.OPENCLAUDE_CC_VERSION_FOR_OAUTH
}

export function hostRoutingSettings(env: Env = process.env) {
  return { ...hostIdentitySettings(env), NO_PROXY: env.NO_PROXY, no_proxy: env.no_proxy }
}

export function dispatchVerifierSettings(env: Env = process.env) {
  return { ...containerBindingSettings(env), OC_MODEL_AUTHORITY_KEYRING: env.OC_MODEL_AUTHORITY_KEYRING }
}

export function modelVerifierSettings(env: Env = process.env) {
  return { ...dispatchVerifierSettings(env), OC_MODEL_AUTHORITY: env.OC_MODEL_AUTHORITY }
}

export function outboundChannelSettings(env: Env = process.env) {
  return { ...masterRequestSettings(env), OPENCLAUDE_AGENT_ID: env.OPENCLAUDE_AGENT_ID }
}

export function commercialRuntimeSettings(env: Env = process.env) {
  return { ...masterRequestSettings(env), OC_RUNTIME_CHANNEL: env.OC_RUNTIME_CHANNEL }
}

// Shared by transcript restore and the master sink. Do not trim or infer
// either input; preserve the original channel's exact readiness semantics.
export function masterChannelEndpoint(env: Env = masterRequestSettings()) {
  const baseUrl = env.OPENCLAUDE_V3_MASTER_BASE_URL
  const bearer = env.OPENCLAUDE_V3_CONTAINER_TOKEN
  if (!baseUrl || !bearer) return null
  return { baseUrl: baseUrl.replace(/\/+$/, ''), bearer }
}

export function masterSinkSettings(env: Env = process.env) {
  return { ...masterRequestSettings(env), OC_CAPSULE_RUNTIME_ENABLED: env.OC_CAPSULE_RUNTIME_ENABLED }
}

export function promptQueueSettings(env: Env = process.env) {
  return { ...masterRequestSettings(env), OC_PROMPT_QUEUE_V1: env.OC_PROMPT_QUEUE_V1, OC_USER_ID: env.OC_USER_ID }
}

export function memoryReportSettings(env: Env = process.env) {
  return { ...masterRequestSettings(env), OC_MEMORY_USAGE_REPORTING: env.OC_MEMORY_USAGE_REPORTING }
}

export function skillReportSettings(env: Env = process.env) {
  return { ...masterRequestSettings(env), ...skillUsageSettings(env) }
}

export function trustedFileServeSetting(env: Env = process.env) {
  return env.OC_V3_TRUSTED_FILE_SERVE
}

export function reviewCredentialSettings(env: Env = process.env) {
  return {
    OC_JEV_API_KEY: env.OC_JEV_API_KEY,
  }
}

export function cliHomeSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_HOME: env.OPENCLAUDE_HOME,
    HOME: env.HOME,
  }
}

export function cliTokenSettings(env: Env = process.env) {
  return {
    OPENCLAUDE_V3_CONTAINER_TOKEN: env.OPENCLAUDE_V3_CONTAINER_TOKEN,
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE,
  }
}

export function connectorSettings(env: Env = process.env) {
  return {
    ...cliHomeSettings(env),
    ...cliTokenSettings(env),
    OPENCLAUDE_V3_MASTER_BASE_URL: env.OPENCLAUDE_V3_MASTER_BASE_URL,
  }
}

export function taskCliEndpointSettings(env: Env = process.env) {
  return {
    ...cliHomeSettings(env),
    OPENCLAUDE_GATEWAY_PORT: env.OPENCLAUDE_GATEWAY_PORT,
    OPENCLAUDE_GATEWAY_TOKEN: env.OPENCLAUDE_GATEWAY_TOKEN,
    OPENCLAUDE_GATEWAY_TOKEN_FILE: env.OPENCLAUDE_GATEWAY_TOKEN_FILE,
  }
}

export function containerPreviewSetting(env: Env = process.env) {
  return env.OC_CONTAINER_PREVIEW_ENABLED
}

export function previewTrustSettings(env: Env = process.env) {
  return {
    ...containerBindingSettings(env),
    OC_MODEL_AUTHORITY_KEYRING: env.OC_MODEL_AUTHORITY_KEYRING,
    OPENCLAUDE_TRUST_BRIDGE_IP: env.OPENCLAUDE_TRUST_BRIDGE_IP,
  }
}

export function readFinalizeTimeoutMs(fallback: number, env: Env = process.env): number {
  const raw = (env.OC_V5_SINK_FINALIZE_TIMEOUT_MS ?? '').trim()
  if (raw === '') return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function cliHomeDirectory(env: Env = process.env): string {
  return env.OPENCLAUDE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.openclaude')
}

export function toolFailureEndpoint(env: Env = process.env) {
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  if (!base || !token) return null
  return { masterBaseUrl: base.replace(/\/+$/, ''), containerToken: token }
}

export function callbackUserId(env: Env = process.env) {
  return env.OC_USER_ID?.trim() || 'default'
}

export function taskCliPort(env: Env) {
  const value = Number(env.OPENCLAUDE_GATEWAY_PORT?.trim())
  return Number.isInteger(value) && value > 0 && value <= 65535 ? value : null
}
