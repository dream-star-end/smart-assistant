/**
 * Canonical `remote-driver-v4` tool catalog, wire bounds, async directory helpers,
 * and UID-local tool host facade inside `remotePool` (`rt-codex-remote`).
 *
 * Delegates to rank-0 `execEnv` primitives so `remotePool/*` has zero imports from `rt-cc5`.
 */
export {
  CC5_PROMPT_MAX_BYTES,
  REMOTE_V4_PROMPT_MAX_BYTES,
  cc5RemotePrompt,
  cc5ToolNamingNotice,
  compileCc5ToolCatalog,
  type Cc5HostProfile,
  type Cc5HostTool,
  type Cc5ToolCatalog,
} from '../execEnv/remoteToolCatalog.js'

export {
  CC5_AUTHORITY_KEYRING_FILE,
  CC5_MOUNT,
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
  privateDirAsync,
  syncDirAsync,
  validateCc5NativeToolInput,
  type Cc5ToolResult,
} from '../execEnv/remoteToolPrimitives.js'

export {
  RemoteToolHost as Cc5ToolHost,
  buildToolHostChildEnv as cc5ToolHostChildEnv,
  type RemoteToolHostOptions,
} from '../execEnv/remoteToolHost.js'

import { createHash } from 'node:crypto'

const LANE_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

export function toHostSessionUuid(operationId: string, nativeSessionId: string): string {
  if (LANE_UUID_RE.test(nativeSessionId)) return nativeSessionId.toLowerCase()
  const hex = createHash('sha256').update(`${operationId}:${nativeSessionId}`, 'utf8').digest('hex')
  const variantNibble = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variantNibble}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function isLaneBindingPath(path: string, mount: string): boolean {
  const escaped = mount.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`^${escaped}/([a-f0-9-]{36})/binding\\.json$`, 'i').exec(path)
  return match !== null && LANE_UUID_RE.test(match[1]!)
}

