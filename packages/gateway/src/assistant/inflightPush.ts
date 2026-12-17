import type { AssistantInflightPushReason, SysAssistantInflight } from '@openclaude/protocol'
import { WebSocket } from 'ws'
import { sameAssistantUserId } from './operations.js'

export const DEFAULT_MILESTONE_PUSH_THROTTLE_MS = 300

export type AssistantInflightPushBroadcaster = (
  userId: string,
  frame: SysAssistantInflight,
) => void

export interface InflightPushEmitter {
  emit(userId: string, reason: AssistantInflightPushReason, jobId?: string): void
  stop(): void
}

interface PerUserThrottleState {
  lastMilestoneSentAt: number
  pendingTimer?: ReturnType<typeof setTimeout>
  pendingJobId?: string
}

export function createInflightPushEmitter(opts: {
  broadcast?: AssistantInflightPushBroadcaster
  normalizeUserId?: (userId: string) => string
  milestoneThrottleMs?: number
  now?: () => number
}): InflightPushEmitter {
  const broadcast = opts.broadcast
  const normalize = opts.normalizeUserId ?? ((u: string) => u)
  const throttleMs = Math.max(0, opts.milestoneThrottleMs ?? DEFAULT_MILESTONE_PUSH_THROTTLE_MS)
  const now = opts.now ?? (() => Date.now())
  const states = new Map<string, PerUserThrottleState>()
  let stopped = false

  const safeSend = (uid: string, reason: AssistantInflightPushReason, jobId?: string) => {
    if (stopped || !broadcast) return
    const frame: SysAssistantInflight = {
      type: 'sys.assistant_inflight',
      reason,
      ...(jobId ? { jobId } : {}),
      updatedAt: now(),
    }
    try {
      broadcast(uid, frame)
    } catch {
      // best-effort: the durable inbox remains available on the next refresh
    }
  }

  const clearPending = (state: PerUserThrottleState | undefined) => {
    if (!state?.pendingTimer) return
    clearTimeout(state.pendingTimer)
    state.pendingTimer = undefined
    state.pendingJobId = undefined
  }

  return {
    emit(rawUserId: string, reason: AssistantInflightPushReason, jobId?: string) {
      if (stopped || !broadcast || !rawUserId) return
      const uid = normalize(rawUserId)
      if (!uid) return

      if (reason !== 'milestone' || throttleMs === 0) {
        clearPending(states.get(uid))
        safeSend(uid, reason, jobId)
        return
      }

      let state = states.get(uid)
      if (!state) {
        state = { lastMilestoneSentAt: 0 }
        states.set(uid, state)
      }
      const ts = now()
      const elapsed = ts - state.lastMilestoneSentAt
      if (elapsed >= throttleMs && !state.pendingTimer) {
        state.lastMilestoneSentAt = ts
        safeSend(uid, 'milestone', jobId)
        return
      }
      state.pendingJobId = jobId
      if (state.pendingTimer) return
      const waitMs = Math.max(1, throttleMs - Math.max(0, elapsed))
      const timer = setTimeout(() => {
        const current = states.get(uid)
        if (!current) return
        current.pendingTimer = undefined
        const pendingJob = current.pendingJobId
        current.pendingJobId = undefined
        if (stopped) return
        current.lastMilestoneSentAt = now()
        safeSend(uid, 'milestone', pendingJob)
      }, waitMs)
      timer.unref?.()
      state.pendingTimer = timer
    },

    stop() {
      stopped = true
      for (const state of states.values()) {
        clearPending(state)
      }
      states.clear()
    },
  }
}

export interface WsSendTarget {
  readonly readyState: number
  send(data: string): void
}

/**
 * Broadcast a lightweight `sys.assistant_inflight` wire frame to all open WS
 * connections belonging to `userId` (equating bare numeric UID & `c:<uid>`,
 * and safely mapping bridge `'default'` sockets on single-tenant containers).
 */
export function broadcastAssistantInflightToWsClients<T extends WsSendTarget>(
  clients: Iterable<T>,
  getWsUserId: (ws: T) => string,
  userId: string,
  frame: SysAssistantInflight,
  containerUid?: string,
): number {
  const normalizedContainerUid = containerUid?.trim() || undefined
  const payload = JSON.stringify(frame)
  let delivered = 0
  for (const ws of clients) {
    if (ws.readyState !== WebSocket.OPEN) continue
    const rawWsUid = getWsUserId(ws)
    const effectiveWsUid =
      normalizedContainerUid && rawWsUid === 'default' ? normalizedContainerUid : rawWsUid
    if (!sameAssistantUserId(effectiveWsUid, userId)) continue
    try {
      ws.send(payload)
      delivered++
    } catch {
      // best-effort: a disconnected peer must not block delivery to other peers
    }
  }
  return delivered
}
