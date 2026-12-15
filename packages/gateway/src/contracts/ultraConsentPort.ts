import type { AgentSession } from '../sessionTypes.js'

// A private, non-serializable attachment; snapshots and cloned sessions have no consent.
export const ULTRA_CONSENT = Symbol('pending Ultra consent')
export type Offer = Readonly<{ id: string; session: string; model: string; mode: 'team' | 'swarm'; expiresAt: number }>
type Pending = {
  engineId: 'codex'
  offer: Offer
  digest: string
  valid: () => boolean
  finish: (accepted: boolean) => void
  prepared?: { actor: string; rev: number }
}

export type ConsentSession = AgentSession & { [ULTRA_CONSENT]?: Pending }
export type UltraSessionLookup = (key: string, sid: string) => {
  session?: ConsentSession
  mode: string
  rev: number
}
