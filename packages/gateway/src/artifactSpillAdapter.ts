import { createLimitRegistry } from '@openclaude/kernel'
import { assertBoundedTruncationReceipt, type ArtifactDigest } from '@openclaude/protocol/ocp'
import type { ArtifactMeta, ArtifactStore } from '@openclaude/storage'

export interface ArtifactSpillOptions {
  text: string
  maxInlineBytes: number
  store: ArtifactStore
  meta?: ArtifactMeta
}

/** Counts are UTF-8 bytes. This adapter always provides an artifact, never a cursor. */
export interface BoundedArtifactOutput {
  text: string
  receipt:
    | { truncated: false; shown: number; total: number }
    | { truncated: true; shown: number; total: number; artifactRef: ArtifactDigest }
}

export async function formatBoundedOutputWithArtifact({
  text, maxInlineBytes, store, meta,
}: ArtifactSpillOptions): Promise<BoundedArtifactOutput> {
  if (!Number.isSafeInteger(maxInlineBytes) || maxInlineBytes < 0) {
    throw new RangeError('maxInlineBytes must be a non-negative integer')
  }
  const registry = createLimitRegistry()
  const limit = registry.register({
    id: 'gateway.artifact.inline_bytes',
    domain: 'gateway.artifact',
    tier: 'L2_budget',
    unit: 'bytes',
    owner: 'gateway',
    rationale: 'Keep UTF-8 previews within the caller’s inline payload budget and preserve the full output.',
    onHit: 'truncate_with_ref',
    tunable: true,
    value: maxInlineBytes,
  })
  const total = Buffer.byteLength(text)
  const { exceeded, cap } = registry.enforce(limit.id, total)
  if (!exceeded) {
    const receipt = { truncated: false, shown: total, total } as const
    assertBoundedTruncationReceipt(receipt)
    return { text, receipt }
  }

  // Never return a partial preview if publishing the original failed.
  const { digest } = await store.put(text, meta)
  // Buffer.write stops before an incomplete UTF-8 character, even for a zero-byte budget.
  const preview = Buffer.alloc(cap)
  const shown = preview.write(text, 'utf8')
  const receipt = { truncated: true, shown, total, artifactRef: digest } as const
  assertBoundedTruncationReceipt(receipt)
  return { text: preview.toString('utf8', 0, shown), receipt }
}
