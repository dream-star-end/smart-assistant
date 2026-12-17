import { createLogger } from '../logger.js'
import type {
  AssistantArtifactRef,
  AssistantNotifyPolicy,
  AssistantPreferences,
} from '@openclaude/protocol'
import type { CronOriginFireResult } from '../cronOriginSession.js'
import type { InjectSendToAgentCallbackArgs } from '../delegateCallbacks.js'
import type { AssistantCallbackInbox, CallbackItem } from './callbackInbox.js'
import {
  formatAssistantCallbackChatAppsText,
  type MasterChatAppsPushInput,
} from './masterSessionsBridge.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'
import { isSteeredReplacedJob } from './workerSteer.js'

const failureLog = createLogger({ module: 'callbackDelivery' })

export interface ParentActivity {
  _activeTurnCount?: number
  _activeClientTurnCount?: number
  userId?: string
}

export interface AssistantCallbackDeliveryOptions {
  digestWindowMs?: number
  immediateRetryDelayMs?: number
  busyRetryDelayMs?: number
  failureRetryDelayMs?: number
  now?: () => number
  normalizeUserId?: (userId: string) => string
  extractArtifacts?: (
    userId: string,
    originSessionKey: string,
    text: string,
  ) => Promise<AssistantArtifactRef[]>
  onCallbackEnqueued?: (userId: string, jobId: string) => void
  pushChatAppsNotification?: (userId: string, input: MasterChatAppsPushInput) => void
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

function parseMinutesOfDay(hhmm: string): number | null {
  const m = HHMM_RE.exec(hhmm.trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

export function isWithinQuietHours(
  prefs: AssistantPreferences,
  nowMs = Date.now(),
): boolean {
  if (!prefs.quietHoursEnabled) return false
  const start = parseMinutesOfDay(prefs.quietHoursStart)
  const end = parseMinutesOfDay(prefs.quietHoursEnd)
  if (start === null || end === null || start === end) return false
  const local = new Date(nowMs + prefs.timezoneOffsetMinutes * 60_000)
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes()
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end
}

export function resolveEffectiveNotifyPolicy(
  basePolicy: AssistantNotifyPolicy,
  prefs: AssistantPreferences,
  opts: { highRisk?: boolean; nowMs?: number } = {},
): AssistantNotifyPolicy {
  if (opts.highRisk) return 'immediate'
  if (basePolicy === 'immediate' && isWithinQuietHours(prefs, opts.nowMs)) {
    return 'quiet_pill'
  }
  return basePolicy
}

export function busy(parent?: ParentActivity) {
  return (parent?._activeTurnCount ?? 0) > 0 || (parent?._activeClientTurnCount ?? 0) > 0
}

export function formatDigestSummary(items: readonly CallbackItem[]): string {
  if (items.length === 1) {
    const p = items[0].payload
    const agent = String(p.agentId ?? '专家')
    const goal = String(p.goal ?? '后台任务').trim().slice(0, 120)
    const err = typeof p.error === 'string' && p.error.trim()
    const out = typeof p.output === 'string' && p.output.trim()
    const body = (err || out || '已完成').slice(0, 600)
    return `[${agent}] ${goal}\n状态：${err ? '失败' : '已完成'}\n摘要：${body}`
  }
  const lines = [`以下 ${items.length} 项后台任务已完成进展汇总：`]
  for (let i = 0; i < items.length; i++) {
    const p = items[i].payload
    const agent = String(p.agentId ?? '专家')
    const goal = String(p.goal ?? '后台任务').trim().slice(0, 80)
    const err = typeof p.error === 'string' && p.error.trim()
    const out = typeof p.output === 'string' && p.output.trim()
    const detail = (err || out || '已完成').replace(/\s+/g, ' ').slice(0, 180)
    lines.push(`${i + 1}. [${agent}] ${goal}（${err ? '失败' : '已完成'}）：${detail}`)
  }
  return lines.join('\n')
}

// A durable inbox receipt transfers ownership from the delegate notifier. Replay still goes
// through the original master admission / synthetic barrier with the same clientMessageId.
export class AssistantCallbackDelivery {
  private readonly immediateTimers = new Map<string, NodeJS.Timeout>()
  private readonly digestTimers = new Map<string, NodeJS.Timeout>()
  private readonly active = new Set<string>()
  private readonly failureAttempts = new Map<string, number>()
  private readonly digestWindowMs: number
  private readonly immediateRetryDelayMs: number
  private readonly busyRetryDelayMs: number
  private readonly failureRetryDelayMs: number
  private readonly now: () => number
  private readonly normalizeUserId?: (userId: string) => string
  private readonly extractArtifacts?: AssistantCallbackDeliveryOptions['extractArtifacts']
  private readonly onCallbackEnqueued?: AssistantCallbackDeliveryOptions['onCallbackEnqueued']
  private readonly pushChatAppsNotification?: AssistantCallbackDeliveryOptions['pushChatAppsNotification']
  private readonly maxFailureAttempts = 8
  private stopped = false

  constructor(
    private readonly inbox: AssistantCallbackInbox,
    private readonly parent: (key: string) => ParentActivity | undefined,
    private readonly replay: (args: InjectSendToAgentCallbackArgs) => Promise<CronOriginFireResult>,
    private readonly warn: (error: unknown) => void,
    opts: AssistantCallbackDeliveryOptions = {},
  ) {
    this.digestWindowMs = opts.digestWindowMs ?? 20_000
    this.immediateRetryDelayMs = opts.immediateRetryDelayMs ?? 1_500
    this.busyRetryDelayMs = opts.busyRetryDelayMs ?? 3_000
    this.failureRetryDelayMs = opts.failureRetryDelayMs ?? 15_000
    this.now = opts.now ?? (() => Date.now())
    this.normalizeUserId = opts.normalizeUserId
    this.extractArtifacts = opts.extractArtifacts
    this.onCallbackEnqueued = opts.onCallbackEnqueued
    this.pushChatAppsNotification = opts.pushChatAppsNotification
  }

  resume() {
    for (const { userId, originSessionKey, notifyPolicy } of this.inbox.pendingOriginsByPolicy()) {
      this.nudge(userId, originSessionKey, notifyPolicy)
    }
  }

  nudge(userId: string, originSessionKey: string, notifyPolicy: AssistantNotifyPolicy) {
    if (this.stopped || notifyPolicy === 'quiet_pill') return
    if (notifyPolicy === 'digest') {
      this.scheduleDigest(userId, originSessionKey)
      return
    }
    this.scheduleImmediate(
      userId,
      originSessionKey,
      this.active.has(originSessionKey) || busy(this.parent(originSessionKey))
        ? this.busyRetryDelayMs
        : this.immediateRetryDelayMs,
    )
  }

  stop() {
    this.stopped = true
    for (const timer of this.immediateTimers.values()) clearTimeout(timer)
    for (const timer of this.digestTimers.values()) clearTimeout(timer)
    this.immediateTimers.clear()
    this.digestTimers.clear()
  }

  private timerKey(userId: string, key: string) {
    return `${userId}\0${key}`
  }

  private scheduleImmediate(userId: string, key: string, delay = this.immediateRetryDelayMs) {
    const tk = this.timerKey(userId, key)
    if (this.stopped || this.immediateTimers.has(tk)) return
    const timer = setTimeout(() => {
      this.immediateTimers.delete(tk)
      void this.flushImmediate(userId, key).catch(error => {
        this.warn(error)
        this.scheduleImmediate(userId, key, this.failureRetryDelayMs)
      })
    }, delay)
    timer.unref()
    this.immediateTimers.set(tk, timer)
  }

  private scheduleDigest(userId: string, key: string, delay = this.digestWindowMs) {
    const tk = this.timerKey(userId, key)
    if (this.stopped || this.digestTimers.has(tk)) return
    const timer = setTimeout(() => {
      this.digestTimers.delete(tk)
      void this.flushDigest(userId, key).catch(error => {
        this.warn(error)
        this.scheduleDigest(userId, key, this.failureRetryDelayMs)
      })
    }, delay)
    timer.unref()
    this.digestTimers.set(tk, timer)
  }

  private async flushImmediate(userId: string, key: string) {
    const item = this.inbox.peekPendingByPolicy(userId, key, 'immediate', 1)[0]
    if (!item) return
    if (this.active.has(key) || busy(this.parent(key))) {
      return this.scheduleImmediate(userId, key, this.busyRetryDelayMs)
    }
    this.active.add(key)
    try {
      const attemptKey = `imm:${item.id}`
      const attempt = this.failureAttempts.get(attemptKey) ?? 0
      const baseClientMessageId =
        typeof item.payload.clientMessageId === 'string' && item.payload.clientMessageId
          ? item.payload.clientMessageId
          : `sta-cb-${item.jobId}`
      const result = await this.replay({
        ...item.payload,
        jobId: item.jobId,
        parentSessionKey: key,
        userId,
        agentId: String(item.payload.agentId ?? 'main'),
        goal: String(item.payload.goal ?? ''),
        ...(attempt > 0 ? { clientMessageId: `${baseClientMessageId}-e${attempt}` } : {}),
        once: true,
        bypassAssistantInbox: true,
      })
      if (this.stopped) return
      if (result.kind === 'injected') {
        this.failureAttempts.delete(attemptKey)
        this.inbox.markDelivered(item.id)
        if (this.inbox.peekPendingByPolicy(userId, key, 'immediate', 1).length > 0) {
          this.scheduleImmediate(userId, key, this.immediateRetryDelayMs)
        }
      } else if (result.kind === 'retryable_failure' && result.code === 'ORIGIN_SESSION_BUSY') {
        this.scheduleImmediate(userId, key, this.busyRetryDelayMs)
      } else if (result.kind === 'retryable_failure' && attempt + 1 < this.maxFailureAttempts) {
        this.failureAttempts.set(attemptKey, attempt + 1)
        this.scheduleImmediate(userId, key, this.failureRetryDelayMs)
      } else {
        this.failureAttempts.delete(attemptKey)
        this.warn(new Error(`assistant immediate callback dropped after terminal/exhausted failure (${result.kind})`))
        this.inbox.markUndelivered([item.id])
        if (this.inbox.peekPendingByPolicy(userId, key, 'immediate', 1).length > 0) {
          this.scheduleImmediate(userId, key, this.immediateRetryDelayMs)
        }
      }
    } finally {
      this.active.delete(key)
    }
  }

  private buildDigestReplayArgs(
    batch: readonly CallbackItem[],
    userId: string,
    key: string,
    attempt: number,
  ): InjectSendToAgentCallbackArgs {
    const first = batch[0]
    const last = batch[batch.length - 1]
    const summary = formatDigestSummary(batch)
    const isSingle = batch.length === 1
    const singleErr = isSingle && typeof first.payload.error === 'string' && first.payload.error.trim()
    const baseClientMessageId = `sta-cb-digest-${first.id}-${last.id}`
    return {
      parentSessionKey: key,
      userId,
      jobId: isSingle ? first.jobId : `digest-${first.id}-${last.id}`,
      agentId: isSingle ? String(first.payload.agentId ?? 'main') : 'assistant-digest',
      goal: isSingle
        ? String(first.payload.goal ?? '后台任务')
        : `后台进展汇总（${batch.length} 项）`,
      ...(singleErr ? { error: summary } : { output: summary }),
      clientMessageId: attempt > 0 ? `${baseClientMessageId}-e${attempt}` : baseClientMessageId,
      once: true,
      bypassAssistantInbox: true,
    }
  }

  private async flushDigest(userId: string, key: string) {
    // Immediate queue always takes priority over batched digest notifications.
    if (this.inbox.peekPendingByPolicy(userId, key, 'immediate', 1).length > 0) {
      this.scheduleImmediate(userId, key, 0)
      return this.scheduleDigest(userId, key, this.immediateRetryDelayMs)
    }
    const batch = this.inbox.peekPendingByPolicy(userId, key, 'digest', 20)
    if (!batch.length) return
    if (this.active.has(key) || busy(this.parent(key))) {
      return this.scheduleDigest(userId, key, this.busyRetryDelayMs)
    }
    this.active.add(key)
    try {
      const attemptKey = `dig:${batch[0].id}`
      const attempt = this.failureAttempts.get(attemptKey) ?? 0
      const result = await this.replay(this.buildDigestReplayArgs(batch, userId, key, attempt))
      if (this.stopped) return
      if (result.kind === 'injected') {
        this.failureAttempts.delete(attemptKey)
        this.inbox.markDelivered(batch.map(item => item.id))
        if (this.inbox.peekPendingByPolicy(userId, key, 'digest', 1).length > 0) {
          this.scheduleDigest(userId, key, this.digestWindowMs)
        }
      } else if (result.kind === 'retryable_failure' && result.code === 'ORIGIN_SESSION_BUSY') {
        this.scheduleDigest(userId, key, this.busyRetryDelayMs)
      } else if (result.kind === 'retryable_failure' && attempt + 1 < this.maxFailureAttempts) {
        this.failureAttempts.set(attemptKey, attempt + 1)
        this.scheduleDigest(userId, key, this.failureRetryDelayMs)
      } else {
        this.failureAttempts.delete(attemptKey)
        this.warn(new Error(`assistant digest callback dropped after terminal/exhausted failure (${result.kind})`))
        this.inbox.markUndelivered(batch.map(item => item.id))
        if (this.inbox.peekPendingByPolicy(userId, key, 'digest', 1).length > 0) {
          this.scheduleDigest(userId, key, this.digestWindowMs)
        }
      }
    } finally {
      this.active.delete(key)
    }
  }

  private async enqueueAcceptedCallback(args: InjectSendToAgentCallbackArgs, key: string) {
    const op = this.inbox.byJob(args.jobId)
    const rawUserId =
      op?.userId ||
      this.inbox.modes().find(mode => mode.sessionKey === key)?.userId ||
      args.userId ||
      this.parent(key)?.userId ||
      'default'
    const userId = this.normalizeUserId ? this.normalizeUserId(rawUserId) : rawUserId
    const prefs = this.inbox.getPreferences(userId)
    const highRisk = Boolean(op?.routeDecision?.riskAlert || op?.routeDecision?.injectionRisk)
    const nowMs = this.now()
    const notifyPolicy = resolveEffectiveNotifyPolicy(
      op?.routeDecision?.notifyPolicy ?? prefs.defaultNotifyPolicy,
      prefs,
      { highRisk, nowMs },
    )
    let artifacts: AssistantArtifactRef[] = []
    if (typeof args.output === 'string' && args.output.trim() && this.extractArtifacts) {
      try {
        artifacts = await this.extractArtifacts(userId, key, args.output)
      } catch (err) {
        failureLog.warn('callback_artifact_extraction_failed', { errorType: err instanceof Error ? err.name : typeof err })
      }
    }
    const { item, reused } = this.inbox.enqueueCallback({
      userId,
      originSessionKey: key,
      jobId: args.jobId,
      terminalVersion: 1,
      notifyPolicy,
      payload: {
        ...args,
        ...(artifacts.length > 0 ? { artifacts } : {}),
      },
    })
    if (!reused) {
      const hasError = typeof args.error === 'string' && args.error.trim().length > 0
      this.inbox.recordMetric({
        userId,
        event: hasError ? 'failed' : 'completed',
        jobId: args.jobId,
        durationMs: op ? Math.max(0, nowMs - op.createdAt) : undefined,
        createdAt: nowMs,
      })
      if (prefs.chatAppsSyncEnabled && item.notifyPolicy !== 'quiet_pill' && this.pushChatAppsNotification) {
        try {
          this.pushChatAppsNotification(userId, {
            outboundId: `cb-${args.jobId}`,
            kind: 'callback',
            text: formatAssistantCallbackChatAppsText({
              goal: args.goal,
              output: args.output,
              error: args.error,
            }),
          })
        } catch (err) {
          failureLog.warn('callback_chat_notification_failed', { errorType: err instanceof Error ? err.name : typeof err })
        }
      }
    }
    try {
      this.onCallbackEnqueued?.(userId, args.jobId)
    } catch (err) {
      failureLog.warn('callback_enqueue_observer_failed', { errorType: err instanceof Error ? err.name : typeof err })
    }
    return { userId, item }
  }

  async accept(
    args: InjectSendToAgentCallbackArgs, key: string, inject: () => Promise<CronOriginFireResult>,
  ): Promise<CronOriginFireResult> {
    if (isSteeredReplacedJob(args.jobId)) return { kind: 'injected' }
    const { userId, item } = await this.enqueueAcceptedCallback(args, key)
    if (item.state !== 'pending' || item.notifyPolicy === 'quiet_pill') return { kind: 'injected' }
    if (item.notifyPolicy === 'digest') {
      this.scheduleDigest(userId, key)
      return { kind: 'injected' }
    }
    if (this.active.has(key) || busy(this.parent(key))) {
      this.scheduleImmediate(userId, key, this.busyRetryDelayMs)
      return { kind: 'injected' }
    }
    this.active.add(key)
    try {
      const result = await inject()
      if (result.kind === 'injected') this.inbox.markDelivered(item.id)
      else if (result.kind === 'retryable_failure' && result.code === 'ORIGIN_SESSION_BUSY') {
        this.scheduleImmediate(userId, key, this.busyRetryDelayMs)
        return { kind: 'injected' }
      }
      return result
    } finally {
      this.active.delete(key)
    }
  }

  // Optional explicit acknowledgement helper (quiet_pill stays pending by default until user marks read).
  acknowledgeQuiet(items: CallbackItem[]) {
    this.inbox.markDelivered(items.filter(item =>
      item.notifyPolicy === 'quiet_pill' && !busy(this.parent(item.originSessionKey))).map(item => item.id))
  }
}

export function managedCallback(
  delivery: AssistantCallbackDelivery | undefined, args: InjectSendToAgentCallbackArgs,
  key: string, inject: () => Promise<CronOriginFireResult>,
) {
  if (args.bypassAssistantInbox) return undefined
  if (!isAssistantOrchestratorSession(key)) return undefined
  if (!delivery) return Promise.resolve<CronOriginFireResult>({ kind: 'retryable_failure', code: 'INBOX_UNAVAILABLE' })
  return delivery.accept(args, key, inject)
}
