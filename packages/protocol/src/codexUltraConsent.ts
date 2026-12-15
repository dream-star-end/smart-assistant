import { isCodexManagedProbeModel } from './engineModels.js'

/** A consent handle never carries a prompt, engine configuration or execution authority. */
type Scope = { agentId: string; model: string; mode: 'team' | 'swarm' }
export type UltraConsentRequest = Scope & (
  | { action: 'prepare' }
  | { action: 'authorize'; id: string; digest: string }
)
export type UltraConsentResult =
  | { state: 'blocked'; reason: 'session' | 'worker' | 'expired' | 'container' | 'mismatch' }
  | { state: 'offered'; id: string; expiresAt: number }
  | { state: 'accepted'; id: string }

function handle(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
}

export function parseUltraConsentRequest(raw: unknown): UltraConsentRequest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const { agentId, model, mode, action, id, digest } = raw as Record<string, unknown>
  if (typeof agentId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(agentId) ||
      !isCodexManagedProbeModel(model) || (mode !== 'team' && mode !== 'swarm')) return
  const count = Object.keys(raw).length
  if (action === 'prepare' && count === 4) return { agentId, model, mode, action }
  if (action === 'authorize' && count === 6 && handle(id) &&
      typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)) return { agentId, model, mode, action, id, digest }
}

// Reconstruct rather than forwarding arbitrary fields from a user container.
export function parseUltraConsentResult(raw: unknown, req: UltraConsentRequest): UltraConsentResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const { state, reason, id, expiresAt } = raw as Record<string, unknown>
  if (state === 'blocked' && (reason === 'session' || reason === 'worker' || reason === 'expired' ||
      reason === 'container' || reason === 'mismatch')) return { state, reason }
  if (req.action === 'prepare' && state === 'offered' && handle(id) &&
      typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt)) return { state, id, expiresAt }
  if (req.action === 'authorize' && state === 'accepted' && req.id === id) return { state, id: req.id }
}
