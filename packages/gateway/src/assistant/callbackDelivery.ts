import type { CronOriginFireResult } from '../cronOriginSession.js'
import type { InjectSendToAgentCallbackArgs } from '../delegateCallbacks.js'
import type { AssistantCallbackInbox, CallbackItem } from './callbackInbox.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'

export interface ParentActivity {
  _activeTurnCount?: number
  _activeClientTurnCount?: number
  userId?: string
}
export function busy(parent?: ParentActivity) {
  return (parent?._activeTurnCount ?? 0) > 0 || (parent?._activeClientTurnCount ?? 0) > 0
}

// A durable inbox receipt transfers ownership from the delegate notifier. Replay still goes
// through the original master admission / synthetic barrier with the same clientMessageId.
export class AssistantCallbackDelivery {
  private readonly scheduled = new Map<string, NodeJS.Timeout>()
  private readonly active = new Set<string>()
  private stopped = false

  constructor(
    private readonly inbox: AssistantCallbackInbox,
    private readonly parent: (key: string) => ParentActivity | undefined,
    private readonly replay: (args: InjectSendToAgentCallbackArgs) => Promise<CronOriginFireResult>,
    private readonly warn: (error: unknown) => void,
  ) {}

  resume() {
    for (const { userId, originSessionKey } of this.inbox.pendingOrigins()) this.schedule(userId, originSessionKey)
  }

  stop() {
    this.stopped = true
    for (const timer of this.scheduled.values()) clearTimeout(timer)
    this.scheduled.clear()
  }

  private schedule(userId: string, key: string, delay = 1500) {
    if (this.stopped || this.scheduled.has(key)) return
    const timer = setTimeout(() => {
      this.scheduled.delete(key)
      void this.retry(userId, key).catch(error => {
        this.warn(error)
        this.schedule(userId, key, 15000)
      })
    }, delay)
    timer.unref()
    this.scheduled.set(key, timer)
  }

  private async retry(userId: string, key: string) {
    const item = this.inbox.peekPending(userId, key, 1, true)[0]
    if (!item) return
    if (this.active.has(key) || busy(this.parent(key))) return this.schedule(userId, key, 3000)
    const result = await this.replay({
      ...item.payload, jobId: item.jobId, parentSessionKey: key, userId,
      agentId: String(item.payload.agentId), goal: String(item.payload.goal), once: true,
    })
    if (this.stopped) return
    if (result.kind === 'injected') {
      if (!isAssistantOrchestratorSession(key)) this.inbox.markDelivered(item.id)
      this.schedule(userId, key)
    } else if (result.kind === 'retryable_failure') this.schedule(userId, key, 15000)
  }

  async accept(
    args: InjectSendToAgentCallbackArgs, key: string, inject: () => Promise<CronOriginFireResult>,
  ): Promise<CronOriginFireResult> {
    const op = this.inbox.byJob(args.jobId)
    const userId = op?.userId || this.inbox.modes().find(mode => mode.sessionKey === key)?.userId ||
      args.userId || this.parent(key)?.userId || 'default'
    const { item, reused } = this.inbox.enqueueCallback({
      userId, originSessionKey: key, jobId: args.jobId, terminalVersion: 1,
      notifyPolicy: op?.routeDecision?.notifyPolicy ?? 'immediate', payload: { ...args },
    })
    if (item.state !== 'pending' || item.notifyPolicy === 'quiet_pill') return { kind: 'injected' }
    if ((!reused && item.notifyPolicy === 'digest') || this.active.has(key) || busy(this.parent(key))) {
      this.schedule(userId, key)
      return { kind: 'injected' }
    }
    this.active.add(key)
    try {
      const result = await inject()
      if (result.kind === 'injected') this.inbox.markDelivered(item.id)
      else if (result.kind === 'retryable_failure' && result.code === 'ORIGIN_SESSION_BUSY') {
        this.schedule(userId, key)
        return { kind: 'injected' }
      }
      return result
    } finally {
      this.active.delete(key)
    }
  }

  // A quiet pill is consumed by the status surface, never by creating another user turn.
  acknowledgeQuiet(items: CallbackItem[]) {
    this.inbox.markDelivered(items.filter(item =>
      item.notifyPolicy === 'quiet_pill' && !busy(this.parent(item.originSessionKey))).map(item => item.id))
  }
}

export function managedCallback(
  delivery: AssistantCallbackDelivery | undefined, args: InjectSendToAgentCallbackArgs,
  key: string, inject: () => Promise<CronOriginFireResult>,
) {
  if (!isAssistantOrchestratorSession(key)) return undefined
  if (!delivery) return Promise.resolve<CronOriginFireResult>({ kind: 'retryable_failure', code: 'INBOX_UNAVAILABLE' })
  return delivery.accept(args, key, inject)
}
