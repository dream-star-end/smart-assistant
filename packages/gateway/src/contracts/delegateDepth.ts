/** Signed binding wins. Legacy unsigned headers must be a canonical single
 * decimal; never parse prefixes, floats, NaN or duplicate header arrays. */
export function delegateDepth(header: unknown, binding: { depth: number } | null | undefined): number {
  if (binding) return binding.depth
  if (header === undefined) return 0
  return typeof header === 'string' && /^(0|[1-9][0-9]*)$/.test(header) ? Number(header) : NaN
}

export function validDelegateDepth(depth: number): boolean {
  return Number.isSafeInteger(depth) && depth >= 0
}

export function canDelegateAtDepth(depth: number): boolean {
  return validDelegateDepth(depth) && depth < 3
}
