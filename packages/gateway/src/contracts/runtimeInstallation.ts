// Gateway extends the runtime's concrete session class. Install the three
// immutable module identities once per JS realm, not a session, config or
// selected model. Each new Gateway still binds all work to its own instance.
export interface GatewayRuntime {
  readonly turn: typeof import('../turnHost.js')
  readonly delegation: typeof import('../delegateGatewayWork.js')
  readonly schedule: typeof import('../cronTaskWebhook.js')
}

let available: GatewayRuntime | undefined
let current: GatewayRuntime | undefined

// Only the concrete role modules call this constructor. A caller of the
// public launch API cannot install a lookalike namespace on first use.
export function defineGatewayRuntime(runtime: GatewayRuntime): GatewayRuntime {
  const { turn, delegation, schedule } = runtime
  if (!available) {
    available = Object.freeze({ turn, delegation, schedule })
  } else if (!matches(available, runtime)) {
    throw new Error('Conflicting gateway runtime definitions')
  }
  return available
}

function matches(expected: GatewayRuntime, input: GatewayRuntime): boolean {
  return expected.turn === input?.turn &&
    expected.delegation === input.delegation &&
    expected.schedule === input.schedule
}

export function installGatewayRuntime(runtime: GatewayRuntime): void {
  if (!available || !matches(available, runtime)) {
    throw new Error(current ? 'Cannot replace the installed gateway runtime' : 'Incomplete gateway runtime')
  }
  current = available
}

export function requireGatewayRuntime(): GatewayRuntime {
  if (!current) throw new Error('Select a gateway runtime before loading the application')
  return current
}
