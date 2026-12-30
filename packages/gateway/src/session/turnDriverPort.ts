// The resident half of the engine driver. Its emitted bytes define the port.
// Never pass an adapter, session, authority token, storage handle or a second
// submission capability to a cross-generation driver.
export type AttemptPlan = { transient: boolean; phantom: boolean }
export interface AttemptPort {
  plan(): Promise<AttemptPlan>
  execute(plan: AttemptPlan): Promise<'continue' | 'return'>
}

export interface DispatchPort<T = void> {
  submit(): { submitted: Promise<unknown>; summary: Promise<T> } | undefined
  rejected(error: unknown): void
  finalize(summary: T): Promise<void>
  failed(error: unknown, received: boolean): Promise<void>
  track(done: Promise<void>): void
}

export interface EngineDriver {
  run(port: AttemptPort): Promise<void>
  dispatch(port: DispatchPort): void
}

// Retry authority never comes from the driver. Only an explicit continuation
// from the host (after error handling, progress checks and Stop) rearms it.
export async function runDriver(driver: EngineDriver, host: AttemptPort) {
  let phase: 'idle' | 'busy' | 'planned' | 'done' | 'closed' = 'idle'
  let flags: AttemptPlan
  const isDone = () => phase === 'done'
  try {
    await driver.run({
      async plan() {
        if (phase !== 'idle') throw new Error('out of order turn plan')
        phase = 'busy'
        const result = await host.plan()
        if (phase !== 'busy') throw new Error('expired turn plan')
        flags = { ...result }
        phase = 'planned'
        return result
      },
      async execute(plan) {
        if (phase !== 'planned') throw new Error('out of order turn attempt')
        phase = 'busy'
        const outcome = await host.execute({
          transient: flags.transient && plan.transient === true,
          phantom: flags.phantom && plan.phantom === true && plan.transient === true,
        })
        if (phase === 'busy') phase = outcome === 'continue' ? 'idle' : 'done'
        return outcome
      },
    })
    if (!isDone()) throw new Error('incomplete turn driver')
  } finally {
    phase = 'closed'
  }
}

// No dispatch after the synchronous launch window. Even a faulty release
// cannot replace the adapter's summary (including the billing record).
export function dispatchDriver<T>(driver: EngineDriver, host: DispatchPort<T>) {
  let allowed = true
  let finish: (() => Promise<void>) | undefined
  try {
    driver.dispatch({
      ...host,
      submit() {
        if (!allowed) throw new Error('repeated or late engine submission')
        allowed = false
        const turn = host.submit()
        if (!turn) return
        return {
          submitted: turn.submitted,
          summary: turn.summary.then(summary => { finish = () => host.finalize(summary) }),
        }
      },
      finalize() {
        if (!finish) throw new Error('out of order engine finalization')
        const commit = finish
        finish = undefined
        return commit()
      },
    })
    if (allowed) throw new Error('missing engine submission')
  } finally {
    allowed = false
  }
}
