/**
 * Runtime access policy for the Developer API (`/api/me/api-keys*` + external `/api/v1/*`, `/api/v1beta/*`, `/api/anthropic/*`).
 *
 * OCV5-1166: ConfigRegistry key `developer_api_public` (DB override > `OC_DEVELOPER_API_PUBLIC` env) is authoritative.
 * Legacy fallback while the key is unset (deprecated, kept for compatibility):
 *   1. Explicit `opts.isSelfhost` boolean when provided.
 *   2. Process-wide runtime flavor set during boot via `setRuntimeDeveloperApiFlavor(isSelfhost)`.
 *   3. Default: `false` (admin-only gate unless explicitly opened).
 */

import { resolveConfigWithLegacy } from '../configRegistry/index.js'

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

export function isDeveloperApiPublic(opts?: {
  isSelfhost?: boolean
  env?: NodeJS.ProcessEnv
}): boolean {
  return resolveConfigWithLegacy<boolean>(
    'developer_api_public',
    () => {
      const legacy = opts?.isSelfhost !== undefined ? opts.isSelfhost : runtimeIsSelfhost
      return legacy === true ? true : undefined
    },
    { env: opts?.env },
  )
}
