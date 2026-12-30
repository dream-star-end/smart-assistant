import type { EngineDriver } from '../turnDriverPort.js'

// Dependency-free executable, not a planner. The same implementation drives
// boot, normal hot cores and the independent cross-image port. The adapter
// returns two independent promises: submission may fail before the summary
// settles. Never await one before attaching the other.
export const engineDriver: EngineDriver = {
  async run(port) {
    for (;;) {
      const plan = await port.plan()
      const result = await port.execute({
        transient: plan.transient,
        phantom: plan.transient && plan.phantom,
      })
      if (result === 'return') return
    }
  },

  dispatch(port) {
    const turn = port.submit()
    if (!turn) return
    turn.submitted.catch(port.rejected)
    let received = false
    port.track(turn.summary.then(() => {
      received = true
      return port.finalize()
    }).catch(error => port.failed(error, received)))
  },
}
