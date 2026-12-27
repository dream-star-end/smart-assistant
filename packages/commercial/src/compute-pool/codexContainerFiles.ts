/**
 * One master-side owner for supervisor, token refresh and cleanup. Resolve
 * serviceability afresh on every operation, then clear the temporary PSK
 * even if path validation, serialization or the node-agent RPC fails.
 */
import {
  deleteRemoteCodexContainerAuth,
  putRemoteCodexContainerAuth,
} from '../codex-auth/remoteCodexAuth.js'
import {
  type NodeAgentTarget, deleteFile, putFile, resolveServiceableHostTarget,
} from './nodeAgentClient.js'

type CodexFileHost = Readonly<{
  resolve: typeof resolveServiceableHostTarget
  put: typeof putFile
  remove: typeof deleteFile
}>

export function bindCodexContainerFiles(io: CodexFileHost) {
  async function withHost(hostUuid: string, run: (target: NodeAgentTarget) => Promise<void>) {
    const target = await io.resolve(hostUuid)
    try {
      await run(target)
    } finally {
      target.psk?.fill(0)
    }
  }

  return {
    putRemoteCodexAuthViaServiceableHost(
      hostUuid: string, containerId: string, accessToken: string, lastRefreshIso: string,
    ): Promise<void> {
      return withHost(hostUuid, target =>
        putRemoteCodexContainerAuth(target, containerId, accessToken, lastRefreshIso, io.put),
      )
    },
    deleteRemoteCodexAuthViaServiceableHost(hostUuid: string, containerId: string): Promise<void> {
      return withHost(hostUuid, target => deleteRemoteCodexContainerAuth(target, containerId, io.remove))
    },
  }
}

export const {
  putRemoteCodexAuthViaServiceableHost, deleteRemoteCodexAuthViaServiceableHost,
} = bindCodexContainerFiles({ resolve: resolveServiceableHostTarget, put: putFile, remove: deleteFile })
