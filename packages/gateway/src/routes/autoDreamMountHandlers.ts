/**
 * Gateway subsystem mount helpers extracted from server.ts (OCV5-928):
 * Auto-Dream / Optimizer wiring, PromptQueue coordinator hooks, ToolBroker approval bridge,
 * local-execution error mapping, MCP tool availability, OAuth provider configs, and idempotency lookup.
 *
 * Pure `gateway-interface` module: zero value imports from container-only modules.
 */
import type { AgentDef, OpenClaudeConfig } from '@openclaude/storage'
import type { WebSocket } from 'ws'
import type { Logger } from '../logger.js'
import type { LocalExecutionRejectCode } from '../modelCatalogClient.js'
import type { PromptQueueCoordinator } from '../promptQueueCoordinator.js'
import type {
  ToolBrokerApprovalBridge,
  ToolBrokerApprovalCardContext,
} from '../remoteSwarmLocal.js'
import type { WechatStartOutcome } from '../wechatInboundCompensate.js'

export interface OAuthProviderConfig {
  clientId: string
  authUrl: string
  tokenUrl: string
  redirect: string
  scopes: string
  extraParams?: Record<string, string>
}

export const GATEWAY_OAUTH_PROVIDERS: Record<string, OAuthProviderConfig> = {
  claude: {
    clientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
    authUrl: 'https://claude.com/cai/oauth/authorize',
    tokenUrl: 'https://platform.claude.com/v1/oauth/token',
    redirect: 'https://platform.claude.com/oauth/code/callback',
    scopes: 'user:profile user:inference user:sessions:claude_code user:mcp_servers',
  },
}

export interface GatewayIdempotencyEntry {
  ts: number
  wechat?: {
    sessionKey: string
    peerId: string
    agentId: string
    started: boolean
    completed?: boolean
    traceId?: string
    startPromise?: Promise<WechatStartOutcome>
  }
}

export function lookupGatewayIdempotencyEntry(
  store: Map<string, GatewayIdempotencyEntry>,
  key: string,
  ttlOf: (entry: GatewayIdempotencyEntry) => number,
  now = Date.now(),
): GatewayIdempotencyEntry | null {
  if (!key) return null
  if (store.size > 100) {
    for (const [k, entry] of store) {
      if (now - entry.ts > ttlOf(entry)) store.delete(k)
    }
  }
  const entry = store.get(key)
  if (!entry) return null
  if (now - entry.ts >= ttlOf(entry)) {
    store.delete(key)
    return null
  }
  return entry
}

/** Mirror SubprocessRunner's MCP merge rules for prompt/upload hints (metadata-only). */
export function collectAvailableMcpToolNames(
  config: OpenClaudeConfig,
  agent?: AgentDef,
): string[] {
  const tools = new Set<string>()
  const effectiveProvider = agent?.provider ?? config.provider
  const toolsetDefs = config.toolsets
  const agentToolsets = agent?.toolsets ?? config.defaults.toolsets
  let allowedMcpIds: Set<string> | null = null
  if (agentToolsets && agentToolsets.length > 0 && toolsetDefs) {
    allowedMcpIds = new Set<string>()
    for (const ts of agentToolsets) {
      const ids = toolsetDefs[ts]
      if (ids) for (const id of ids) allowedMcpIds.add(id)
    }
    allowedMcpIds.add('openclaude-memory')
  }
  const addTools = (id: string, names?: string[], bypassToolset = false) => {
    if (!bypassToolset && allowedMcpIds && !allowedMcpIds.has(id)) return
    for (const name of names ?? []) tools.add(name)
  }
  for (const srv of config.mcpServers ?? []) {
    if (srv.enabled === false) continue
    if (srv.provider && srv.provider !== effectiveProvider) continue
    addTools(srv.id, srv.tools)
  }
  for (const srv of agent?.mcpServers ?? []) {
    if (srv.enabled === false) continue
    addTools(srv.id, srv.tools, true)
  }
  return [...tools]
}

