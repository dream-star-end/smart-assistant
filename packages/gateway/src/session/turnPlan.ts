// Pure v1 execution plan. Only sizes, counters and capability bits cross the
// local socket. Never transport messages, tool results, IDs or provider errors.
export function planTurn(input: readonly number[]): number[] {
  if (!input.every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('invalid turn plan input')
  if (input.length === 2 && input[0] === 1 && input[1]! > 0) {
    return [4, 16, 64].map(divisor => Math.max(1, Math.ceil(input[1]! / divisor)))
  }
  if (input.length === 6 && input[0] === 2 && input.slice(3).every(n => n <= 1)) {
    const [, attempt, limit, locked, masterRecovery, phantomUsed] = input
    const transient = !locked && attempt! < limit!
    return [Number(transient), Number(transient && !masterRecovery && !phantomUsed)]
  }
  throw new Error('unknown turn plan')
}
