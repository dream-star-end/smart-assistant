/**
 * Process defaults for the memory CLI and standalone MCP helpers.
 * Read at the point of use, never at import time. An injected session environment
 * replaces (never overlays) the process defaults, even when it is empty.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveContextFeature, scrubToolBrokerEnv } from '@openclaude/protocol/portable'

type MemoryEnv = Readonly<NodeJS.ProcessEnv>

// Connection-local in shared daemons. Never borrow another caller's rollout.
export function expandedCoreRanking(env: MemoryEnv = process.env): boolean {
  return resolveContextFeature('memory53Ranking', env.OC_CONTEXT_GOVERNANCE)
}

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

// The one-shot CLI and its batch subcommand share the trimmed, nonempty
// fallback. The daemon's legacy session has a different (nullish) contract.
function cliAgentId(env: MemoryEnv): string {
  return env.OPENCLAUDE_AGENT_ID?.trim() || env.OC_AGENT_ID?.trim() || 'main'
}

export function captureMemoryCliLaunch(env: MemoryEnv = process.env) {
  const snapshot = Object.freeze({ ...env })
  return { agentId: cliAgentId(snapshot), env: snapshot }
}

export function readBatchDiscovery(env: MemoryEnv = process.env) {
  return {
    agentId: cliAgentId(env),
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

export const LOCAL_SEMANTIC_ENV = 'OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC'
export const LLM_RERANK_ENV = 'OPENCLAUDE_CORE_MEMORY_LLM_RERANK'
export const LLM_BASE_URL_ENV = 'OPENCLAUDE_CORE_MEMORY_LLM_BASE_URL'
export const LLM_API_KEY_ENV = 'OPENCLAUDE_CORE_MEMORY_LLM_API_KEY'
export const LLM_MODEL_ENV = 'OPENCLAUDE_CORE_MEMORY_LLM_MODEL'
export const LOCAL_TIMEOUT_ENV = 'OPENCLAUDE_CORE_MEMORY_SEMANTIC_TIMEOUT_MS'

function enabled(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

export function localSemanticEnabled(env: MemoryEnv = process.env) {
  return enabled(env[LOCAL_SEMANTIC_ENV])
}

export function localRerankEnabled(env: MemoryEnv = process.env) {
  return enabled(env[LLM_RERANK_ENV])
}

export function localSemanticTimeoutSetting(env: MemoryEnv = process.env) {
  return env[LOCAL_TIMEOUT_ENV]?.trim()
}

export function localRerankSettings(env: MemoryEnv = process.env) {
  const baseUrl = env[LLM_BASE_URL_ENV]?.trim()
  const model = env[LLM_MODEL_ENV]?.trim()
  const apiKey =
    env[LLM_API_KEY_ENV]?.trim() ||
    env.EMBEDDING_API_KEY?.trim() ||
    env.OPENAI_API_KEY?.trim() ||
    ''
  return { baseUrl, model, apiKey }
}

export function semanticMasterBase(env: MemoryEnv = process.env) {
  return env.OPENCLAUDE_V3_MASTER_BASE_URL
}

export function readContainerToken(env: MemoryEnv = process.env): string {
  const file = env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE?.trim()
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim()
    } catch {
      // Match other in-container clients: an unreadable file falls back to the
      // direct execve env rather than disabling a valid authenticated route.
    }
  }
  return env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim() ?? ''
}

// The board accepts only the gateway-issued session, not the CLI's OC fallback.
export function taskSessionKey(env: MemoryEnv = process.env) {
  return (env.OPENCLAUDE_SESSION_KEY ?? '').trim()
}

export function taskAgentId(env: MemoryEnv = process.env) {
  return (env.OPENCLAUDE_AGENT_ID ?? env.OC_AGENT_ID ?? '').trim()
}

export function currentProjectId(env: MemoryEnv = process.env) {
  return env.OPENCLAUDE_PROJECT_ID
}

export function policySessionKey(env: MemoryEnv = process.env) {
  return env.OPENCLAUDE_SESSION_KEY?.trim() || env.OC_SESSION_KEY?.trim()
}

export function telemetrySessionKey(env: MemoryEnv = process.env) {
  return env.OPENCLAUDE_SESSION_KEY || env.OC_SESSION_KEY || null
}

export function delegateCursorWaitSetting(env: MemoryEnv = process.env) {
  return env.OPENCLAUDE_DELEGATE_CURSOR_FAST_WAIT_MS
}

export function delegateMcpBudgetSetting(env: MemoryEnv = process.env) {
  return env.OPENCLAUDE_DELEGATE_MCP_BUDGET_MS
}

export function isSwarmLaunchEnabled(env: MemoryEnv = process.env) {
  return (env.OPENCLAUDE_REMOTE_SWARM_ENABLED ?? '').trim() === '1'
}

export function remoteSwarmCaller(env: MemoryEnv = process.env) {
  return {
    sessionKey: (env.OPENCLAUDE_REMOTE_SWARM_SESSION_KEY || env.OPENCLAUDE_SESSION_KEY || '').trim(),
    callerToken: (env.OPENCLAUDE_REMOTE_SWARM_TOKEN ?? '').trim(),
    member: (env.OPENCLAUDE_REMOTE_SWARM_MEMBER || 'coordinator').trim() || 'coordinator',
  }
}

export function jobRegistrySettings(env: MemoryEnv = process.env) {
  return {
    OC_BASH_REGISTRY_DIR: env.OC_BASH_REGISTRY_DIR,
    OPENCLAUDE_STATE_DIR: env.OPENCLAUDE_STATE_DIR,
    OPENCLAUDE_RUNTIME_DIR: env.OPENCLAUDE_RUNTIME_DIR,
  }
}

export function jobSessionSettings(env: MemoryEnv = process.env) {
  return {
    OC_SESSION_KEY: env.OC_SESSION_KEY,
    OPENCLAUDE_SESSION_KEY: env.OPENCLAUDE_SESSION_KEY,
  }
}

export function skillIdentitySettings(env: MemoryEnv = process.env) {
  return {
    OPENCLAUDE_AGENT_ID: env.OPENCLAUDE_AGENT_ID,
    OC_AGENT_ID: env.OC_AGENT_ID,
    OC_IDENTITY_COMPAT_PROFILE: env.OC_IDENTITY_COMPAT_PROFILE,
    OC_USER_ID: env.OC_USER_ID,
    OPENCLAUDE_PROJECT_ID: env.OPENCLAUDE_PROJECT_ID,
  }
}

export function delegateDeadlineSettings(env: MemoryEnv = process.env) {
  return {
    OPENCLAUDE_DELEGATE_WAIT_POLL_MS: env.OPENCLAUDE_DELEGATE_WAIT_POLL_MS,
    OPENCLAUDE_DELEGATE_CLI_FOREGROUND_BUDGET_MS: env.OPENCLAUDE_DELEGATE_CLI_FOREGROUND_BUDGET_MS,
    OC_BASH_TIMEOUT_MS: env.OC_BASH_TIMEOUT_MS,
    OPENCLAUDE_ENGINE: env.OPENCLAUDE_ENGINE,
    OC_CC5_TOOL_CALL_TIMEOUT_MS: env.OC_CC5_TOOL_CALL_TIMEOUT_MS,
    BASH_DEFAULT_TIMEOUT_MS: env.BASH_DEFAULT_TIMEOUT_MS,
  }
}

export function resolveOcBashRegistryDir(env: NodeJS.ProcessEnv = jobRegistrySettings()): string {
  const explicit = env.OC_BASH_REGISTRY_DIR?.trim()
  if (explicit) return explicit
  const base = env.OPENCLAUDE_STATE_DIR?.trim() || env.OPENCLAUDE_RUNTIME_DIR?.trim() || '/home/agent/.openclaude'
  return join(base, 'run', 'oc-bash-jobs')
}

export function resolveOcBashSessionIdentity(
  env: NodeJS.ProcessEnv = jobSessionSettings(),
  overrideSessionKey?: string,
): { sessionKey: string; sessionId: string } {
  const sessionKey = (overrideSessionKey ?? env.OC_SESSION_KEY ?? env.OPENCLAUDE_SESSION_KEY ?? '').trim()
  if (!sessionKey) return { sessionKey: '', sessionId: '' }
  const lastColon = sessionKey.lastIndexOf(':')
  return { sessionKey, sessionId: lastColon >= 0 ? sessionKey.slice(lastColon + 1) : sessionKey }
}

export function sanitizeEnvRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

/**
 * Bind one manager to its launch environment, not to whichever process happens
 * to be current later. Preserve late reads for session identity and child jobs.
 * No caller receives the ambient mutable object: each child gets its own copy.
 */
export function bindBashJobSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    registryDir: () => resolveOcBashRegistryDir(env),
    sessionIdentity: (override?: string) => resolveOcBashSessionIdentity(env, override),
    childEnvironment: () => sanitizeEnvRecord(env),
  }
}
