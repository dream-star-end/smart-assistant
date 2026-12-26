/**
 * mcpProjectionHelper — unified MCP server projection for all local engines
 * (Antigravity, Codex, Pi) matching the 3-layer semantics of learningContextBuilder / cc5ToolHost.
 *
 * Layering & gating:
 *   - Read-only turns, assistant orchestrator turns, and hermetic no-tools turns mount zero
 *     configured global/agent MCP servers (built-in openclaude-memory handles its own gating).
 *   - Toolsets filter global `config.mcpServers` via `config.toolsets[ts]`; when an agent has
 *     no explicit `agentToolsets`, falls back to `config.defaults.toolsets`.
 *   - `agentMcpServers` override same-id global entries and bypass toolset/provider filters.
 *   - Defensive validation drops reserved platform IDs, malformed IDs, illegal commands,
 *     invalid HTTP/SSE URLs, and duplicate entries within the same layer.
 */
import { createHash } from 'node:crypto'
import type { McpServerConfig, OpenClaudeConfig, ToolsetDefs } from '@openclaude/storage'
import { OPENCLAUDE_REMOTE_MCP_CODEX_ID, OPENCLAUDE_REMOTE_MCP_SERVER_ID } from '../contracts/engineMcpNames.js'

const RESERVED_PLATFORM_MCP_IDS = new Set([
  'openclaude-memory',
  'openclaude_memory',
  OPENCLAUDE_REMOTE_MCP_SERVER_ID,
  OPENCLAUDE_REMOTE_MCP_CODEX_ID,
])

const SAFE_MCP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const CONTROL_CHAR_RE = /[\0\r\n]/

export interface ProjectedStdioMcpServer {
  readonly id: string
  readonly type: 'stdio'
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly tools?: readonly string[]
}

export interface ProjectedHttpMcpServer {
  readonly id: string
  readonly type: 'http' | 'sse'
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly tools?: readonly string[]
}

export type ProjectedMcpServer = ProjectedStdioMcpServer | ProjectedHttpMcpServer

export interface ResolveProjectedMcpServersInput {
  readonly config?: Partial<Pick<OpenClaudeConfig, 'mcpServers' | 'toolsets' | 'defaults' | 'provider'>> | null
  readonly effectiveProvider?: string
  readonly agentToolsets?: readonly string[]
  readonly agentMcpServers?: readonly McpServerConfig[]
  readonly readOnly?: boolean
  readonly assistantOrchestrator?: boolean
  readonly hermeticNoTools?: boolean
  /**
   * Optional non-secret base environment defaults (e.g. OPENCLAUDE_AGENT_ID,
   * OPENCLAUDE_HOME, OPENCLAUDE_SESSION_KEY) merged underneath each stdio
   * server's configured `env`. Never pass gateway tokens or API secrets here.
   */
  readonly stdioBaseEnv?: Readonly<Record<string, string>>
}

function sanitizeStringRecord(
  record: Readonly<Record<string, string>> | undefined,
  options: { rejectEqualsInKey?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!record || typeof record !== 'object' || Array.isArray(record)) return out
  for (const [rawKey, rawVal] of Object.entries(record)) {
    if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue
    const key = rawKey.trim()
    if (!key || CONTROL_CHAR_RE.test(key)) continue
    if (options.rejectEqualsInKey && key.includes('=')) continue
    if (rawVal.includes('\0')) continue
    out[key] = rawVal
  }
  return out
}

function sanitizeToolsList(tools: readonly string[] | undefined): readonly string[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of tools) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}

function sanitizeMcpServer(
  srv: McpServerConfig | null | undefined,
  stdioBaseEnv?: Readonly<Record<string, string>>,
): ProjectedMcpServer | null {
  if (!srv || typeof srv !== 'object') return null
  if (srv.enabled === false) return null

  const id = typeof srv.id === 'string' ? srv.id.trim() : ''
  if (!id || !SAFE_MCP_ID_RE.test(id)) return null
  if (RESERVED_PLATFORM_MCP_IDS.has(id) || RESERVED_PLATFORM_MCP_IDS.has(toCodexMcpServerKey(id))) {
    return null
  }

  const tools = sanitizeToolsList(srv.tools)

  if (srv.type === 'http' || srv.type === 'sse') {
    const rawUrl = typeof srv.url === 'string' ? srv.url.trim() : ''
    if (!rawUrl || CONTROL_CHAR_RE.test(rawUrl)) return null
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const headers = sanitizeStringRecord(srv.headers)
    return {
      id,
      type: srv.type,
      url: rawUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(tools ? { tools } : {}),
    }
  }

  if (srv.type === undefined || srv.type === 'stdio') {
    const command = typeof srv.command === 'string' ? srv.command.trim() : ''
    if (!command || CONTROL_CHAR_RE.test(command) || command.startsWith('-')) return null

    let args: string[] = []
    if (srv.args !== undefined) {
      if (!Array.isArray(srv.args)) return null
      args = []
      for (const item of srv.args) {
        if (typeof item !== 'string' || item.includes('\0')) return null
        args.push(item)
      }
    }

    const baseEnv = sanitizeStringRecord(stdioBaseEnv, { rejectEqualsInKey: true })
    const configuredEnv = sanitizeStringRecord(srv.env, { rejectEqualsInKey: true })
    const env: Record<string, string> = { ...baseEnv, ...configuredEnv }

    return {
      id,
      type: 'stdio',
      command,
      args,
      env,
      ...(tools ? { tools } : {}),
    }
  }

  return null
}

