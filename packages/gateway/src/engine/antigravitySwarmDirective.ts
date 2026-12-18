/**
 * Antigravity per-turn Swarm directive & historical-swarm detection (OCV5-842).
 *
 * Keeps `inboundDispatch.ts` concise and directly unit-testable for both:
 *   1. Swarm ON (`swarmMode: true` toggle or `/swarm` slash command)
 *   2. Swarm OFF follow-up on a session that previously created a swarm
 *      (injects an explicit suppression directive so resumed coordinators do
 *      not keep waking historical workers from earlier turns).
 */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ANTIGRAVITY_ENGINE_MODELS, resolveCanonicalModelFamily, isAntigravitySwarmMemberModel, parseSwarmSlashCommand, type ExpertTeamPayload,
} from '@openclaude/protocol'
import { antigravityRoot, antigravitySessionBrainDir } from './antigravityPlatform.js'
import { syncLocalAntigravitySwarmPlaybookPolicy } from './antigravitySwarmPlaybookGuard.js'
import {
  hasSlashPlaybookCommand, renderExpandedSwarmPlaybook, replaceSlashBodyInFinalText,
  resolveSlashPlaybookPrompt, resolveTurnPlaybookPolicy, type TrustedSwarmPlaybookPolicy,
} from './swarmPlaybookExpand.js'
import {
  extractRouteAllowedRemoteSwarmModels, filterAvailableRemoteSwarmModels, formatAvailableRemoteSwarmModelsHint,
  getSwarmPlaybook, isClonedCoordinatorMismatch, isForkedWorkerGhostSwarm, listSwarmPlaybooks,
  lookupRemoteSwarmRuntimeForSession, remoteSwarmLocationForSession,
} from '../remoteSwarmRuntime.js'

function formatLocalSwarmCliModelGroup(canonicalModelId: string): string | null {
  const entry = ANTIGRAVITY_ENGINE_MODELS.find((m) => m.id === canonicalModelId)
  if (!entry) return null
  const cliModels = entry.cliModels as Readonly<Record<string, string>>
  const efforts = entry.efforts as readonly string[]
  if (efforts.length === 0) {
    return cliModels[entry.defaultEffort] ?? Object.values(cliModels)[0] ?? null
  }
  const values = efforts.map((e) => cliModels[e]).filter((v): v is string => Boolean(v))
  if (values.length === 0) return null
  if (values.length === 1) return values[0]!
  const first = values[0]!
  const suffix = `-${efforts[0]}`
  if (first.endsWith(suffix)) {
    const prefix = first.slice(0, -suffix.length)
    const allMatch = efforts.every((e, i) => values[i] === `${prefix}-${e}`)
    if (allMatch) return `${prefix}-{${efforts.join(',')}}`
  }
  return values.join(' / ')
}

const MAX_ROUTE_SWARM_ALLOWED_MODELS = 32

/**
 * Parse master-injected `_antigravitySwarmAllowedModels` (OCV5-881).
 * Returns `undefined` when absent (legacy master fallback to local catalog view),
 * or an authoritative deduplicated list of built-in local swarm member model ids
 * actually supported by the bound OAuth account for this turn (possibly empty when
 * no extra member models are available beyond an orchestrator primary).
 */
export function extractRouteAllowedLocalSwarmModels(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= MAX_ROUTE_SWARM_ALLOWED_MODELS) break
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id) || !isAntigravitySwarmMemberModel(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function filterAvailableLocalSwarmModels(
  models: readonly { modelId: string; engine: string; available: boolean }[],
): string[] {
  return models
    .filter((m) => m.available && m.engine === 'antigravity' && isAntigravitySwarmMemberModel(m.modelId))
    .map((m) => m.modelId)
}

export function formatAvailableLocalSwarmModelsHint(modelIds?: readonly string[] | null): string | null {
  if (!modelIds || modelIds.length === 0) return null
  const groups: string[] = []
  const seen = new Set<string>()
  for (const raw of modelIds) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id || seen.has(id) || !isAntigravitySwarmMemberModel(id)) continue
    seen.add(id)
    const formatted = formatLocalSwarmCliModelGroup(id)
    if (formatted) groups.push(`\`${formatted}\``)
  }
  return groups.length > 0 ? groups.join('、') : null
}

const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_MEMBERS_JSON_BYTES = 512 * 1024
const MAX_LIVE_MONITORS_REPORTED = 16
/** Strict allowlist for native built-in auxiliary worker names (`monitor` / `narrator`) safe to interpolate into prompts. */
const STRICT_NATIVE_AUX_NAME_RE = /^(?:monitor|narrator)(?:-\d{1,4})?$/i

function isSafeLegacyAuxiliaryName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed.length > 0 && trimmed.length <= 20 && STRICT_NATIVE_AUX_NAME_RE.test(trimmed)
}

export const ANTIGRAVITY_SWARM_ACTIVE_MARKER = '[OpenClaude Antigravity 蜂群模式已激活]'
export const ANTIGRAVITY_SWARM_RESUMED_PREFIX = '续聊蜂群规则（精简提醒）：'
export const ANTIGRAVITY_SWARM_OFF_MARKER = '[OpenClaude 蜂群模式已关闭]'

export const ANTIGRAVITY_SWARM_OFF_DIRECTIVE = [
  ANTIGRAVITY_SWARM_OFF_MARKER,
  '用户已在界面关闭本轮蜂群开关。请以单 Agent 模式直接回复并完成本轮任务，禁止调用 `swarm`、`post_message`、`read_board`、`swarm_wait` 工具，也不要唤醒、检查或复用此前的蜂群成员（除非用户在本轮消息中明确要求使用蜂群或 `/swarm`）。',
  '',
].join('\n')

export { extractRouteAllowedRemoteSwarmModels, filterAvailableRemoteSwarmModels, formatAvailableRemoteSwarmModelsHint }

export interface AntigravitySwarmCompactionContext {
  allowCrossFamily?: boolean
  readonly isAntigravityTurn: boolean
  readonly isRemoteAntigravity: boolean
  readonly swarmMode: boolean
  readonly rawUserText: string
  readonly appliedMode?: 'on_full' | 'on_resumed' | 'off_with_history'
  readonly appliedDirectivePrefix?: string
  readonly availableLocalSwarmModels?: readonly string[]
  readonly availableRemoteSwarmModels?: readonly string[]
  readonly liveMonitorNames?: readonly string[]
  readonly playbookPolicy?: TrustedSwarmPlaybookPolicy
}

