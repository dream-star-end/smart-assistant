/**
 * Pure SwarmSnapshot formatting, terminal settlement, and durable persistence helpers.
 * Background-task lifecycle and turn-window reduction live in dedicated Strangler-Fig
 * sibling modules (`antigravitySwarmBgTasks.ts` and `antigravitySwarmTurnReducer.ts`).
 */
import { basename } from 'node:path'
import { compactSwarmSnapshotToByteBudget, type SwarmPhase, type SwarmSnapshot } from '@openclaude/protocol'
import {
  analyzeBackgroundTasksInSteps, createBackgroundTaskState, mergeBackgroundTaskStates,
  type BackgroundTaskState, type BackgroundTaskTelemetrySummary, type MergedBackgroundTaskState, type TrackedBackgroundTask,
} from './antigravitySwarmBgTasks.js'
import {
  analyzeTurnWindow, findActiveNonBoardToolInTurn, findTurnStartIndex, firstNonBoardToolCall,
  getTurnReductionCandidateVisitsForTests, getTurnReductionMetricsForTests,
  isSequentialActiveOnlyToolStream, resetTurnReductionCandidateVisitsForTests,
  type TurnReductionResult,
} from './antigravitySwarmTurnReducer.js'

export {
  analyzeBackgroundTasksInSteps, createBackgroundTaskState, mergeBackgroundTaskStates,
  type BackgroundTaskState, type BackgroundTaskTelemetrySummary, type MergedBackgroundTaskState, type TrackedBackgroundTask,
  analyzeTurnWindow, findActiveNonBoardToolInTurn, findTurnStartIndex, firstNonBoardToolCall,
  getTurnReductionCandidateVisitsForTests, getTurnReductionMetricsForTests,
  isSequentialActiveOnlyToolStream, resetTurnReductionCandidateVisitsForTests,
  type TurnReductionResult,
}

const SWARM_MCP_TOOL_PREFIX_RE = /^(?:mcp__?ocbridge__?)?mcp__?openclaude-memory__?/i
const EXECUTE_EXTRA_TOOL_RE = /^(?:mcp__?ocbridge__?)?executeextratool$/i
const MAX_SUB_SUMMARY_CHARS = 26
const MAX_INTERRUPTED_ACTIVITY_CHARS = 48

function strOf(v: unknown): string { return typeof v === 'string' ? v.trim() : '' }
function recOf(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/** Strip container/ocbridge MCP prefixes (`mcp_openclaude-memory_`, `mcp__openclaude-memory__`)
 *  and unwrap `ExecuteExtraTool` deferred-tool envelopes so remote swarm tools normalize to
 *  the same canonical names as native Antigravity CLI tools. */
export function normalizeSwarmToolName(raw: string, args?: Record<string, unknown> | null): string {
  const trimmed = raw.trim()
  if (EXECUTE_EXTRA_TOOL_RE.test(trimmed) && args) {
    const inner = strOf(args.tool_name) || strOf(args.toolName)
    if (inner) return normalizeSwarmToolName(inner)
  }
  return trimmed.replace(SWARM_MCP_TOOL_PREFIX_RE, '')
}

export function unwrapSwarmToolCall(
  rawName: string,
  args: Record<string, unknown> | null,
): { name: string; args: Record<string, unknown> | null } {
  const trimmed = rawName.trim()
  if (EXECUTE_EXTRA_TOOL_RE.test(trimmed) && args) {
    const innerName = strOf(args.tool_name) || strOf(args.toolName)
    if (innerName) {
      const innerArgs = recOf(args.params) ?? recOf(args.arguments) ?? recOf(args.args)
      return { name: normalizeSwarmToolName(innerName), args: innerArgs }
    }
  }
  return { name: normalizeSwarmToolName(trimmed), args }
}

const SWARM_READ_ONLY_ACTIONS = new Set(['status', 'models'])

function parseSwarmToolArgs(rawArgs: unknown): Record<string, unknown> | null {
  const direct = recOf(rawArgs)
  if (direct) return direct
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return recOf(JSON.parse(trimmed))
      } catch {
        return null
      }
    }
  }
  return null
}

/**
 * Return true only when a swarm tool call actually mutates or actively engages
 * the swarm (`post_message`, `swarm_wait`, or mutating `swarm` actions such as
 * `add` / `title` / `model` / `kill` / non-`list` `channel`).
 *
 * Pure inspection calls (`swarm({action:"status"|"models"})`,
 * `swarm({action:"channel", op:"list"})`, `read_board`, or empty/unparseable
 * `swarm` action) must NOT resurrect a dormant historical SwarmBoard on a
 * resumed turn (OCV5-1033).
 */
