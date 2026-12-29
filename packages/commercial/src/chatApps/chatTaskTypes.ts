/** Origin and target are set by the authenticated adapter, never parsed from IM text. */
export interface ChatTaskTarget {
  uid: string
  peer: string
  message: string
  group?: boolean
}

export type ChatPendingReason = 'timeout' | 'approval' | 'disconnected'

export interface ChatTaskResult {
  state: 'running' | 'approval' | 'completed' | 'failed' | 'stopped' | 'unknown'
  text?: string
  files?: string[]
  /** Exact dispatch terminal timestamp, in epoch milliseconds. Never use lookup time. */
  completedAt?: number
  url?: string
  /** Human-readable failure reason when state === 'failed'. */
  reason?: string
}

export interface WebTaskNoticeResult {
  title?: string
  text?: string
  files?: string[]
}

export interface ChatTasks {
  read(target: ChatTaskTarget): Promise<ChatTaskResult>
  readWebNotice?(target: ChatTaskTarget): Promise<WebTaskNoticeResult | undefined>
  /** True means accepted for delivery, not that the process has stopped. */
  stop(target: ChatTaskTarget & { current: () => Promise<boolean> }): Promise<boolean>
}
