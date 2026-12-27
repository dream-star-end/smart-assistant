/** One contract signing key ring, shared by historical connector and plugin-v2 records. */
import type { MarketplacePluginType } from '@openclaude/protocol'
import { hkdfSha256Key, timingSafeHexEqual } from '../../crypto/digest.js'
import { hmacSha256HexBytes } from '../../crypto/requestDigest.js'
import { loadKmsKey, zeroBuffer } from '../../crypto/keys.js'
import { canonicalBytes } from './artifactDigest.js'
import { ConnectorSpecError } from './verification.js'

/** keyId → HKDF info(轮换:新 keyId 追加新 info;旧 keyId 仍可验历史签名)。 */
const KEY_INFOS: Readonly<Record<string, string>> = {
  v1: 'connector-exec-contract-sign-v1',
}
export const CURRENT_SIGNING_KEY_ID = 'v1'

/**
 * 签名覆盖字段(canonical 顺序无关;这些字段任一变 → 签名变)。
 * `kind` 是 **DB 事实**(join listing 读到,不是硬编码常量,P0-2):签名/验签都用
 * DB 读到的真实 kind,listing.kind 被篡改则验签必失败。
 */
export interface LegacyConnectorContractSignMeta {
  listingSlug: string
  versionId: number
  kind: string
  specHash: string
  execContractHash: string
  compilerVersion: number
  policyVersion: number
}

export interface PluginContractSignMetaV2 extends LegacyConnectorContractSignMeta {
  pluginType: MarketplacePluginType
}

function deriveSignKey(keyId: string, env?: NodeJS.ProcessEnv): Buffer {
  const info = KEY_INFOS[keyId]
  if (!info) {
    throw new ConnectorSpecError('SIGNATURE_INVALID', `unknown signing keyId: ${keyId}`)
  }
  const kms = loadKmsKey(env)
  try {
    return hkdfSha256Key(kms, info)
  } finally {
    zeroBuffer(kms)
  }
}

/** 覆盖字段的 canonical bytes(签名的输入)。keyId **不**在其中(允许重签换 keyId)。 */
function legacyConnectorSignBytes(meta: LegacyConnectorContractSignMeta): Buffer {
  return canonicalBytes({
    listingSlug: meta.listingSlug,
    versionId: meta.versionId,
    kind: meta.kind,
    specHash: meta.specHash,
    execContractHash: meta.execContractHash,
    compilerVersion: meta.compilerVersion,
    policyVersion: meta.policyVersion,
  })
}

function pluginV2SignBytes(meta: PluginContractSignMetaV2): Buffer {
  return canonicalBytes({
    signatureScheme: 'plugin-v2',
    pluginType: meta.pluginType,
    listingSlug: meta.listingSlug,
    versionId: meta.versionId,
    kind: meta.kind,
    specHash: meta.specHash,
    execContractHash: meta.execContractHash,
    compilerVersion: meta.compilerVersion,
    policyVersion: meta.policyVersion,
  })
}

function hmacHex(bytes: Buffer, keyId: string, env?: NodeJS.ProcessEnv): string {
  const key = deriveSignKey(keyId, env)
  try {
    return hmacSha256HexBytes(key, bytes)
  } finally {
    zeroBuffer(key)
  }
}

export interface ContractSignature {
  signature: string // HMAC-SHA256 hex
  keyId: string
}

function signContractBytes(
  bytes: Buffer,
  keyId: string,
  env?: NodeJS.ProcessEnv,
): ContractSignature {
  return { signature: hmacHex(bytes, keyId, env), keyId }
}

function verifyContractBytes(
  encode: () => Buffer,
  signature: string,
  keyId: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (!KEY_INFOS[keyId]) return false
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false
  try {
    return timingSafeHexEqual(signature, hmacHex(encode(), keyId, env))
  } catch {
    return false
  }
}

/** 用当前(或指定)signing key 写历史 connector-v1 签名。 */
export function signLegacyConnectorContract(
  meta: LegacyConnectorContractSignMeta,
  opts: { keyId?: string; env?: NodeJS.ProcessEnv } = {},
): ContractSignature {
  const keyId = opts.keyId ?? CURRENT_SIGNING_KEY_ID
  const env = opts.env ?? undefined
  return signContractBytes(legacyConnectorSignBytes(meta), keyId, env)
}

/**
 * 恒定时间验签。任一覆盖字段(specHash/execContractHash/policyVersion/versionId/
 * listingSlug/compilerVersion/kind)或 signature 被篡改 → false。未知 keyId → false。
 */
export function verifyLegacyConnectorContract(
  meta: LegacyConnectorContractSignMeta,
  signature: string,
  keyId: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  return verifyContractBytes(() => legacyConnectorSignBytes(meta), signature, keyId, env)
}

/**
 * Plugin v2 binds the public Plugin subtype and an explicit scheme marker into
 * the signed bytes. It is read-compatible in this release, but its production
 * writer remains gated until this release becomes the rollback floor.
 */
export function signPluginContractV2(
  meta: PluginContractSignMetaV2,
  opts: { keyId?: string; env?: NodeJS.ProcessEnv } = {},
): ContractSignature {
  const keyId = opts.keyId ?? CURRENT_SIGNING_KEY_ID
  const env = opts.env ?? undefined
  return signContractBytes(pluginV2SignBytes(meta), keyId, env)
}

export function verifyPluginContractV2(
  meta: PluginContractSignMetaV2,
  signature: string,
  keyId: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  return verifyContractBytes(() => pluginV2SignBytes(meta), signature, keyId, env)
}
