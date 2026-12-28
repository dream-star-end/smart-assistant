/**
 * In-process identity comparison only. Callers must supply the authenticated
 * container UID when they intentionally support its single-tenant alias.
 */
function canonicalNumericUid(id: string | undefined): string | null {
  if (!id) return null
  const m = /^(?:c:)?(\d+)$/.exec(id.trim())
  return m ? m[1] : null
}

/**
 * Container-hosted V5 gateways resolve HTTP bridge callers to bare numeric UIDs (e.g. "2506"),
 * while WS turns, DelegateJobStore, and DelegateInflightSurface stamp commercial "c:2506".
 * Equate exact numeric UIDs with their "c:" commercial alias while keeping strict isolation
 * across distinct users and non-numeric identities.
 */
export function sameAssistantUserId(
  a: string | undefined,
  b: string | undefined,
  containerUid?: string,
): boolean {
  if (!a || !b) return false
  if (a === b) return true
  if (containerUid) {
    const normA = a === 'default' ? containerUid : a
    const normB = b === 'default' ? containerUid : b
    if (normA === normB) return true
    const cna = canonicalNumericUid(normA)
    if (cna !== null && cna === canonicalNumericUid(normB)) return true
  }
  const ca = canonicalNumericUid(a)
  return ca !== null && ca === canonicalNumericUid(b)
}

export function assistantUserIdCandidates(userId: string, containerUid?: string): string[] {
  const num = canonicalNumericUid(userId)
  const base = !num
    ? [userId]
    : userId === `c:${num}`
      ? [`c:${num}`, num]
      : [userId, `c:${num}`]
  if (containerUid && sameAssistantUserId(userId, containerUid) && !base.includes('default')) {
    return [...base, 'default']
  }
  return base
}
