import {
  createFileArtifactStore,
  type FileArtifactMeta,
  type FileArtifactPutResult,
  type FileArtifactStat,
  type FileArtifactStore,
  type FileArtifactStoreOptions,
} from '@openclaude/kernel/node'
import { ArtifactDigest } from '@openclaude/protocol/ocp'

export interface ArtifactStoreOptions extends FileArtifactStoreOptions {}
export type ArtifactMeta = FileArtifactMeta
export interface ArtifactPutResult extends FileArtifactPutResult<ArtifactDigest> {}
export interface ArtifactStat extends FileArtifactStat<ArtifactDigest> {}
export interface ArtifactStore extends FileArtifactStore<ArtifactDigest> {}

/** OCP-bound storage entry; the Node store itself has no protocol dependency. */
export function createArtifactStore(options: ArtifactStoreOptions): ArtifactStore {
  return createFileArtifactStore(options, ArtifactDigest)
}
