/** Match the meter used by settlement, not a model spelling. Native token
 * reports, relay receipts and proxy fees are independent dimensions. */
type Meter = 'codex' | 'grok'
type External = 'cursor' | 'zcode' | 'antigravity' | 'pi'
interface BillingLane {
  readonly reported: Meter | null
  readonly external: External | null
  readonly proxy: boolean
  readonly credentialMembership: boolean
}
const standard: BillingLane = Object.freeze({
  reported: null, external: null, proxy: false, credentialMembership: false,
})
const lanes = new Map<unknown, BillingLane>([
  ['codex', Object.freeze({ ...standard, reported: 'codex' })],
  ['grok', Object.freeze({ ...standard, reported: 'grok' })],
  ['ccb', Object.freeze({ ...standard, proxy: true })],
  ['cursor', Object.freeze({ ...standard, external: 'cursor', credentialMembership: true })],
  ['zcode', Object.freeze({ ...standard, external: 'zcode' })],
  ['antigravity', Object.freeze({ ...standard, external: 'antigravity' })],
  ['pi', Object.freeze({ ...standard, external: 'pi' })],
])

export function billingLane(engine: unknown): BillingLane {
  return lanes.get(engine) ?? standard
}

/** Called after the delegate endpoint validates its closed engine set.
 * Each journal source is paired with the exact admission proof it needs. */
export function delegateBillingLane(engine: 'codex' | 'grok' | 'antigravity') {
  if (engine === 'grok') return { source: 'delegate_grok', route: 'existing-token' } as const
  if (engine === 'antigravity') return { source: 'delegate_antigravity', route: 'budget' } as const
  return { source: 'delegate_codex', route: 'master-signed' } as const
}

export function isLocalAnthropicEntry(entry: {providerId?: string | null; placement?: string; modelId: string}): boolean {
  return entry.providerId === 'anthropic' && entry.placement !== 'remote_pool' &&
    !entry.modelId.startsWith('box-') && !entry.modelId.startsWith('cc5-') &&
    !entry.modelId.endsWith('-remote') && !entry.modelId.endsWith('-go')
}
