/**
 * Container → master marketplace skill-usage reporter.
 *
 * 市场质量信号闭环(批2/批3)的容器上报器。gateway 既有的 `tool.called` 事件流里,
 * 技能被 `skill_view` 调用即视为一次「真实使用」。本模块把这类事件低敏上报给
 * master(只记 slug / agentId / sessionKey / traceId / layer 这类**元数据**,绝不带
 * 技能内容或用户输入),master 侧 verifyContainerIdentity 推导 userId 后落库
 * `marketplace_skill_usage_events`,聚合出目录的 usage30d / users30d + 评分归因。
 *
 * **三个技能层(批3 / OCV5-1712)**:
 *  - `hub`:市场上架技能(reconcile 进只读 hub overlay,~/.openclaude/hub/skills),进目录聚合;
 *  - `user`:用户自建技能(shared 写源,~/.openclaude/skills),**用户私有命名空间**,只喂技能训练,
 *    绝不进市场聚合(user 层 slug 与 hub slug 撞名也不污染市场信号 —— master 侧按 layer 过滤);
 *  - `platform`:平台预置基线技能(OPENCLAUDE_BASELINE_SKILLS_DIR),**仅观测统计**,绝不进市场聚合或
 *    用户技能训练差评。
 * 判层与 SkillStore 读优先级严格一致:**user > hub > platform**(同名用户技能遮蔽 hub 与 platform,
 * hub 遮蔽 platform;三层都不中静默丢弃)。跨引擎兼容 CCB/直调 MCP、Codex(`codex:mcpToolCall`)与
 * Antigravity Remote(`ExecuteExtraTool` / `mcp__ocbridge__ExecuteExtraTool`)。
 *
 * 范式 clone 自 v3ToolFailureReporter:落盘队列 + 定时 drain POST + TTL/退避/队列上限 +
 * 幂等 event_id。与 tool-failure 的**唯一语义差异**见 SKILL_USAGE_ENV / 门控注释。
 *
 * fail-open 红线:本模块任何失败(解析不出 slug、技能目录不存在、master 不可达、
 * 队列写盘失败)都**绝不** throw 回工具链路、**绝不**影响 turn 执行 —— 使用信号是
 * 弱信号,允许漏,不允许拖垮主流程。Codex 子进程永远拿不到 master token,只有长驻
 * gateway 进程用自身 env 上报。
 */

import { processHome } from './settings/toolProcesses.js'
import { baselineSkillsDirSetting, platformHome } from './gatewayRuntimeSettings.js'
import {
  masterRequestSettings,
  skillReportSettings,
  skillUsageSettings,
} from './settings/containerRuntime.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { atomicWriteJson, createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { SKILL_FEEDBACK_PATH, SKILL_USAGE_PATH, type ToolCalledEvent } from '@openclaude/protocol'

import { eventBus, type GatewayEventBus } from './eventBus.js'
import { createLogger } from './logger.js'

const log = createLogger({ module: 'skillUsageReporter' })

export { SKILL_USAGE_PATH }

/** 差评引用拉取端点(GET;供技能训练注入用户差评过的真实场景,见 fetchUserSkillFeedbackRefs)。 */
export { SKILL_FEEDBACK_PATH }

/** 技能层:hub=市场上架;user=用户自建(私有,只喂训练);platform=平台预置(仅观测统计)。与 master internalSkillUsage 契约一致。 */
export type SkillUsageLayer = 'hub' | 'user' | 'platform'

/** hub/user/platform 技能被此工具查看即计一次使用(与 openclaude-memory MCP 的 skill_view 对齐)。 */
export const SKILL_VIEW_TOOL = 'mcp__openclaude-memory__skill_view'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.skill_usage_reporter', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
/** 单批上报事件上限(与 master 侧批量 INSERT 契约一致:body.events ≤ 100)。 */
const BATCH_MAX_EVENTS = 100
/** 字段长度上限**与 master 侧 internalSkillUsage 校验一致**:超限那侧会整批 400,
 *  reporter 会当作 fatal 丢整批。实际 agentId/sessionKey 都很短,这里纯防御对齐。 */
