// Shared connection record identity for connector and managed-browser accounts.
// The provider owns canonicalization; only the index and envelope binding are shared.
import { hkdfSha256Key, hmacSha256HexUtf8 } from './digest.js'
import { loadKmsKey, zeroBuffer } from './keys.js'

/** AAD 公式一:`conn:{aad_seed}:{user_id}:{provider}`(设计 §2)。 */
export function connectionAad(aadSeed: string, userId: number, provider: string): Buffer {
  return Buffer.from(`conn:${aadSeed}:${userId}:${provider}`, 'utf8')
}

const ACCOUNT_INDEX_INFO = 'connector-account-index-v1'

/**
 * account_key = HMAC-SHA256(identity, key=HKDF(KMS,'connector-account-index-v1'))
 * → 64 hex 字符(表 CHECK 16..128 ✓)。确定性索引:同账号重绑撞唯一索引 → rebind。
 */
export function computeAccountKey(identity: string, env?: NodeJS.ProcessEnv): string {
  const kms = loadKmsKey(env)
  try {
    const derived = hkdfSha256Key(kms, ACCOUNT_INDEX_INFO)
    try {
      return hmacSha256HexUtf8(derived, identity)
    } finally {
      zeroBuffer(derived)
    }
  } finally {
    zeroBuffer(kms)
  }
}
