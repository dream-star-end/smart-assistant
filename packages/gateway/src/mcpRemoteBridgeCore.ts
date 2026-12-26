/**
 * Container-side Remote MCP Bridge Core (`openclaude-remote-mcp`).
 *
 * Security invariant ("credentials never enter containers"):
 * - Dynamically discovers the user's enabled Remote MCP servers via Master's
 *   credential-isolated internal proxy (`/v3/mcp/servers`).
 * - Proxies `tools/call` through Master (`/v3/mcp/servers/:slug/call`) where Master
 *   decrypts AES-256-GCM credentials (KMS AEAD), enforces SSRF IP-pinning, and executes
 *   upstream Streamable HTTP / SSE requests.
 * - Never handles, stores, or prints third-party API keys / Bearer tokens / headers.
 *
 * Reliability invariants:
 * - Zero-config graceful degradation: missing container auth / Master URL returns an
 *   empty tool list without crashing or noisy stderr loops.
 * - Collision-proof namespacing: exposes every tool under `<slug>__<tool>` bounded to
 *   48 ASCII `[A-Za-z0-9_-]` chars (compatible with Anthropic/OpenAI/Gemini/CC5 limits),
 *   with deterministic sha256 hash disambiguation on truncation or collisions.
 * - Per-server circuit breaker: repeated failures on one Remote MCP server open that
 *   server's breaker independently without affecting other Remote MCP servers.
 * - Bounded timeouts + stale LKG fallback on transient Master list blips.
 *
 * Kept free of `mcpStdioGuard` side effects so unit tests and gateway modules can import
 * it safely; the standalone stdio entrypoint `mcpRemoteBridgeServer.ts` imports
 * `mcpStdioGuard.js` first before starting this server.
 */

import { containerRedactionSettings, remoteMcpTimingSettings } from './gatewayRuntimeSettings.js'
import { createHash } from 'node:crypto'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import {
  CONNECTOR_NO_CONTAINER_TOKEN,
  CONNECTOR_NO_MASTER_BASE,
  CONNECTOR_RPC_NETWORK,
  CONNECTOR_RPC_TIMEOUT,
  ConnectorError,
} from './transport/connectorEndpoint.js'
import {
  type ContainerRemoteMcpServer,
  type ContainerRemoteMcpTool,
  type RemoteMcpCallOptions,
  RemoteMcpProxyError,
  callContainerRemoteMcpTool,
  listContainerRemoteMcpServers,
} from './transport/remoteMcpRpc.js'

export const OPENCLAUDE_REMOTE_MCP_SERVER_ID = 'openclaude-remote-mcp'
export const OPENCLAUDE_REMOTE_MCP_CODEX_ID = 'openclaude_remote_mcp'
export const OPENCLAUDE_REMOTE_MCP_VERSION = '1.0.0'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.mcp_remote_bridge', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
const MAX_EXPOSED_TOOL_NAME_LEN = reg('gateway.mcp_remote_bridge.max_exposed_tool_name_len', 48, 'chars', 'Exposed MCP tool name cap compatible with Anthropic/OpenAI/Gemini/CC5 limits', 'L1_protocol', 'truncate_with_ref')
const MAX_DESCRIPTION_CHARS = reg('gateway.mcp_remote_bridge.max_description_chars', 4096, 'chars', 'Remote MCP tool description truncation cap to bound catalog frame size', 'L1_protocol', 'truncate_with_ref')
const DEFAULT_LIST_TTL_MS = reg('gateway.mcp_remote_bridge.default_list_ttl_ms', 15_000, 'ms', 'Fresh cache TTL for Remote MCP tools/list discovery per container bridge', 'L2_budget')
const DEFAULT_STALE_LKG_MAX_MS = 5 * 60_000
const DEFAULT_LIST_TIMEOUT_MS = reg('gateway.mcp_remote_bridge.default_list_timeout_ms', 10_000, 'ms', 'RPC timeout for Master /v3/mcp/servers list discovery')
const DEFAULT_CALL_TIMEOUT_MS = reg('gateway.mcp_remote_bridge.default_call_timeout_ms', 60_000, 'ms', 'RPC timeout for Master /v3/mcp/servers/:slug/call execution')
const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3
const DEFAULT_CIRCUIT_FAILURE_WINDOW_MS = 60_000
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000
const MAX_TOTAL_BRIDGED_TOOLS = reg('gateway.mcp_remote_bridge.max_total_bridged_tools', 250, 'tools', 'Upper bound on bridged Remote MCP tools exposed per container session', 'L2_budget', 'truncate_with_ref')

