import type { AdminConfigCatalogItem } from './configContracts.js'

/** Existing hot controls whose numeric values are consumed by the actual delegate gates.
 * The defaults and validation bounds belong to ConfigRegistry, not to this map. */
export const EXPERIENCE_RUNTIME_KEYS = {
  delegate_max_concurrent: 'OPENCLAUDE_DELEGATE_MAX_CONCURRENT',
  delegate_review_reserved_slots: 'OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS',
  delegate_max_per_parent: 'OPENCLAUDE_DELEGATE_MAX_PER_PARENT',
  delegate_queue_wait_ms: 'OPENCLAUDE_DELEGATE_QUEUE_WAIT_MS',
} as const

export interface ExperienceBudgetRow {
  id: string
  label: string
  group: string
  description: string
  unit: string
  scope: 'gateway' | 'web' | 'tool' | 'shared' | 'master'
  defaultValue: number
  /** Server's configured value or compiled policy. Not proof of adoption. */
  target: number
  observed: number | null
  status: 'unknown' | 'match' | 'drift' | 'declared'
  editable: boolean
  config: AdminConfigCatalogItem | null
  min?: number
  max?: number
  recommended?: number
  activation: string
}

export interface ExperienceBudgetSnapshot {
  epoch: string
  generatedAt: string
  rows: ExperienceBudgetRow[]
  /** Recent observation of the authenticated admin's own gateway, not of every turn. */
  observation: { observedAt: string; epoch: string | null; revision: string | null } | null
  limitHitsTop: Array<{ limitId: string; category: string; actionTaken: string; hits: number }>
}
