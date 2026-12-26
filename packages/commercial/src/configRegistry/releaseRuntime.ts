// Only host-side release controls. Proof checks and all authorization stay in their callers.
export function candidateRuntimeSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    OC_RUNTIME_CHANNEL: env.OC_RUNTIME_CHANNEL,
    OC_SLOT: env.OC_SLOT,
    OC_RUNTIME_RELEASE: env.OC_RUNTIME_RELEASE,
    OC_RUNTIME_RELEASES_ROOT: env.OC_RUNTIME_RELEASES_ROOT,
    OC_RUNTIME_IMAGE_ID: env.OC_RUNTIME_IMAGE_ID,
  }
}

/** Called only after the deployed slot and release manifest proofs have succeeded. */
export function bindVerifiedRuntimeRelease(release: string): void {
  process.env.OC_RUNTIME_RELEASE = release
}

/** A verified hot-refresh updates the process and any independent supervisor environment. */
export function publishVerifiedPlatformBundle(path: string, supervisor?: NodeJS.ProcessEnv): void {
  process.env.OC_PLATFORM_BUNDLE = path
  if (supervisor && supervisor !== process.env) supervisor.OC_PLATFORM_BUNDLE = path
}

// The CLI path is bound at handler creation. Enablement and UID checks stay live.
export function releaseCliSetting(env: NodeJS.ProcessEnv = process.env) {
  return env.OC_V5_RELEASE_BRIDGE_CLI
}

export function releaseBridgeEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.OC_V5_RELEASE_BRIDGE_ENABLED === '1'
}

export function releaseAllowedUids(env: NodeJS.ProcessEnv = process.env) {
  return env.OC_V5_RELEASE_BRIDGE_ALLOWED_UIDS?.trim()
}
