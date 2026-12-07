/**
 * Pure TypeScript port contracts for gateway control-plane decoupling (Phase 3 SCC governance).
 *
 * Strictly type-only (zero runtime imports, zero runtime code). Consumers import via
 * `import type` so handlers, WS connection, inbound dispatch, routes, and session
 * modules depend on abstract ports rather than `server.ts` / `sessionManager.ts`.
 *
 * Recommended `arch/modules.json` mapping: `packages/gateway/src/contracts/**` -> `gateway-core`
 * (L1, `core-types`, scope `["master", "container"]`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import type {
  GatewayEvent,
  GatewayEventType,
  OutboundMessage,
} from '@openclaude/protocol'
import type { AgentsConfig } from '@openclaude/storage'
import type { WebSocket } from 'ws'
import type {
  isFileAllowed,
  isFileBlocked,
  isUploadMimeAllowed,
  makeUserScopedMediaPredicate,
  uploadExtForMime,
} from '../gatewayFilePolicy.js'
import type {
  CommercialHook,
  GatewayDeps,
  LiveRunnerSessionView,
} from '../gatewayTypes.js'
import type {
  LocalExecutionDecision,
  SyntheticTurnModel,
  localExecutionOverride,
  resolveExecutionModel,
  resolveLocalExecutionIfEnforced,
  resolveSyntheticTurnModel,
} from '../localExecution.js'
import type { Logger } from '../logger.js'
import type {
  EnginePreheatBody,
  EnginePreheatValidation,
  SessionPreheatHost,
  runSessionPreheat,
  validateEnginePreheatBody,
} from '../sessionPreheat.js'
import type { SessionRepoStatusOut } from '../sessionRepoWorkspace.js'
import type { SessionRegistryPort } from './sessionRegistryPort.js'
export type { TurnModelAuthority } from './turnAuthorityTypes.js'

export type { CommercialHook, GatewayDeps, LiveRunnerSessionView, LocalExecutionDecision, SyntheticTurnModel }

/** Injected local-execution policy port assembled by `server.ts` (L6 composition root). */
export interface LocalExecutionPort {
  resolveLocalExecutionIfEnforced: typeof resolveLocalExecutionIfEnforced
  localExecutionOverride: typeof localExecutionOverride
  resolveSyntheticTurnModel: typeof resolveSyntheticTurnModel
  resolveExecutionModel: typeof resolveExecutionModel
}

/** Injected engine-preheat port assembled by `server.ts` (L6 composition root). */
export interface SessionPreheatPort {
  validateEnginePreheatBody: typeof validateEnginePreheatBody
  runSessionPreheat: typeof runSessionPreheat
}

export type { EnginePreheatBody, EnginePreheatValidation, SessionPreheatHost }

/** Injected file/media upload ACL policy port assembled by `server.ts`. */
export interface GatewayFilePolicyPort {
  isFileAllowed: typeof isFileAllowed
  makeUserScopedMediaPredicate: typeof makeUserScopedMediaPredicate
  isFileBlocked: typeof isFileBlocked
  isUploadMimeAllowed: typeof isUploadMimeAllowed
  uploadExtForMime: typeof uploadExtForMime
}

/** Structural contract for the in-process gateway event bus. */
export interface GatewayEventBusPort {
  emit<K extends GatewayEventType>(type: K, event: Extract<GatewayEvent, { type: K }>): void
  on(event: string, listener: (payload: GatewayEvent) => void): unknown
  off(event: string, listener: (payload: GatewayEvent) => void): unknown
}

/** Minimal outbound WS / channel delivery port used by handlers and dispatch. */
export interface WsBroadcastPort {
  deliver(out: OutboundMessage & { _sessionKey?: string; _userId?: string }, adapter?: ChannelAdapter): void
  _sendStatusFrame(ws: WebSocket, frame: SessionRepoStatusOut): void
  _sendStampedSessionFrame(sessionKey: string, peerKey: string, wireFrame: Record<string, unknown>): void
}

/** Core Gateway context shared across HTTP/WS/turn handlers without importing `server.ts`. */
export interface GatewayContextPort {
  readonly deps: GatewayDeps
  readonly log: Logger
  readonly sessions: SessionRegistryPort
  _getAgentsConfig(): Promise<AgentsConfig>
  getUserId(req: IncomingMessage): string
  readBody(req: IncomingMessage, maxBytes?: number): Promise<string>
  sendJson(res: ServerResponse, code: number, body: unknown): void
  sendError(res: ServerResponse, code: number, message: string): void
  sendInternalError(res: ServerResponse, err: unknown): void
}
