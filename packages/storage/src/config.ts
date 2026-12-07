import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { paths } from './paths.js'
import { acquireKernelFileLock } from './kernelFileLock.js'

// Extra MCP servers injected into a CCB subprocess's --mcp-config.
// Multi-provider extension point: register new capabilities (vision, search,
// image-gen, audio-gen, etc.) by dropping an MCP server config here.
//
// Provider scoping:
//   If `provider` is set, this MCP is only injected when the currently
//   active provider matches. This prevents e.g. minimax-vision leaking
//   into a DeepSeek or Anthropic session where its tools would just error.
//   If `provider` is unset, the MCP is considered "universal" and always
//   injected (our own openclaude-memory, generic utilities, etc.).
export interface McpServerConfig {
  id: string
  /** Transport type: defaults to 'stdio'. Remote MCP servers use 'http' or 'sse'. */
  type?: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** Remote MCP endpoint URL (used when type is 'http' or 'sse'). */
  url?: string
  /** Optional non-secret headers for remote MCP transport (e.g. local Master proxy). */
  headers?: Record<string, string>
  // Optional human label shown in the web UI
  label?: string
  // Optional list of tool names this server exposes (for UI / inspection)
  tools?: string[]
  enabled?: boolean
  // Scope this MCP to a specific provider id; unset = universal
  provider?: string
}

/** Predefined tool groups that can be assigned to agents or routes */
export type ToolsetName = 'assistant' | 'research' | 'coding' | 'browser' | string

/** Map toolset name → list of MCP server IDs included in that toolset */
export interface ToolsetDefs {
  [name: string]: string[] // e.g. { research: ['browser'], coding: ['openclaude-memory'] }
}

export interface UserEntry {
  id: string       // e.g. "boss"
  name: string     // display name
  passwordHash: string // scrypt hash
}

export interface OpenClaudeConfig {
  version: 1
  gateway: {
    bind: string // e.g. "127.0.0.1"
    port: number // 18789
    accessToken: string
    users?: UserEntry[] // multi-user: login with username+password
    /**
     * Per-session outbound frame ring buffer overrides. All fields optional —
     * any unset field falls back to DEFAULT_RING_CONFIG (2000 entries / 10min /
     * 5MB). On commercial hosts, where mobile-Safari users may keep tabs
     * backgrounded for >10min, raise `maxAgeMs` so the resume replay path can
     * still serve frames after the default window.
     */
    outboundRing?: {
      maxEntries?: number
      maxAgeMs?: number
      maxBytes?: number
    }
  }
  // 接入方式三选一(实际 token 由 CCB 自己存,这里只记录类型)
  auth: {
    mode: 'subscription' | 'api_key' | 'custom_platform'
    // CCB 工程目录(我们 spawn 它)
    claudeCodePath: string
    // CCB cli 入口(相对 claudeCodePath),默认 src/entrypoints/cli.tsx
    claudeCodeEntry?: string
    // 运行 CCB 的解释器(bun / node)
    claudeCodeRuntime?: 'bun' | 'node'
    // Claude.ai OAuth tokens (when mode='subscription')
    claudeOAuth?: {
      accessToken: string
      refreshToken: string
      expiresAt: number // unix ms
      scope: string
    }
    // OpenAI Codex OAuth tokens
    codexOAuth?: {
      accessToken: string
      refreshToken: string
      expiresAt: number
      scope: string
    }
  }
  defaults: {
    model: string // claude-opus-4-6 等
    permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk' | 'plan'
    toolsets?: ToolsetName[] // default toolsets for all agents (if not overridden)
  }
  // Named toolset definitions: group MCP servers by purpose
  // e.g. { research: ['browser'], coding: ['openclaude-memory'], browser: ['browser'] }
  // If undefined, all MCP servers are available to all agents (current behavior)
  toolsets?: ToolsetDefs
  // Which provider ecosystem this install is wired to. Used to scope
  // provider-specific MCP servers (e.g. minimax-vision only loads when
  // provider="minimax"). Free-form string — common values: "minimax",
  // "anthropic", "deepseek", "openai", "gemini".
  provider?: string
  channels: {
    webchat: { enabled: boolean }
    telegram?: { enabled: boolean; botTokenRef?: string }
    wechat?: { enabled: boolean; corpIdRef?: string }
    feishu?: { enabled: boolean; appIdRef?: string }
  }
  // Multi-provider MCP server registry — auto-merged into every CCB subprocess
  mcpServers?: McpServerConfig[]
  // Terminal backend for CCB subprocess execution
  terminal?: {
    type: 'local' | 'docker' // future: 'ssh' | 'remote'
    // Remote host (future extension point)
    host?: string
    port?: number
    user?: string
    keyPath?: string
    // Docker-specific options
    image?: string
    volumes?: string[]
    envAllowlist?: string[]
    timeoutMs?: number
  }
}