export function isSwarmActivatingToolCall(rawName: string, rawArgs?: unknown): boolean {
  const { name, args } = unwrapSwarmToolCall(rawName, parseSwarmToolArgs(rawArgs))
  if (name === 'post_message' || name === 'swarm_wait') return true
  if (name === 'read_board') return false
  if (name !== 'swarm') return false
  const action = strOf(args?.action).toLowerCase()
  if (!action || SWARM_READ_ONLY_ACTIONS.has(action)) return false
  if (action === 'channel') {
    const op = strOf(args?.op).toLowerCase() || 'list'
    return op !== 'list'
  }
  return true
}

function compactSummaryToken(raw: string, maxChars = MAX_SUB_SUMMARY_CHARS): string {
  const collapsed = raw
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}\/([A-Za-z0-9._-]+)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!collapsed) return ''
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed
}

function shortFileTarget(args: Record<string, unknown> | null): string {
  if (!args) return ''
  const raw = strOf(args.Path) || strOf(args.AbsolutePath) || strOf(args.TargetFile) || strOf(args.file_path) || strOf(args.path)
  return raw ? compactSummaryToken(basename(raw) || raw, 32) : ''
}

function unwrapShellPayload(rawCmd: string): string {
  let cmd = rawCmd.trim()
  const hostSingle = /\bhost\s+'([\s\S]+)'\s*$/.exec(cmd)
  if (hostSingle?.[1]) cmd = hostSingle[1].trim()
  else {
    const hostDouble = /\bhost\s+"([\s\S]+)"\s*$/.exec(cmd)
    if (hostDouble?.[1]) cmd = hostDouble[1].trim()
  }
  return cmd
}

function extractCommandSubSummary(args: Record<string, unknown> | null): string {
  if (!args) return ''
  const rawCmd = strOf(args.CommandLine) || strOf(args.command) || strOf(args.cmd)
  if (rawCmd) {
    const unwrapped = unwrapShellPayload(rawCmd)
    const segments = unwrapped
      .split(/\s*(?:&&|\|\||;)\s*/)
      .map((s) => s.replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)|env|nohup|nice)\s+)+/g, '').trim())
      .filter((s) => s && !/^(?:cd|export|set|unset|echo|true|pwd)\b/.test(s))
    for (const seg of segments) {
      if (/\bvitest\b/.test(seg)) return 'vitest'
      if (/\bplaywright\b/.test(seg)) return 'playwright'
      if (/\bpytest\b/.test(seg)) return 'pytest'
      if (/\btsc\b/.test(seg)) return 'tsc'
      if (/\beslint\b/.test(seg)) return 'eslint'
      if (/\bbiome\b/.test(seg)) return 'biome'
      const npmRun = /^(?:npm|pnpm|yarn|bun)\s+run\s+([A-Za-z0-9:._-]+)/.exec(seg)
      if (npmRun?.[1]) return compactSummaryToken(npmRun[1], 30)
      const tsxScript = /^(?:npx\s+)?tsx\s+([^\s'"]+)/.exec(seg)
      if (tsxScript?.[1]) return compactSummaryToken(basename(tsxScript[1]), 30)
      const gitSub = /^git\s+(?:-C\s+\S+\s+)?([a-z][a-z0-9-]*)/i.exec(seg)
      if (gitSub?.[1]) return `git ${gitSub[1].toLowerCase()}`
      if (/^(?:rg|ripgrep)\b/.test(seg)) return 'rg'
      const cargoSub = /^cargo\s+(test|build|check|clippy)\b/.exec(seg)
      if (cargoSub?.[1]) return `cargo ${cargoSub[1]}`
      const goSub = /^go\s+(test|build|vet)\b/.exec(seg)
      if (goSub?.[1]) return `go ${goSub[1]}`
    }
  }
  const explicitSummary = strOf(args.toolSummary) || strOf(args.description)
  return explicitSummary ? compactSummaryToken(explicitSummary, 24) : ''
}

function extractSearchSubSummary(args: Record<string, unknown> | null): string {
  if (!args) return ''
  const q = strOf(args.Query) || strOf(args.query) || strOf(args.pattern)
  return q ? compactSummaryToken(q, 24) : ''
}

