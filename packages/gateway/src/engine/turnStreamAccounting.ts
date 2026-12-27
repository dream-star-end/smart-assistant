// Owned by the boot gateway. The engine stream only supplies the cumulative
// amount. Neither a repeated result nor a synchronous callback that re-enters
// this attempt may increment the session counters twice.
type Totals = { totalCostUSD: number; turns: number; _lastCcbCumulativeCost: number }

export function bindTurnAccounting(totals: Totals, mode: 'native' | 'external') {
  let recorded: { cost: number; totalCost: number; turn: number } | undefined
  return (cumulative: number) => {
    if (recorded) return recorded
    let cost = 0
    if (mode === 'native') {
      // CCB reports process-cumulative USD. A fresh process resets it.
      cost = cumulative - totals._lastCcbCumulativeCost
      if (cost < 0) cost = cumulative
      totals._lastCcbCumulativeCost = cumulative
      totals.totalCostUSD += cost
    }
    recorded = { cost, totalCost: totals.totalCostUSD, turn: ++totals.turns }
    return recorded
  }
}
