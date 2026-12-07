import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

export type BatchMcpTransportType = 'stdio' | 'http' | 'sse'

export interface BatchMcpServerConfig {
  id: string
  transport: BatchMcpTransportType
  // stdio transport fields
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  // http / sse transport fields
  url?: string
  headers?: Record<string, string>
  // metadata / scoping
  enabled?: boolean
  provider?: string
  label?: string
}

export interface LoadMcpBatchServersOptions {
  /** Explicit `--mcp-config <path>` file (highest priority; authoritative if set). */
  mcpConfigPath?: string
  /** Environment dictionary (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv
  /** Current agent ID (defaults to `OPENCLAUDE_AGENT_ID` / `OC_AGENT_ID` / `'main'`). */
  agentId?: string
  /** Optional provider override for fallback `openclaude.json` scoping. */
  provider?: string
  /** Optional `--servers a,b` allowlist filter. */
  serverFilter?: string[]
}

export interface LoadedMcpBatchServers {
  servers: Map<string, BatchMcpServerConfig>
  source:
    | 'cli-flag'
    | 'env:OPENCLAUDE_MCP_CONFIG'
    | 'env:OPENCLAUDE_CURSOR_MCP_CONFIG'
    | 'openclaude-home'
    | 'none'
}

/**
 * Self-server IDs that MUST NEVER be exposed via `oc-memory mcp-batch`
 * (prevents self-recursion and bypassing built-in memory/broker policy).
 */
export const EXCLUDED_MCP_SERVER_IDS = new Set(['openclaude-memory', 'openclaude_memory'])

/**
 * Minimal subprocess env allowlist passed from parent process to external stdio
 * MCP servers. Deliberately excludes all gateway/LLM/broker/DB credentials
 * (OPENCLAUDE_GATEWAY_TOKEN, ANTHROPIC_*, OPENAI_*, OPENCLAUDE_TOOL_BROKER_*,
 * DATABASE_URL, etc.).
 */
export const MINIMAL_MCP_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'NODE_ENV',
  'TZ',
] as const

export function isReadOnlyTurnEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_READ_ONLY_TURN?.trim() === '1' || env.OPENCLAUDE_ADVISOR_READ_ONLY?.trim() === '1'
}

export function isExcludedSelfServer(id: string): boolean {
  return EXCLUDED_MCP_SERVER_IDS.has(id.trim().toLowerCase())
}

/**
 * Build a minimal environment for spawning an external stdio MCP server:
 * only a strict baseline allowlist from `baseEnv` plus explicit `serverEnv`.
 */
export function buildMinimalMcpEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  serverEnv?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of MINIMAL_MCP_ENV_ALLOWLIST) {
    const val = baseEnv[key]
    if (typeof val === 'string') {
      out[key] = val
    }
  }
  if (serverEnv) {
    for (const [key, val] of Object.entries(serverEnv)) {
      if (typeof val === 'string') {
        out[key] = val
      }
    }
  }
  return out
}

function toStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function toStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw.filter((v): v is string => typeof v === 'string')
  return out
}

interface RawServerEntry {
  id?: unknown
  name?: unknown
  type?: unknown
  transport?: unknown
  command?: unknown
  args?: unknown
  env?: unknown
  cwd?: unknown
  url?: unknown
  headers?: unknown
  enabled?: unknown
  disabled?: unknown
  provider?: unknown
  label?: unknown
}

function isDisabledEntry(raw: RawServerEntry): boolean {
  return raw.enabled === false || raw.disabled === true
}

