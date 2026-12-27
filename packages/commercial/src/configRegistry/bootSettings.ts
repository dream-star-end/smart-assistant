/** Runtime-only inputs. Preserve the assembly point's read order and raw strings;
 * boot checks and the choice to start a service remain with the bootstrapper. */
export function egressDrainMs(env: NodeJS.ProcessEnv = process.env): number {
  return Number(env.EGRESS_DRAIN_MS ?? 30 * 60_000)
}

export function markEgressProcess(): void {
  process.env.OC_EGRESS_PROCESS = '1'
}

export function systemdInvocationId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.INVOCATION_ID
}

export function egressListenSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    get OC_EGRESS_SLOT() { return env.OC_EGRESS_SLOT },
    get LISTEN_PID() { return env.LISTEN_PID },
    get LISTEN_FDS() { return env.LISTEN_FDS },
  }
}

export function hasHttpProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy)
}

export function isEgressSplitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_EGRESS_SPLIT === '1'
}

export function platformRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_PLATFORM_ROOT
}

/** Boot retains its legacy unset-channel fallback. Validation belongs to the
 * channel guards, not to the marketplace display selector. */
export function commercialBootChannel(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_RUNTIME_CHANNEL?.trim() || 'v3'
}

export function autoMigrateSetting(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.COMMERCIAL_AUTO_MIGRATE
}

export function baselineServerSettings(env: NodeJS.ProcessEnv = process.env) {
  // Keep lookup inside the baseline server's guarded startup block.
  return { get OC_V3_CCB_BASELINE_DIR() { return env.OC_V3_CCB_BASELINE_DIR } }
}

/** Project only the inputs of the legacy/follower startup guard. Lazy reads keep
 * v3 startup independent of v5 settings and avoid touching split-only values
 * on the non-split path. The guard itself owns all validation and errors. */
export function followerGuardSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    get AGENT_IMAGE() { return env.AGENT_IMAGE },
    get WECHAT_BROKER_ENABLED() { return env.WECHAT_BROKER_ENABLED },
    get INTERNAL_PROXY_BIND() { return env.INTERNAL_PROXY_BIND },
    get INTERNAL_PROXY_PORT() { return env.INTERNAL_PROXY_PORT },
    get OC_EGRESS_SPLIT() { return env.OC_EGRESS_SPLIT },
    get INTERNAL_CONTROL_BIND() { return env.INTERNAL_CONTROL_BIND },
    get INTERNAL_CONTROL_PORT() { return env.INTERNAL_CONTROL_PORT },
    get OC_EGRESS_SECRET() { return env.OC_EGRESS_SECRET },
  }
}

/** Decoding/length checks and buffer disposal stay with the key loader.
 * An explicit environment is a complete replacement, never an overlay. */
export function kmsKeySource(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OPENCLAUDE_KMS_KEY
}
