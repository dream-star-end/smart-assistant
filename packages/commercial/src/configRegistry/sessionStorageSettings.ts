/** Non-secret paths and raw migration intent. No database access or choice of storage authority. */
export function sessionManifestPathOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_SESSIONS_MANIFEST_PATH?.trim();
}

export function sessionStoreIntent(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_SESSIONS_STORE;
}

export function legacyMasterHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_V3_MASTER_HOME ?? "/root/.openclaude";
}