const MAX_AGENT_ID_CHARS = reg('gateway.skill_usage_reporter.max_agent_id_chars', 128, 'chars', 'Agent ID length cap aligned with master internalSkillUsage validation', 'L1_protocol', 'truncate_with_ref')
const MAX_SESSION_KEY_CHARS = reg('gateway.skill_usage_reporter.max_session_key_chars', 512, 'chars', 'Session key length cap aligned with master internalSkillUsage validation', 'L1_protocol', 'truncate_with_ref')
const ENTRY_TTL_MS = reg('gateway.skill_usage_reporter.entry_ttl_ms', 24 * 60 * 60 * 1000, 'ms', 'Disk queue entry retention window before dropping stale telemetry', 'L2_budget')
const DRAIN_INTERVAL_MS = 30_000
const RETRY_BACKOFF_BASE_MS = 5_000
const RETRY_BACKOFF_MAX_MS = 5 * 60_000
const ATTEMPT_TIMEOUT_MS = reg('gateway.skill_usage_reporter.attempt_timeout_ms', 10_000, 'ms', 'HTTP POST timeout per drain batch to master skill-usage endpoint')
/** 磁盘队列条数上限:master 长期不可达时不允许队列无界膨胀(默认 500,测试可注入)。 */
const MAX_QUEUE_ENTRIES = reg('gateway.skill_usage_reporter.max_queue_entries', 500, 'entries', 'On-disk queue entry cap to bound container storage during master outage', 'L0_physical', 'backpressure')
/** 队列超限丢弃的 warn 限频窗口:突发上报下防日志刷屏。 */
const QUEUE_OVERFLOW_WARN_INTERVAL_MS = 60_000
/** 技能目录名集缓存 TTL:60s(hub / user / platform 各一份)。skill_view 事件不密集,60s 内的
 *  新装/新建技能漏计属可接受弱信号。 */
const SKILL_DIR_SLUGS_TTL_MS = reg('gateway.skill_usage_reporter.skill_dir_slugs_ttl_ms', 60_000, 'ms', 'Cache TTL for hub, user, and platform skill directory slug sets', 'L2_budget')
/** master-owned per-turn canonical traceId 的形状(32 hex)。只透传合法值,防止把
 *  畸形/自造值当归因键(单一铸造权威在 master,reporter 绝不铸造)。 */
const TRACE_ID_RE = /^[0-9a-f]{32}$/

/**
 * 遥测门控 env。**默认开**:未设 或 显式 '1' = 开;显式 '0' = 关。
 *
 * 与 tool-failure(默认关,须显式 OC_TOOL_FAILURE_AUDIT=1)语义**不同**,原因:
 * 这是**产品质量信号**而非诊断遥测 —— 只记录 slug / agentId / sessionKey / traceId
 * 这类槽位级元数据,**不记录任何技能正文或用户输入内容**,敏感度低;且是目录排序/
 * 「哪个好用」的数据地基,常态需要开启。master 进程默认注入 '1',运维要临时熄火时
 * 才显式置 '0'。仍受 master base URL + 容器 token 存在性约束(见 readConfig),
 * 个人版 / 无 commercial env 环境自然不上报。
 */
export const SKILL_USAGE_ENV = 'OC_MARKET_SKILL_USAGE'

export function isSkillUsageEnabled(env: NodeJS.ProcessEnv = skillUsageSettings()): boolean {
  // 默认开:仅显式 '0' 关闭,未设/其它值一律视为开。
  return env[SKILL_USAGE_ENV] !== '0'
}

export interface SkillUsageReportConfig {
  masterBaseUrl: string
  containerToken: string
}

/** 单条上报事件(对齐 master body.events[i] 契约)。 */
export interface SkillUsageReportPayload {
  eventId: string
  slug: string
  agentId: string | null
  sessionKey: string | null
  /** master per-turn canonical traceId(32hex)或 null;评分归因键,拿不到即 null。 */
  traceId: string | null
  /** 技能层:'hub'(市场)|'user'(用户自建)|'platform'(平台预置)。判定见 makeSkillUsageReporter.onToolCalled。 */
  layer: SkillUsageLayer
  /** ISO8601 事件时间(仅供 master 参考,落库以 master NOW() 为准)。 */
  at: string
}

interface SkillUsageQueueEntry {
  schemaVersion: 1
  payload: SkillUsageReportPayload
  firstSeenAt: number
  attempts: number
  lastErrorAt?: number
  lastErrorMessage?: string
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>

type EventBusLike = Pick<GatewayEventBus, 'on' | 'off'>

/** 从 sessionKey 取本 turn 的 canonical traceId(拿不到 null)。单一权威在 master,
 *  reporter 只透传(见 server.ts 接线:读 session._currentTurnTraceId)。 */
export type TraceIdResolver = (sessionKey: string) => string | null | undefined

export class SkillUsageReportError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'SkillUsageReportError'
  }
}

