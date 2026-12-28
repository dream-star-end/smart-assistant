/**
 * Platform OpenAI key for non-chat auxiliary workloads (voice transcription,
 * fallback embeddings, content moderation).
 *
 * Isolation priority:
 *   1. Dedicated `pool_api_keys(service='platform-openai')` — physically
 *      isolated from normal chat agents and External Developer API GPT/Codex
 *      inference (`codexDriver`, which only queries `service='openai'`). Once
 *      `platform-openai` has any member row (active, disabled, or cooling), it
 *      is the strict authority and never falls through to `openai` or
 *      `OPENAI_API_KEY`.
 *   2. Legacy `pool_api_keys(service='openai')` when `platform-openai` has no
 *      members (preserves backwards compatibility).
 *   3. `OPENAI_API_KEY` env fallback when neither pool holds any members.
 *
 * Lookup failures mean "not configured". The key is never logged.
 */
import { openAiFallbackReader } from "../configRegistry/integrationSettings.js";
import { currentApiKeySelection, requireApiKeySelection } from "../types/platformApiKeys.js";

export const OPENAI_PLATFORM_POOL_SERVICE = "platform-openai";
export const OPENAI_LEGACY_POOL_SERVICE = "openai";

const TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 64;

const cache = new Map<string, { key: string; at: number }>();

function cleanKey(value: string | null | undefined): string {
  const key = (value ?? "").trim();
  if (!key || /[\r\n\0]/.test(key)) return "";
  return key;
}

function setCachedKey(sticky: string, key: string, at: number): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(sticky)) {
    cache.clear();
  }
  cache.set(sticky, { key, at });
}

export interface OpenAiPlatformKeyDeps {
  shouldQuery?: (service: string) => boolean;
  hasMembers?: (service: string) => boolean;
  selectKey?: (service: string, sticky: string) => Promise<{ apiKey?: string | null } | null>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export function resetOpenAiPlatformKeyCacheForTests(): void {
  cache.clear();
}

async function queryPoolService(
  service: string,
  sticky: string,
  shouldQuery: (service: string) => boolean,
  hasMembers: (service: string) => boolean,
  selectKey: (service: string, sticky: string) => Promise<{ apiKey?: string | null } | null>,
): Promise<{ owned: boolean; key: string | null }> {
  if (!shouldQuery(service)) return { owned: false, key: null };
  let pooled = "";
  try {
    const selected = await selectKey(service, sticky);
    pooled = cleanKey(selected?.apiKey);
  } catch {
    pooled = "";
  }
  // After selectApiKey the snapshot is fresh. A pool that holds rows for this
  // service owns the decision, including "none usable" after an admin disable.
  if (hasMembers(service)) {
    return { owned: true, key: pooled || null };
  }
  if (pooled) {
    return { owned: true, key: pooled };
  }
  return { owned: false, key: null };
}

export async function selectOpenAiPlatformKey(
  sticky = "openai-platform",
  deps?: OpenAiPlatformKeyDeps,
): Promise<string | null> {
  // No published selection means no snapshot: match the account owner's pre-prime gate.
  const shouldQuery = deps?.shouldQuery ?? ((service) => currentApiKeySelection()?.shouldQuery(service) ?? false);
  const hasMembers = deps?.hasMembers ?? ((service) => currentApiKeySelection()?.hasMembers(service) ?? false);
  const selectKey = deps?.selectKey ?? ((service, key) => requireApiKeySelection().selectKey(service, key));
  const now = (deps?.now ?? Date.now)();
  const readFallback = openAiFallbackReader(deps?.env ?? undefined);

  const hit = cache.get(sticky);
  if (hit && now - hit.at < TTL_MS) return hit.key;

  for (const service of [OPENAI_PLATFORM_POOL_SERVICE, OPENAI_LEGACY_POOL_SERVICE]) {
    const res = await queryPoolService(service, sticky, shouldQuery, hasMembers, selectKey);
    if (res.owned) {
      if (res.key) setCachedKey(sticky, res.key, now);
      else cache.delete(sticky);
      return res.key;
    }
  }

  const envKey = cleanKey(readFallback()) || null;
  if (envKey) setCachedKey(sticky, envKey, now);
  else cache.delete(sticky);
  return envKey;
}
