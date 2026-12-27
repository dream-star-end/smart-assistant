import { homedir } from "node:os";
import { join } from "node:path";

/** Capture at process module load, like the filesystem store. Explicit blank
 * HOME overrides remain valid; manifest overrides do not relocate the nonce. */
const storeRoot = process.env.OPENCLAUDE_HOME ?? join(homedir(), ".openclaude");

export function sessionAuthorityFiles() {
  return {
    manifest: join(storeRoot, "sessions-store-authority.json"),
    nonce: join(storeRoot, "sessions-disaster-nonce.json"),
  };
}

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
