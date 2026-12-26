/** Diagnostic token reconciliation only. Inclusion must be established by
 * an external statement, never inferred from equal numbers or CLI metadata.
 * Deliberately has no price, wallet mutation or path into billable usage. */
export type NativeCoverage = 'parent_inclusive' | 'independent' | 'unknown'

export function reconcileNativeUsage(parent: number | null, children: readonly (number | null)[],
                                     coverage: NativeCoverage = 'unknown') {
  const valid = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n > 0
  const missing = children.filter(n => !valid(n)).length
  const sum = children.reduce<number>((acc, n) => acc + (valid(n) ? n : 0), 0)
  const observed = children.length && !missing && Number.isSafeInteger(sum) ? sum : null
  const parentTokens = valid(parent) ? parent : null
  let total: number | null = null
  if (parentTokens !== null) {
    if (coverage === 'parent_inclusive' && sum <= parentTokens) total = parentTokens
    if (coverage === 'independent' && observed !== null && Number.isSafeInteger(parentTokens + observed)) {
      total = parentTokens + observed
    }
  }
  return { parentTokens, childTokens: observed, missing, coverage, total }
}
