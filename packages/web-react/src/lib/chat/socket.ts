/**
 * v5 Web DOM adapter wrapper over zero-DOM `@openclaude/client-core/chat/socketCore/chatSocketCore`
 * (OCV5-1185 P1-3B).
 *
 * Bridges browser globals (`window`, `document`, `navigator`, `location`, `WebSocket`,
 * `requestAnimationFrame`) + Web app singletons (`appUpdate`, `incidentStore`, `emitStudioPush`,
 * `readSessionServiceTier`, `detectClientDeviceClass`, `apiErrorMessage`) into `ChatSocketCore`.
 */
import type {
  HttpRequestInitLike,
  RuntimeEnvAdapter,
  RuntimeLifecycleEvent,
  WebSocketLike,
} from '@openclaude/client-core/adapters'
import { ChatSocketCore } from '@openclaude/client-core/chat/socketCore/chatSocketCore'
import {
  type ChatSnapshot,
  type ChatSocketDeps,
  type ChatSocketHostAdapter,
  type DispatchStatus,
  type InterruptedContinuationTarget,
  LIVE_JOURNAL_MAX_MS,
  LIVE_JOURNAL_MAX_PAGES,
  LIVE_JOURNAL_OPEN_CURSOR,
  type OfflineItem,
  type QueuedSteerClaimHandle,
  RECOVERY_ADOPTION_GRACE_MS,
  RECOVERY_DECISION_GRACE_MS,
  TAPE_COMMIT_FINAL_GRACE_MS,
  UNPUBLISHED_TAPE_RETRY_DELAYS_MS,
  UNPUBLISHED_TAPE_RETRY_MAX_MS,
  WS_PATH,
} from '@openclaude/client-core/chat/socketCore/types'
import { getWebRuntimeEnv } from '../adapters/webRuntimeEnv'
import { apiErrorMessage } from '../api'
import { appUpdate } from '../appUpdate'
import { emitAssistantInflightPush } from '../assistantPush'
import { isRunningInDesktopApp } from '../desktopClientEnv'
import { incidentStore } from '../incidentStore'
import { readSessionServiceTier } from '../sessionServiceTier'
import { emitStudioPush } from '../studio/push'
import { ensureFirstTextPaintVisibilityTracking } from './firstTextPaintVisibility'
import type { ChatStatusClass } from './pure'
import { type TransientNotice, recoverySkippedNotice } from './recoveryNotices'
import { detectClientDeviceClass } from './socket/outboundSendAndRetry'
import {
  automaticTurnRecoveryTarget,
  exactUserReplayPayload,
  interruptedContinuationIdentity,
  interruptedContinuationTarget,
  messageAttemptIdempotencyKey,
  nextStreamRenderCostMs,
  preciseRetryEligible,
  streamNotifyWindowMs,
} from './socket/pureHelpers'

export {
  automaticTurnRecoveryTarget,
  exactUserReplayPayload,
  interruptedContinuationIdentity,
  interruptedContinuationTarget,
  LIVE_JOURNAL_MAX_MS,
  LIVE_JOURNAL_MAX_PAGES,
  LIVE_JOURNAL_OPEN_CURSOR,
  messageAttemptIdempotencyKey,
  nextStreamRenderCostMs,
  preciseRetryEligible,
  RECOVERY_ADOPTION_GRACE_MS,
  RECOVERY_DECISION_GRACE_MS,
  recoverySkippedNotice,
  streamNotifyWindowMs,
  TAPE_COMMIT_FINAL_GRACE_MS,
  UNPUBLISHED_TAPE_RETRY_DELAYS_MS,
  UNPUBLISHED_TAPE_RETRY_MAX_MS,
}
export type {
  ChatSnapshot,
  ChatSocketDeps,
  ChatStatusClass,
  DispatchStatus,
  InterruptedContinuationTarget,
  OfflineItem,
  QueuedSteerClaimHandle,
  TransientNotice,
}

