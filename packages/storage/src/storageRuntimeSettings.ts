/**
 * Narrow, call-time settings for the storage filesystem and feature switches.
 * No storage imports or import-time snapshots: paths.ts alone fixes HOME on load.
 */
export function liveSessionsHomeOverride(): string | undefined {
  return process.env.OPENCLAUDE_HOME
}

export function storagePolicyHomes() {
  return {
    OC_MEMORY_POLICY_HOME: process.env.OC_MEMORY_POLICY_HOME,
    OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME,
    HOME: process.env.HOME,
  }
}

/** Subprocess allowlists: resolve tools at invocation time, never inherit credentials.
 * Only PDF splitters need the user profile for installed modules and resources. */
export function mediaProbeEnvironment(env: Readonly<NodeJS.ProcessEnv> = process.env) {
  return { PATH: env.PATH }
}

export function pdfSplitEnvironment(env: Readonly<NodeJS.ProcessEnv> = process.env) {
  return { ...mediaProbeEnvironment(env), HOME: env.HOME }
}

export function managedRuntimeFlag(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_MANAGED_AGENT_RUNTIME === '1'
}

// The supervisor reserves this existing deployment identity for selfhost
// containers. Never accept a mode from a client request or a proposed skill.
export function unifiedSkillLearning(): boolean {
  return process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS === '1'
}

export function pgSessionStoreRequested(): boolean {
  return process.env.OC_SESSIONS_STORE?.trim().toLowerCase() === 'pg'
}

export function identityCompatProfileSetting(): string | undefined {
  return process.env.OC_IDENTITY_COMPAT_PROFILE
}

export function clawhubRegistrySetting(): string | undefined {
  return process.env.CLAWHUB_REGISTRY
}

export function defaultProjectWorkspace(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OPENCLAUDE_DEFAULT_WORKSPACE?.trim()
}

export const PROJECT_CONTEXT_FLAG = 'OC_PROJECT_CONTEXT'

export function isProjectContextEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PROJECT_CONTEXT_FLAG] ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

/**
 * P5a: the project_search agent tool plus the adaptive pinned-files budget in
 * the PROJECT slot. Only effective when project context itself is on.
 */
export const PROJECT_SEARCH_FLAG = 'OC_P5_PROJECT_SEARCH'

export function isProjectSearchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isProjectContextEnabled(env)) return false
  const v = (env[PROJECT_SEARCH_FLAG] ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

/**
 * Resolve the platform baseline skills dir from the environment.
 * Only the explicit `OPENCLAUDE_BASELINE_SKILLS_DIR` env is honored.
 */
export function resolveBaselineSkillsDirFromEnv(): string | undefined {
  const raw = process.env.OPENCLAUDE_BASELINE_SKILLS_DIR
  if (!raw || raw.trim() === '') return undefined
  return raw.trim()
}

/**
 * The default/generalist agent id — agents.yaml `default` (universally 'main' in
 * v5; users can't change it). Env override hook for a future non-'main' default.
 */
export function resolveDefaultAgentId(): string {
  return process.env.OPENCLAUDE_DEFAULT_AGENT_ID?.trim() || 'main'
}
