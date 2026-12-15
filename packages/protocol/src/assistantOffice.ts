/** Personal edition: cron owns duties, the board owns tickets. Never a second work queue. */
export type AssistantOfficeCommand =
  | { action: 'create'; goal: string; hours: 6 | 12 | 24; projectId?: string }
  | { action: 'pause' | 'resume' | 'remove'; id: string }
  | { action: 'pauseAll' }
  | { action: 'watch'; enabled: boolean }

export interface AssistantDuty {
  id: string
  goal: string
  projectId?: string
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

export interface AssistantOfficeReport {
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