const LIFECYCLE_DOM_EVENTS: Record<RuntimeLifecycleEvent, string> = {
  focus: 'focus',
  pageshow: 'pageshow',
  'billing-paid': 'openclaude:billing-paid',
  'model-policy-fixed': 'openclaude:model-policy-fixed',
}

function createBrowserSocketRuntimeEnv(): RuntimeEnvAdapter {
  const base = getWebRuntimeEnv()
  return {
    clientKind: 'web',
    clientVersion: base.clientVersion,
    get clientBuildId() {
      return base.clientBuildId
    },
    isBackground: () =>
      typeof document !== 'undefined' && document.visibilityState !== 'visible',
    isOnline: () =>
      typeof navigator === 'undefined' || navigator.onLine !== false,
    createWebSocket: (url: string, protocols?: string[]) =>
      new WebSocket(url, protocols) as unknown as WebSocketLike,
    fetch: (input: string, init?: HttpRequestInitLike) => base.fetch(input, init),
    subscribeNetworkChange: (listener) => {
      if (typeof window === 'undefined') return () => {}
      const onOnline = () => listener(true)
      const onOffline = () => listener(false)
      window.addEventListener('online', onOnline)
      window.addEventListener('offline', onOffline)
      return () => {
        window.removeEventListener('online', onOnline)
        window.removeEventListener('offline', onOffline)
      }
    },
    subscribeBackgroundChange: (listener) => {
      if (typeof document === 'undefined') return () => {}
      const onVis = () => listener(document.visibilityState !== 'visible')
      document.addEventListener('visibilitychange', onVis)
      return () => {
        document.removeEventListener('visibilitychange', onVis)
      }
    },
    subscribeLifecycleEvent: (event, listener) => {
      if (typeof window === 'undefined') return () => {}
      const domEvent = LIFECYCLE_DOM_EVENTS[event]
      window.addEventListener(domEvent, listener)
      return () => {
        window.removeEventListener(domEvent, listener)
      }
    },
  }
}

function createWebChatSocketHostAdapter(): ChatSocketHostAdapter {
  const runtimeEnv = createBrowserSocketRuntimeEnv()
  return {
    runtimeEnv,
    resolveWsUrl: () => {
      if (typeof WebSocket === 'undefined') return null
      const proto =
        typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss://' : 'ws://'
      const host = typeof location !== 'undefined' && location.host ? location.host : 'localhost'
      return `${proto}${host}${WS_PATH}${isRunningInDesktopApp() ? '?surface=desktop' : ''}`
    },
    openWebSocket: (url, protocols) => runtimeEnv.createWebSocket(url, protocols),
    isOnline: () => runtimeEnv.isOnline(),
    detectClientDeviceClass,
    readSessionServiceTier,
    formatSwitchAuthError: apiErrorMessage,
    onUserMessageAdded: ensureFirstTextPaintVisibilityTracking,
    onFrontendBuild: (build) => appUpdate.onServerBuild(build),
    onIncident: (frame) => incidentStore.ingest(frame),
    onStudioPush: (projectId) => emitStudioPush(projectId),
    onAssistantInflightPush: (frame) => emitAssistantInflightPush(frame),
    registerBusyProbe: (probe) => appUpdate.registerBusyProbe(probe),
    scheduleFrame: (cb) =>
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => cb()) : null,
    cancelFrame: (handle) => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
    },
  }
}

export class ChatSocket extends ChatSocketCore {
  /** A routing change requires a new handshake even on a healthy transport.
   * Close through the normal recovery path; don't tear down session state. */
  reconnectForExecutionEnv(): void {
    if (!this.gateReady || !this.laneReady || !isRunningInDesktopApp()) return
    const ws = this.ws
    if (ws && ws.readyState < 2) {
      this.relayReady = false
      this.reconnectAttempts = 0
      this.setStatus('正在切换执行环境…', 'connecting')
      ws.close(1000, 'execution environment changed')
    } else if (!ws || ws.readyState === 3) {
      this.retryConnectNow()
    }
  }

  constructor(deps: ChatSocketDeps) {
    super({
      ...deps,
      host: createWebChatSocketHostAdapter(),
    })
  }
}