export function mapLocalExecutionRejectCodeToHttp(
  code: LocalExecutionRejectCode | undefined,
  err: unknown,
  log: Logger,
): { code: LocalExecutionRejectCode; httpStatus: number; message: string } | undefined {
  if (!code) return undefined
  const detail = err instanceof Error ? err.message : String(err)
  log.warn('local_execution_rejected', { code, detail })
  switch (code) {
    case 'DELEGATE_CODEX_UNSUPPORTED':
      return { code, httpStatus: 409, message: `DELEGATE_CODEX_UNSUPPORTED: ${detail}` }
    case 'MODEL_NOT_AVAILABLE':
      return { code, httpStatus: 403, message: `MODEL_NOT_AVAILABLE: ${detail}` }
    case 'MODEL_CATALOG_UNAVAILABLE':
      return { code, httpStatus: 503, message: `MODEL_CATALOG_UNAVAILABLE: ${detail}` }
    case 'DELEGATE_MODEL_UNKNOWN':
    case 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED':
      return { code, httpStatus: 400, message: `${code}: ${detail}` }
  }
}

export interface ToolBrokerApprovalBridgeHost {
  getSessionByKey(sessionKey: string): { agentId?: string; channel?: string; peerId?: string; userId?: string } | undefined
  makePeerKey(userId: string, channel: string, peerId: string): string
  setPendingPermission(
    requestId: string,
    entry: {
      sessionKey: string
      toolName: string
      input: Record<string, unknown>
      peerKey: string
      userId: string
      channel: string
      peer: { id: string; kind: 'dm' | 'group' }
      expiresAt: number
      detachedAskUser: boolean
    },
  ): void
  takePendingPermission(requestId: string):
    | { userId: string; channel: string; peer: { id: string; kind: 'dm' | 'group' }; peerKey: string }
    | undefined
  persistDetachedAskUserCard(args: {
    requestId: string
    questions: Array<{ question: string; header: string; options: Array<{ label: string }> }>
    sessionKey: string
    userId: string
    channel: string
    peer: { id: string; kind: 'dm' | 'group' }
    expiresAt: number
    agentId: string
  }): Promise<unknown>
  sendStampedSessionFrame(sessionKey: string, peerKey: string, frame: Record<string, unknown>): void
  recordSettlement(
    requestId: string,
    entry: {
      behavior: 'allow' | 'deny'
      channel: string
      peer: { id: string; kind: 'dm' | 'group' }
      sessionKey: string
      userId: string
    },
  ): void
  broadcastPermissionSettled(
    peerKey: string,
    payload: {
      sessionKey: string
      channel: string
      peer: { id: string; kind: 'dm' | 'group' }
      requestId: string
      behavior: 'allow' | 'deny'
      reason: 'remote' | 'already_settled' | 'disconnect' | 'timeout' | 'crashed' | 'user_stop'
    },
  ): void
  patchDetachedAskUserResolved(
    pending: {
      peer: { id: string; kind: 'dm' | 'group' }
      userId: string
      sessionKey: string
      channel: string
    },
    requestId: string,
    patch: Record<string, unknown>,
  ): Promise<void>
}

