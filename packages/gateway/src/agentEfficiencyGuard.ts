/**
 * Agent efficiency guardrails — cheap runtime linter + session verification budget.
 *
 * Why this file exists: prompt-only rules are ignored (47h audit: 81% wall clock
 * in tools, 2275 remote cat/rg, 8.3h of foreground waits). This module is the
 * platform-layer enforcement that sits on the existing engine-neutral
 * `tool_use_detected` hook in sessionManager — no parallel interceptor.
 *
 * Cost model: lint path is string/regex only (no fs, no spawn). Persist I/O
 * happens once per turn start/end, never per tool call.
 *
 * Mode (OPENCLAUDE_EFFICIENCY_GUARD):
 *   off  — no-op
 *   warn — default; return executable correction, do not fail the tool
 *   deny — same hits, action='deny' (wording upgrades; CCB still executes —
 *          gateway cannot preempt an in-flight builtin Bash)
 */
import { verificationGuardSettings } from './settings/sessionPolicy.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import {
  EFFICIENCY_ESCAPE_TOKEN,
  actionOfGuardMode,
  auditEfficiencyEscape,
  evaluateShellForHook,
  hasEfficiencyEscape,
  lintBashCommand,
  resolveGuardMode,
  resolveShellHookLintOptions,
  stripNonCodeContext,
  suggestAlternative,
  type EvaluateShellHookOptions,
  type GuardMode,
  type HookDecision,
  type LintCode,
  type LintHit,
  type ShellLintOptions,
} from './execEnv/efficiencyShellGuard.js'

export {
  EFFICIENCY_ESCAPE_TOKEN,
  auditEfficiencyEscape,
  evaluateShellForHook,
  hasEfficiencyEscape,
  lintBashCommand,
  resolveGuardMode,
  resolveShellHookLintOptions,
  stripNonCodeContext,
  suggestAlternative,
  type EvaluateShellHookOptions,
  type GuardMode,
  type HookDecision,
  type LintCode,
  type LintHit,
  type ShellLintOptions,
}

export type ChangeTier = 'T0' | 'T1' | 'T2' | 'unknown'

export interface TurnGuardState {
  toolCount: number
  bashCount: number
  consecutiveReadProbes: number
  delegatedThisTurn: boolean
  emitted: Set<LintCode>
}

export interface VerificationBudget {
  schemaVersion: 1
  tier: ChangeTier
  waived: boolean
  upgradeConfirmed: boolean
  verifyOnly: boolean
  startedAt: number | null
  accumulatedMs: number
  lastTurnStartedAt: number | null
}

export interface EfficiencySessionState {
  _efficiencyTurn?: TurnGuardState
  _efficiencyPendingHits?: LintHit[]
  _efficiencyBudget?: VerificationBudget
  sessionKey?: string
  model?: string
  /** Live engine id (for example `antigravity`). Absent keeps the generic Read/Grep/Glob wording. */
  providerTag?: string
}

export const DEFAULT_VERIFICATION_BUDGET_MS = 15 * 60_000
export const DEFAULT_BASH_COUNT_WARN = 24
export const DEFAULT_TOOL_COUNT_WARN = 80
export const FANOUT_READ_PROBE_THRESHOLD = 15

const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'ls'])
const DELEGATE_TOOLS = new Set(['delegate_task', 'delegate_tasks', 'send_to_agent'])
const BASH_TOOLS = new Set(['Bash', 'Shell', 'bash', 'shell'])

const WAIVER_RE =
  /不用验证|无需验证|不要验证|不用你验证|本次不用你验证|上线就行|直接上|skip verification|no need to verify|just ship|just deploy/i
const VERIFY_ONLY_RE = /验一下|实际去验|你实际去验|只验不修|先验证(?:一下)?|verify only|just verify|just check/i
const UPGRADE_RE = /升级到全量|走完整列车|全量门|跑全量|按\s*T2\b/
const T2_RE = /跨包|协议变更|迁移|migration|protocol change|完整列车|全量门/
const T0_RE = /catalog|配置文件|模型目录|yaml 配置|json 配置|--with-dist/
const T1_RE = /单包|这个包|packages\/[\w-]+|修一个|bugfix/

