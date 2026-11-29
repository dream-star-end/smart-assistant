/** Closed tools for the one supervisor-bound personal chat. No execution or I/O here. */
import { createHash } from 'node:crypto'
import type { Cc5ToolRequest } from './cc5FixedTool.js'
import { cc5ToolInputSha256, type Cc5ToolResult } from './execEnv/remoteToolPrimitives.js'

export {
  CC5_NATIVE_TOOL_NAME,
  CC5_TOOL_INPUT_MAX_BYTES,
  CC5_TOOL_RECEIPT_MAX_BYTES,
  CC5_TOOL_RESULT_MAX_BYTES,
  REMOTE_V4_TOOL_INPUT_MAX_BYTES,
  REMOTE_V4_TOOL_RESULT_MAX_BYTES,
  assertCc5ToolResult,
  boundCc5ToolResult,
  cc5ToolInputSha256,
  cc5ToolResultBytes,
  validateCc5NativeToolInput,
  type Cc5ToolResult,
} from './execEnv/remoteToolPrimitives.js'

export interface Cc5ToolReceipt {
  version: 2
  scopeHash: string
  commandId: string
  dockerId: string
  containerDbId: string
  operationId: string
  nativeSessionId: string
  toolUseId: string
  rpcId: string | number
  name: string
  inputSha256: string
  result: Cc5ToolResult
  completedAt: number
}

export interface Cc5ToolAdmission {
  turnKey: string
  authorityTurnId: string
  connectionChallenge: string
  securityEpoch: number
}

export function cc5ToolScopeHash(request: Cc5ToolRequest, admission: Cc5ToolAdmission): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        request.uid,
        request.containerDbId,
        request.dockerId,
        request.operationId,
        request.sessionKey,
        request.turnKey,
        request.nativeSessionId,
        request.toolUseId,
        request.rpcId,
        request.name,
        cc5ToolInputSha256(request.arguments),
        admission.authorityTurnId,
        admission.connectionChallenge,
        admission.securityEpoch,
      ]),
    )
    .digest('hex')
}
