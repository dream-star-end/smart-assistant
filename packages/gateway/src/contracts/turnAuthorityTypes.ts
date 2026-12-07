/**
 * Leaf type contract for signed bridge-turn model authority (`TurnModelAuthority`).
 *
 * Strictly zero internal imports (only `@openclaude/protocol`) so both
 * `subprocessSpawnConfig.ts` and `cc5BridgePort.ts` can share it without
 * creating a full-import cycle.
 */
import type { RemoteExecutionBackend } from '@openclaude/protocol'

export interface CcbExecutionDescriptor {
  /** Signed remote scope: a CC lane or a codex lane, never a caller-chosen alias. */
  readonly executionBackend?: RemoteExecutionBackend
  readonly canonicalModel: string
  readonly contextWindow: number | null
  readonly capabilityZero: boolean
  readonly supportsThinking: boolean
  readonly supportsVision: boolean
  readonly supportedEfforts: readonly string[]
  readonly contextOwner?: 'box-native-v1'
}

export interface TurnModelAuthority {
  /** 完整签名 authority envelope(base64url；仅作已消费的入站启动凭据保留)。 */
  readonly authorityEnvelope: string
  /** Latest rolling lease; the logical turn shares this owner across retries. */
  leaseEnvelope: string
  /** 已验签的 CCB 执行语义；与两张 envelope 同一份 descriptor。 */
  readonly executionDescriptor: CcbExecutionDescriptor
}
