/**
 * Canonical UTF-8 sorting and SHA-256 digest helpers for A0 allowedPaths binding.
 *
 * Shared leaf module imported by both `a0ApprovalReceipt.ts` and `githubApprovalParsers.ts`
 * (zero internal dependencies, avoiding import cycles) and byte-for-byte identical to
 * `scripts/harness-gate/oc-governor.sh`.
 */
import { createHash } from 'node:crypto'

export const A0_PATHS_DIGEST_PREFIX = 'a0-paths-v1'

/** Normalize and sort allowedPaths by UTF-8 byte order for canonical payload binding (undefined -> '*'). */
export function canonicalizeA0AllowedPaths(allowedPaths?: readonly string[]): string {
  if (allowedPaths === undefined) return '*'
  const normalized = [...new Set(allowedPaths.map((p) => p.trim()))].sort((a, b) =>
    Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
  )
  return JSON.stringify(normalized)
}

/**
 * Canonical SHA-256 digest over a concrete sorted A0 path list (64 lowercase hex chars).
 * Used when an explicit multi-file A0 path list exceeds GitHub's 140-char commit status limit
 * (`paths=sha256:<32hex>`), preserving strict exact-set scope binding without widening to `*`.
 */
export function computeA0PathsDigest(paths: readonly string[]): string {
  const canonical = canonicalizeA0AllowedPaths(paths)
  return createHash('sha256').update(`${A0_PATHS_DIGEST_PREFIX}\n${canonical}\n`, 'utf8').digest('hex')
}