export function createGatewayToolBrokerApprovalBridge(
  host: ToolBrokerApprovalBridgeHost,
): ToolBrokerApprovalBridge {
  const resolveTarget = (sessionKey: string) => {
    const s = host.getSessionByKey(sessionKey)
    const parts = sessionKey.split(':')
    const agentId = s?.agentId ?? (parts[1] || 'main')
    const channel = s?.channel ?? (parts[2] || 'webchat')
    const peerKind: 'dm' | 'group' = sessionKey.includes(':group:') ? 'group' : 'dm'
    const peerId = s?.peerId ?? (parts.slice(4).join(':') || sessionKey)
    const userId = s?.userId ?? 'default'
    return {
      agentId,
      channel,
      peer: { id: peerId, kind: peerKind },
      userId,
      peerKey: host.makePeerKey(userId, channel, peerId),
    }
  }
  return {
    openApprovalCard: async (ctx: ToolBrokerApprovalCardContext) => {
      const t = resolveTarget(ctx.sessionKey)
      const questions = [
        {
          question: `Approve tool "${ctx.toolName}"? ${ctx.reason}`,
          header: 'ToolBroker Approval',
          options: [{ label: 'Approve' }, { label: 'Deny' }],
        },
      ]
      const input = {
        questions,
        toolName: ctx.toolName,
        ...(ctx.command ? { command: ctx.command } : {}),
        approvalId: ctx.approvalId,
      }
      host.setPendingPermission(ctx.requestId, {
        sessionKey: ctx.sessionKey,
        toolName: ctx.toolName,
        input,
        peerKey: t.peerKey,
        userId: t.userId,
        channel: t.channel,
        peer: t.peer,
        expiresAt: ctx.expiresAt,
        detachedAskUser: false,
      })
      await host.persistDetachedAskUserCard({
        requestId: ctx.requestId,
        questions,
        sessionKey: ctx.sessionKey,
        userId: t.userId,
        channel: t.channel,
        peer: t.peer,
        expiresAt: ctx.expiresAt,
        agentId: t.agentId,
      })
      host.sendStampedSessionFrame(ctx.sessionKey, t.peerKey, {
        type: 'outbound.permission_request',
        sessionKey: ctx.sessionKey,
        channel: t.channel,
        peer: t.peer,
        requestId: ctx.requestId,
        toolName: ctx.toolName,
        inputPreview: JSON.stringify(input).slice(0, 400),
        inputJson: input,
        expiresAt: ctx.expiresAt,
        detachedAskUser: false,
      })
    },
    settleApprovalCard: async (s) => {
      const p = host.takePendingPermission(s.requestId)
      const t = p
        ? { userId: p.userId, channel: p.channel, peer: p.peer, peerKey: p.peerKey }
        : resolveTarget(s.sessionKey)
      host.recordSettlement(s.requestId, {
        behavior: s.behavior,
        channel: t.channel,
        peer: t.peer,
        sessionKey: s.sessionKey,
        userId: t.userId,
      })
      host.broadcastPermissionSettled(t.peerKey, {
        sessionKey: s.sessionKey,
        channel: t.channel,
        peer: t.peer,
        requestId: s.requestId,
        behavior: s.behavior,
        reason: s.reason,
      })
      await host.patchDetachedAskUserResolved(
        { peer: t.peer, userId: t.userId, sessionKey: s.sessionKey, channel: t.channel },
        s.requestId,
        { _resolved: true, _behavior: s.behavior, _settledReason: s.reason },
      )
    },
  }
}

export type PromptQueueCoordinatorCallbacks = ConstructorParameters<typeof PromptQueueCoordinator>[1]

export function buildPromptQueueCoordinatorCallbacks(deps: {
  broadcast: PromptQueueCoordinatorCallbacks['broadcast']
  direct: (
    context: Parameters<PromptQueueCoordinatorCallbacks['direct']>[0],
    requester: WebSocket,
    snapshot: Parameters<PromptQueueCoordinatorCallbacks['direct']>[2],
  ) => void
  sendDispatch: PromptQueueCoordinatorCallbacks['sendDispatch']
  interruptExactSession: (sessionKey: string, turnId: string) => boolean
  interruptRemoteSwarm: (sessionKey: string, reason: string) => Promise<boolean>
  persistInterruptedTurn: (args: {
    sessionKey: string
    peerId: string
    agentId: string
    userId: string
    turnIndex: number
    turnKey: string
    clientMessageId: string
  }) => Promise<unknown>
  kickPersistence: () => void
  log: Logger
}): PromptQueueCoordinatorCallbacks {
  return {
    broadcast: deps.broadcast,
    direct: (context, requester, snapshot) =>
      deps.direct(context, requester as WebSocket, snapshot),
    sendDispatch: deps.sendDispatch,
    interruptExact: async (context, turnId) => {
      const ok = deps.interruptExactSession(context.owner.sessionKey, turnId)
      if (ok) await deps.interruptRemoteSwarm(context.owner.sessionKey, 'prompt_queue_interrupt')
      return ok
    },
    persistInterrupted: async ({ context, detail, turnId, turnIndex }) => {
      await deps.persistInterruptedTurn({
        sessionKey: context.owner.sessionKey,
        peerId: context.owner.clientSessionId,
        agentId: context.owner.agentId,
        userId: context.userId,
        turnIndex,
        turnKey: turnId,
        clientMessageId: detail.clientMessageId,
      })
    },
    kickPersistence: deps.kickPersistence,
    log: {
      info: (message, fields) => deps.log.info(message, fields),
      warn: (message, fields) => deps.log.warn(message, fields),
      error: (message, fields) =>
        deps.log.error(message, fields, fields?.error ? new Error(String(fields.error)) : undefined),
    },
  }
}
