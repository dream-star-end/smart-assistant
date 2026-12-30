/**
 * Pure shell-command linting & PreToolUse hook guard primitives (`rt-exec-env`, rank 0).
 *
 * Extracted from `agentEfficiencyGuard.ts` so `rt-context-policy` (`efficiencyHookConfig.ts`,
 * `efficiencyPreToolHook.ts`) and `rt-exec-env` (`toolBroker.ts`) depend downward without
 * coupling into `rt-misc`.
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import { runtimeConfigClient } from '../runtimeConfigClient.js'

export type GuardMode = 'off' | 'warn' | 'deny'
export type LintCode =
  | 'sleep_ge_60'
  | 'fg_watch'
  | 'heartbeat_loop'
  | 'local_file_via_shell'
  | 'bash_count'
  | 'tool_count'
  | 'fanout'

export interface LintHit {
  code: LintCode
  /** Counter at observation time; absent for older observations and command lints. */
  count?: number
  action: 'warn' | 'deny'
  message: string
}

export interface ShellLintOptions {
  /** Allow `rg`/`grep` via shell (Antigravity native `run_command` has no built-in Grep/Glob and native swarm workers have no MCP tools). */
  readonly allowNativeSearchCli?: boolean
}

export interface EvaluateShellHookOptions extends ShellLintOptions {
  readonly engine?: string
}

export interface HookDecision {
  decision: 'allow' | 'deny'
  escaped: boolean
  hits: LintHit[]
  message: string | null
}

/** 命令中带此标记则单次豁免拦截(仍写审计日志)。 */
export const EFFICIENCY_ESCAPE_TOKEN = 'OC_EFFICIENCY_ALLOW'

const SLEEP_CMD_RE =
  /(?:^|[;&|\n]|(?:\b(?:then|do)\s+))\s*sleep\s+(\d+(?:\.\d+)?)([smhd])?\b/gi
const SLEEP_WORD_RE =
  /(?:^|[;&|\n]|(?:\b(?:then|do)\s+))\s*sleep\s+(\d+)\s*(min(?:ute)?s?|hours?|hrs?)\b/gi
const FG_WATCH_RE =
  /\bgh\s+pr\s+checks\b[^\n;|&]*--watch|\bgh\s+run\s+watch\b|\bgh\s+workflow\s+view\b[^\n;|&]*--web/i
const HEARTBEAT_LOOP_RE =
  /(?:^|[;&|\n])\s*while\s+(?:true|:)\s*(?:;|do\b)[\s\S]{0,500}\b(?:heartbeat|renew|keep-?alive|liveness)\b/i
const HOST_PREFIX_RE = /(?:^|[\s;|&])(?:export\s+\w+=\S+\s+)*\S*host\s+/
const HEREDOC_OR_REDIRECT_RE = /\bcat\s*(?:<<|>>?)/
const LOCAL_READ_RE =
  /^\s*(?:(?:then|do|else)\s+)?(?:(?:sudo|env)\s+)*(?:\w+=\S+\s+)*(cat|sed\s+-n|head|tail|rg|grep)\b([^\n;|&]*)/