export interface ExposedRemoteMcpRoute {
  readonly exposedName: string
  readonly slug: string
  readonly serverName: string
  readonly rawToolName: string
}

export interface CompiledRemoteMcpCatalog {
  readonly tools: Tool[]
  readonly routes: ReadonlyMap<string, ExposedRemoteMcpRoute>
  readonly fingerprint: string
  readonly serverCount: number
}

export interface CircuitBreakerState {
  readonly state: 'closed' | 'open' | 'half-open'
  readonly consecutiveFailures: number
  readonly openedAtMs: number | null
  readonly retryAfterMs: number
}

export interface RemoteMcpBridgeDeps {
  env?: NodeJS.ProcessEnv
  listServers?: (opts: RemoteMcpCallOptions) => Promise<ContainerRemoteMcpServer[]>
  callTool?: (
    slug: string,
    tool: string,
    args: Record<string, unknown>,
    opts: RemoteMcpCallOptions,
  ) => Promise<{ content: unknown[]; structuredContent?: unknown; isError?: boolean }>
  fetchImpl?: typeof fetch
  readFile?: (path: string, encoding: BufferEncoding) => string
  clock?: () => number
  listCacheTtlMs?: number
  staleLkgMaxMs?: number
  listTimeoutMs?: number
  callTimeoutMs?: number
  circuitFailureThreshold?: number
  circuitFailureWindowMs?: number
  circuitCooldownMs?: number
  onCatalogChanged?: (catalog: CompiledRemoteMcpCatalog) => void
}

export interface RemoteMcpCallToolResult {
  content: Array<Record<string, unknown>>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export interface RemoteMcpBridgeController {
  listTools(opts?: { forceRefresh?: boolean }): Promise<{ tools: Tool[] }>
  callTool(name: string, args: unknown): Promise<RemoteMcpCallToolResult>
  getCircuitState(slug: string): CircuitBreakerState
  invalidateCache(): void
  createServer(): Server
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const i = Math.floor(n)
  if (i < min) return min
  if (i > max) return max
  return i
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
  return cleaned || fallback
}

function shortIdentityHash(slug: string, rawToolName: string, hexLen = 6): string {
  return createHash('sha256')
    .update(`${slug}\0${rawToolName}`, 'utf8')
    .digest('hex')
    .slice(0, hexLen)
}

/**
 * Build a deterministic, ASCII-safe, length-bounded exposed tool name for a Remote MCP tool.
 * Always matches `/^[A-Za-z0-9_-]{1,48}$/` so Anthropic/OpenAI/Gemini/CC5 tool validation succeeds.
 */
export function buildExposedRemoteMcpToolName(
  slug: string,
  rawToolName: string,
  forceHashSuffix = false,
): string {
  const safeSlug = sanitizeSegment(slug.toLowerCase(), 'mcp')
  const safeTool = sanitizeSegment(rawToolName, 'tool')
  const candidate = `${safeSlug}__${safeTool}`
  if (!forceHashSuffix && candidate.length <= MAX_EXPOSED_TOOL_NAME_LEN) {
    return candidate
  }
  const suffix = `_${shortIdentityHash(slug, rawToolName, 6)}`
  const maxPrefix = MAX_EXPOSED_TOOL_NAME_LEN - suffix.length
  const prefix = candidate.slice(0, maxPrefix).replace(/[_-]+$/g, '') || 'mcp'
  return `${prefix}${suffix}`
}

function sanitizeInlineText(raw: string, maxLen: number): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable control chars
  const cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ').trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`
}