export async function readConfig(): Promise<OpenClaudeConfig | null> {
  try {
    const raw = await readFile(paths.config, 'utf-8')
    return JSON.parse(raw) as OpenClaudeConfig
  } catch (err: any) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

async function writeConfigUnlocked(cfg: OpenClaudeConfig, target = paths.config): Promise<void> {
  await mkdir(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  try {
    await writeFile(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {})
    await rename(tmp, target)
    await chmod(target, 0o600).catch(() => {})
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }
}

export async function writeConfig(cfg: OpenClaudeConfig, configPath?: string): Promise<void> {
  const target = configPath ?? paths.config
  const lock = await acquireKernelFileLock(`${target}.lock`)
  try {
    await writeConfigUnlocked(cfg, target)
  } finally {
    await lock.release()
  }
}

/**
 * Cross-process transactional update for `openclaude.json`.
 * Acquires `${configPath}.lock`, re-reads the latest JSON inside the lock,
 * invokes `update(cfg)` in place, and atomically writes back (0600 temp+rename)
 * only when the serialized document actually changed.
 */
export async function updateConfig<T>(
  update: (cfg: OpenClaudeConfig) => T | Promise<T>,
  configPath?: string,
): Promise<{ config: OpenClaudeConfig; result: T }> {
  const target = configPath ?? paths.config
  const lock = await acquireKernelFileLock(`${target}.lock`)
  try {
    const raw = await readFile(target, 'utf-8')
    const config = JSON.parse(raw) as OpenClaudeConfig
    const before = JSON.stringify(config)
    const result = await update(config)
    if (JSON.stringify(config) !== before) {
      await writeConfigUnlocked(config, target)
    }
    return { config, result }
  } finally {
    await lock.release()
  }
}

// ──────── agents.yaml ────────

export interface AgentDef {
  id: string
  version?: string // Template version for tracking/attribution (auto-bumped on config change)
  model?: string
  persona?: string // 文件路径
  cwd?: string // agent 工作目录
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk' | 'plan'
  // Toolsets: which named tool groups this agent has access to.
  // If undefined → inherits defaults.toolsets; if defaults.toolsets also undefined → all tools.
  toolsets?: ToolsetName[]
  // Persona display
  displayName?: string // 显示名称,如 "小克"
  description?: string // 简短介绍（私用专家或本地展示元数据）
  avatarEmoji?: string // 头像 emoji,如 "🐱"
  greeting?: string // 新会话问候语
  // Per-agent provider & MCP overrides
  provider?: string // 覆盖全局 config.provider (如 "minimax", "anthropic", "deepseek")
  mcpServers?: McpServerConfig[] // agent 专属 MCP servers (合并到系统共享工具之上)
  updatedAt?: string // ISO timestamp of last config change
  // Provenance marker. 'marketplace' = installed from the AI market and managed by
  // the container pull-sync (added/updated/removed automatically); 'private' = user-authored
  // personal expert stored in the user's container (sync never touches it, editable/deletable);
  // absent = main or legacy retired platform seed.
  source?: 'marketplace' | 'private'
  // Codex runner mode: 'exec' = legacy per-turn `codex exec` spawn (default);
  // 'app-server' = long-lived `codex app-server --listen stdio://` JSON-RPC
  // process with token-streaming via item/agentMessage/delta. Only meaningful
  // when provider='codex-native'.
  runnerKind?: 'exec' | 'app-server'
}

export interface RouteRule {
  match: { channel?: string; peerKind?: 'dm' | 'group'; peerIdPattern?: string }
  agent: string
}

// 旧重量级团队模式的 AgentTeamDef/AgentTeamMemberDef/AgentTeamPolicy 类型及
// AgentsConfig.teams 字段已随 team_run 子系统整套删除。agents.yaml 里若残留
// teams 键,parseYaml 只是原样带过,无消费方。
export interface AgentsConfig {
  agents: AgentDef[]
  routes: RouteRule[]
  default: string
}

export async function readAgentsConfig(): Promise<AgentsConfig> {
  try {
    const raw = await readFile(paths.agentsYaml, 'utf-8')
    return parseYaml(raw) as AgentsConfig
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      return { agents: [{ id: 'main' }], routes: [], default: 'main' }
    }
    throw err
  }
}

/** Whole-file replacement for bootstrap/import only. Live edits use updateAgentsConfig. */
export async function writeAgentsConfig(cfg: AgentsConfig): Promise<void> {
  const lock = await acquireKernelFileLock(`${paths.agentsYaml}.lock`)
  try {
    await writeAgentsConfigUnlocked(cfg)
  } finally {
    await lock.release()
  }
}

/**
 * One cross-process transaction for API/CLI edits and marketplace projection.
 * Lock BEFORE reading; locking only rename still loses concurrent local edits.
 * The callback may edit cfg in place. Do not nest a config writer inside it.
 * Persona writes coupled to agent ownership must also happen in this callback.
 */
export async function updateAgentsConfig<T>(
  update: (cfg: AgentsConfig) => T | Promise<T>,
): Promise<{ config: AgentsConfig; result: T }> {
  const lock = await acquireKernelFileLock(`${paths.agentsYaml}.lock`)
  try {
    const config = await readAgentsConfig()
    const before = JSON.stringify(config)
    const result = await update(config)
    if (JSON.stringify(config) !== before) await writeAgentsConfigUnlocked(config)
    return { config, result }
  } finally {
    await lock.release()
  }
}

async function writeAgentsConfigUnlocked(cfg: AgentsConfig): Promise<void> {
  await mkdir(dirname(paths.agentsYaml), { recursive: true })
  const tmp = `${paths.agentsYaml}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  try {
    await writeFile(tmp, stringifyYaml(cfg), { mode: 0o600 })
    await rename(tmp, paths.agentsYaml)
  } finally {
    await rm(tmp, { force: true })
  }
}


/** Called inside updateAgentsConfig: ownership follows the FILE, not just its API id. */
export async function isMarketplacePersonaTarget(cfg: AgentsConfig, target: string): Promise<boolean> {
  async function identity(file: string) {
    const absolute = resolve(file)
    try {
      const canonical = await realpath(absolute)
      const info = await stat(canonical)
      return { absolute, canonical, dev: info.dev, ino: info.ino }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      return { absolute, canonical: absolute, dev: undefined, ino: undefined }
    }
  }
  const requested = await identity(target)
  for (const agent of cfg.agents) {
    if (agent.source !== 'marketplace') continue
    const owned = await identity(agent.persona ?? paths.agentClaudeMd(agent.id))
    if (requested.absolute === owned.absolute || requested.canonical === owned.canonical ||
      (requested.ino !== undefined && requested.ino === owned.ino && requested.dev === owned.dev)) return true
  }
  return false
}