function extractDirSubSummary(args: Record<string, unknown> | null): string {
  if (!args) return ''
  const pat = strOf(args.Pattern) || strOf(args.pattern) || strOf(args.glob)
  if (pat && pat !== '*' && pat !== '**/*') return compactSummaryToken(pat, 22)
  const dir = strOf(args.SearchDirectory) || strOf(args.DirectoryPath) || strOf(args.path)
  if (!dir || dir === '.' || dir === '/') return ''
  return compactSummaryToken(basename(dir) || dir, 22)
}

function extractUrlHost(args: Record<string, unknown> | null): string {
  if (!args) return ''
  const raw = strOf(args.Url) || strOf(args.url)
  if (!raw) return ''
  try {
    return compactSummaryToken(new URL(raw).hostname.replace(/^www\./, ''), 24)
  } catch {
    return ''
  }
}

const FILE_VERB_BY_TOOL: Readonly<Record<string, [string, string]>> = {
  read_file: ['阅读 ', '阅读文件'], view_file: ['阅读 ', '阅读文件'],
  write_file: ['写入 ', '写入文件'], write_to_file: ['写入 ', '写入文件'],
  edit_file: ['编辑 ', '编辑文件'], replace_file_content: ['编辑 ', '编辑文件'],
  multi_replace_file_content: ['编辑 ', '编辑文件'], sed_file: ['编辑 ', '编辑文件'],
}

const STATIC_LABEL_BY_TOOL: Readonly<Record<string, string>> = {
  post_message: '发送讨论消息', read_board: '查看讨论板', swarm_wait: '等待讨论板消息',
}

function describeSwarmAction(args: Record<string, unknown> | null): string {
  const action = args ? strOf(args.action).toLowerCase() : ''
  const rawName = args ? strOf(args.name).replace(/^@/, '') : ''
  const memberSuffix = rawName ? ` · @${compactSummaryToken(rawName, 20)}` : ''
  switch (action) {
    case 'add': return `招募蜂群成员${memberSuffix}`
    case 'status': return '检查蜂群状态'
    case 'models': return '查询可用模型'
    case 'model': return rawName ? `切换成员模型${memberSuffix}` : '切换蜂群模型'
    case 'kill': return `回收蜂群成员${memberSuffix}`
    case 'title': {
      const t = args ? compactSummaryToken(strOf(args.title), 20) : ''
      return t ? `命名蜂群 · ${t}` : '设置蜂群标题'
    }
    case 'channel': return '管理讨论频道'
    default: return '调度蜂群'
  }
}

function describeDynamicToolActivity(
  name: string,
  args: Record<string, unknown> | null,
): string | null {
  if (name === 'run_command' || name === 'oc_bash') {
    const sub = extractCommandSubSummary(args)
    return sub ? `运行命令 · ${sub}` : '运行命令'
  }
  if (name === 'grep_search' || name === 'oc_grep') {
    const sub = extractSearchSubSummary(args)
    return sub ? `检索 · ${sub}` : '检索代码'
  }
  if (name === 'find_by_name' || name === 'list_dir' || name === 'oc_glob') {
    const sub = extractDirSubSummary(args)
    return sub ? `浏览目录 · ${sub}` : '浏览目录'
  }
  if (name === 'search_web') {
    const q = args ? compactSummaryToken(strOf(args.query), 22) : ''
    return q ? `联网检索 · ${q}` : '联网检索'
  }
  if (name === 'read_url_content') {
    const host = extractUrlHost(args)
    return host ? `抓取网页 · ${host}` : '抓取网页'
  }
  return null
}

export function describeToolActivity(toolName: string, args: Record<string, unknown> | null): string {
  const unwrapped = unwrapSwarmToolCall(toolName, args)
  const rawName = unwrapped.name || toolName.trim()
  const name = unwrapped.name
  const effectiveArgs = unwrapped.args
  const fileVerb = FILE_VERB_BY_TOOL[name]
  if (fileVerb) {
    const target = shortFileTarget(effectiveArgs)
    return target ? `${fileVerb[0]}${target}` : fileVerb[1]
  }
  const dynamic = describeDynamicToolActivity(name, effectiveArgs)
  if (dynamic) return dynamic
  const staticLabel = STATIC_LABEL_BY_TOOL[name]
  if (staticLabel) return staticLabel
  if (name === 'swarm') return describeSwarmAction(effectiveArgs)
  if (rawName.startsWith('mcp_')) return `调用 ${rawName.split('_').slice(-1)[0] || rawName}`
  return name ? `执行 ${name}` : '处理中…'
}