/**
 * Normalize upstream JSON Schema into a valid MCP Tool `inputSchema` object while
 * preserving all valid properties, required fields, nested defs, and constraints.
 */
export function normalizeRemoteMcpInputSchema(raw: unknown): Tool['inputSchema'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} }
  }
  const src = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined) out[k] = v
  }
  if (out.type !== 'object') {
    out.type = 'object'
  }
  if (
    out.properties !== undefined &&
    (typeof out.properties !== 'object' || out.properties === null || Array.isArray(out.properties))
  ) {
    out.properties = {}
  }
  if (!out.properties) {
    out.properties = {}
  }
  return out as Tool['inputSchema']
}

/**
 * Compile enabled Remote MCP servers from Master into collision-free MCP tools + routing table.
 * Malformed entries on one server are safely skipped without degrading other servers.
 */
export function compileRemoteMcpToolCatalog(
  servers: readonly ContainerRemoteMcpServer[],
): CompiledRemoteMcpCatalog {
  const validEntries: Array<{
    slug: string
    serverName: string
    tool: ContainerRemoteMcpTool
  }> = []

  const seenServerToolPairs = new Set<string>()
  for (const srv of servers) {
    if (!srv || typeof srv !== 'object') continue
    const slug = typeof srv.slug === 'string' ? srv.slug.trim().toLowerCase() : ''
    if (!slug) continue
    const serverName =
      typeof srv.name === 'string' && srv.name.trim() ? sanitizeInlineText(srv.name, 80) : slug
    const tools = Array.isArray(srv.tools) ? srv.tools : []
    for (const tool of tools) {
      if (!tool || typeof tool !== 'object') continue
      const rawToolName = typeof tool.name === 'string' ? tool.name.trim() : ''
      if (!rawToolName) continue
      const pairKey = `${slug}\0${rawToolName}`
      if (seenServerToolPairs.has(pairKey)) continue
      seenServerToolPairs.add(pairKey)
      validEntries.push({ slug, serverName, tool: { ...tool, name: rawToolName } })
      if (validEntries.length >= MAX_TOTAL_BRIDGED_TOOLS) break
    }
    if (validEntries.length >= MAX_TOTAL_BRIDGED_TOOLS) break
  }

  // Pass 1: count base exposed names to detect cross-server or sanitization collisions.
  const baseCounts = new Map<string, number>()
  const baseNames = validEntries.map((entry) => {
    const base = buildExposedRemoteMcpToolName(entry.slug, entry.tool.name, false)
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
    return base
  })

  // Pass 2: assign guaranteed-unique exposed names and compile Tool definitions.
  const tools: Tool[] = []
  const routes = new Map<string, ExposedRemoteMcpRoute>()
  const activeSlugs = new Set<string>()

  for (let i = 0; i < validEntries.length; i++) {
    const entry = validEntries[i]!
    const base = baseNames[i]!
    const collided = (baseCounts.get(base) ?? 0) > 1
    let exposedName = collided
      ? buildExposedRemoteMcpToolName(entry.slug, entry.tool.name, true)
      : base

    // Ultra-defensive secondary disambiguation in the vanishingly rare case of a 6-hex collision.
    if (routes.has(exposedName)) {
      const hash8 = shortIdentityHash(entry.slug, entry.tool.name, 8)
      const prefix = exposedName.slice(0, MAX_EXPOSED_TOOL_NAME_LEN - 9).replace(/[_-]+$/g, '') || 'mcp'
      exposedName = `${prefix}_${hash8}`
    }

    const rawDesc =
      typeof entry.tool.description === 'string' && entry.tool.description.trim()
        ? entry.tool.description.trim()
        : entry.tool.name
    const description = sanitizeInlineText(
      `[${entry.serverName} (${entry.slug})] ${rawDesc}`,
      MAX_DESCRIPTION_CHARS,
    )

    tools.push({
      name: exposedName,
      description,
      inputSchema: normalizeRemoteMcpInputSchema(entry.tool.inputSchema),
    })
    routes.set(exposedName, {
      exposedName,
      slug: entry.slug,
      serverName: entry.serverName,
      rawToolName: entry.tool.name,
    })
    activeSlugs.add(entry.slug)
  }

  const fingerprint = createHash('sha256')
    .update(JSON.stringify(tools.map((t) => [t.name, t.description, t.inputSchema])), 'utf8')
    .digest('hex')

  return {
    tools,
    routes,
    fingerprint,
    serverCount: activeSlugs.size,
  }
}

