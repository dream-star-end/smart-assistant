/** Personal edition: cron owns duties, the board owns tickets. Never a second work queue. */
export type AssistantOfficeCommand =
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
