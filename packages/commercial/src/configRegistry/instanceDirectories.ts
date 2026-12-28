/**
 * OCV5-1166 U5 — instance directory roots shared by state / log / runtime-socket defaults.
 *
 * Defaults keep the existing on-host layout (`/var/lib|/var/log|/run/openclaude-v5-selfhost`) so
 * deployed instances are unaffected; any instance can relocate them with the L0 env keys
 * `OC_STATE_DIR`, `OC_LOG_DIR` and `OC_RUN_DIR` (registered in ConfigRegistry as L0 anchors).
 * Pure: no I/O, no imports.
 */

export const DEFAULT_INSTANCE_STATE_DIR = '/var/lib/openclaude-v5-selfhost'
export const DEFAULT_INSTANCE_LOG_DIR = '/var/log/openclaude-v5-selfhost'
export const DEFAULT_INSTANCE_RUN_DIR = '/run/openclaude-v5-selfhost'

function root(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim()
  if (!trimmed || !trimmed.startsWith('/')) return fallback
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : fallback
}

export function instanceStateDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return root(env.OC_STATE_DIR, DEFAULT_INSTANCE_STATE_DIR)
}

export function instanceLogDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return root(env.OC_LOG_DIR, DEFAULT_INSTANCE_LOG_DIR)
}

export function instanceRunDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return root(env.OC_RUN_DIR, DEFAULT_INSTANCE_RUN_DIR)
}

/** Lazily resolve default Harbor artifact & index directory from env or fallback. */
export function resolveDefaultHarborArtifactDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env.OC_RSI_HARBOR_ARTIFACT_DIR?.trim() || '/opt/openclaude/var/rsi-harbor'
}

/** Read once by the commercial logger before the registry is ready. */
export function initialCommercialLogLevel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.LOG_LEVEL
}

/** Limit ambient reads to the identity proof. Caller-supplied signals remain authoritative. */
export function hostFlavorInputs(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    OC_SELFHOST_ENGINE_LOCAL_TURNS: env.OC_SELFHOST_ENGINE_LOCAL_TURNS,
    SELFHOST_CURSOR_EGRESS: env.SELFHOST_CURSOR_EGRESS,
    OC_SELFHOST_CURSOR_EGRESS: env.OC_SELFHOST_CURSOR_EGRESS,
    PGOPTIONS: env.PGOPTIONS,
    DATABASE_URL: env.DATABASE_URL,
  }
}