function normalizeServerEntry(
  fallbackId: string | undefined,
  rawInput: unknown,
): { id: string; disabled: boolean; config?: BatchMcpServerConfig } | null {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return null
  const raw = rawInput as RawServerEntry
  const rawId =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
        : fallbackId?.trim()
  if (!rawId) return null
  if (isExcludedSelfServer(rawId)) return null
  if (isDisabledEntry(raw)) {
    return { id: rawId, disabled: true }
  }

  const rawType =
    typeof raw.type === 'string'
      ? raw.type.trim().toLowerCase()
      : typeof raw.transport === 'string'
        ? raw.transport.trim().toLowerCase()
        : ''
  const url = typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : undefined
  const command =
    typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : undefined
  const provider =
    typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : undefined
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : undefined
  const headers = toStringRecord(raw.headers)
  const env = toStringRecord(raw.env)
  const args = toStringArray(raw.args)
  const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : undefined

  if (rawType === 'sse' && url) {
    return {
      id: rawId,
      disabled: false,
      config: { id: rawId, transport: 'sse', url, headers, enabled: true, provider, label },
    }
  }
  if (
    (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp') &&
    url
  ) {
    return {
      id: rawId,
      disabled: false,
      config: { id: rawId, transport: 'http', url, headers, enabled: true, provider, label },
    }
  }
  if (url && !command) {
    const inferred: BatchMcpTransportType = url.toLowerCase().endsWith('/sse') ? 'sse' : 'http'
    return {
      id: rawId,
      disabled: false,
      config: { id: rawId, transport: inferred, url, headers, enabled: true, provider, label },
    }
  }
  if (command) {
    return {
      id: rawId,
      disabled: false,
      config: {
        id: rawId,
        transport: 'stdio',
        command,
        args: args ?? [],
        env,
        cwd,
        enabled: true,
        provider,
        label,
      },
    }
  }
  return null
}

/**
 * Parse `mcpServers` in either Record<string, ServerDef> or Array<ServerDef> form,
 * or a top-level `{ mcpServers: ... }` / top-level array document.
 */
export function parseMcpServersDocument(doc: unknown): Map<string, BatchMcpServerConfig> {
  const result = new Map<string, BatchMcpServerConfig>()
  if (!doc || typeof doc !== 'object') return result

  const container = Array.isArray(doc)
    ? doc
    : (doc as { mcpServers?: unknown }).mcpServers

  if (Array.isArray(container)) {
    for (const item of container) {
      const normalized = normalizeServerEntry(undefined, item)
      if (!normalized) continue
      if (normalized.disabled) {
        result.delete(normalized.id)
      } else if (normalized.config) {
        result.set(normalized.id, normalized.config)
      }
    }
    return result
  }

  if (container && typeof container === 'object') {
    for (const [id, item] of Object.entries(container as Record<string, unknown>)) {
      const normalized = normalizeServerEntry(id, item)
      if (!normalized) continue
      if (normalized.disabled) {
        result.delete(normalized.id)
      } else if (normalized.config) {
        result.set(normalized.id, normalized.config)
      }
    }
  }

  return result
}

async function readJsonFileIfExists(filePath: string): Promise<unknown | null> {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw) as unknown
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
}

async function readAgentsYamlIfExists(
  filePath: string,
): Promise<{ agents?: Array<{ id?: string; provider?: string; mcpServers?: unknown }> } | null> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = parseYaml(raw)
    if (!parsed || typeof parsed !== 'object') return null
    return parsed as { agents?: Array<{ id?: string; provider?: string; mcpServers?: unknown }> }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
}

function applyServerFilter(
  servers: Map<string, BatchMcpServerConfig>,
  serverFilter?: string[],
): Map<string, BatchMcpServerConfig> {
  if (!serverFilter || serverFilter.length === 0) return servers
  const allow = new Set(serverFilter.map((s) => s.trim()).filter(Boolean))
  const filtered = new Map<string, BatchMcpServerConfig>()
  for (const [id, cfg] of servers.entries()) {
    if (allow.has(id) && !isExcludedSelfServer(id)) {
      filtered.set(id, cfg)
    }
  }
  return filtered
}

function mergeScopedEntries(
  target: Map<string, BatchMcpServerConfig>,
  rawContainer: unknown,
  effectiveProvider?: string,
  ignoreProviderScope = false,
): void {
  const entries: Array<[string | undefined, unknown]> = Array.isArray(rawContainer)
    ? rawContainer.map((item) => [undefined, item])
    : rawContainer && typeof rawContainer === 'object'
      ? Object.entries(rawContainer as Record<string, unknown>)
      : []

  for (const [fallbackId, rawItem] of entries) {
    const normalized = normalizeServerEntry(fallbackId, rawItem)
    if (!normalized) continue
    if (normalized.disabled) {
      target.delete(normalized.id)
      continue
    }
    const cfg = normalized.config
    if (!cfg) continue
    if (!ignoreProviderScope && cfg.provider && cfg.provider !== effectiveProvider) {
      continue
    }
    target.set(cfg.id, cfg)
  }
}

