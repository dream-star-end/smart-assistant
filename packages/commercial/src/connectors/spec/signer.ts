/**
 * 连接器 Contract 内核 · 签名唯一信任根(RFC §6.1 / §10.1)。
 *
 * 信任根 = 签名(删 DB-only 备选):`exec_contract` 附 `signature/key_id`。历史
 * connector-v1 覆盖 `listingSlug + versionId + kind + specHash + execContractHash +
 * compilerVersion + policyVersion`；plugin-v2 另覆盖固定 scheme marker 与 pluginType。
 * execute/载入必须**验签名 + 覆盖字段与连接/账本一致**,不是信 JSON 里有个字段叫
 * signed。任一覆盖字段被篡改 → verify 必失败。
 *
 * 密钥派生:`HKDF(loadKmsKey(), info='connector-exec-contract-sign-v1')`,派生 key
 * 用后 zeroBuffer。`keyId` 供轮换 —— **仅 contract bytes 不变时可换 keyId 重签**
 * (keyId 不进签名覆盖字节,故重签不改 hash/语义版本,§6.1)。恒定时间比较验签。
 */

// The connector compiler and plugin reviewer share one implementation, including
// the private byte signer. Only typed, versioned records cross this boundary.
export {
  CURRENT_SIGNING_KEY_ID,
  type LegacyConnectorContractSignMeta,
  type ContractSignature,
  type PluginContractSignMetaV2,
  signLegacyConnectorContract,
  verifyLegacyConnectorContract,
  signPluginContractV2,
  verifyPluginContractV2,
} from '../../plugins/contracts/signatures.js'