function isUnconfiguredEndpointError(err: unknown): boolean {
  return (
    err instanceof ConnectorError &&
    (err.code === CONNECTOR_NO_MASTER_BASE || err.code === CONNECTOR_NO_CONTAINER_TOKEN)
  )
}

function redactTokenFromMessage(msg: string, env: NodeJS.ProcessEnv): string {
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  if (token && token.length >= 8 && msg.includes(token)) {
    return msg.split(token).join('[REDACTED]')
  }
  return msg
}

/**
 * Format Master / upstream / transport errors into clear, actionable, secret-free text
 * that agents can understand and relay cleanly to the user.
 */
export function formatRemoteMcpBridgeError(
  err: unknown,
  ctx: { serverName: string; slug: string; toolName: string; env: NodeJS.ProcessEnv },
): string {
  const raw = formatRemoteMcpBridgeErrorRaw(err, ctx)
  return redactTokenFromMessage(raw, ctx.env)
}

function formatRemoteMcpBridgeErrorRaw(
  err: unknown,
  ctx: { serverName: string; slug: string; toolName: string; env: NodeJS.ProcessEnv },
): string {
  const label = `Remote MCP 插件「${ctx.serverName}」(${ctx.slug})`
  if (isUnconfiguredEndpointError(err)) {
    return `${label} 当前不可用：容器未配置 Master 内部代理通道。`
  }
  if (err instanceof RemoteMcpProxyError) {
    const code = err.remoteCode
    const safeRemoteMsg = err.remoteMessage
      ? redactTokenFromMessage(err.remoteMessage, ctx.env)
      : undefined
    const detail = safeRemoteMsg ? `（${safeRemoteMsg}）` : ''
    switch (code) {
      case 'UPSTREAM_AUTH_FAILED':
        return `${label} 鉴权失败，凭据可能无效或已过期${detail}。请引导用户前往「插件」页面检查或更新密钥后重试。`
      case 'DISABLED':
        return `${label} 当前已停用。请引导用户前往「插件」页面重新启用后再调用。`
      case 'NOT_FOUND':
        return `${label} 不存在或已被移除。`
      case 'UPSTREAM_TIMEOUT':
        return `${label} 调用工具 ${ctx.toolName} 超时，请稍后重试或缩小请求范围。`
      case 'SSRF_BLOCKED':
        return `${label} 的目标地址被安全策略拦截${detail}。`
      case 'RESPONSE_TOO_LARGE':
        return `${label} 返回内容超过安全体积上限，请缩小查询范围后重试。`
      case 'PROTOCOL_ERROR':
      case 'UPSTREAM_ERROR':
        return `${label} 上游服务返回异常${detail}，请稍后重试。`
      default:
        break
    }
    if (err.code === CONNECTOR_RPC_TIMEOUT) {
      return `${label} 调用工具 ${ctx.toolName} 超时，请稍后重试。`
    }
    if (err.code === CONNECTOR_RPC_NETWORK) {
      return `${label} 暂时无法连接到从简主控代理，请稍后重试。`
    }
    if (err.httpStatus === 401 || err.httpStatus === 403) {
      return `${label} 容器代理鉴权失败（HTTP ${err.httpStatus}），请稍后重试。`
    }
    return `${label} 调用失败（${safeRemoteMsg || err.message}）。`
  }
  if (err instanceof ConnectorError) {
    if (err.code === CONNECTOR_RPC_TIMEOUT) {
      return `${label} 调用工具 ${ctx.toolName} 超时，请稍后重试。`
    }
    if (err.code === CONNECTOR_RPC_NETWORK) {
      return `${label} 暂时无法连接到从简主控代理，请稍后重试。`
    }
    return `${label} 调用失败（${err.message}）。`
  }
  const msg = err instanceof Error ? err.message : String(err)
  return `${label} 调用工具 ${ctx.toolName} 时发生错误：${msg}`
}