export function readSkillUsageReportConfig(
  env: NodeJS.ProcessEnv = skillReportSettings(),
): SkillUsageReportConfig | null {
  // 门控关闭 → 无条件视为未配置(与 tool-failure 同结构,仅默认值相反)。
  if (!isSkillUsageEnabled(env)) return null
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  if (!base || !token) return null
  return {
    masterBaseUrl: base.replace(/\/+$/, ''),
    containerToken: token,
  }
}

function ocHome(): string {
  return (
    platformHome()?.trim() ||
    join(processHome()?.trim() || homedir(), '.openclaude')
  )
}

export function defaultSkillUsageQueueDir(): string {
  return join(ocHome(), 'skill-usage-report.d')
}

/** hub 技能目录:~/.openclaude/hub/skills/,子目录名 = slug(与 storage/paths 同解析)。 */
export function defaultHubSkillsDir(): string {
  return join(ocHome(), 'hub', 'skills')
}

/**
 * 用户自建技能目录:~/.openclaude/skills/,子目录名 = slug。这是 SkillStore 的**用户层
 * 唯一写源**(shared library,`paths.sharedSkillsDir`,对所有 agent 可见);与 defaultHubSkillsDir
 * 同解析法(ocHome + 'skills'),不引入 storage 依赖。
 */
export function defaultUserSkillsDir(): string {
  return join(ocHome(), 'skills')
}

/**
 * 平台预置技能目录(OPENCLAUDE_BASELINE_SKILLS_DIR,经 gatewayRuntimeSettings 读取),
 * 子目录名 = slug。未设时返回 undefined(不扫描 platform 层,fail-open)。
 */
export function defaultPlatformSkillsDir(): string | undefined {
  return baselineSkillsDirSetting()
}