export function verificationBudgetMs(env: NodeJS.ProcessEnv = verificationGuardSettings()): number {
  const raw = Number(env.OPENCLAUDE_VERIFICATION_BUDGET_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_VERIFICATION_BUDGET_MS
}

export function isSelfhostDogfoodEnabled(env: NodeJS.ProcessEnv = verificationGuardSettings()): boolean {
  return env.OC_SELFHOST_DOGFOOD === '1'
}

export function createTurnGuardState(): TurnGuardState {
  return {
    toolCount: 0,
    bashCount: 0,
    consecutiveReadProbes: 0,
    delegatedThisTurn: false,
    emitted: new Set(),
  }
}

export function emptyVerificationBudget(): VerificationBudget {
  return {
    schemaVersion: 1,
    tier: 'unknown',
    waived: false,
    upgradeConfirmed: false,
    verifyOnly: false,
    startedAt: null,
    accumulatedMs: 0,
    lastTurnStartedAt: null,
  }
}

const actionOf = actionOfGuardMode

function bashCommandOf(tool: { name: string; input?: Record<string, unknown> }): string | null {
  if (!BASH_TOOLS.has(tool.name)) return null
  const input = tool.input ?? {}
  for (const key of ['command', 'cmd', 'script']) {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return null
}

/** delegate_* / send_to_agent by bare, `mcp__<server>__` or CCB `ExecuteExtraTool {tool_name}` wrapper name. */
function isDelegateTool(tool: { name: string; input?: Record<string, unknown> }): boolean {
  let name = tool.name
  if (/^execute[-_]?extra[-_]?tool$/i.test(name)) {
    const inner = tool.input?.tool_name ?? tool.input?.toolName
    if (typeof inner !== 'string' || !inner) return false
    name = inner
  }
  const bare = name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name
  return DELEGATE_TOOLS.has(bare)
}

function isReadProbe(tool: { name: string; input?: Record<string, unknown> }, command: string | null): boolean {
  if (READ_ONLY_TOOLS.has(tool.name)) return true
  if (!command) return false
  return /(?:^|[;&|\n])\s*(?:ls|find|cat|rg|grep|sed\s+-n|head|tail|stat|wc)\b/.test(command)
}

export function observeToolUse(
  state: TurnGuardState,
  tool: { name: string; input?: Record<string, unknown> },
  mode: GuardMode = 'warn',
  _model?: string,
  engine?: string,
): LintHit[] {
  if (mode === 'off') return []
  const hits: LintHit[] = []
  const act = actionOf(mode)
  const command = bashCommandOf(tool)

  if (command) {
    state.bashCount++
    hits.push(...lintBashCommand(command, mode, engine))
  }

  if (isDelegateTool(tool)) {
    state.delegatedThisTurn = true
    state.consecutiveReadProbes = 0
  } else if (isReadProbe(tool, command)) {
    state.consecutiveReadProbes++
  } else {
    state.consecutiveReadProbes = 0
  }

  if (
    !state.delegatedThisTurn &&
    state.consecutiveReadProbes >= FANOUT_READ_PROBE_THRESHOLD &&
    !state.emitted.has('fanout')
  ) {
    state.emitted.add('fanout')
    hits.push({
      code: 'fanout',
      action: 'warn',
      message:
        `本 turn 已连续 ${state.consecutiveReadProbes} 次彼此独立的只读探活。请用 delegate_tasks 一次并行委派(最多 4 项),不要串行自己做完。`,
    })
  }

  if (state.bashCount === DEFAULT_BASH_COUNT_WARN && !state.emitted.has('bash_count')) {
    state.emitted.add('bash_count')
    hits.push({
      code: 'bash_count',
      action: act,
      message: `本 turn 已 ${state.bashCount} 次 Bash。请合并探活或拆分交付,不要继续碎命令。`,
    })
  }

  if (state.toolCount >= DEFAULT_TOOL_COUNT_WARN && !state.emitted.has('tool_count')) {
    state.emitted.add('tool_count')
    hits.push({
      code: 'tool_count',
      action: act,
      message: `本 turn 已 ${state.toolCount} 次工具调用(阈值 ${DEFAULT_TOOL_COUNT_WARN})。请拆分交付后再继续。`,
    })
  }

  return hits
}

export function classifyUserEfficiencyIntent(userText: string): {
  tier: ChangeTier
  waived: boolean
  verifyOnly: boolean
  upgradeConfirmed: boolean
} {
  const text = userText ?? ''
  return {
    tier: T2_RE.test(text) ? 'T2' : T1_RE.test(text) ? 'T1' : T0_RE.test(text) ? 'T0' : 'unknown',
    waived: WAIVER_RE.test(text),
    verifyOnly: VERIFY_ONLY_RE.test(text),
    upgradeConfirmed: UPGRADE_RE.test(text),
  }
}

export function beginTurnBudget(
  prev: VerificationBudget | null,
  userText: string,
  now = Date.now(),
): VerificationBudget {
  const intent = classifyUserEfficiencyIntent(userText)
  const next: VerificationBudget = { ...(prev ?? emptyVerificationBudget()) }
  if (intent.tier !== 'unknown') next.tier = intent.tier
  if (next.tier === 'unknown') next.tier = 'T0'
  if (intent.waived) next.waived = true
  if (intent.upgradeConfirmed) {
    next.upgradeConfirmed = true
    next.tier = 'T2'
  }
  // Recompute verifyOnly per turn from current userText so an early "验一下" never locks later edit turns.
  next.verifyOnly = Boolean(userText && VERIFY_ONLY_RE.test(userText))
  if (!next.waived && !next.upgradeConfirmed && (next.tier === 'T0' || next.tier === 'T1')) {
    if (next.startedAt == null) next.startedAt = now
    next.lastTurnStartedAt = now
  } else {
    next.lastTurnStartedAt = null
  }
  return next
}

export function endTurnBudget(budget: VerificationBudget, now = Date.now()): VerificationBudget {
  if (budget.lastTurnStartedAt != null && !budget.waived && !budget.upgradeConfirmed) {
    budget.accumulatedMs += Math.max(0, now - budget.lastTurnStartedAt)
    budget.lastTurnStartedAt = null
  }
  return budget
}

export function shouldAskVerificationUpgrade(
  budget: VerificationBudget,
  limitMs = DEFAULT_VERIFICATION_BUDGET_MS,
  env: NodeJS.ProcessEnv = verificationGuardSettings(),
): boolean {
  if (!isSelfhostDogfoodEnabled(env)) return false
  if (budget.waived || budget.upgradeConfirmed) return false
  if (budget.tier !== 'T0' && budget.tier !== 'T1') return false
  return budget.accumulatedMs >= limitMs
}

export function formatGuardNote(
  hits: LintHit[],
  opts: { budgetAlert?: boolean; verifyOnly?: boolean; mode?: GuardMode } = {},
): string | null {
  const lines: string[] = []
  const seen = new Set<string>()
  for (const hit of hits) {
    if (seen.has(hit.code)) continue
    seen.add(hit.code)
    const prefix = hit.action === 'deny' ? '拒绝建议' : '纠正'
    lines.push(`- ${prefix}: ${hit.message}`)
  }
  if (opts.verifyOnly) {
    lines.push('- 用户说「验一下」:只验不修,要不要改由用户决定。')
  }
  if (opts.budgetAlert) {
    lines.push(
      '- 本会话 T0/T1 验证已超过 15 分钟。先向用户确认是否升级到全量门;用户说「不用验证/直接上」可豁免。',
    )
  }
  if (lines.length === 0) return null
  return `<oc-efficiency-guard>\n平台效率护栏(本轮提醒,不是用户原话):\n${lines.join('\n')}\n</oc-efficiency-guard>`
}

function budgetPath(sessionKey: string): string {
  const key = createHash('sha256').update(sessionKey).digest('hex')
  return join(paths.home, '.verification-budget', `${key}.json`)
}

export async function readVerificationBudget(sessionKey: string): Promise<VerificationBudget | null> {
  try {
    const parsed = JSON.parse(await readFile(budgetPath(sessionKey), 'utf8')) as Partial<VerificationBudget>
    if (parsed.schemaVersion !== 1) return null
    return { ...emptyVerificationBudget(), ...parsed, schemaVersion: 1 }
  } catch {
    return null
  }
}

export async function writeVerificationBudget(
  sessionKey: string,
  budget: VerificationBudget,
): Promise<void> {
  const target = budgetPath(sessionKey)
  const dir = join(paths.home, '.verification-budget')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = `${target}.tmp-${randomUUID()}`
  try {
    await writeFile(tmp, `${JSON.stringify(budget)}\n`, { mode: 0o600 })
    await rename(tmp, target)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export function applyEfficiencyToolObservation(
  session: EfficiencySessionState,
  tool: { name: string; input?: Record<string, unknown> },
  toolCount: number,
): LintHit[] {
  const mode = resolveGuardMode()
  if (mode === 'off') return []
  const state = (session._efficiencyTurn ??= createTurnGuardState())
  state.toolCount = toolCount
  const hits = observeToolUse(state, tool, mode, session.model, session.providerTag)
  if (hits.length) {
    session._efficiencyPendingHits = [...(session._efficiencyPendingHits ?? []), ...hits]
  }
  return hits
}

export async function prepareEfficiencyTurnNote(
  session: EfficiencySessionState & { sessionKey: string },
  userText: string,
  now = Date.now(),
): Promise<string | null> {
  const mode = resolveGuardMode()
  if (mode === 'off') return null
  let stored: VerificationBudget | null = null
  try {
    stored = await readVerificationBudget(session.sessionKey)
  } catch {
    stored = null
  }
  const budget = beginTurnBudget(session._efficiencyBudget ?? stored, userText, now)
  session._efficiencyBudget = budget
  session._efficiencyTurn = createTurnGuardState()
  try {
    await writeVerificationBudget(session.sessionKey, budget)
  } catch {
    // persist is best-effort; turn must not fail closed on a reminder file
  }
  const hits = session._efficiencyPendingHits ?? []
  session._efficiencyPendingHits = []
  return formatGuardNote(hits, {
    budgetAlert: shouldAskVerificationUpgrade(budget, verificationBudgetMs()),
    verifyOnly: budget.verifyOnly,
    mode,
  })
}

export async function finalizeEfficiencyTurn(
  session: EfficiencySessionState & { sessionKey: string },
  now = Date.now(),
): Promise<void> {
  if (resolveGuardMode() === 'off') return
  if (!session._efficiencyBudget) return
  const budget = endTurnBudget(session._efficiencyBudget, now)
  session._efficiencyBudget = budget
  try {
    await writeVerificationBudget(session.sessionKey, budget)
  } catch {
    // same fail-soft as prepare
  }
}