/** Decide whether an error should count toward tripping a server's circuit breaker. */
function isCircuitBreakerTrippingError(err: unknown): boolean {
  if (isUnconfiguredEndpointError(err)) return false
  if (err instanceof RemoteMcpProxyError) {
    // User/config states like NOT_FOUND or DISABLED or BAD_REQUEST should not trip circuit.
    if (
      err.remoteCode === 'NOT_FOUND' ||
      err.remoteCode === 'DISABLED' ||
      err.remoteCode === 'BAD_REQUEST'
    ) {
      return false
    }
    return true
  }
  return true
}

function normalizeCallToolResult(
  raw: { content: unknown[]; structuredContent?: unknown; isError?: boolean },
  env: NodeJS.ProcessEnv,
): RemoteMcpCallToolResult {
  const blocks: Array<Record<string, unknown>> = []
  if (Array.isArray(raw.content)) {
    for (const item of raw.content) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = { ...(item as Record<string, unknown>) }
        if (typeof rec.text === 'string') {
          rec.text = redactTokenFromMessage(rec.text, env)
        }
        blocks.push(rec)
      } else if (typeof item === 'string') {
        blocks.push({ type: 'text', text: redactTokenFromMessage(item, env) })
      }
    }
  }
  if (blocks.length === 0) {
    if (raw.structuredContent !== undefined) {
      blocks.push({
        type: 'text',
        text: redactTokenFromMessage(JSON.stringify(raw.structuredContent, null, 2), env),
      })
    } else {
      blocks.push({ type: 'text', text: '' })
    }
  }
  const out: RemoteMcpCallToolResult = {
    content: blocks,
    ...(raw.isError === true ? { isError: true } : {}),
  }
  if (
    raw.structuredContent &&
    typeof raw.structuredContent === 'object' &&
    !Array.isArray(raw.structuredContent)
  ) {
    out.structuredContent = raw.structuredContent as Record<string, unknown>
  }
  return out
}

interface InternalBreakerEntry {
  consecutiveFailures: number
  lastFailureAtMs: number
  openedAtMs: number | null
}

/**
 * Create the stateful container-side Remote MCP bridge controller.
 * Manages dynamic catalog discovery, TTL + LKG caching, per-server circuit breakers,
 * timeout enforcement, and tool call proxying through Master.
 */