function cap(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 12))}…[truncated]`
}

function retryBackoffMs(attempts: number): number {
  if (attempts <= 0) return 0
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** Math.min(attempts - 1, 20), RETRY_BACKOFF_MAX_MS)
}

/** traceId 归一:只放行合法 32hex(master 铸造空间),其余一律 null —— 绝不自造。 */
export function normalizeTraceId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const t = value.trim()
  return TRACE_ID_RE.test(t) ? t : null
}

const DIRECT_SKILL_VIEW_TOOLS = new Set<string>([
  SKILL_VIEW_TOOL,
  'mcp__openclaude_memory__skill_view',
  'mcp_ocbridge_mcp__openclaude-memory__skill_view',
  'mcp_ocbridge_mcp__openclaude_memory__skill_view',
  'mcp__ocbridge__mcp__openclaude-memory__skill_view',
  'mcp__ocbridge__mcp__openclaude_memory__skill_view',
])
const CODEX_MCP_TOOL_CALL = 'codex:mcpToolCall'
const EXECUTE_EXTRA_TOOLS = new Set<string>([
  'ExecuteExtraTool',
  'mcp__ocbridge__ExecuteExtraTool',
  'mcp_ocbridge_ExecuteExtraTool',
  'ocbridge:ExecuteExtraTool',
  'execute_extra_tool',
])
const SKILL_SECTION_SUBFILE_RE = /^@section\/[a-f0-9]{16}\/[a-z][a-z0-9-]{0,31}$/
const TRUNCATED_SECTION_SUBFILE_RE =
  /(?:^|[{,\s])"subfile"\s*:\s*"@section\/[a-f0-9]{16}\/[a-z][a-z0-9-]{0,31}"/
const TRUNCATED_NAME_RE = /(?:^|[{,\s])"name"\s*:\s*"([^"\\]+)"/
const CODEX_MEMORY_SERVER_RE = /(?:^|[{,\s])"server"\s*:\s*"openclaude[-_]memory"/
const CODEX_SKILL_VIEW_TOOL_RE = /(?:^|[{,\s])"tool"\s*:\s*"skill_view"/
const EXTRA_SKILL_VIEW_TOOL_RE =
  /(?:^|[{,\s])"tool_name"\s*:\s*"(?:mcp__?ocbridge__?)?mcp__openclaude[-_]memory__skill_view"/

function normalizeSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const slug = raw.trim()
  // 目录名合理性下限(最终权威是技能目录成员判定;这里只挡明显垃圾/超长)。
  if (slug.length === 0 || slug.length > 128) return null
  return slug
}

function extractSlugFromArgsObject(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const rec = obj as { name?: unknown; subfile?: unknown }
  // A projected section is a continuation of an already counted root read.
  if (typeof rec.subfile === 'string' && SKILL_SECTION_SUBFILE_RE.test(rec.subfile)) return null
  return normalizeSlug(rec.name)
}

function extractSlugFromTruncatedSlice(slice: string): string | null {
  if (TRUNCATED_SECTION_SUBFILE_RE.test(slice)) return null
  const m = TRUNCATED_NAME_RE.exec(slice)
  return normalizeSlug(m?.[1])
}

/**
 * 在截断 JSON 中定位 `"<key>":{...}` 的对象体切片(支持引号转义与嵌套大括号,
 * 避免把兄弟字段的 `"name"` 误归入 `arguments` / `params`)。
 */
function extractTruncatedObjectSlice(raw: string, key: 'arguments' | 'params'): string | null {
  const re = new RegExp(`(?:^|[{,\\s])"${key}"\\s*:\\s*\\{`)
  const m = re.exec(raw)
  if (!m) return null
  const start = m.index + m[0].length
  let depth = 1
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return raw.slice(start, i)
    }
  }
  return raw.slice(start)
}

/**
 * 从 tool.called 的 inputPreview 解析 skill_view 的 `name` 参数(= 技能 slug)。
 *
 * inputPreview 是工具入参 JSON.stringify 后截断(≤500 字符,见 ccbMessageParser)。
 * skill_view 入参形如 `{"name":"browser"}` / `{"name":"browser","path":"references/x.md"}`,
 * name 是短字段,一般不被截断。优先 JSON.parse 取 name;JSON 被截断/畸形时回落正则
 * 抓 `"name":"..."`。解析不到 → null(fail-open,静默丢弃)。
 */
export function parseSkillSlug(inputPreview: string | undefined): string | null {
  if (typeof inputPreview !== 'string' || inputPreview.length === 0) return null
  try {
    return extractSlugFromArgsObject(JSON.parse(inputPreview))
  } catch {
    return extractSlugFromTruncatedSlice(inputPreview)
  }
}

/**
 * 跨引擎从 tool.called 的 `(toolName, inputPreview)` 提取 skill_view 技能 slug:
 *  - 直调 MCP(CCB/原生): `mcp__openclaude-memory__skill_view` 或 `mcp__openclaude_memory__skill_view`,
 *    入参 `{"name":"<slug>"}`;
 *  - Codex: `codex:mcpToolCall`, 入参 JSON 中 `server` 为 `openclaude_memory` 或 `openclaude-memory`、
 *    `tool === 'skill_view'`、slug 在 `arguments.name`;
 *  - Antigravity Remote (`ocbridge`): `ExecuteExtraTool` 或 `mcp__ocbridge__ExecuteExtraTool`,
 *    入参 JSON 中 `tool_name` 为 `mcp__openclaude-memory__skill_view` 或 `mcp__openclaude_memory__skill_view`、
 *    slug 在 `params.name`。
 * 全分支均支持截断 JSON 正则兜底,并跳过 `@section/...` 分段续读。
 */
export function extractSkillViewSlug(
  toolName: string,
  inputPreview: string | undefined,
): string | null {
  if (typeof toolName !== 'string' || typeof inputPreview !== 'string' || inputPreview.length === 0) {
    return null
  }
  if (DIRECT_SKILL_VIEW_TOOLS.has(toolName)) {
    return parseSkillSlug(inputPreview)
  }
  if (toolName === CODEX_MCP_TOOL_CALL) {
    try {
      const obj = JSON.parse(inputPreview) as { server?: unknown; tool?: unknown; arguments?: unknown }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
      if (
        (obj.server !== 'openclaude_memory' && obj.server !== 'openclaude-memory') ||
        obj.tool !== 'skill_view'
      ) {
        return null
      }
      if (typeof obj.arguments === 'string') return parseSkillSlug(obj.arguments)
      return extractSlugFromArgsObject(obj.arguments)
    } catch {
      if (!CODEX_MEMORY_SERVER_RE.test(inputPreview) || !CODEX_SKILL_VIEW_TOOL_RE.test(inputPreview)) {
        return null
      }
      const argsSlice = extractTruncatedObjectSlice(inputPreview, 'arguments')
      return argsSlice ? extractSlugFromTruncatedSlice(argsSlice) : null
    }
  }
  if (EXECUTE_EXTRA_TOOLS.has(toolName)) {
    try {
      const obj = JSON.parse(inputPreview) as { tool_name?: unknown; params?: unknown }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
      if (typeof obj.tool_name !== 'string' || !DIRECT_SKILL_VIEW_TOOLS.has(obj.tool_name)) {
        return null
      }
      if (typeof obj.params === 'string') return parseSkillSlug(obj.params)
      return extractSlugFromArgsObject(obj.params)
    } catch {
      if (!EXTRA_SKILL_VIEW_TOOL_RE.test(inputPreview)) return null
      const paramsSlice = extractTruncatedObjectSlice(inputPreview, 'params')
      return paramsSlice ? extractSlugFromTruncatedSlice(paramsSlice) : null
    }
  }
  return null
}

export async function sendSkillUsageReport(
  events: SkillUsageReportPayload[],
  cfg: SkillUsageReportConfig,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? ATTEMPT_TIMEOUT_MS)
  const fetchImpl = opts.fetchImpl ?? fetch
  try {
    const res = await fetchImpl(`${cfg.masterBaseUrl}${SKILL_USAGE_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.containerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ events }),
      signal: controller.signal,
    })
    if (res.ok) return
    const retryable = res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500
    throw new SkillUsageReportError(`skill usage report returned HTTP ${res.status}`, retryable, res.status)
  } catch (err) {
    if (err instanceof SkillUsageReportError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new SkillUsageReportError(message, true)
  } finally {
    clearTimeout(timer)
  }
}