/**
 * Discover external MCP servers in priority order:
 * 1) Explicit `--mcp-config <path>` (authoritative; throws if unreadable)
 * 2) `env.OPENCLAUDE_MCP_CONFIG` / `env.OPENCLAUDE_CURSOR_MCP_CONFIG` (if readable and non-empty after self-exclusion)
 * 3) Fallback `OPENCLAUDE_HOME/openclaude.json` + `OPENCLAUDE_HOME/agents.yaml` (matched by agentId)
 *
 * Always excludes `openclaude-memory` itself and disabled entries.
 */
export async function loadMcpBatchServers(
  options: LoadMcpBatchServersOptions = {},
): Promise<LoadedMcpBatchServers> {
  const env = options.env ?? process.env
  const agentId =
    options.agentId?.trim() ||
    env.OPENCLAUDE_AGENT_ID?.trim() ||
    env.OC_AGENT_ID?.trim() ||
    'main'

  // Priority 1: explicit --mcp-config
  if (options.mcpConfigPath?.trim()) {
    const raw = await readFile(options.mcpConfigPath.trim(), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    const servers = applyServerFilter(parseMcpServersDocument(parsed), options.serverFilter)
    return { servers, source: 'cli-flag' }
  }

  // Priority 2: engine-provided config env vars
  const envCandidates: Array<{
    key: 'env:OPENCLAUDE_MCP_CONFIG' | 'env:OPENCLAUDE_CURSOR_MCP_CONFIG'
    filePath: string | undefined
  }> = [
    { key: 'env:OPENCLAUDE_MCP_CONFIG', filePath: env.OPENCLAUDE_MCP_CONFIG?.trim() },
    { key: 'env:OPENCLAUDE_CURSOR_MCP_CONFIG', filePath: env.OPENCLAUDE_CURSOR_MCP_CONFIG?.trim() },
  ]
  for (const candidate of envCandidates) {
    if (!candidate.filePath) continue
    try {
      const parsed = await readJsonFileIfExists(candidate.filePath)
      if (!parsed) continue
      const servers = parseMcpServersDocument(parsed)
      // Cursor/engine config may only contain `openclaude-memory` (excluded above);
      // if no external servers remain, fall through to openclaude.json + agents.yaml.
      if (servers.size > 0) {
        return {
          servers: applyServerFilter(servers, options.serverFilter),
          source: candidate.key,
        }
      }
    } catch {
      // Unreadable engine config falls through safely to openclaude.json
    }
  }

  // Priority 3: OPENCLAUDE_HOME/openclaude.json + agents.yaml
  const ocHome = env.OPENCLAUDE_HOME?.trim() || join(homedir(), '.openclaude')
  const [globalDoc, agentsDoc] = await Promise.all([
    readJsonFileIfExists(join(ocHome, 'openclaude.json')),
    readAgentsYamlIfExists(join(ocHome, 'agents.yaml')),
  ])

  if (!globalDoc && !agentsDoc) {
    return { servers: new Map(), source: 'none' }
  }

  const globalObj =
    globalDoc && typeof globalDoc === 'object' && !Array.isArray(globalDoc)
      ? (globalDoc as { provider?: unknown; mcpServers?: unknown })
      : null
  const matchedAgent = Array.isArray(agentsDoc?.agents)
    ? agentsDoc.agents.find((a) => a && typeof a.id === 'string' && a.id.trim() === agentId)
    : undefined

  const effectiveProvider =
    options.provider?.trim() ||
    (typeof matchedAgent?.provider === 'string' ? matchedAgent.provider.trim() : '') ||
    (typeof globalObj?.provider === 'string' ? globalObj.provider.trim() : '') ||
    env.OPENCLAUDE_PROVIDER?.trim() ||
    undefined

  const merged = new Map<string, BatchMcpServerConfig>()
  if (globalObj?.mcpServers !== undefined) {
    mergeScopedEntries(merged, globalObj.mcpServers, effectiveProvider, false)
  }
  if (matchedAgent?.mcpServers !== undefined) {
    // Agent-specific MCP servers override global entries of the same id.
    mergeScopedEntries(merged, matchedAgent.mcpServers, effectiveProvider, true)
  }

  return {
    servers: applyServerFilter(merged, options.serverFilter),
    source: 'openclaude-home',
  }
}