export function formatInterruptedMemberActivity(activity?: string): string {
  const trimmed = activity?.trim() ?? ''
  if (
    !trimmed ||
    trimmed === '待命' ||
    trimmed === '已暂停' ||
    trimmed === '已中断' ||
    trimmed === '等待讨论板消息' ||
    trimmed === '等待 @提及' ||
    trimmed === '等待成员汇报'
  ) {
    return '已中断'
  }
  if (trimmed.startsWith('已中断')) return trimmed
  const capped =
    trimmed.length > MAX_INTERRUPTED_ACTIVITY_CHARS
      ? `${trimmed.slice(0, MAX_INTERRUPTED_ACTIVITY_CHARS - 1)}…`
      : trimmed
  return `已中断（停于：${capped}）`
}

export function settleSwarmSnapshotTerminal(snap: SwarmSnapshot, phase: SwarmPhase): SwarmSnapshot {
  const { postsMode: _pm, deltaBaseSeq: _dbs, ...clean } = structuredClone(snap)
  const isInterrupted = phase === 'interrupted'
  return {
    ...clean, phase, revision: snap.revision + 1, updatedAt: Date.now(),
    members: snap.members.map((m) => {
      if (m.status === 'killed') return { ...m, status: 'killed' }
      return {
        ...m,
        status: 'waiting',
        ...(isInterrupted ? { activity: formatInterruptedMemberActivity(m.activity) } : {}),
      }
    }),
  }
}

/** Concise one-line status text for the live turn_status working bar and durable SwarmBoard summary. */
export function formatSwarmWorkingDetail(snap: SwarmSnapshot): string {
  const isRoundtable = snap.boardMode === 'roundtable'
  const working = snap.members.filter((m) => m.status === 'working' && m.role !== 'monitor' && m.role !== 'narrator').length
  const live = snap.members.filter((m) => m.status !== 'killed' && m.delegateState !== 'completed').length
  const prefix = isRoundtable ? `圆桌「${snap.title}」` : `蜂群「${snap.title}」`
  const stage = snap.roundtable?.stage as string | undefined
  const isError = snap.phase === 'error'
  const isPaused =
    stage === 'paused_for_user' ||
    stage === 'paused' ||
    (snap.phase === 'interrupted' && stage !== 'concluded')
  const isConcluded = stage === 'concluded' || snap.phase === 'completed'

  const parts: string[] = [prefix]
  if (isError) {
    parts.push(`${live} 成员`, '异常结束')
  } else if (isPaused) {
    parts.push(`${live} 成员`, isRoundtable ? '已暂停' : '已中断')
  } else if (isConcluded) {
    parts.push(`${live} 成员`, isRoundtable ? '已结案' : '已完成')
  } else if (isRoundtable) {
    parts.push(working > 0 ? `${working} 成员讨论中` : `${live} 成员讨论中`)
  } else {
    parts.push(working > 0 ? `${working} 成员运行中` : `${live} 成员协作中`)
  }
  if (snap.totalPosts > 0) parts.push(`${snap.totalPosts} 条讨论`)
  return parts.join(' · ')
}

export interface DurableSwarmBoardInput { swarmId: string; title: string; phase: SwarmPhase; snapshot: SwarmSnapshot }

export const SWARM_DURABLE_DEFAULT_MAX_BYTES = 13_000
/** Roundtable snapshots persist via v2 lossless multipart turn tape (capped at 64 KiB chars in live fold). */
export const ROUNDTABLE_DURABLE_DEFAULT_MAX_BYTES = 64_000

function resolveDurableMaxBytes(snap: SwarmSnapshot, maxBytes?: number): number {
  if (typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0) {
    return maxBytes
  }
  return snap.boardMode === 'roundtable'
    ? ROUNDTABLE_DURABLE_DEFAULT_MAX_BYTES
    : SWARM_DURABLE_DEFAULT_MAX_BYTES
}

export function compactSwarmSnapshotForPersistence(snap: SwarmSnapshot, maxBytes?: number): SwarmSnapshot {
  return structuredClone(compactSwarmSnapshotToByteBudget(snap, resolveDurableMaxBytes(snap, maxBytes)))
}

export function buildDurableSwarmBoardInput(snap: SwarmSnapshot, maxBytes?: number): DurableSwarmBoardInput {
  const snapshot = compactSwarmSnapshotForPersistence(snap, maxBytes)
  return { swarmId: snapshot.swarmId, title: snapshot.title, phase: snapshot.phase, snapshot }
}