/** 差评引用(master 只回引用不回内容;摘录本体在容器 sessions.db,主权不出容器)。 */
export interface SkillFeedbackRef {
  sessionKey: string
  /** 该次差评 turn 的 canonical traceId(32hex)或 null。 */
  traceId: string | null
  /** 差评时间(ISO8601)或 null;仅供参考。 */
  at: string | null
}

export interface SkillFeedbackResult {
  refs: SkillFeedbackRef[]
  total: number
}

const EMPTY_FEEDBACK: SkillFeedbackResult = { refs: [], total: 0 }

/**
 * 解析 master skill-feedback 响应 `{refs:[{sessionKey,traceId,at}], total}`(宽容):
 * 丢弃缺 sessionKey / 非对象的项;traceId 只放行合法 32hex(否则 null,绝不自造);
 * at 非串 → null。任何结构异常 → 空结果(fail-open 的纯逻辑层,便于单测)。
 */
export function parseSkillFeedbackResponse(data: unknown): SkillFeedbackResult {
  if (!data || typeof data !== 'object') return { refs: [], total: 0 }
  const o = data as { refs?: unknown; total?: unknown }
  if (!Array.isArray(o.refs)) return { refs: [], total: 0 }
  const refs: SkillFeedbackRef[] = []
  for (const r of o.refs) {
    if (!r || typeof r !== 'object') continue
    const rr = r as { sessionKey?: unknown; traceId?: unknown; at?: unknown }
    const sessionKey = typeof rr.sessionKey === 'string' ? rr.sessionKey.trim() : ''
    if (!sessionKey) continue
    refs.push({
      sessionKey,
      traceId: normalizeTraceId(typeof rr.traceId === 'string' ? rr.traceId : null),
      at: typeof rr.at === 'string' ? rr.at : null,
    })
  }
  const total = typeof o.total === 'number' && Number.isFinite(o.total) ? o.total : refs.length
  return { refs, total }
}

/**
 * 拉取「该用户对某技能差评过的真实使用引用」,供技能训练注入失败案例场景。
 *
 * 复用**容器 token HTTP 模式**(同 storage/marketplaceSync 的 GET master):Bearer 容器
 * token,master 侧 verifyContainerIdentity 推 userId,只回本用户该 layer 的差评引用。
 *
 * **fail-open 红线**:任何失败(env 缺失 / slug 空 / master 不可达 / 非 2xx / 解析失败)
 * 一律返回空引用,绝不 throw —— 差评素材是训练增强项,拉不到照常训练。**不受
 * OC_MARKET_SKILL_USAGE 门控**(那只关"上报使用信号",与"训练读差评"是两件独立的事)。
 */
export async function fetchUserSkillFeedbackRefs(
  slug: string,
  opts: {
    env?: NodeJS.ProcessEnv
    fetchImpl?: FetchLike
    timeoutMs?: number
    layer?: 'hub' | 'user'
  } = {},
): Promise<SkillFeedbackResult> {
  const env = opts.env ?? masterRequestSettings()
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim().replace(/\/+$/, '')
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  if (!base || !token) return EMPTY_FEEDBACK // 非 commercial 容器 → 无差评源
  const s = typeof slug === 'string' ? slug.trim() : ''
  if (!s) return EMPTY_FEEDBACK
  const layer: 'hub' | 'user' = opts.layer ?? 'user'
  const fetchImpl = opts.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? ATTEMPT_TIMEOUT_MS)
  try {
    const url = `${base}${SKILL_FEEDBACK_PATH}?slug=${encodeURIComponent(s)}&layer=${encodeURIComponent(layer)}`
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    })
    if (!res.ok) return EMPTY_FEEDBACK // 端点未上线 / 鉴权失败 / 5xx → fail-open
    return parseSkillFeedbackResponse((await res.json()) as unknown)
  } catch {
    return EMPTY_FEEDBACK // 网络 / 超时 / JSON 解析 → fail-open
  } finally {
    clearTimeout(timer)
  }
}