export type AntigravitySwarmTurnInput = string | Array<{ type: string; [key: string]: unknown }>

function resolveRegularFileNoSymlink(
  rootDir: string,
  segments: readonly string[],
): { fullPath: string; dev: number; ino: number } | null {
  try {
    const rootStat = lstatSync(rootDir)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null
    let cur = rootDir
    for (let i = 0; i < segments.length - 1; i += 1) {
      cur = join(cur, segments[i]!)
      const st = lstatSync(cur)
      if (st.isSymbolicLink() || !st.isDirectory()) return null
    }
    const leaf = join(cur, segments[segments.length - 1]!)
    const leafStat = lstatSync(leaf)
    if (leafStat.isSymbolicLink() || !leafStat.isFile()) return null
    return { fullPath: leaf, dev: leafStat.dev, ino: leafStat.ino }
  } catch {
    return null
  }
}

function isRegularFileNoSymlink(rootDir: string, segments: readonly string[]): boolean {
  return resolveRegularFileNoSymlink(rootDir, segments) !== null
}

function readBoundedRegularJsonNoSymlink(
  rootDir: string,
  segments: readonly string[],
): Record<string, unknown> | null {
  const resolved = resolveRegularFileNoSymlink(rootDir, segments)
  if (!resolved) return null
  let fd: number | null = null
  try {
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    fd = openSync(resolved.fullPath, flags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.dev !== resolved.dev || st.ino !== resolved.ino) return null
    if (st.size <= 0 || st.size > MAX_MEMBERS_JSON_BYTES) return null
    const parsed = JSON.parse(readFileSync(fd, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * List any live (non-killed) built-in `monitor` / `monitor-N` workers lingering
 * in an existing swarm roster so the coordinator can reclaim them instead of
 * letting their 3-minute cron burn tokens (OCV5-848).
 */
export function listLiveAntigravitySwarmMonitors(opts: {
  sessionKey: string
  isRemote: boolean
  conversationId?: string
  antigravityRootDir?: string
  remoteSwarmRootBase?: string
}): string[] {
  let roster: Record<string, unknown> | null = null
  if (opts.isRemote) {
    const loc = remoteSwarmLocationForSession(opts.sessionKey, opts.remoteSwarmRootBase)
    roster = readBoundedRegularJsonNoSymlink(loc.brainDir, [
      loc.swarmId,
      '.system_generated',
      'swarm',
      'members.json',
    ])
  } else {
    const convId = opts.conversationId?.trim()
    if (!convId || !CONVERSATION_ID_RE.test(convId)) return []
    const brainDir = antigravitySessionBrainDir(opts.antigravityRootDir ?? antigravityRoot(), opts.sessionKey)
    roster = readBoundedRegularJsonNoSymlink(brainDir, [
      convId,
      '.system_generated',
      'swarm',
      'members.json',
    ])
    if (isClonedCoordinatorMismatch(convId, roster)) return []
  }
  const members = roster?.members
  if (!members || typeof members !== 'object' || Array.isArray(members)) return []
  const live: string[] = []
  for (const [name, raw] of Object.entries(members as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    if (rec.killed === true) continue
    // Only accept strictly validated built-in auxiliary names (`monitor` / `narrator` / `*-N`)
    // so untrusted or corrupted roster keys can never inject arbitrary text into prompts.
    if (isSafeLegacyAuxiliaryName(name)) {
      live.push(name.trim())
    }
  }
  return live.sort().slice(0, MAX_LIVE_MONITORS_REPORTED)
}

/**
 * Returns true if this Antigravity session has at least one live (non-killed)
 * core worker in its persisted swarm roster (`members.json`). Used to preserve
 * swarm continuity across automatic crash/OOM checkpoint recovery turns whose
 * legacy `turn_recovery_jobs.request_json` omitted `swarmMode` (OCV5-887).
 */
export function hasLiveCoreAntigravitySwarmWorkers(opts: {
  sessionKey: string
  isRemote: boolean
  conversationId?: string
  antigravityRootDir?: string
  remoteSwarmRootBase?: string
}): boolean {
  let roster: Record<string, unknown> | null = null
  if (opts.isRemote) {
    const loc = remoteSwarmLocationForSession(opts.sessionKey, opts.remoteSwarmRootBase)
    roster = readBoundedRegularJsonNoSymlink(loc.brainDir, [
      loc.swarmId,
      '.system_generated',
      'swarm',
      'members.json',
    ])
  } else {
    const convId = opts.conversationId?.trim()
    if (!convId || !CONVERSATION_ID_RE.test(convId)) return false
    const brainDir = antigravitySessionBrainDir(opts.antigravityRootDir ?? antigravityRoot(), opts.sessionKey)
    roster = readBoundedRegularJsonNoSymlink(brainDir, [
      convId,
      '.system_generated',
      'swarm',
      'members.json',
    ])
    if (isClonedCoordinatorMismatch(convId, roster)) return false
  }
  const members = roster?.members
  if (!members || typeof members !== 'object' || Array.isArray(members)) return false
  for (const [name, raw] of Object.entries(members as Record<string, unknown>)) {
    const clean = name.trim()
    if (!clean || clean.toLowerCase() === 'coordinator') continue
    if (isSafeLegacyAuxiliaryName(clean)) continue
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    if (rec.killed === true) continue
    const phase = typeof rec.phase === 'string' ? rec.phase.trim().toUpperCase() : ''
    if (phase === 'KILLED' || phase === 'STOPPED') continue
    return true
  }
  return false
}

/**
 * Returns true if this Antigravity session already has a persisted swarm roster
 * (`members.json`) on disk for the active local conversation or remote session.
 */
export function hasHistoricalAntigravitySwarm(opts: {
  sessionKey: string
  isRemote: boolean
  conversationId?: string
  antigravityRootDir?: string
  remoteSwarmRootBase?: string
}): boolean {
  if (opts.isRemote) {
    const loc = remoteSwarmLocationForSession(opts.sessionKey, opts.remoteSwarmRootBase)
    return isRegularFileNoSymlink(loc.brainDir, [loc.swarmId, '.system_generated', 'swarm', 'members.json'])
  }
  const convId = opts.conversationId?.trim()
  if (!convId || !CONVERSATION_ID_RE.test(convId)) return false
  const brainDir = antigravitySessionBrainDir(opts.antigravityRootDir ?? antigravityRoot(), opts.sessionKey)
  const roster = readBoundedRegularJsonNoSymlink(brainDir, [convId, '.system_generated', 'swarm', 'members.json'])
  return roster !== null && !isClonedCoordinatorMismatch(convId, roster)
}

export interface AntigravitySwarmTurnDirectiveResult {
  readonly text: string
  readonly mode: 'on' | 'off_with_history' | 'none'
  readonly viaSlash: boolean
  readonly viaToggle: boolean
  readonly isResumedCompact?: boolean
  readonly appliedDirectivePrefix?: string
}

function buildSwarmModelRuleLines(opts: {
  isRemoteAntigravity: boolean
  availableLocalSwarmModels?: readonly string[]
  availableRemoteSwarmModels?: readonly string[]
}): { modelRuleLine: string; resumedModelRule: string } {
  if (opts.isRemoteAntigravity) {
    const hasAllowlist = Array.isArray(opts.availableRemoteSwarmModels)
    const hint = formatAvailableRemoteSwarmModelsHint(opts.availableRemoteSwarmModels)
    const modelRuleLine = hint
      ? `2. **按成员模型选择（默认快慢分层）**：Coordinator 须按职责快慢分层省配额——为只读侦察（\`scout\`/\`explorer\`）与集成快验（\`verifier\`/\`integrator\`）默认显式指定放行列表中的轻量快档，仅核心复杂写手（\`author\`）用重推理高档（或留空 \`model\` 继承当前会话模型；杜绝全员旗舰重模烧穿配额）。可在 \`swarm{action:"add", model:"..."}\` 指定或对 \`waiting\` 成员用 \`swarm{action:"model", name:"...", model:"..."}\` 切换（亦可用 \`swarm{action:"models"}\` 查询）。仅可使用本次已放行的远端 Antigravity 模型：${hint}（未在白名单内、非远端或跨引擎模型会被运行时拒绝；系统按各成员实际模型独立计费与配额隔离）。`
      : hasAllowlist
        ? '2. **按成员模型选择**：本轮未放行额外远端蜂群成员模型，招募成员时请留空 `model` 继承当前会话模型（切勿指定未放行、非远端或跨引擎模型）。'
        : '2. **按成员模型选择（默认快慢分层）**：Coordinator 须为只读侦察（`scout`/`explorer`）与集成快验（`verifier`/`integrator`）优先显式指定轻量快档，仅核心复杂写手用重推理档位（或留空 `model` 继承当前会话模型，杜绝全员旗舰重模空转）；可先用 `swarm{action:"models"}` 查看本次可用远端 Antigravity 模型，再在 `swarm{action:"add", model:"..."}` 中指定（或对 `waiting` 成员用 `swarm{action:"model", name:"...", model:"..."}` 切换；仅限已放行的远端 Antigravity 模型，不支持非远端或跨引擎模型，系统按各成员实际模型独立计费与配额隔离）。'
    const resumedModelRule = hint
      ? `快慢分层选模（\`scout\`/\`verifier\`/\`integrator\` 默认显式指定快档，仅核心写手用重档，限已放行的远端 Antigravity 模型：${hint}；勿选列表外模型）`
      : hasAllowlist
        ? '招募成员留空 `model` 继承主模型'
        : '招募成员默认快慢分层选模（轻探索/快验选已放行的远端 Antigravity 快档，核心写手用重档或继承主模型）'
    return { modelRuleLine, resumedModelRule }
  }

  const hasAllowlist = Array.isArray(opts.availableLocalSwarmModels)
  const hint = formatAvailableLocalSwarmModelsHint(opts.availableLocalSwarmModels)
  const modelRuleLine = hint
    ? `2. **按成员模型选择（显式分层 · 防全员重模）**：Coordinator **必须按职责默认快慢分层**——为只读侦察（\`scout\`/\`explorer\`）和集成快验（\`verifier\`/\`integrator\`）**默认显式指定**放行列表中的轻量快档（如 \`gemini-4-hydrogen-medium\` / \`low\` 或当前家族 \`medium\`/\`low\`），**仅核心复杂写手（\`author\`）用 \`high\`/\`xhigh\`**（或留空 \`model\` 继承高档主模型；杜绝全员旗舰重模烧穿配额，绝不黑盒降级）。可在 \`swarm{action:"add", model:"..."}\` 中指定或对 \`waiting\` 成员用 \`swarm{action:"model", name:"...", model:"..."}\` 切换。仅可使用本次已放行的 Antigravity 自带模型：${hint}（即使 \`swarm{action:"models"}\` 显示其他未授权或旧版模型也请勿选用，中继会按白名单拒放；不支持外部非 Antigravity 模型，系统按各成员实际模型独立计费）。`
    : hasAllowlist
      ? '2. **按成员模型选择**：本轮绑定账号未放行额外蜂群成员模型，招募成员时请留空 `model` 继承当前会话模型（切勿指定未放行或外部模型）。'
      : '2. **按成员模型选择（显式分层 · 防全员重模）**：Coordinator 必须按职责默认快慢分层——为只读侦察（`scout`/`explorer`）与集成快验（`verifier`/`integrator`）默认显式指定轻量快档（如 `gemini-4-hydrogen-medium`/`low` 或当前家族 `medium`），仅核心复杂写手用 `high`/`xhigh`（杜绝全员旗舰重模烧穿配额）；可先用 `swarm{action:"models"}` 查看 Antigravity 自带可用模型，再在 `swarm{action:"add", model:"..."}` 中指定（或对 `waiting` 成员用 `swarm{action:"model", name:"...", model:"..."}` 切换；仅限平台已放行的 Antigravity 自带模型，不支持外部模型，系统按实际模型独立计费）。'
  const resumedModelRule = hint
    ? `快慢分层选模（\`scout\`/\`verifier\`/\`integrator\` 默认显式选快档如 \`hydrogen-medium\`/\`low\` 或家族 \`medium\`，仅复杂写手用 \`high\`/\`xhigh\`，限已放行的 Antigravity 自带模型：${hint}；勿选列表外模型）`
    : hasAllowlist
      ? '招募成员留空 `model` 继承主模型'
      : '默认快慢分层选模（`scout`/`verifier`/`integrator` 显式选已放行的 Antigravity 自带快档，复杂写手用高档）'
  return { modelRuleLine, resumedModelRule }
}

function buildAntigravitySwarmOnDirective(opts: {
  allowCrossFamily?: boolean
  isRemoteAntigravity: boolean
  hasHistoricalSwarm: boolean
  liveMonitorNames?: readonly string[]
  availableLocalSwarmModels?: readonly string[]
  availableRemoteSwarmModels?: readonly string[]
}): string {
  const swarmToolsIntro = opts.isRemoteAntigravity
    ? '用户已显式开启远端 Antigravity 蜂群（Swarm）模式（由容器侧蜂群运行时驱动，通过 `ocbridge` 暴露的 `mcp__openclaude-memory__swarm`、`mcp__openclaude-memory__post_message`、`mcp__openclaude-memory__read_board`、`mcp__openclaude-memory__swarm_wait` 四个 MCP 工具编排并行成员——严禁调用远端宿主原生同名 `swarm` 或其他非 `ocbridge` 内置工具，否则会立即触发安全围栏中断本回合；每个成员同样运行在远端 Antigravity 节点并拥有完整的本地工作区工具与 Git Worktree 隔离）。请按以下规则作为 Coordinator 编排蜂群：'
    : '用户已显式开启 Antigravity 原生蜂群（Swarm）模式。本从简蜂群指令覆盖原生蜂群说明中的模型选择、工作分派、看板链接与推送条款；请按以下规则作为 Coordinator 编排蜂群：'
  const liveMonitors = (opts.liveMonitorNames ?? [])
    .map((n) => n.trim())
    .filter((n) => isSafeLegacyAuxiliaryName(n))
    .slice(0, MAX_LIVE_MONITORS_REPORTED)
  const legacyMonitorCleanupLine =
    liveMonitors.length > 0
      ? `   - 检测到历史蜂群仍有残留原生辅助成员（${liveMonitors.map((n) => `\`${n}\``).join('、')}），请优先调用 \`swarm{action:"kill", name:"..."}\` 将其回收，避免后台定时空转消耗上下文。`
      : null
  const { modelRuleLine, resumedModelRule } = buildSwarmModelRuleLines(opts)
  const familyRule = '跨家族调用已关闭：所有成员及 `delegate_task` / `delegate_tasks` 委派都必须与协调者同家族。优先用原生蜂群，委派时显式指定同家族型号，不得唤醒其他家族的历史成员。'
  const hybridDelegateLine = !opts.allowCrossFamily
    ? familyRule
    : opts.isRemoteAntigravity
      ? '   - **混合跨家族编排**：远端原生成员用 swarm add。其他引擎用 delegate_task / delegate_tasks，指定可用的 model 和唯一 memberName，进度与结果会显示在同一蜂群看板。'
      : '   - **混合跨家族编排**：如需调度非 Antigravity 跨家族模型（如 `gpt-6.2-astra`、`deepseek-v4-flash`、`MiniMax-M4`、`kimi-k3`、`pi-gemini-*`），直接用 `delegate_task` / `delegate_tasks` 并传 `memberName`（写代码时加 `workspace:"share"`），系统会自动命名续聊、隔离 worktree 并统一投影到同一块 SwarmBoard 看板，可与原生 `swarm{action:"add"}` 并行发射。'
  const resumedLocalWorkerBoundary = opts.isRemoteAntigravity
    ? ''
    : '；本地 `swarm` 无 `channel` 子命令；原生 worker 无 MCP 工具（`fork:"coordinator"` 时须在 `brief` 提醒勿调 `oc_bash`/`oc_grep`/`skill_view`，改在 `run_command` 调 `oc-memory`/`rg` 等 CLI，>10s 必传 `NotificationTimeoutSeconds` 禁 `sleep`）' + (opts.allowCrossFamily ? '；跨家族模型用 `delegate_task`/`delegate_tasks` 传 `memberName`（写码加 `workspace:"share"`）自动投影同看板' : '；' + familyRule)

  // Remote Antigravity runs via containerLane.ts and cannot inspect remote CLI
  // internal 512k compaction (`step_type=23`), so remote swarm-ON turns always
  // send the full 6-rule directive rather than the compact resumed reminder (OCV5-882).
  if (opts.hasHistoricalSwarm && !opts.isRemoteAntigravity) {
    return [
      ANTIGRAVITY_SWARM_ACTIVE_MARKER,
      `${ANTIGRAVITY_SWARM_RESUMED_PREFIX}单问/截图解释/\`<3\` 文件微改动直答禁强拉 worker；去中心化 P2P 直接 \`@下一环\` 交接（禁把 \`@coordinator\` 当 CC），非 \`brief\` 贴严格 \`≤1,500\` 字（长文落文件传路径+\`#seq\`），多写手传 \`workspace:"share"\` 可派 \`integrator\` 预合并，**同任务收口或切换无关新任务前均须先合入所有 \`share\`/\`branch\` 改动**再 \`swarm{action:"kill"}\`；${resumedModelRule}${resumedLocalWorkerBoundary}；**严禁招募 \`monitor\` / \`monitor-N\` 与 \`narrator\` / \`narrator-N\`**；收口前先 \`kill\` 已完工 worker，再发不带 \`@all\` 的 \`[done] <总结>\`（**严禁 \`@all [done]\`**），禁输出 \`open_board\` 链接。`,
      ...(legacyMonitorCleanupLine ? [legacyMonitorCleanupLine] : []),
      '',
    ].join('\n')
  }

  return [
    ANTIGRAVITY_SWARM_ACTIVE_MARKER,
    swarmToolsIntro,
    opts.isRemoteAntigravity
      ? '1. **去中心化编排与工具边界**：**粘滞开关轻量自动单兵直答**——当用户仅提出单一问答、截图/报错解释、强串行小步操作或涉及 `<3` 个文件的微改动（误带蜂群开关）时，请**直接单兵作答并完成修改，严禁强拉子成员空转**；仅当任务可拆分为 2 个及以上可并行推进的独立子方向（无正文的 `/swarm` 直接给出拆分建议）时，协调者不做重活/单点路由——开局仅做最小边界切分与契约约定即用 `swarm{action:"title", title:"..."}` 命名并发车，用 `swarm{action:"add", name:"...", brief:"..."}` 招募精简、职责不重叠的成员，随后 `swarm_wait{since:...}` 等终态或阻塞汇报并用 `read_board` 审阅。注意：① **P2P 交接与讨论贴 ≤1,500 字红线**：`@name` 是唤醒门铃而非抄送（CC），在 `brief` 中明确下游交接链（如 `scout -> author <-> verifier/integrator`），要求成员直接 `@下一环` 完成交接与返修，**仅在最终 `[done]` 交付、需要拍板或遇无法自解阻塞时才 `@coordinator`**；除 `brief` 外所有非 `brief` 讨论贴**严格 `≤1,500` 字**（长报告写文件传路径 + `#seq` 引用，禁整段复制转述，远端可用 `read_board{seqs:[...]}` 按贴号直读）；② **分层自治与降噪**：远端 worker 每次以全新独立会话启动，须靠自包含 `brief` 与历史贴号 `#seq` 传递上下文，成员 >4 或多模块时用 `swarm{action:"channel", op:"create"}` 开独立 `#channel` 消化过程讨论（`main` 只留跨区决策与终态），允许主 worker 按需自主 `swarm{action:"add"}` 拉 helper 并自行整合回收；③ 蜂群内 `verifier` 仅做功能自测/交叉核验（T0/T1 无需配，不替代 T2 跨家族独立 `auditor`' + (opts.allowCrossFamily ? '；独立跨家族审计用 `delegate_task`' : '') + '）；④ **严禁招募 `monitor` / `monitor-N` 与 `narrator` / `narrator-N`**（从简网关已内置零推理停滞检测与网页端实时 SwarmBoard 渲染）。'
      : '1. **自包含编排与工具边界**：**粘滞开关轻量自动单兵直答**——当用户仅提出单一问答、截图/报错解释、强串行小步操作或涉及 `<3` 个文件的微改动（误带蜂群开关）时，请**直接单兵作答并完成修改，严禁强行调用 `swarm{action:"add"}` 拉子成员空转**；仅当任务可拆分为 2 个及以上可并行推进的独立子方向（无正文的 `/swarm` 直接给出拆分建议）时，协调者不做重活/单点路由——开局仅做最小边界切分与契约约定即用 `swarm{action:"title", title:"..."}` 命名并发车，用 `swarm{action:"add", name:"...", brief:"..."}` 招募精简、职责不重叠的成员，随后 `swarm_wait{since:...}` 等终态或阻塞汇报并用 `read_board` 审阅。注意：① **P2P 交接、讨论贴 ≤1,500 字与本地无 `channel` 边界**：`@name` 是唤醒门铃而非抄送（CC），在 `brief` 中明确下游交接链（如 `scout -> author <-> verifier/integrator`），要求成员直接 `@下一环` 完成交接与返修，**仅在最终 `[done]` 交付、需要拍板或遇无法自解阻塞时才 `@coordinator`**；除开局 `brief` 外所有非 `brief` 讨论贴**严格 `≤1,500` 字**（长报告写工作区/产物文件传路径 + 贴号 `#seq` 引用，严禁复制粘贴全文转述）；本地原生 `swarm` 工具仅支持 `status|models|add|model|kill|title`（**严禁调用本地不支持的 `swarm{action:"channel"}`**，多模块讨论按角色前缀与 `#seq` 隔离），允许主 worker 自主 `swarm{action:"add"}` 拉 helper 并自行整合回收；② **本地原生 worker 工具与 `fork:"coordinator"` 硬边界**：原生蜂群 worker **仅有 Antigravity 内置工具、不含 `openclaude-memory` MCP 工具**——若传 `fork:"coordinator"` 继承协调者热上下文，**必须在 `brief` 中显式警告该 worker 仅有原生工具，严禁调用继承历史里的 `oc_bash` / `oc_grep` / `skill_view` 等 MCP 工具名**，检索与平台能力直接在 `run_command` 调容器预装 CLI（`oc-memory core-search/project-search/session-search/archival-search/skill-search/skill-view/skill-list`、`oc-web`、`oc-lit`、`oc-cite`、`oc-docx`、`oc-review`、`oc-stylecheck`、`oc-figcheck`、`rg`），且 worker 执行预计 **>10s 的 `run_command` 必须显式传 `NotificationTimeoutSeconds`** 等系统异步唤醒（**严禁 `sleep` 循环或 `manage_task` 轮询**）；③ 蜂群内 `verifier` 仅做功能自测/交叉核验（T0/T1 无需配，不替代 T2 跨家族独立 `auditor`' + (opts.allowCrossFamily ? '；独立跨家族审计用 `delegate_task`' : '') + '）；④ **严禁招募 `monitor` / `monitor-N` 与 `narrator` / `narrator-N` 成员**（从简网关已接管零推理停滞检测与网页端 SwarmBoard 实时渲染）。',
    ...(legacyMonitorCleanupLine ? [legacyMonitorCleanupLine] : []),
    modelRuleLine,
    ...(hybridDelegateLine ? [hybridDelegateLine] : []),
    opts.isRemoteAntigravity
      ? '3. **生命周期边界（仅限本轮蜂群开启时）**：同任务续聊可复用既有蜂群；若切换到全新无关任务，确认旧成员无未合入改动后再 `swarm{action:"kill"}` 回收旧 worker（或开独立频道隔离）并更新 `title`。后续若关闭蜂群开关，不得再自动复用旧蜂群。'
      : '3. **生命周期边界（仅限本轮蜂群开启时）**：同任务续聊可复用既有蜂群；若切换到全新无关任务，确认旧成员无未合入改动后再 `swarm{action:"kill"}` 回收旧 worker 并更新 `title`。后续若关闭蜂群开关，不得再自动复用旧蜂群。',
    '4. **Git 仓库并行写手与防丢合入**：`workspace:"share"` 仅用于零交集文件切片的并行写码，须在 `brief` 中划分清晰文件所有权（只读调研/校验成员保留默认 `inherit`）；worker 禁止自行 `git push`。多写手完工时，可指派专职 `integrator` / `verifier` worker 在独立工作区先完成各分支预合并、冲突消解与目标单测/类型自检，再交由 coordinator 终审并合入所有 `share`/`branch` 改动到主工作区再 `kill`，最后按项目规范统一 commit/push（避免协调者单线程串行消化全部 diff 与测试）。',
    '5. 从简网页端会实时原生渲染蜂群看板，**切勿**在回复中输出本地 `open_board` 链接或终端 `/swarm board` 命令。',
    '6. 所有成员收口后，先调用 `swarm{action:"kill"}` 清理已完工且不再需要的 worker（避免残留空挂），再在讨论板发一行不带 `@all` 的 `[done] <总结>`（**严禁使用 `@all [done]`**，避免无谓唤醒休眠成员），最后向用户交付清晰、完整的最终汇总（含各独立 worktree 的合入确认结果）。',
    '',
  ].join('\n')
}

export function applyAntigravitySwarmTurnDirective(opts: {
  allowCrossFamily?: boolean
  finalText: string
  rawUserText: string
  isAntigravityTurn: boolean
  isRemoteAntigravity: boolean
  swarmMode: boolean
  hasHistoricalSwarm: boolean
  liveMonitorNames?: readonly string[]
  /** Server-projected local Antigravity canonical model ids available to this user (OCV5-879). */
  availableLocalSwarmModels?: readonly string[]
  /** Authoritative remote Antigravity canonical `*-remote` model ids available for this session (OCV5-893). */
  availableRemoteSwarmModels?: readonly string[]
  /** Sanitized expert team metadata when the turn was launched from an expert team (OCV5-1098). */
  expertTeam?: ExpertTeamPayload
}): AntigravitySwarmTurnDirectiveResult {
  const slashSwarm = parseSwarmSlashCommand(opts.rawUserText)
  const viaSlash = Boolean(slashSwarm?.matched)
  const viaToggle = opts.swarmMode
  const swarmRequested = viaToggle || viaSlash

  if (!opts.isAntigravityTurn) {
    return { text: opts.finalText, mode: 'none', viaSlash, viaToggle }
  }

  if (swarmRequested) {
    let nextText = opts.finalText
    const explicitSlashPlaybook = hasSlashPlaybookCommand(opts.rawUserText)
    if (viaSlash && opts.rawUserText) {
      const playbookPrompt = explicitSlashPlaybook
        ? resolveSlashPlaybookPrompt(
            opts.rawUserText,
            listSwarmPlaybooks(),
            getSwarmPlaybook,
            { isRemoteAntigravity: opts.isRemoteAntigravity },
          )
        : null
      const taskBody =
        playbookPrompt ??
        (slashSwarm?.task ||
          '请先了解当前工作区与上下文，并告知我可以如何拆分为并行蜂群任务。')
      nextText = replaceSlashBodyInFinalText(nextText, opts.rawUserText, taskBody)
    }
    if (!explicitSlashPlaybook && opts.expertTeam?.playbookId) {
      const template = getSwarmPlaybook(opts.expertTeam.playbookId)
      if (template) {
        const candidateTask = (viaSlash ? slashSwarm?.task : opts.rawUserText)?.trim() ?? ''
        const effectiveTask =
          candidateTask ||
          '请结合当前工作区或附带文档按本剧本评估执行；若目标对象不明确，请先向用户简要确认范围再启动蜂群。'
        const expanded = renderExpandedSwarmPlaybook(template, effectiveTask, {
          runtimeMode: opts.isRemoteAntigravity ? 'remote' : 'local',
        })
        if (expanded) {
          nextText = `${expanded.prompt}\n\n${nextText}`
        }
      }
    }
    const swarmDirective = buildAntigravitySwarmOnDirective({
      isRemoteAntigravity: opts.isRemoteAntigravity,
      hasHistoricalSwarm: opts.hasHistoricalSwarm,
      liveMonitorNames: opts.liveMonitorNames,
      availableLocalSwarmModels: opts.availableLocalSwarmModels,
      allowCrossFamily: opts.allowCrossFamily,
      availableRemoteSwarmModels: opts.availableRemoteSwarmModels,
    })
    const appliedDirectivePrefix = `${swarmDirective}\n`
    return {
      text: `${appliedDirectivePrefix}${nextText}`,
      mode: 'on',
      viaSlash,
      viaToggle,
      isResumedCompact: opts.hasHistoricalSwarm && !opts.isRemoteAntigravity,
      appliedDirectivePrefix,
    }
  }

  if (opts.hasHistoricalSwarm) {
    const appliedDirectivePrefix = `${ANTIGRAVITY_SWARM_OFF_DIRECTIVE}\n`
    return {
      text: `${appliedDirectivePrefix}${opts.finalText}`,
      mode: 'off_with_history',
      viaSlash,
      viaToggle,
      isResumedCompact: false,
      appliedDirectivePrefix,
    }
  }

  return { text: opts.finalText, mode: 'none', viaSlash, viaToggle, isResumedCompact: false, appliedDirectivePrefix: '' }
}

const HIST_JSON_OPEN = '<openclaude_previous_context_json>\n'
const HIST_JSON_CUR_OPEN = '\n<current_user_message_json>\n'
const HIST_JSON_CUR_CLOSE = '\n</current_user_message_json>'
const STRUCTURAL_XML_ENVELOPES: ReadonlyArray<{ open: string; curOpen: string; curClose: string }> = [
  {
    open: '<openclaude_rolling_checkpoint>\n',
    curOpen: '\n</openclaude_rolling_checkpoint>\n\n<current_user_message>\n',
    curClose: '\n</current_user_message>',
  },
  {
    open: '<openclaude_native_model_handoff>\n',
    curOpen: '\n</openclaude_native_model_handoff>\n\n<current_user_message>\n',
    curClose: '\n</current_user_message>',
  },
]

/**
 * Structurally reconcile an Antigravity turn's gateway-authored swarm directive
 * prefix after context compaction or conversation reset (OCV5-882 P0-3):
 *   1. Never scans arbitrary text inside the user body — only replaces the exact
 *      gateway-authored prefix at offset 0 of the current turn text (or inside
 *      the structural `<current_user_message_json>` / `<current_user_message>`
 *      envelope produced by gateway history/checkpoint wrappers).
 *   2. If the turn already received the full 6-rule directive (`appliedMode === 'on_full'`),
 *      returns immediately without inspecting user text.
 *   3. Strictly idempotent: calling repeatedly never double-prepends or alters
 *      user text even if the user quotes swarm directive markers verbatim.
 */
export function reconcileAntigravitySwarmDirectiveAfterCompaction<
  T extends AntigravitySwarmTurnInput,
>(
  input: T,
  ctx: AntigravitySwarmCompactionContext | undefined | null,
  opts: { resetKind: 'rolling_checkpoint' | 'cli_internal_compaction' },
): T {
  if (!ctx || !ctx.isAntigravityTurn) return input
  if (ctx.appliedMode === 'on_full') return input

  const swarmRequested =
    ctx.swarmMode || Boolean(parseSwarmSlashCommand(ctx.rawUserText)?.matched)
  const resumedHeaderPrefix = `${ANTIGRAVITY_SWARM_ACTIVE_MARKER}\n${ANTIGRAVITY_SWARM_RESUMED_PREFIX}`
  const offBlock = `${ANTIGRAVITY_SWARM_OFF_DIRECTIVE}\n`

const EFFICIENCY_GUARD_OPEN = '<oc-efficiency-guard>\n'
const EFFICIENCY_GUARD_CLOSE = '\n</oc-efficiency-guard>\n\n'

  const reconcileDirectPrefix = (text: string): string => {
    if (swarmRequested) {
      let body: string | null = null
      if (ctx.appliedDirectivePrefix) {
        if (!ctx.appliedDirectivePrefix.startsWith(resumedHeaderPrefix)) return text
        if (!text.startsWith(ctx.appliedDirectivePrefix)) return text
        body = text.slice(ctx.appliedDirectivePrefix.length)
      } else if (text.startsWith(resumedHeaderPrefix)) {
        const endSepIdx = text.indexOf('\n\n')
        body = endSepIdx !== -1 ? text.slice(endSepIdx + 2) : ''
      }
      if (body === null) return text
      const fullDirective = buildAntigravitySwarmOnDirective({
        isRemoteAntigravity: ctx.isRemoteAntigravity,
        hasHistoricalSwarm: false,
        liveMonitorNames:
          opts.resetKind === 'rolling_checkpoint' && !ctx.isRemoteAntigravity
            ? []
            : ctx.liveMonitorNames,
        availableLocalSwarmModels: ctx.availableLocalSwarmModels,
        allowCrossFamily: ctx.allowCrossFamily,
        availableRemoteSwarmModels: ctx.availableRemoteSwarmModels,
      })
      return `${fullDirective}\n${body}`
    }

    if (opts.resetKind === 'rolling_checkpoint' && !ctx.isRemoteAntigravity) {
      const targetOffPrefix = ctx.appliedDirectivePrefix || offBlock
      if (targetOffPrefix === offBlock && text.startsWith(offBlock)) {
        return text.slice(offBlock.length)
      }
    }

    return text
  }

  const reconcileAtOffsetZero = (text: string): string => {
    // Unwrap gateway-authored `<oc-efficiency-guard>...</oc-efficiency-guard>\n\n` prefix
    // if prepended by sessionSubmit.ts before swarm reconciliation (OCV5-882).
    if (text.startsWith(EFFICIENCY_GUARD_OPEN)) {
      const closeIdx = text.indexOf(EFFICIENCY_GUARD_CLOSE)
      if (closeIdx !== -1) {
        const guardEnd = closeIdx + EFFICIENCY_GUARD_CLOSE.length
        const afterGuard = text.slice(guardEnd)
        const reconciled = reconcileDirectPrefix(afterGuard)
        return reconciled !== afterGuard ? `${text.slice(0, guardEnd)}${reconciled}` : text
      }
    }
    return reconcileDirectPrefix(text)
  }

  const reconcileText = (text: string): string => {
    // 1. Structural JSON historical-context envelope (historicalContextPrompt.ts)
    if (text.startsWith(HIST_JSON_OPEN) && text.endsWith(HIST_JSON_CUR_CLOSE)) {
      const markerIdx = text.lastIndexOf(HIST_JSON_CUR_OPEN)
      if (markerIdx !== -1) {
        const jsonStart = markerIdx + HIST_JSON_CUR_OPEN.length
        const jsonEnd = text.length - HIST_JSON_CUR_CLOSE.length
        if (jsonEnd > jsonStart) {
          try {
            const parsed = JSON.parse(text.slice(jsonStart, jsonEnd)) as unknown
            if (typeof parsed === 'string') {
              const reconciled = reconcileAtOffsetZero(parsed)
              if (reconciled !== parsed) {
                const encoded = JSON.stringify(reconciled).replace(/</g, '\\u003c')
                return `${text.slice(0, jsonStart)}${encoded}${HIST_JSON_CUR_CLOSE}`
              }
            }
          } catch {
            // Malformed JSON envelope: leave untouched rather than corrupting user input.
          }
        }
        return text
      }
    }

    // 2. Structural rolling-checkpoint / native-handoff envelopes (sessionManager.ts)
    for (const env of STRUCTURAL_XML_ENVELOPES) {
      if (text.startsWith(env.open) && text.endsWith(env.curClose)) {
        const markerIdx = text.indexOf(env.curOpen)
        if (markerIdx !== -1) {
          const innerStart = markerIdx + env.curOpen.length
          const innerEnd = text.length - env.curClose.length
          if (innerEnd >= innerStart) {
            const inner = text.slice(innerStart, innerEnd)
            const reconciled = reconcileAtOffsetZero(inner)
            if (reconciled !== inner) {
              return `${text.slice(0, innerStart)}${reconciled}${env.curClose}`
            }
          }
          return text
        }
      }
    }

    // 3. Direct unwrapped gateway-authored text (offset 0 only)
    return reconcileAtOffsetZero(text)
  }

  if (typeof input === 'string') {
    return reconcileText(input) as T
  }

  if (Array.isArray(input)) {
    let changed = false
    const next = input.map((block) => {
      if (changed) return block
      if (block && block.type === 'text' && typeof block.text === 'string') {
        const reconciled = reconcileText(block.text)
        if (reconciled !== block.text) {
          changed = true
          return { ...block, text: reconciled }
        }
      }
      return block
    })
    return (changed ? next : input) as T
  }

  return input
}

async function resolveNonGhostBoundConversationId(opts: {
  isAntigravityTurn: boolean
  isRemoteAntigravity: boolean
  sessionKey: string
  boundSwarmConversationId?: string
  antigravityRootDir?: string
}): Promise<string | undefined> {
  if (!opts.isAntigravityTurn || opts.isRemoteAntigravity || !opts.boundSwarmConversationId) {
    return opts.boundSwarmConversationId
  }
  const brainDir = antigravitySessionBrainDir(opts.antigravityRootDir ?? antigravityRoot(), opts.sessionKey)
  return (await isForkedWorkerGhostSwarm(brainDir, opts.boundSwarmConversationId))
    ? undefined
    : opts.boundSwarmConversationId
}

async function resolveLocalSwarmPlaybookPolicyForTurn(opts: {
  isAntigravityTurn: boolean; isRemoteAntigravity: boolean; swarmRequested: boolean
  rawUserText: string; sessionKey: string; antigravityRootDir?: string; expectedPlaybookId?: string
  expertTeam?: ExpertTeamPayload
}): Promise<TrustedSwarmPlaybookPolicy | null> {
  if (!opts.isAntigravityTurn || opts.isRemoteAntigravity) return null
  const rootDir = opts.antigravityRootDir ?? antigravityRoot()
  const sessionBrainDir = antigravitySessionBrainDir(rootDir, opts.sessionKey)
  const resolvedPolicy = opts.swarmRequested
    ? resolveTurnPlaybookPolicy(opts.rawUserText, opts.expertTeam?.playbookId, getSwarmPlaybook)
    : null
  return syncLocalAntigravitySwarmPlaybookPolicy({
    rootDir, sessionBrainDir, swarmRequested: opts.swarmRequested, resolvedPolicy,
    expectedPlaybookId: opts.expectedPlaybookId,
  })
}

export async function prepareAntigravitySwarmInboundDirective(opts: {
  finalText: string
  rawUserText: string
  sessionKey: string
  isAntigravityTurn: boolean
  isRemoteAntigravity: boolean
  swarmMode: boolean
  swarmRequested: boolean
  boundSwarmConversationId?: string
  antigravityRootDir?: string
  remoteSwarmRootBase?: string
  expectedPlaybookId?: string
  expertTeam?: ExpertTeamPayload
  requiredFamily?: string
  routeAllowedModelsRaw: unknown
  loadLocalCatalogModels: () => Promise<readonly { modelId: string; engine: string; available: boolean }[]>
}): Promise<{
  result: AntigravitySwarmTurnDirectiveResult
  compactionCtx?: AntigravitySwarmCompactionContext
}> {
  let availableLocalSwarmModels: string[] | undefined
  let availableRemoteSwarmModels: string[] | undefined
  if (opts.isAntigravityTurn && !opts.isRemoteAntigravity && opts.swarmRequested) {
    const routeAllowed = extractRouteAllowedLocalSwarmModels(opts.routeAllowedModelsRaw)
    if (routeAllowed !== undefined) {
      availableLocalSwarmModels = routeAllowed
    } else {
      try {
        const localModels = filterAvailableLocalSwarmModels(await opts.loadLocalCatalogModels())
        if (localModels.length > 0) availableLocalSwarmModels = localModels
      } catch {
        // Best-effort discovery hint only; relay enforces authoritative allowlist server-side.
      }
    }
  } else if (opts.isAntigravityTurn && opts.isRemoteAntigravity && opts.swarmRequested) {
    const routeAllowed = extractRouteAllowedRemoteSwarmModels(opts.routeAllowedModelsRaw)
    if (routeAllowed !== undefined) {
      availableRemoteSwarmModels = routeAllowed
    } else {
      try {
        availableRemoteSwarmModels = filterAvailableRemoteSwarmModels(await opts.loadLocalCatalogModels())
      } catch {
        // Fail closed on missing/unreadable catalog: restrict to signed primary model only (W1).
        availableRemoteSwarmModels = []
      }
    }
    if (opts.requiredFamily) {
      availableRemoteSwarmModels = availableRemoteSwarmModels.filter(id => resolveCanonicalModelFamily(id) === opts.requiredFamily)
    }
    lookupRemoteSwarmRuntimeForSession(opts.sessionKey)?.setSessionAllowedModels(opts.sessionKey, availableRemoteSwarmModels)
  }
  if (opts.requiredFamily && availableLocalSwarmModels) {
    availableLocalSwarmModels = availableLocalSwarmModels.filter(id => resolveCanonicalModelFamily(id) === opts.requiredFamily)
  }
  const localPlaybookPolicy = await resolveLocalSwarmPlaybookPolicyForTurn(opts)
  const effectiveBoundConvId = await resolveNonGhostBoundConversationId(opts)
  const dirCheckOpts = {
    sessionKey: opts.sessionKey,
    isRemote: opts.isRemoteAntigravity,
    conversationId: effectiveBoundConvId,
    ...(opts.antigravityRootDir ? { antigravityRootDir: opts.antigravityRootDir } : {}),
    ...(opts.remoteSwarmRootBase ? { remoteSwarmRootBase: opts.remoteSwarmRootBase } : {}),
  }
  const liveMonitorNames =
    opts.isAntigravityTurn && opts.swarmRequested ? listLiveAntigravitySwarmMonitors(dirCheckOpts) : []
  const result = applyAntigravitySwarmTurnDirective({
    allowCrossFamily: !opts.requiredFamily,
    finalText: opts.finalText,
    rawUserText: opts.rawUserText,
    isAntigravityTurn: opts.isAntigravityTurn,
    isRemoteAntigravity: opts.isRemoteAntigravity,
    swarmMode: opts.swarmMode,
    hasHistoricalSwarm: opts.isAntigravityTurn ? hasHistoricalAntigravitySwarm(dirCheckOpts) : false,
    liveMonitorNames,
    ...(availableLocalSwarmModels !== undefined ? { availableLocalSwarmModels } : {}),
    ...(availableRemoteSwarmModels !== undefined ? { availableRemoteSwarmModels } : {}),
    ...(opts.expertTeam ? { expertTeam: opts.expertTeam } : {}),
  })
  const compactionCtx: AntigravitySwarmCompactionContext | undefined =
    opts.isAntigravityTurn && result.mode !== 'none'
      ? {
          isAntigravityTurn: opts.isAntigravityTurn,
          isRemoteAntigravity: opts.isRemoteAntigravity,
          swarmMode: opts.swarmMode,
          rawUserText: opts.rawUserText,
          allowCrossFamily: !opts.requiredFamily,
          appliedMode:
            result.mode === 'off_with_history'
              ? 'off_with_history'
              : result.isResumedCompact
                ? 'on_resumed'
                : 'on_full',
          ...(result.appliedDirectivePrefix
            ? { appliedDirectivePrefix: result.appliedDirectivePrefix }
            : {}),
          ...(availableLocalSwarmModels !== undefined ? { availableLocalSwarmModels } : {}),
          ...(availableRemoteSwarmModels !== undefined ? { availableRemoteSwarmModels } : {}),
          ...(liveMonitorNames.length > 0 ? { liveMonitorNames } : {}),
          ...(localPlaybookPolicy ? { playbookPolicy: localPlaybookPolicy } : {}),
        }
      : undefined
  return { result, compactionCtx }
}
