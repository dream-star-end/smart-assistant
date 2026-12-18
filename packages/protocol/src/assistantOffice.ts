/** Personal edition: cron owns duties, the board owns tickets. Never a second work queue. */
export type AssistantOfficeCommand =
  | { action: 'createLimited'; goal: string; hours: 6 | 12 | 24; projectId?: string; mode: 'normal' | 'changes' | 'report'; days: 7 | 30; daily: number }
  | { action: 'reviewed'; key: string }
  | { action: 'create'; goal: string; hours: 6 | 12 | 24; projectId?: string }
  | { action: 'createSmart'; goal: string; hours: 6 | 12 | 24; projectId?: string; mode: 'changes' | 'report' }
  | { action: 'follow' | 'unfollow'; identifier: string }
  | { action: 'dismissIdea' | 'later'; id: string }
  | { action: 'pause' | 'resume' | 'remove'; id: string }
  | { action: 'pauseAll' }
  | { action: 'watch'; enabled: boolean }

export interface AssistantDuty {
  id: string
  goal: string
  projectId?: string
  mode?: 'changes' | 'report'
  checks?: { total: number; skipped: number }
  model?: string
  usage?: { model?: string; input?: number | null; output?: number | null; cacheRead?: number | null; cacheWrite?: number | null }
  allowance?: { until: number; daily: number; used: number; state: 'active' | 'paused' | 'expired' | 'mismatch' }
  schedule: string
  enabled: boolean
  nextAt?: string
  checkedAt?: string
  status?: 'succeeded' | 'silent' | 'failed'
  summary?: string
}

export interface AssistantFocus {
  identifier: string
  title: string
  status: string
  priority: string
  dueAt: number | null
  plan?: {
    group: 'advance' | 'prepare' | 'decide' | 'await' | 'hold'
    signal: string
    nextReview: number | null
    changedAt: number
    unlocks: number
    blockers: string[]
    stale: boolean
    score: number
  }
  reason: 'overdue' | 'soon' | 'review' | 'dependency' | 'blocked' | 'held' | 'working' | 'queued'
  next: string
}

export interface AssistantFollow {
  identifier: string
  title: string
  status: 'active' | 'done' | 'canceled' | 'unknown'
  next: string
  evidence?: string
  checkedAt: number | null
}
export interface AssistantIdea {
  id: string
  count: number
  goal: string
}

export interface AssistantOfficeReport {
  continuity?: {
    lastSweep: number | null
    recoveredAt: number | null
    gapMs: number
    overdue: number
    stale: number
    waiting: number
    unresolved: number
    delivered: number
    receipts: { key: string; label: string; detail: string; at: number; issue: boolean; historical?: boolean }[]
    routineModel: string
    routing: { source: string; tier: string; model: string; mode: string; at: number }[]
  }
  follows?: AssistantFollow[]
  idea?: AssistantIdea
  ok: true
  watching: boolean
  scheduler: 'available' | 'unavailable'
  checkedAt: number | null
  nextCheckAt: number | null
  board: 'paused' | 'available' | 'unavailable'
  projects: { id: string; name: string }[]
  counts: { ready: number; running: number; blocked: number; waiting_human: number; held: number }
  focus: AssistantFocus[]
  duties: AssistantDuty[]
}
