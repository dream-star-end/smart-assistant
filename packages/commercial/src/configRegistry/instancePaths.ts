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

export function instanceStatePath(rel: string, env?: Readonly<Record<string, string | undefined>>): string {
  return `${instanceStateDir(env)}/${rel}`
}

export function instanceLogPath(rel: string, env?: Readonly<Record<string, string | undefined>>): string {
  return `${instanceLogDir(env)}/${rel}`
}

export function instanceRunPath(rel: string, env?: Readonly<Record<string, string | undefined>>): string {
  return `${instanceRunDir(env)}/${rel}`
}