export function createRemoteMcpBridge(deps: RemoteMcpBridgeDeps = {}): RemoteMcpBridgeController {
  const env = deps.env
  const timing = remoteMcpTimingSettings(env)
  const clock = deps.clock ?? (() => Date.now())
  const listFn = deps.listServers ?? listContainerRemoteMcpServers
  const callFn = deps.callTool ?? callContainerRemoteMcpTool

  const listCacheTtlMs =
    deps.listCacheTtlMs ??
    parseBoundedInt(timing.listTtl, DEFAULT_LIST_TTL_MS, 0, 300_000)
  const staleLkgMaxMs = deps.staleLkgMaxMs ?? DEFAULT_STALE_LKG_MAX_MS
  const listTimeoutMs =
    deps.listTimeoutMs ??
    parseBoundedInt(timing.listTimeout, DEFAULT_LIST_TIMEOUT_MS, 1_000, 30_000)
  const callTimeoutMs =
    deps.callTimeoutMs ??
    parseBoundedInt(timing.callTimeout, DEFAULT_CALL_TIMEOUT_MS, 2_000, 180_000)
  const failureThreshold = deps.circuitFailureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD
  const failureWindowMs = deps.circuitFailureWindowMs ?? DEFAULT_CIRCUIT_FAILURE_WINDOW_MS
  const cooldownMs = deps.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS

  const emptyCatalog: CompiledRemoteMcpCatalog = {
    tools: [],
    routes: new Map(),
    fingerprint: 'empty',
    serverCount: 0,
  }

  let cachedCatalog: CompiledRemoteMcpCatalog = emptyCatalog
  let cachedAtMs: number | null = null
  let inflightRefresh: Promise<CompiledRemoteMcpCatalog> | null = null
  const breakers = new Map<string, InternalBreakerEntry>()

  function getBreakerEntry(slug: string): InternalBreakerEntry {
    let entry = breakers.get(slug)
    if (!entry) {
      entry = { consecutiveFailures: 0, lastFailureAtMs: 0, openedAtMs: null }
      breakers.set(slug, entry)
    }
    return entry
  }

  function getCircuitState(slug: string): CircuitBreakerState {
    const now = clock()
    const entry = breakers.get(slug)
    if (!entry) {
      return { state: 'closed', consecutiveFailures: 0, openedAtMs: null, retryAfterMs: 0 }
    }
    if (entry.openedAtMs !== null) {
      const elapsed = now - entry.openedAtMs
      if (elapsed < cooldownMs) {
        return {
          state: 'open',
          consecutiveFailures: entry.consecutiveFailures,
          openedAtMs: entry.openedAtMs,
          retryAfterMs: Math.max(0, cooldownMs - elapsed),
        }
      }
      return {
        state: 'half-open',
        consecutiveFailures: entry.consecutiveFailures,
        openedAtMs: entry.openedAtMs,
        retryAfterMs: 0,
      }
    }
    return {
      state: 'closed',
      consecutiveFailures: entry.consecutiveFailures,
      openedAtMs: null,
      retryAfterMs: 0,
    }
  }

  function recordServerSuccess(slug: string): void {
    breakers.delete(slug)
  }

  function recordServerFailure(slug: string): void {
    const now = clock()
    const entry = getBreakerEntry(slug)
    if (entry.openedAtMs !== null) {
      // Half-open probe failed: re-open circuit immediately.
      entry.consecutiveFailures += 1
      entry.lastFailureAtMs = now
      entry.openedAtMs = now
      return
    }
    if (entry.lastFailureAtMs > 0 && now - entry.lastFailureAtMs > failureWindowMs) {
      entry.consecutiveFailures = 0
    }
    entry.consecutiveFailures += 1
    entry.lastFailureAtMs = now
    if (entry.consecutiveFailures >= failureThreshold) {
      entry.openedAtMs = now
    }
  }

  function clientCallOpts(timeoutMs: number): RemoteMcpCallOptions {
    return {
      env,
      timeoutMs,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.readFile ? { readFile: deps.readFile } : {}),
    }
  }

  async function refreshCatalog(forceRefresh = false): Promise<CompiledRemoteMcpCatalog> {
    const now = clock()
    if (
      !forceRefresh &&
      cachedAtMs !== null &&
      listCacheTtlMs > 0 &&
      now - cachedAtMs < listCacheTtlMs
    ) {
      return cachedCatalog
    }
    if (inflightRefresh) return inflightRefresh

    const run = (async () => {
      try {
        const servers = await listFn(clientCallOpts(listTimeoutMs))
        const prevFingerprint = cachedCatalog.fingerprint
        const hadPrev = cachedAtMs !== null
        const compiled = compileRemoteMcpToolCatalog(servers)
        cachedCatalog = compiled
        cachedAtMs = clock()
        if (hadPrev && prevFingerprint !== compiled.fingerprint) {
          deps.onCatalogChanged?.(compiled)
        }
        return compiled
      } catch (err) {
        // Zero-config environment: return empty tool list silently without erroring.
        if (isUnconfiguredEndpointError(err)) {
          cachedCatalog = emptyCatalog
          cachedAtMs = clock()
          return emptyCatalog
        }
        // Transient Master outage: serve bounded LKG catalog if still fresh enough.
        if (cachedAtMs !== null && clock() - cachedAtMs <= staleLkgMaxMs) {
          return cachedCatalog
        }
        return emptyCatalog
      } finally {
        inflightRefresh = null
      }
    })()

    inflightRefresh = run
    return run
  }

  async function listTools(opts?: { forceRefresh?: boolean }): Promise<{ tools: Tool[] }> {
    const catalog = await refreshCatalog(opts?.forceRefresh === true)
    return { tools: catalog.tools }
  }

  async function callTool(name: string, rawArgs: unknown): Promise<RemoteMcpCallToolResult> {
    const cleanName = typeof name === 'string' ? name.trim() : ''
    if (!cleanName) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Remote MCP tool name is required.' }],
      }
    }

    let route = cachedCatalog.routes.get(cleanName)
    if (!route) {
      const refreshed = await refreshCatalog(true)
      route = refreshed.routes.get(cleanName)
    }
    if (!route) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `未找到已启用的 Remote MCP 工具「${cleanName}」。该插件可能已被停用、移除或工具列表已变更，请刷新工具列表后重试。`,
          },
        ],
      }
    }

    const argsObj: Record<string, unknown> =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {}

    const breaker = getCircuitState(route.slug)
    if (breaker.state === 'open') {
      const retrySec = Math.max(1, Math.ceil(breaker.retryAfterMs / 1000))
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Remote MCP 插件「${route.serverName}」(${route.slug}) 连续调用失败，已触发熔断保护，约 ${retrySec} 秒后自动恢复。其他插件不受影响。`,
          },
        ],
      }
    }

    try {
      const result = await callFn(
        route.slug,
        route.rawToolName,
        argsObj,
        clientCallOpts(callTimeoutMs),
      )
      recordServerSuccess(route.slug)
      return normalizeCallToolResult(result, env ?? containerRedactionSettings())
    } catch (err) {
      if (isCircuitBreakerTrippingError(err)) {
        recordServerFailure(route.slug)
      }
      if (
        err instanceof RemoteMcpProxyError &&
        (err.remoteCode === 'DISABLED' || err.remoteCode === 'NOT_FOUND')
      ) {
        // Server state changed on Master: invalidate local list cache so next tools/list reflects it.
        cachedAtMs = null
      }
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: formatRemoteMcpBridgeError(err, {
              serverName: route.serverName,
              slug: route.slug,
              toolName: route.rawToolName,
              env: env ?? containerRedactionSettings(),
            }),
          },
        ],
      }
    }
  }

  function invalidateCache(): void {
    cachedAtMs = null
  }

  function createServer(): Server {
    const server = new Server(
      { name: OPENCLAUDE_REMOTE_MCP_SERVER_ID, version: OPENCLAUDE_REMOTE_MCP_VERSION },
      { capabilities: { tools: { listChanged: true } } },
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => listTools())
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const result = await callTool(req.params.name, req.params.arguments)
      return result as unknown as {
        content: Array<{ type: 'text'; text: string }>
        structuredContent?: Record<string, unknown>
        isError?: boolean
      }
    })
    return server
  }

  return {
    listTools,
    callTool,
    getCircuitState,
    invalidateCache,
    createServer,
  }
}

export async function startRemoteMcpBridgeServer(deps: RemoteMcpBridgeDeps = {}): Promise<Server> {
  let activeServer: Server | null = null
  const bridge = createRemoteMcpBridge({
    ...deps,
    onCatalogChanged: (catalog) => {
      deps.onCatalogChanged?.(catalog)
      if (activeServer) {
        void activeServer.sendToolListChanged().catch(() => {})
      }
    },
  })
  const server = bridge.createServer()
  activeServer = server
  const transport = new StdioServerTransport()
  let orphanExitScheduled = false
  const onDisconnect = () => {
    if (orphanExitScheduled) return
    orphanExitScheduled = true
    process.exitCode = 0
    const forceExit = setTimeout(() => process.exit(0), 250)
    forceExit.unref()
  }
  transport.onclose = onDisconnect
  process.stdin.once('end', onDisconnect)
  process.stdin.once('close', onDisconnect)
  await server.connect(transport)
  return server
}
