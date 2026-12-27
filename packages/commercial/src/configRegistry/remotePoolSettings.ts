/** Directory names and optional public key only. No private material or filesystem access.
 * Keep each fallback lazy: explicit input and existing per-host files take priority. */
export function remotePoolKeyDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_REMOTE_POOL_SSH_KEY_DIR?.trim() || '/etc/openclaude/remote-pool-keys'
}

export function remotePoolPublicKeyOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_REMOTE_POOL_SSH_PUBLIC_KEY?.trim()
}

export function remotePoolIdentityPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_REMOTE_POOL_SSH_IDENTITY_FILE?.trim()
}

/** Empty strings are invalid; leave the explicit diagnostic to the cutover workflow. */
export function remoteCutoverDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_REMOTE_CUTOVER_SNAPSHOT_DIR ?? '/var/lib/openclaude/remote-driver-cutover'
}