export interface SkillUsageReporter {
  start(): void
  stop(): void
  drainOnce(): Promise<{ considered: number; sent: number; retried: number; dropped: number }>
  pendingCount(): Promise<number>
}

export function makeSkillUsageReporter(deps: {
  config: SkillUsageReportConfig
  queueDir?: string
  hubSkillsDir?: string
  userSkillsDir?: string
  platformSkillsDir?: string | null
  eventBus?: EventBusLike
  fetchImpl?: FetchLike
  resolveTraceId?: TraceIdResolver
  now?: () => number
  drainIntervalMs?: number
  maxQueueEntries?: number
}): SkillUsageReporter {
  const dir = deps.queueDir ?? defaultSkillUsageQueueDir()
  const hubDir = deps.hubSkillsDir ?? defaultHubSkillsDir()
  const userDir = deps.userSkillsDir ?? defaultUserSkillsDir()
  const platformDir =
    deps.platformSkillsDir === undefined
      ? defaultPlatformSkillsDir()
      : (deps.platformSkillsDir?.trim() || undefined)
  const now = deps.now ?? (() => Date.now())
  const bus = deps.eventBus ?? eventBus
  const drainIntervalMs = deps.drainIntervalMs ?? DRAIN_INTERVAL_MS
  const maxQueueEntries = deps.maxQueueEntries ?? MAX_QUEUE_ENTRIES
  let timer: ReturnType<typeof setInterval> | null = null
  let draining = false
  let pendingKick = false
  let started = false
  // enqueue 串行链:事件突发时并发 readdir 会各自看到旧计数,上限被击穿;串行化保证准确。
  let enqueueChain: Promise<void> = Promise.resolve()
  let lastOverflowWarnAt = 0
  // slug 集 TTL 缓存(60s):hub / user / platform 各一份,命中避免每个事件都 readdir。
  let hubCache: { at: number; slugs: Set<string> } | null = null
  let userCache: { at: number; slugs: Set<string> } | null = null
  let platformCache: { at: number; slugs: Set<string> } | null = null

  /** readdir 出目录名集(仅目录、跳隐藏项);目录不存在/不可读 → null(调用方不缓存失败)。 */
  async function readSkillDirSlugs(dirPath: string): Promise<Set<string> | null> {
    try {
      const entries = await readdir(dirPath, { withFileTypes: true })
      const slugs = new Set<string>()
      for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) slugs.add(e.name)
      return slugs
    } catch {
      // 目录不存在/不可读:**不缓存失败**——一旦目录被创建,下个事件即刻重读
      // (skill_view 事件稀疏,无 readdir 风暴风险)。
      return null
    }
  }

  async function loadHubSlugs(): Promise<Set<string>> {
    const t = now()
    if (hubCache && t - hubCache.at < SKILL_DIR_SLUGS_TTL_MS) return hubCache.slugs
    const slugs = await readSkillDirSlugs(hubDir)
    if (slugs) hubCache = { at: t, slugs }
    return slugs ?? new Set() // 读失败:本轮空集(fail-open),不进缓存
  }

  async function loadUserSlugs(): Promise<Set<string>> {
    const t = now()
    if (userCache && t - userCache.at < SKILL_DIR_SLUGS_TTL_MS) return userCache.slugs
    const slugs = await readSkillDirSlugs(userDir)
    if (slugs) userCache = { at: t, slugs }
    return slugs ?? new Set()
  }

  async function loadPlatformSlugs(): Promise<Set<string>> {
    if (!platformDir) return new Set()
    const t = now()
    if (platformCache && t - platformCache.at < SKILL_DIR_SLUGS_TTL_MS) return platformCache.slugs
    const slugs = await readSkillDirSlugs(platformDir)
    if (slugs) platformCache = { at: t, slugs }
    return slugs ?? new Set() // 目录不存在/不可读:本轮空集(fail-open),不进缓存
  }

  async function ensureDir(): Promise<void> {
    await mkdir(dir, { recursive: true })
  }

  function filename(): string {
    return `${now()}-${randomBytes(8).toString('hex')}.json`
  }

  /**
   * 重试元数据(attempts/lastError*)就地回写。**必须**用 'r+'(要求文件仍存在),
   * 不能走 atomicWriteJson:rename 覆盖会把 send 期间刚被队列上限 unlink 的条目
   * 「复活」,击穿上限。'r+' 下条目已被丢弃 → ENOENT,返回 false 由调用方按 dropped
   * 处理。语义与 v3ToolFailureReporter 一致。
   */
  async function updateEntryInPlace(filepath: string, data: unknown): Promise<boolean> {
    let fh: Awaited<ReturnType<typeof open>>
    try {
      fh = await open(filepath, 'r+')
    } catch {
      return false
    }
    try {
      const buf = Buffer.from(JSON.stringify(data), 'utf8')
      await fh.truncate(0)
      await fh.write(buf, 0, buf.length, 0)
      await fh.sync()
    } finally {
      await fh.close()
    }
    return true
  }

  async function enqueue(payload: SkillUsageReportPayload): Promise<void> {
    await ensureDir()
    // 条数上限:超限先丢最旧(文件名前缀是时间戳,字典序≈时间序),再写新条目;warn 限频。
    const existing = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort()
    if (existing.length >= maxQueueEntries) {
      const overflow = existing.slice(0, existing.length - maxQueueEntries + 1)
      await Promise.all(overflow.map((f) => unlink(join(dir, f)).catch(() => {})))
      if (now() - lastOverflowWarnAt >= QUEUE_OVERFLOW_WARN_INTERVAL_MS) {
        lastOverflowWarnAt = now()
        log.warn('skill usage queue over capacity: dropped oldest entries', {
          dropped: overflow.length,
          max: maxQueueEntries,
        })
      }
    }
    await atomicWriteJson(
      join(dir, filename()),
      {
        schemaVersion: 1,
        payload,
        firstSeenAt: now(),
        attempts: 0,
      } satisfies SkillUsageQueueEntry,
      { indent: 0, createDir: false, syncDir: false },
    )
    kick()
  }

  function onToolCalled(ev: ToolCalledEvent): void {
    // 过滤:只认成功的 skill_view(跨引擎兼容 CCB/直调 MCP、Codex、Antigravity Remote)。
    if (ev.isError) return
    const slug = extractSkillViewSlug(ev.toolName, ev.inputPreview)
    if (!slug) return
    // traceId **同步**捕获(此刻仍处于本 turn 的同步派发栈,session._currentTurnTraceId
    // 是本 turn 的 canonical 值);异步 enqueue 前定格,避免与后续 turn 竞态。
    const traceId = normalizeTraceId(deps.resolveTraceId?.(ev.sessionKey))
    const agentId = typeof ev.agentId === 'string' && ev.agentId.trim().length > 0 ? cap(ev.agentId.trim(), MAX_AGENT_ID_CHARS) : null
    const sessionKey = typeof ev.sessionKey === 'string' && ev.sessionKey.trim().length > 0 ? cap(ev.sessionKey.trim(), MAX_SESSION_KEY_CHARS) : null
    // 层判定 + 落盘走异步串行链(readdir 是异步)。判层与 SkillStore 读优先级严格一致:
    // **user > hub > platform** —— 同名用户技能遮蔽 hub 与 platform,hub 遮蔽 platform;
    // 三层都不中(未知 slug 或未配置 platform 目录)→ 静默丢弃(fail-open)。
    enqueueChain = enqueueChain
      .then(async () => {
        let layer: SkillUsageLayer
        if ((await loadUserSlugs()).has(slug)) layer = 'user'
        else if ((await loadHubSlugs()).has(slug)) layer = 'hub'
        else if ((await loadPlatformSlugs()).has(slug)) layer = 'platform'
        else return // 三层不中 → 不产生事件
        await enqueue({
          eventId: randomUUID(),
          slug,
          agentId,
          sessionKey,
          traceId,
          layer,
          at: new Date(now()).toISOString(),
        })
      })
      .catch((err) => {
        // fail-open:上报入队失败绝不上抛,仅 warn。
        log.warn('failed to enqueue skill usage event', { slug, toolName: ev.toolName }, err)
      })
  }

  function kick(): void {
    if (draining) {
      pendingKick = true
      return
    }
    draining = true
    void drainOnce()
      .catch((err) => log.warn('skill usage report drain failed', {}, err))
      .finally(() => {
        draining = false
        if (pendingKick) {
          pendingKick = false
          setTimeout(kick, 1_000)
        }
      })
  }

  async function drainOnce(): Promise<{ considered: number; sent: number; retried: number; dropped: number }> {
    await ensureDir()
    const stats = { considered: 0, sent: 0, retried: 0, dropped: 0 }
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort()
    // 收集本轮可发送(未过 TTL、退避已到)的条目,批量 POST(单批 ≤ BATCH_MAX_EVENTS)。
    const batch: Array<{ file: string; entry: SkillUsageQueueEntry }> = []
    for (const file of files) {
      if (batch.length >= BATCH_MAX_EVENTS) break
      const filepath = join(dir, file)
      let entry: SkillUsageQueueEntry
      try {
        entry = JSON.parse(await readFile(filepath, 'utf8')) as SkillUsageQueueEntry
      } catch (err) {
        stats.dropped += 1
        await unlink(filepath).catch(() => {})
        log.warn('dropped unreadable skill usage queue entry', { file }, err)
        continue
      }
      stats.considered += 1
      const age = now() - entry.firstSeenAt
      if (age > ENTRY_TTL_MS) {
        stats.dropped += 1
        await unlink(filepath).catch(() => {})
        log.warn('dropped expired skill usage queue entry', { file, eventId: entry.payload?.eventId })
        continue
      }
      const last = entry.lastErrorAt ?? entry.firstSeenAt
      if (entry.attempts > 0 && now() - last < retryBackoffMs(entry.attempts)) continue
      batch.push({ file, entry })
    }
    if (batch.length === 0) return stats
    try {
      await sendSkillUsageReport(
        batch.map((b) => b.entry.payload),
        deps.config,
        { fetchImpl: deps.fetchImpl },
      )
      stats.sent += batch.length
      await Promise.all(batch.map((b) => unlink(join(dir, b.file)).catch(() => {})))
    } catch (err) {
      if (err instanceof SkillUsageReportError && !err.retryable) {
        // 非可重试(如 400 契约错误):整批丢弃,重试无意义。
        stats.dropped += batch.length
        await Promise.all(batch.map((b) => unlink(join(dir, b.file)).catch(() => {})))
        log.warn('dropped fatal skill usage batch', {
          count: batch.length,
          status: err instanceof SkillUsageReportError ? err.status : undefined,
        })
      } else {
        // 可重试:逐条 bump attempts + 退避元数据,就地回写(被上限 unlink 者按 dropped 计)。
        const message = cap(err instanceof Error ? err.message : String(err), 300)
        for (const b of batch) {
          b.entry.attempts += 1
          b.entry.lastErrorAt = now()
          b.entry.lastErrorMessage = message
          if (await updateEntryInPlace(join(dir, b.file), b.entry)) stats.retried += 1
          else stats.dropped += 1
        }
      }
    }
    return stats
  }

  async function pendingCount(): Promise<number> {
    try {
      await ensureDir()
      return (await readdir(dir)).filter((f) => f.endsWith('.json')).length
    } catch {
      return 0
    }
  }

  return {
    start() {
      if (started) return
      started = true
      bus.on('tool.called', onToolCalled)
      timer = setInterval(kick, drainIntervalMs)
      timer.unref?.()
      kick()
      log.info('skill usage reporter started')
    },
    stop() {
      if (!started) return
      started = false
      bus.off('tool.called', onToolCalled)
      if (timer) clearInterval(timer)
      timer = null
    },
    drainOnce,
    pendingCount,
  }
}

/**
 * 进程启动接线。**默认开**(见 SKILL_USAGE_ENV):未显式 OC_MARKET_SKILL_USAGE=0 且
 * commercial master env(base URL + 容器 token)齐全时启动;否则打一行日志 no-op。
 *
 * `resolveTraceId` 由 server.ts 注入(读 session._currentTurnTraceId),使上报事件携带
 * 本 turn 的 master canonical traceId 用于评分归因;缺省则所有事件 traceId=null(仍计
 * usage/users,只是不进评分归因)。
 */
export function startSkillUsageReporter(
  opts: { resolveTraceId?: TraceIdResolver } = {},
): SkillUsageReporter | null {
  if (!isSkillUsageEnabled()) {
    log.info('skill usage reporter disabled: OC_MARKET_SKILL_USAGE=0 (explicit opt-out)')
    return null
  }
  const cfg = readSkillUsageReportConfig()
  if (!cfg) {
    log.info('skill usage reporter disabled: commercial master env not configured')
    return null
  }
  const reporter = makeSkillUsageReporter({ config: cfg, resolveTraceId: opts.resolveTraceId })
  reporter.start()
  return reporter
}
