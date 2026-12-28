/** Checkpoint integrity is a server concern; file layout and identity checks are portable. */
import { agentRemoteContentHash, remoteCanonical, requireRemote, validateRemote } from './agentRemote.js'
import { type NativeCheckpoint, NativeCheckpointSchema, nativeSessionPathAllowed } from '../agentRemoteState.js'

export {
  NativeCheckpointSchema,
  type NativeCheckpoint,
  NativeCheckpointIdentitySchema,
  type NativeCheckpointIdentity,
  nativeSessionPathAllowed,
  checkpointMatchesIdentity,
} from '../agentRemoteState.js'

export function nativeCheckpointId(value: Omit<NativeCheckpoint, 'checkpointId'>): string {
  return agentRemoteContentHash(`agent-remote-native-checkpoint-v1\n${remoteCanonical(value)}`)
}

export function verifyNativeCheckpoint(value: unknown): asserts value is NativeCheckpoint {
  validateRemote<NativeCheckpoint>(NativeCheckpointSchema, value)
  const { checkpointId, ...semantic } = value
  requireRemote(checkpointId === nativeCheckpointId(semantic), 'checkpoint-hash')
  requireRemote(
    nativeSessionPathAllowed(value.transcriptRelativePath, value.nativeSessionId) &&
      value.transcriptRelativePath.endsWith(`${value.nativeSessionId}.jsonl`),
    'checkpoint-path',
  )
  const names = value.files.map((file) => file.relativePath)
  requireRemote(
    new Set(names).size === names.length && names.includes(value.transcriptRelativePath),
    'checkpoint-file-list',
  )
  requireRemote(
    names.every((path) => nativeSessionPathAllowed(path, value.nativeSessionId)),
    'checkpoint-path',
  )
  requireRemote(
    names.every((name, index) => index === 0 || names[index - 1]! < name),
    'checkpoint-file-order',
  )
}