const NATIVE_SEARCH_CLI_RE = /^(?:rg|grep)$/
const SOURCE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|md|json|ya?ml|toml|sh)\b/
const CODE_ROOT_RE = /(?:^|[\s"'=])(?:\/opt\/openclaude|\/home\/agent|\/run\/oc|\.\/|src\/|packages\/)/
const PROC_PATH_RE = /(?:^|[\s"'=])(?:\/proc\/|\/sys\/|\/dev\/)/
const TAIL_FOLLOW_RE = /\btail\s+(?:-\w*f\w*|--follow)\b/

interface ShellReadGuidance {
  readonly message: (cmdName: string, opts?: ShellLintOptions) => string
  readonly alternative: (opts?: ShellLintOptions) => string
}

const DEFAULT_SHELL_READ_GUIDANCE: ShellReadGuidance = {
  message: (cmdName) =>
    `本容器内文件请用原生 Read/Grep/Glob,不要 \`${cmdName}\` 隔空读。host 读宿主文件可以保留。`,
  alternative: () => '替代: 用原生 Read/Grep/Glob 读容器内文件;宿主文件才用 `host cat/rg`',
}

const SHELL_READ_GUIDANCE_BY_RUNTIME: Readonly<Record<string, ShellReadGuidance>> = {
  antigravity: {
    message: (cmdName, opts) =>
      opts?.allowNativeSearchCli
        ? `本容器内文件请用原生 read_file 读取，不要 \`${cmdName}\` 隔空读。宿主文件仍用 host。`
        : `本容器内文件请用 MCP oc_grep / oc_glob（call_mcp_tool, ServerName openclaude-memory），不要 \`${cmdName}\` 隔空读。宿主文件仍用 host。长命令用 oc_bash。`,
    alternative: (opts) =>
      opts?.allowNativeSearchCli
        ? '替代: 用原生 `read_file` 读容器内文件;宿主文件才用 `host cat/rg`'
        : '替代: MCP `oc_grep` / `oc_glob`（call_mcp_tool, ServerName `openclaude-memory`）读容器内文件;宿主文件才用 `host cat/rg`;长命令用 `oc_bash`',
  },
}

export function resolveGuardMode(env?: NodeJS.ProcessEnv): GuardMode {
  const raw = (
    env
      ? (env.OPENCLAUDE_EFFICIENCY_GUARD ?? 'warn')
      : runtimeConfigClient.getRuntimeString('OPENCLAUDE_EFFICIENCY_GUARD', 'warn')
  )
    .trim()
    .toLowerCase()
  if (raw === 'off' || raw === '0' || raw === 'false') return 'off'
  if (raw === 'deny' || raw === 'block') return 'deny'
  return 'warn'
}

export function actionOfGuardMode(mode: GuardMode): 'warn' | 'deny' {
  return mode === 'deny' ? 'deny' : 'warn'
}

function sleepSeconds(value: string, unit?: string): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  const u = (unit ?? 's').toLowerCase()
  if (u === 'm' || u.startsWith('min')) return n * 60
  if (u === 'h' || u.startsWith('hour') || u.startsWith('hrs')) return n * 3600
  if (u === 'd') return n * 86400
  return n
}

function splitSegments(command: string): string[] {
  return command
    .replace(/\|\s*\n/g, '| ')
    .split(/(?:&&|\|\||;|\n)/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function looksLikeSourcePath(argStr: string): boolean {
  if (PROC_PATH_RE.test(argStr)) return false
  return SOURCE_EXT_RE.test(argStr) || CODE_ROOT_RE.test(argStr)
}

/** 去掉 heredoc 体、注释、引号字面量,避免把脚本内容/字符串里的 sleep/while 当成交。 */
export function stripNonCodeContext(command: string): string {
  let out = command.replace(/<<-?['"]?(\w+)['"]?[\s\S]*?\n\1\b/g, ' ')
  out = out.replace(/#[^\n]*/g, ' ')
  out = out.replace(/'(?:\\'|[^'])*'/g, "''")
  out = out.replace(/"(?:\\.|[^"\\])*"/g, '""')
  return out
}

export function hasEfficiencyEscape(command: string): boolean {
  return command.includes(EFFICIENCY_ESCAPE_TOKEN)
}

/** Resolve engine & native search CLI capability for a shell tool call (single source of truth for hook & broker). */
export function resolveShellHookLintOptions(
  toolName: string,
  runtimeEngine?: string,
): EvaluateShellHookOptions | undefined {
  const normalizedName = toolName.trim().toLowerCase()
  const normalizedEngine =
    runtimeEngine?.trim().toLowerCase() || (normalizedName === 'run_command' ? 'antigravity' : undefined)
  const allowNativeSearchCli =
    normalizedEngine !== undefined &&
    normalizedEngine in SHELL_READ_GUIDANCE_BY_RUNTIME &&
    normalizedName === 'run_command'
  if (!normalizedEngine && !allowNativeSearchCli) return undefined
  return {
    ...(normalizedEngine ? { engine: normalizedEngine } : {}),
    ...(allowNativeSearchCli ? { allowNativeSearchCli: true } : {}),
  }
}

export function suggestAlternative(
  hit: LintHit,
  runtimeEngine?: string,
  opts?: ShellLintOptions,
): string {
  switch (hit.code) {
    case 'sleep_ge_60':
      return '替代: `nohup <长任务> >/tmp/oc-job.log 2>&1 & echo $!; tail -n 50 /tmp/oc-job.log`'
    case 'fg_watch':
      return '替代: `gh pr checks` 或 `gh run view --json status`(不要 --watch)'
    case 'heartbeat_loop':
      return '替代: 后台跑任务并 `tail` 日志,不要 `while true` + renew/heartbeat'
    case 'local_file_via_shell': {
      const guidance =
        (runtimeEngine && SHELL_READ_GUIDANCE_BY_RUNTIME[runtimeEngine]) || DEFAULT_SHELL_READ_GUIDANCE
      return guidance.alternative(opts)
    }
    default:
      return hit.message
  }
}

export function lintBashCommand(
  command: string,
  mode: GuardMode = 'warn',
  runtimeEngine?: string,
  opts?: ShellLintOptions,
): LintHit[] {
  if (mode === 'off' || !command) return []
  const hits: LintHit[] = []
  const act = actionOfGuardMode(mode)
  const visible = stripNonCodeContext(command)

  SLEEP_CMD_RE.lastIndex = 0
  SLEEP_WORD_RE.lastIndex = 0
  for (const re of [SLEEP_CMD_RE, SLEEP_WORD_RE]) {
    let m: RegExpExecArray | null
    while ((m = re.exec(visible))) {
      const before = visible.slice(Math.max(0, m.index - 12), m.index)
      if (/\becho\b/.test(before)) continue
      const secs = sleepSeconds(m[1], m[2])
      if (secs >= 60) {
        hits.push({
          code: 'sleep_ge_60',
          action: act,
          message:
            `禁止 sleep ${m[1]}${m[2] ?? 's'}(>=60s)。改为后台跑长任务并回看日志,或用更短的 sleep 分片轮询。`,
        })
        break
      }
    }
    if (hits.some((h) => h.code === 'sleep_ge_60')) break
  }

  if (FG_WATCH_RE.test(visible)) {
    hits.push({
      code: 'fg_watch',
      action: act,
      message:
        '禁止前台 `gh pr checks --watch` / `gh run watch`。去掉 --watch,后台跑 CI,期间做别的事,再回看日志。',
    })
  }

  if (HEARTBEAT_LOOP_RE.test(visible)) {
    hits.push({
      code: 'heartbeat_loop',
      action: act,
      message:
        '禁止 `while true` + heartbeat/renew 手写空转。改用平台已有租约/超时,或后台任务 + 回看日志。',
    })
  }

  // Codex exposes shell reads without a guaranteed native Read/Grep/Glob equivalent.
  // Skip this style hint only; stall and heartbeat decisions above are unchanged.
  if (runtimeEngine?.trim().toLowerCase() === 'codex') return hits

  const guidance =
    (runtimeEngine && SHELL_READ_GUIDANCE_BY_RUNTIME[runtimeEngine]) || DEFAULT_SHELL_READ_GUIDANCE
  for (const seg of splitSegments(command)) {
    if (HOST_PREFIX_RE.test(seg)) continue
    if (HEREDOC_OR_REDIRECT_RE.test(seg)) continue
    if (TAIL_FOLLOW_RE.test(seg)) continue
    const read = LOCAL_READ_RE.exec(seg)
    if (!read) continue
    const cmdName = read[1].trim()
    if (opts?.allowNativeSearchCli && NATIVE_SEARCH_CLI_RE.test(cmdName)) continue
    const args = read[2] ?? ''
    if (!looksLikeSourcePath(args)) continue
    // Style hint only: hard-blocking cat/grep/rg in compound diagnostic shell commands
    // forces extra remote LLM turns (seconds of latency + full context replay) for a
    // 100ms shell read. Always emit as 'warn' while stall rules above stay deny-capable.
    hits.push({
      code: 'local_file_via_shell',
      action: 'warn',
      message: guidance.message(cmdName, opts),
    })
    break
  }

  return hits
}

/** 前置钩子与事后观测共用的判定。deny 模式命中则 decision='deny'。 */
export function evaluateShellForHook(
  command: string,
  mode: GuardMode = resolveGuardMode(),
  opts?: EvaluateShellHookOptions,
): HookDecision {
  if (mode === 'off' || !command) {
    return { decision: 'allow', escaped: false, hits: [], message: null }
  }
  if (hasEfficiencyEscape(command)) {
    return { decision: 'allow', escaped: true, hits: [], message: null }
  }
  const hits = lintBashCommand(command, mode, opts?.engine, opts)
  if (hits.length === 0) return { decision: 'allow', escaped: false, hits: [], message: null }
  const lines = hits.map((h) => `${h.message} ${suggestAlternative(h, opts?.engine, opts)}`)
  if (mode === 'deny' && hits.some((h) => h.action === 'deny')) {
    lines.push(`逃生: 命令中加 ${EFFICIENCY_ESCAPE_TOKEN} 可单次豁免(会记审计日志)。`)
    return { decision: 'deny', escaped: false, hits, message: lines.join('\n') }
  }
  return { decision: 'allow', escaped: false, hits, message: lines.join('\n') }
}

export async function auditEfficiencyEscape(
  command: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const preview = command.replace(/\s+/g, ' ').slice(0, 240)
  const rec = {
    ts: new Date().toISOString(),
    event: 'efficiency_escape',
    token: EFFICIENCY_ESCAPE_TOKEN,
    commandPreview: preview,
    ...extra,
  }
  console.error(`[oc-efficiency-guard] escape used ${JSON.stringify(rec)}`)
  try {
    const dir = join(paths.home, '.efficiency-guard')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await appendFile(join(dir, 'audit.jsonl'), `${JSON.stringify(rec)}\n`, { mode: 0o600 })
  } catch {
    // stderr already has the record
  }
}
