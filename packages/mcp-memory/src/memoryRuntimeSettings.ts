/**
 * Process defaults for the memory CLI and standalone MCP helpers.
 * Read at the point of use, never at import time. An injected session environment
 * replaces (never overlays) the process defaults, even when it is empty.
 */
import { scrubToolBrokerEnv } from '@openclaude/protocol/exec-env'

type MemoryEnv = Readonly<NodeJS.ProcessEnv>

/** Only the sessionContext allowlist participates in the daemon fingerprint. */
export function daemonFingerprintSettings(
  globalKeys: readonly string[],
  env: MemoryEnv = process.env,
): NodeJS.ProcessEnv {
  const globals: NodeJS.ProcessEnv = {}
  for (const key of globalKeys) globals[key] = env[key]
  return globals
}

// Keep the fallback credential lazy: a readable file wins, including an empty file.
export function gatewayTokenFile(env: MemoryEnv = process.env): string | undefined {
  return env.OPENCLAUDE_GATEWAY_TOKEN_FILE
}

export function gatewayFallbackToken(env: MemoryEnv = process.env): string {
  return env.OPENCLAUDE_GATEWAY_TOKEN || ''
}

export function gatewayPortSetting(env: MemoryEnv = process.env): string {
  return env.OPENCLAUDE_GATEWAY_PORT || '18789'
}

export function delegateContextFile(env: MemoryEnv = process.env): string | undefined {
  return env.OPENCLAUDE_DELEGATE_CONTEXT_FILE
}

export function readWorldFactIdentity(env: MemoryEnv = process.env) {
  return {
    agentId: env.OPENCLAUDE_AGENT_ID || env.OC_AGENT_ID,
    projectId: env.OPENCLAUDE_PROJECT_ID,
  }
}

export const QMD_MODEL_DIR_ENV = 'OPENCLAUDE_QMD_MODEL_DIR'
export const CORE_MEMORY_MODEL_DIR_ENV = 'OPENCLAUDE_CORE_MEMORY_MODEL_DIR'
export const QMD_WARM_EMBED_ENV = 'OPENCLAUDE_QMD_WARM_EMBED'

export function qmdModelOverrides(env: MemoryEnv = process.env) {
  // Unset and explicitly empty model paths have distinct discovery semantics.
  return {
    qmdOverride: env[QMD_MODEL_DIR_ENV]?.trim(),
    coreOverride: env[CORE_MEMORY_MODEL_DIR_ENV]?.trim(),
  }
}

export function qmdModelHome(env: MemoryEnv = process.env): string | undefined {
  return env.OPENCLAUDE_HOME?.trim()
}

export function isQmdWarmEmbedDisabled(env: MemoryEnv = process.env): boolean {
  return env[QMD_WARM_EMBED_ENV] === '0'
}

export const HOST_SELFHOST_REPO_ROOT = '/opt/openclaude/openclaude-v5-selfhost'

/**
 * Host repo root: `HOST_REPO_ROOT` env override, then the registered `OC_V5_SELFHOST_REPO_ROOT`,
 * else the legacy selfhost tree (back-compat default). Only absolute paths are honoured.
 */
export function resolveHostRepoRoot(env: Record<string, string | undefined> = process.env): string {
  const raw = env.HOST_REPO_ROOT?.trim() || env.OC_V5_SELFHOST_REPO_ROOT?.trim()
  return raw?.startsWith('/') ? raw : HOST_SELFHOST_REPO_ROOT
}

export function localSearchPath(env: MemoryEnv = process.env): string {
  return env.PATH ?? ''
}

/** Broker configuration is consumed by the trusted client, never the local child. */
export function readLocalBrokerEnv(env: MemoryEnv = process.env) {
  return {
    OPENCLAUDE_TOOL_BROKER_URL: env.OPENCLAUDE_TOOL_BROKER_URL,
    OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: env.OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE,
    OPENCLAUDE_TOOL_BROKER_MCP_TOKEN: env.OPENCLAUDE_TOOL_BROKER_MCP_TOKEN,
    OPENCLAUDE_TOOL_BROKER_LEASE_ID: env.OPENCLAUDE_TOOL_BROKER_LEASE_ID,
    OPENCLAUDE_TOOL_BROKER_TURN_ID: env.OPENCLAUDE_TOOL_BROKER_TURN_ID,
    OPENCLAUDE_TOOL_BROKER_REQUIRED: env.OPENCLAUDE_TOOL_BROKER_REQUIRED,
  }
}

export function localCliChildEnv(env: MemoryEnv = process.env): Record<string, string> {
  return scrubToolBrokerEnv(env)
}

export function readBatchDiscovery(env: MemoryEnv = process.env) {
  return {
    agentId: env.OPENCLAUDE_AGENT_ID?.trim() || env.OC_AGENT_ID?.trim() || 'main',
    mcpConfig: env.OPENCLAUDE_MCP_CONFIG?.trim(),
    cursorConfig: env.OPENCLAUDE_CURSOR_MCP_CONFIG?.trim(),
    home: env.OPENCLAUDE_HOME?.trim(),
    provider: env.OPENCLAUDE_PROVIDER?.trim(),
  }
}

/**
 * Minimal subprocess env allowlist passed from parent process to external stdio
 * MCP servers. Deliberately excludes all gateway/LLM/broker/DB credentials
 * (OPENCLAUDE_GATEWAY_TOKEN, ANTHROPIC_*, OPENAI_*, OPENCLAUDE_TOOL_BROKER_*,
 * DATABASE_URL, etc.).
 */
export const MINIMAL_MCP_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'NODE_ENV',
  'TZ',
] as const

export function isReadOnlyTurnEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_READ_ONLY_TURN?.trim() === '1' || env.OPENCLAUDE_ADVISOR_READ_ONLY?.trim() === '1'
}

/**
 * Build a minimal environment for spawning an external stdio MCP server:
 * only a strict baseline allowlist from `baseEnv` plus explicit `serverEnv`.
 */
export function buildMinimalMcpEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  serverEnv?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of MINIMAL_MCP_ENV_ALLOWLIST) {
    const val = baseEnv[key]
    if (typeof val === 'string') {
      out[key] = val
    }
  }
  if (serverEnv) {
    for (const [key, val] of Object.entries(serverEnv)) {
      if (typeof val === 'string') {
        out[key] = val
      }
    }
  }
  return out
}
