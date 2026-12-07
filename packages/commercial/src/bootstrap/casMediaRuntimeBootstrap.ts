/**
 * CAS-aware master media resolver, remote media puller, and upload pusher helpers.
 */
import type { LocalCasArtifactBlobStore } from "../agent-sandbox/artifactBlobStore.js";
import {
  createCasBridgedRemoteHostUploadPusher,
  createCasBridgedRemoteMediaPuller,
  createCasBridgedUserMediaResolver,
} from "../agent-sandbox/artifactBlobRuntime.js";
import type { UserMediaLocation } from "../agent-sandbox/index.js";
import type { DockerLike, PoolLike } from "../agent-sandbox/userMedia.js";
import {
  getFile as nodeAgentGetFile,
  putFile as nodeAgentPutFile,
  resolveServiceableHostTarget,
} from "../compute-pool/nodeAgentClient.js";

let activeMasterArtifactBlobStore: LocalCasArtifactBlobStore | undefined;

export function getActiveMasterArtifactBlobStore(): LocalCasArtifactBlobStore | undefined {
  return activeMasterArtifactBlobStore;
}

export function setActiveMasterArtifactBlobStore(
  store: LocalCasArtifactBlobStore | undefined,
): void {
  activeMasterArtifactBlobStore = store;
}

async function pullNodeAgentMediaFile(args: {
  hostUuid: string;
  remotePath: string;
}): Promise<Buffer | null> {
  const target = await resolveServiceableHostTarget(args.hostUuid);
  try {
    return await nodeAgentGetFile(target, args.remotePath);
  } finally {
    target.psk?.fill(0);
  }
}

async function putNodeAgentMediaFile(args: {
  hostUuid: string;
  remotePath: string;
  content: Buffer;
}): Promise<void> {
  const target = await resolveServiceableHostTarget(args.hostUuid);
  try {
    await nodeAgentPutFile(target, args.remotePath, args.content, 0o644, 1000, 1000);
  } finally {
    target.psk?.fill(0);
  }
}

export function createCasAwareRemoteMediaPuller(
  getBlobStore: () => LocalCasArtifactBlobStore | undefined = getActiveMasterArtifactBlobStore,
) {
  return createCasBridgedRemoteMediaPuller({
    getBlobStore,
    pullFromNodeAgent: pullNodeAgentMediaFile,
  });
}

export function createCasAwareUserMediaResolver(deps: {
  pool: PoolLike;
  docker: DockerLike;
  getBlobStore?: () => LocalCasArtifactBlobStore | undefined;
  bridgeRootDir?: string;
  preserveRemoteHost?: boolean;
}): (userId: string) => Promise<UserMediaLocation> {
  return createCasBridgedUserMediaResolver({
    ...deps,
    getBlobStore: deps.getBlobStore ?? getActiveMasterArtifactBlobStore,
  });
}

export function createCasAwareRemoteHostUploadPusher(opts?: {
  getBlobStore?: () => LocalCasArtifactBlobStore | undefined;
  putToNodeAgent?: (args: { hostUuid: string; remotePath: string; content: Buffer }) => Promise<void>;
}) {
  return createCasBridgedRemoteHostUploadPusher({
    getBlobStore: opts?.getBlobStore ?? getActiveMasterArtifactBlobStore,
    putToNodeAgent: opts?.putToNodeAgent ?? putNodeAgentMediaFile,
  });
}