/**
 * Compute the set of MCP server IDs permitted by the agent's toolsets.
 * Returns `null` when no toolset restriction applies (preserving legacy all-MCP behavior).
 */
export function resolveAllowedMcpIds(
  toolsetDefs: ToolsetDefs | undefined,
  agentToolsets: readonly string[] | undefined,
): Set<string> | null {
  if (!agentToolsets || agentToolsets.length === 0 || !toolsetDefs) return null
  const allowed = new Set<string>()
  for (const ts of agentToolsets) {
    const ids = toolsetDefs[ts]
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (typeof id === 'string' && id.trim()) allowed.add(id.trim())
      }
    }
  }
  allowed.add('openclaude-memory')
  allowed.add(OPENCLAUDE_REMOTE_MCP_SERVER_ID)
  return allowed
}

/**
 * Resolve the ordered, deduplicated, defensively validated list of configured
 * stdio/http/sse MCP servers that an agent is allowed to mount.
 */
export function resolveProjectedMcpServers(
  input: ResolveProjectedMcpServersInput,
): ProjectedMcpServer[] {
  if (input.readOnly || input.assistantOrchestrator || input.hermeticNoTools) {
    return []
  }

  const effectiveToolsets =
    input.agentToolsets !== undefined ? input.agentToolsets : input.config?.defaults?.toolsets
  const allowedMcpIds = resolveAllowedMcpIds(input.config?.toolsets, effectiveToolsets)
  const effectiveProvider = input.effectiveProvider ?? input.config?.provider

  const byId = new Map<string, ProjectedMcpServer>()
  const seenGlobal = new Set<string>()

  // Layer 1 + 2: Global config.mcpServers (provider-scoped + toolset-filtered)
  for (const srv of input.config?.mcpServers ?? []) {
    if (!srv || typeof srv !== 'object' || srv.enabled === false) continue
    if (srv.provider && srv.provider !== effectiveProvider) continue
    const projected = sanitizeMcpServer(srv, input.stdioBaseEnv)
    if (!projected) continue
    if (allowedMcpIds && !allowedMcpIds.has(projected.id)) continue
    if (seenGlobal.has(projected.id)) continue
    seenGlobal.add(projected.id)
    byId.set(projected.id, projected)
  }

  // Layer 3: Agent-specific MCPs (override same id, bypass toolset & provider filter)
  const seenAgent = new Set<string>()
  for (const srv of input.agentMcpServers ?? []) {
    if (!srv || typeof srv !== 'object' || srv.enabled === false) continue
    const projected = sanitizeMcpServer(srv, input.stdioBaseEnv)
    if (!projected) continue
    if (seenAgent.has(projected.id)) continue
    seenAgent.add(projected.id)
    byId.set(projected.id, projected)
  }

  return [...byId.values()]
}

/**
 * Convert an MCP server ID to a safe Codex TOML key under `mcp_servers.<key>.*`
 * (e.g. `codebase-memory` -> `codebase_memory`). Returns empty string if unusable.
 */
export function toCodexMcpServerKey(id: string): string {
  const normalized = id.trim().replace(/[^A-Za-z0-9_]/g, '_')
  if (!normalized || !/^[A-Za-z0-9_]+$/.test(normalized)) return ''
  return normalized
}

/** Format a projected MCP server for Antigravity `mcp_config.json`. */
export function toAntigravityMcpServerEntry(
  srv: ProjectedMcpServer,
  timeoutSeconds: number,
): Record<string, unknown> {
  if (srv.type !== 'stdio') {
    return {
      type: srv.type,
      serverUrl: srv.url,
      url: srv.url,
      ...(srv.headers && Object.keys(srv.headers).length > 0 ? { headers: { ...srv.headers } } : {}),
    }
  }
  return {
    command: srv.command,
    args: [...srv.args],
    timeoutSeconds,
    ...(Object.keys(srv.env).length > 0 ? { env: { ...srv.env } } : {}),
  }
}

/** Format a projected MCP server for Pi `mcp.json`. */
export function toPiMcpServerEntry(
  srv: ProjectedMcpServer,
  timeoutSeconds: number,
): Record<string, unknown> {
  if (srv.type !== 'stdio') {
    return {
      type: srv.type,
      url: srv.url,
      ...(srv.headers && Object.keys(srv.headers).length > 0 ? { headers: { ...srv.headers } } : {}),
    }
  }
  return {
    command: srv.command,
    args: [...srv.args],
    timeout: timeoutSeconds,
    ...(Object.keys(srv.env).length > 0 ? { env: { ...srv.env } } : {}),
  }
}

/** Deterministic fingerprint of projected MCP servers for warm-process reuse invalidation. */
export function projectedMcpServersFingerprint(servers: readonly ProjectedMcpServer[]): string {
  if (servers.length === 0) return ''
  const canonical = servers.map((srv) =>
    srv.type === 'stdio'
      ? {
          id: srv.id,
          type: srv.type,
          command: srv.command,
          args: srv.args,
          env: Object.keys(srv.env)
            .sort()
            .map((k) => [k, srv.env[k]]),
        }
      : {
          id: srv.id,
          type: srv.type,
          url: srv.url,
          headers: srv.headers
            ? Object.keys(srv.headers)
                .sort()
                .map((k) => [k, srv.headers![k]])
            : [],
        },
  )
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 16)
}
