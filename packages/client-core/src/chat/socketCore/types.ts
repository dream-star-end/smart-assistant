import type { RuntimeEnvAdapter, RuntimeLifecycleEvent, WebSocketLike } from '../../adapters'
import type { AssistantInflightWire, IncidentWire, StudioEventWire } from '../frames'
import type { ChatSocketDeps, SocketCtx } from '../socket/types'

export * from '../socket/types'
export type { RuntimeLifecycleEvent }

export type ClientDeviceClass = 'desktop' | 'tablet' | 'mobile'

/**
 * Optional zero-DOM host integration hooks for `ChatSocketCore`.
 * Web (`packages/web-react`), Desktop (Electron), and Mobile (RN/Capacitor) inject host capabilities
 * here and via `RuntimeEnvAdapter` without `client-core` ever referencing browser globals.
 */
export interface ChatSocketHostAdapter {
  readonly runtimeEnv?: RuntimeEnvAdapter
  /** Resolves the full `ws://` / `wss://` endpoint URL; returning `null` aborts connection cleanly. */
  resolveWsUrl?: () => string | null
  /** Optional custom WebSocket factory override (defaults to `runtimeEnv.createWebSocket`). */
  openWebSocket?: (url: string, protocols: string[]) => WebSocketLike | null
  /** Optional online probe override (defaults to `runtimeEnv.isOnline()`). */
  isOnline?: () => boolean
  /** Optional viewport/device classification attached to outbound `inbound.message`. */
  detectClientDeviceClass?: () => ClientDeviceClass | undefined
  /** Optional per-session serviceTier lookup (`'fast' | 'ultrafast' | null`). */
  readSessionServiceTier?: (sessId: string) => string | null | undefined
  /** Optional host error formatter for 4xx model-switch cost authorization refusals. */
  formatSwitchAuthError?: (error: unknown, fallback: string) => string
  /** Optional first-text-paint visibility tracking hook invoked when a local user message row is added. */
  onUserMessageAdded?: (userMessageTs: number) => void
  /** Optional `sys.frontend_build` handler (e.g. Web `appUpdate.onServerBuild`). */
  onFrontendBuild?: (build: unknown) => void
  /** Optional `sys.incident` handler (e.g. Web `incidentStore.ingest`). */
  onIncident?: (frame: IncidentWire) => void
  /** Optional `sys.studio_event` / WS open studio refresh hook (`null` on socket open). */
  onStudioPush?: (projectId: string | null, event?: StudioEventWire['event']) => void
  /** Optional `sys.assistant_inflight` / WS open assistant inflight refresh hook (`null` on socket open). */
  onAssistantInflightPush?: (frame: AssistantInflightWire | null) => void
  /** Optional busy-state probe registration (e.g. Web `appUpdate.registerBusyProbe`). */
  registerBusyProbe?: (probe: () => boolean) => void
  /** Optional animation-frame scheduler (Web `requestAnimationFrame`; omit for microtask flush). */
  scheduleFrame?: (cb: () => void) => number | null
  /** Optional animation-frame canceller (Web `cancelAnimationFrame`). */
  cancelFrame?: (handle: number) => void
}

export type ChatSocketCoreDeps = ChatSocketDeps & {
  host?: ChatSocketHostAdapter
}

export interface SocketCoreCtx extends SocketCtx {
  readonly host?: ChatSocketHostAdapter
}
