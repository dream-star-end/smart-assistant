import { decryptToBuffer } from "./aead.js";
import { loadKmsKey, zeroBuffer } from "./keys.js";

/** 允许的 secret 名(白名单;拒任意名防注入垃圾键)。 */
export const RESEARCH_SECRET_NAMES = [
  "s2ApiKey",
  "mineruApiKey",
  "mistralApiKey",
  "embedApiKey",
  "qdrantApiKey",
  /** ADS API token(R5 Phase B:oc-cite ads:<bibcode> 回查/导出;用户级=Phase C)。 */
  "adsApiToken",
] as const;
export type ResearchSecretName = (typeof RESEARCH_SECRET_NAMES)[number]

export type ResearchSecrets = Partial<Record<ResearchSecretName, string>>

export function isSecretName(n: string): n is ResearchSecretName {
  return (RESEARCH_SECRET_NAMES as readonly string[]).includes(n);
}

export function decryptSecrets(ct: Buffer | null, nonce: Buffer | null): ResearchSecrets {
  if (ct === null || nonce === null) return {};
  const key = loadKmsKey();
  try {
    const pt = decryptToBuffer(ct, nonce, key);
    try {
      const obj = JSON.parse(pt.toString("utf8")) as Record<string, unknown>;
      const out: ResearchSecrets = {};
      for (const [k, v] of Object.entries(obj)) {
        if (isSecretName(k) && typeof v === "string" && v.length > 0) out[k] = v;
      }
      return out;
    } finally {
      zeroBuffer(pt);
    }
  } finally {
    zeroBuffer(key);
  }
}

// Resolve the encrypted row only when the requesting service needs a secret.
// No handle, plaintext, derived key or promise is retained between requests.
export async function readResearchSecrets(
  load: () => Promise<{ secret_ct: Buffer | null; secret_nonce: Buffer | null }>,
): Promise<ResearchSecrets> {
  const row = await load();
  return decryptSecrets(row.secret_ct, row.secret_nonce);
}
