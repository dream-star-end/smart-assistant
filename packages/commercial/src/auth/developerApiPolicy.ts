/**
 * Runtime access policy for the Developer API (`/api/me/api-keys*` + external `/api/v1/*`, `/api/v1beta/*`, `/api/anthropic/*`).
 *
 * Precedence:
 *   1. Explicit `OC_DEVELOPER_API_PUBLIC` env var (`1|true|on` → true, `0|false|off` → false).
 *   2. Explicit `opts.isSelfhost` boolean when provided.
 *   3. Process-wide runtime flavor set during boot via `setRuntimeDeveloperApiFlavor(isSelfhost)`.
 *   4. Default: `false` (admin-only gate on commercial deployments unless explicitly opened).
 */

let runtimeIsSelfhost: boolean | undefined

export function setRuntimeDeveloperApiFlavor(isSelfhost: boolean): void {
  runtimeIsSelfhost = isSelfhost
}

export function getRuntimeDeveloperApiFlavor(): boolean | undefined {
  return runtimeIsSelfhost
}

/** Tests only: clear the process-wide runtime flavor override. */
export function _resetRuntimeDeveloperApiFlavorForTests(): void {
  runtimeIsSelfhost = undefined
}

function parseBoolEnv(raw: string | undefined): boolean | null {
  if (raw === undefined) return null
  const norm = raw.trim().toLowerCase()
  if (norm === '1' || norm === 'true' || norm === 'on') return true
  if (norm === '0' || norm === 'false' || norm === 'off') return false
  return null
}

export function isDeveloperApiPublic(opts?: {
  isSelfhost?: boolean
  env?: NodeJS.ProcessEnv
}): boolean {
  const env = opts?.env ?? process.env
  const envOverride = parseBoolEnv(env.OC_DEVELOPER_API_PUBLIC)
  if (envOverride !== null) {
    return envOverride
  }
  const isSelfhost = opts?.isSelfhost !== undefined ? opts.isSelfhost : runtimeIsSelfhost
  return isSelfhost === true
}
