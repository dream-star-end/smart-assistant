// Shared frame contract. Only the existing authority consumer verifies a descriptor.
// The per-frame identity must be the same for ingress and the later execution path.
import { AUTHORITY_TTL_MS } from '@openclaude/protocol'
import type { ConnectionAuthorityContext, ModelAuthorityConsumer, TurnExecutionDescriptor } from '../modelAuthority.js'
export { MODEL_AUTHORITY_FIELD } from '@openclaude/protocol'

export type AuthorityRejectCode =
  /** 帧上没有 `__oc_model_authority`(且本进程要求必须有)。 */
  | 'missing'
  /** protocol 层拒(结构/版本/kind/签名/过期/lease 绑定不符)。 */
  | 'bad_shape'
  | 'unknown_key'
  | 'verify_fail'
  | 'expired'
  | 'lease_mismatch'
  /** authorityTurnId 在活跃 TTL 内重复出现。 */
  | 'replay'
  /** replay cache 满且全为活跃条目 —— 宁可拒服务也不放过重放(R3-M10)。 */
  | 'replay_cache_full'
  /** connectionChallenge != 本连接现铸值(跨连接复用 / gateway 重启后的旧 envelope)。 */
  | 'challenge_mismatch'
  /** securityEpoch < 本进程已见最大值(安全撤销后的旧签名回滚)。 */
  | 'epoch_regressed'
  /** uid / containerId != 本容器 env 身份。 */
  | 'identity_mismatch'
  /** descriptor.canonicalModel != frame.model。 */
  | 'model_mismatch'
  /** codex 的 server-owned requestId 未被签名 descriptor 同值绑定。 */
  | 'billing_request_mismatch'
  /** capabilitySchemaVersion > 本进程上限。 */
  | 'unknown_capability_version'
  /** 本进程没有 keyring / 容器身份 env —— 无法验签,fail-closed。 */
  | 'not_configured'

/** 结构化拒帧 —— 调用方按 code 分流(日志/告警/error 帧),禁止靠 message 判定。 */
export class AuthorityRejected extends Error {
  readonly code: AuthorityRejectCode

  constructor(code: AuthorityRejectCode, message: string) {
    super(message)
    this.name = 'AuthorityRejected'
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// descriptor 的 turn 级挂载(WeakMap,**不是** frame 上的私有字段)
// ---------------------------------------------------------------------------

/**
 * frame → descriptor 的旁路挂载。
 *
 * **为什么必须是 WeakMap 而不是 `frame._modelAuthority`**:inbound frame 是 `JSON.parse`
 * 出来的用户输入。任何写在 frame 上的属性(哪怕带下划线前缀)都可以被客户端在 wire 上
 * 伪造出来 —— 除非每个入口都记得覆写/删除它。WeakMap 的 key 是**对象引用**,wire 上
 * 根本无法表达,伪造面为 0。签名字段 `__oc_model_authority` 本身则在每个入口被无条件 strip。
 */
const authorityByFrame = new WeakMap<object, TurnExecutionDescriptor>()

export function attachTurnAuthority(frame: object, descriptor: TurnExecutionDescriptor): void {
  authorityByFrame.set(frame, descriptor)
}

/** 该 frame 的执行权威(无 = 本地路径 / flag 未开 → 调用方回落 baked 判定)。 */
export function getTurnAuthority(frame: object | null | undefined): TurnExecutionDescriptor | undefined {
  if (!frame || typeof frame !== 'object') return undefined
  return authorityByFrame.get(frame)
}

/** 容器 attestation 帧的 type(bridge 拦截消费,**绝不**透传给浏览器)。 */
export const CONTAINER_ATTEST_FRAME_TYPE = 'outbound.control.container_attest'

/** attestation 帧形状(bridge 侧同构解析;两侧各自持有,由测试锁 parity)。 */
export interface ContainerAttestFrame {
  type: typeof CONTAINER_ATTEST_FRAME_TYPE
  capabilities: string[]
  connectionChallenge: string
  containerId: number | null
  /** authority TTL,供 bridge 观测(不参与判定)。 */
  authorityTtlMs: number
  /**
   * 本容器 env keyring 的 keyId 集合(字典序)+ 指纹 —— **轮换五步步骤② 的数据源**。
   *
   * master 的 census(commercial/ws/authorityKeyCensus.ts)按连接汇总这两个字段,回答
   * 「全部在跑容器是否都已认得新公钥」;为 true 才允许切私钥(步③)。
   * 公钥/keyId 都是公开材料,上报不泄漏秘密。
   *
   * bridge 侧对**缺席**这两个字段的旧容器按 `keyIdsUnknown` 记账,覆盖判定一律算"不覆盖"
   * (fail-closed:不知道 ≠ 认得)。
   */
  keyIds: string[]
  keyringFingerprint: string
}

export function buildContainerAttestFrame(
  consumer: ModelAuthorityConsumer,
  conn: ConnectionAuthorityContext,
  containerId: number | null,
): ContainerAttestFrame {
  return {
    type: CONTAINER_ATTEST_FRAME_TYPE,
    capabilities: consumer.capabilities(),
    connectionChallenge: conn.challenge,
    containerId,
    authorityTtlMs: AUTHORITY_TTL_MS,
    keyIds: consumer.keyIds(),
    keyringFingerprint: consumer.keyringFingerprint(),
  }
}
