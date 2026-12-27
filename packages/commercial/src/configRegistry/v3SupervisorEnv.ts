/**
 * L2 `platform-config` readers for V3/V5 container supervisor environment variables.
 * Evaluates `env` (default live `process.env`) on each call without module-load freezing.
 * Pure: zero I/O, zero runtime imports.
 */

type Env = NodeJS.ProcessEnv

export const V3_OBSERVABILITY_CONTAINER_ENV_KEYS = [
  'OC_LOCAL_OBSERVABILITY_RETENTION',
  'OC_LOCAL_EVENT_RETENTION_DAYS',
  'OC_LOCAL_USAGE_RETENTION_DAYS',
  'OC_REDACT_TOOL_EVENT_PREVIEWS',
] as const

function trimmedOrDefault(raw: string | undefined, defaultDir: string): string {
  return raw == null || raw.trim() === '' ? defaultDir : raw.trim()
}

/** Live `process.env` accessor for supervisor passthrough helpers and default params. */
export function getV3SupervisorProcessEnv(): Env {
  return process.env
}

export function readV3CodexContainerDir(defaultDir: string, env: Env = process.env): string {
  return trimmedOrDefault(env.OC_V3_CODEX_CONTAINER_DIR, defaultDir)
}

export function readV3CcbBaselineDir(defaultDir: string, env: Env = process.env): string {
  return trimmedOrDefault(env.OC_V3_CCB_BASELINE_DIR, defaultDir)
}

export function readV3CcbBaselineOptional(env: Env = process.env): boolean {
  const raw = env.OC_V3_CCB_BASELINE_OPTIONAL?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

export function readV3ResourceLimitRawEnv(env: Env = process.env) {
  return {
    memoryMb: env.OC_V3_MEMORY_MB,
    cpus: env.OC_V3_CPUS,
    pidsLimit: env.OC_V3_PIDS_LIMIT,
  }
}

export function readV3PlatformBundleOptional(env: Env = process.env): boolean {
  return env.OC_PLATFORM_BUNDLE_OPTIONAL?.trim() === '1'
}

export function readV3RuntimeSymlinkMount(env: Env = process.env): boolean | undefined {
  const raw = env.OC_RUNTIME_SYMLINK_MOUNT?.trim().toLowerCase()
  if (!raw) return undefined
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false
  return undefined
}

export function readV3ImageGuardRaw(env: Env = process.env): string | undefined {
  return env.OC_V3_IMAGE_GUARD
}

export function readV3MasterFeatureFlagContainerEnv(env: Env = process.env): string[] {
  const out: string[] = []
  if (isToolFailureAuditEnabled(env)) out.push('OC_TOOL_FAILURE_AUDIT=1')
  if (env.OC_PROJECT_CONTEXT === '1') out.push('OC_PROJECT_CONTEXT=1')
  if (['1', 'true', 'yes', 'on'].includes((env.OC_P5_PROJECT_SEARCH ?? '').trim().toLowerCase())) {
    out.push('OC_P5_PROJECT_SEARCH=1')
  }
  if (env.OC_RESEARCH_WORKSPACE === '1') out.push('OC_RESEARCH_WORKSPACE=1')
  return out
}

export function readV3ObservabilityContainerEnv(env: Env = process.env): string[] {
  const out: string[] = []
  for (const key of V3_OBSERVABILITY_CONTAINER_ENV_KEYS) {
    const value = env[key]
    if (value && /^[0-9]+$/.test(value)) out.push(`${key}=${value}`)
  }
  return out
}

export function readV3MarketSkillUsageEnvEntry(env: Env = process.env): string {
  return isSkillUsageEnabled(env) ? 'OC_MARKET_SKILL_USAGE=1' : 'OC_MARKET_SKILL_USAGE=0'
}

export function readV3TransportProxyRawEnv(env: Env = process.env) {
  return {
    proxyUrl: env.OC_CLAUDE_CODE_HTTPS_PROXY,
    noProxy: env.NO_PROXY,
    userTz: env.OC_USER_TZ,
  }
}

export function isV3LosslessTurnTapeRuntimeBatchingEnabled(env: Env = process.env): boolean {
  const raw = env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'on'
}

export function readV5CursorAuthRawEnv(env: Env = process.env) {
  return {
    credentialUids: env.OC_V5_CURSOR_CREDENTIAL_UIDS,
    ownerUid: env.OC_V5_CURSOR_OWNER_UID,
    authDir: env.OC_V5_CURSOR_AUTH_DIR,
  }
}

export function readV3ModelAuthorityRawEnv(env: Env = process.env) {
  return {
    selfhostEngineLocalTurns: env.OC_SELFHOST_ENGINE_LOCAL_TURNS,
    advisorOpenEnginesRaw: env.OC_ADVISOR_OPEN_ENGINES,
  }
}

export function readV3QmdModelDirRaw(env: Env = process.env): string | undefined {
  return env.OPENCLAUDE_QMD_MODEL_DIR
}

export function isSkillUsageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_MARKET_SKILL_USAGE !== '0'
}

export function isToolFailureAuditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_TOOL_FAILURE_AUDIT === '1'
}

export function isModelAuthorityEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_MODEL_AUTHORITY === "1";
}
