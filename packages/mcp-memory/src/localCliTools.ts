/**
 * Synchronous local CLI tools for Antigravity (OCV5-522 / OCV5-928).
 *
 * Thin MCP client facade: routes `oc_bash`, `oc_grep`, `oc_glob`, `oc_read`, `oc_find`,
 * and `oc_tree` through Gateway's authoritative `ToolBroker` when configured, falling back
 * to controlled standalone local execution only when unconfigured or explicitly injected
 * in unit tests. Zero emptyCatch; complexity-ratchet clean.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, lstat, readdir, readFile } from 'node:fs/promises'
import { delimiter, join, relative, resolve as resolvePath } from 'node:path'
import type { JobLifecycleClass } from '@openclaude/protocol'
import {
  KILL_GRACE_MS,
  OC_BASH_MAX_OUTPUT_BYTES,
  OcBashJobManager,
  isJobLifecycleClass,
  killChildProcessGroup,
  type OcBashAction,
  type OcBashCallOutcome,
} from './ocBashJobManager.js'
import {
  CONTAINER_REPO_ROOT,
  HOST_SELFHOST_REPO_ROOT,
  resolveContainerHostRepoPath,
  type ContainerHostPathOptions,
  type ContainerHostPathResolution,
} from './containerPathGuard.js'
import { executeViaMcpToolBroker, scrubToolBrokerEnv } from './toolBrokerClient.js'

export {
  CONTAINER_REPO_ROOT,
  HOST_SELFHOST_REPO_ROOT,
  resolveContainerHostRepoPath,
  type ContainerHostPathOptions,
  type ContainerHostPathResolution,
}

export {
  OC_BASH_HEAD_BYTES,
  OC_BASH_IDLE_JOB_TTL_MS,
  OC_BASH_MAX_ACTIVE_JOBS,
  OC_BASH_MAX_JOB_LIFETIME_MS,
  OC_BASH_MAX_OUTPUT_BYTES,
  OC_BASH_SNAPSHOT_PREVIEW_MAX_CHARS,
  OC_BASH_TAIL_BYTES,
  OcBashJobManager,
  parseProcStatStartTimeTicks,
  readProcStartTimeTicks,
  resolveOcBashRegistryDir,
  resolveOcBashSessionIdentity,
  sanitizeOcBashCommandPreview,
  type OcBashAction,
  type OcBashCallOutcome,
  type OcBashJobSnapshot,
} from './ocBashJobManager.js'

export const OC_BASH_DEFAULT_TIMEOUT_MS = 60_000
export const OC_BASH_MIN_TIMEOUT_MS = 1_000
/** Antigravity mcp_config.json sets timeoutSeconds=3600 (OCV5-779). Cap single oc_bash calls at 10m. */
export const OC_BASH_MAX_TIMEOUT_MS = 600_000
export const OC_GREP_DEFAULT_MAX_MATCHES = 80
export const OC_GREP_MAX_MATCHES = 200
/** Cap single-line matches so 1 hit cannot inject 200 KB. */
export const OC_GREP_MAX_LINE_CHARS = 2_000
export const OC_GLOB_DEFAULT_MAX_RESULTS = 200
export const OC_GLOB_MAX_RESULTS = 500

export const LOCAL_CLI_TOOL_NAMES = ['oc_bash', 'oc_grep', 'oc_glob'] as const
export type LocalCliToolName = (typeof LOCAL_CLI_TOOL_NAMES)[number]

const LOCAL_CLI_TOOL_NAME_SET: ReadonlySet<string> = new Set(LOCAL_CLI_TOOL_NAMES)
const RG_CANDIDATES = ['/usr/bin/rg', '/usr/local/bin/rg', '/run/oc/platform/current/bin/rg']

export function isLocalCliToolName(name: string): name is LocalCliToolName {
  return LOCAL_CLI_TOOL_NAME_SET.has(name)
}

/** True only for the already-normalized engine id `antigravity`. */
export function isLocalCliToolEnabled(engineId: string): boolean {
  return engineId === 'antigravity'
}

export interface ToolTextResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export interface RunCapturedSpec {
  bin: string
  args: string[]
  cwd?: string
  timeoutMs: number
  maxBytes: number
  env?: NodeJS.ProcessEnv
}

export interface RunCapturedResult {
  stdout: string
  stderr: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  truncated: boolean
  spawnError?: string
}

interface BrokerDispatchDeps {
  env?: NodeJS.ProcessEnv
  /** Per-connection working directory (daemon mode: never the daemon's own cwd). */
  cwd?: string
  /** Per-connection oc_bash job manager (daemon mode); omitted → process-wide default manager. */
  localSession?: { readonly manager: OcBashJobManager }
  callId?: string
  turnId?: string
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function textResult(text: string, isError = false): ToolTextResult {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] }
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {}
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function currentProcessEnv(override?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return override ?? process.env
}

async function dispatchViaBroker(
  toolName: string,
  args: Record<string, unknown>,
  deps?: BrokerDispatchDeps,
  timeoutMs?: number,
): Promise<ToolTextResult | null> {
  return await executeViaMcpToolBroker({
    toolName,
    args,
    env: currentProcessEnv(deps?.env),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(deps?.callId ? { callId: deps.callId } : {}),
    ...(deps?.turnId ? { turnId: deps.turnId } : {}),
  })
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK)
    return true
  } catch (err) {
    void err
    return false
  }
}

export async function resolveRgBin(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  for (const candidate of RG_CANDIDATES) {
    if (await isExecutable(candidate)) return candidate
  }
  const pathValue = env.PATH ?? ''
  for (const dir of pathValue.split(delimiter)) {
    if (!dir.startsWith('/')) continue
    const candidate = `${dir.replace(/\/+$/, '')}/rg`
    if (await isExecutable(candidate)) return candidate
  }
  return null
}

export function ocGrepArgv(
  rg: string,
  input: { pattern: string; path?: string; glob?: string; maxMatches: number },
): string[] {
  const args = [rg, '--line-number', '--no-heading', '--color', 'never', '--max-count', String(input.maxMatches)]
  if (input.glob) args.push('--glob', input.glob)
  args.push('--', input.pattern)
  if (input.path) args.push(input.path)
  return args
}

export function ocGlobArgv(rg: string, input: { pattern: string; path?: string }): string[] {
  const args = [rg, '--files', '--hidden', '--iglob', input.pattern, '--glob', '!.git/**', '--color', 'never']
  if (input.path) args.push('--', input.path)
  return args
}

function takeBytes(buf: Buffer, acc: Buffer[], count: number, maxBytes: number): { count: number; truncated: boolean } {
  if (count >= maxBytes) return { count, truncated: true }
  const room = maxBytes - count
  if (buf.length <= room) {
    acc.push(buf)
    return { count: count + buf.length, truncated: false }
  }
  acc.push(buf.subarray(0, room))
  return { count: maxBytes, truncated: true }
}

/** Group leaders of detached oc_* children. The MCP timer dies with this process. */
const activeProcessGroups = new Set<number>()
let processGroupCleanupInstalled = false

function killTrackedProcessGroups(signal: NodeJS.Signals): void {
  for (const pid of activeProcessGroups) {
    try {
      process.kill(-pid, signal)
    } catch (err) {
      void err
    }
  }
}

function installProcessGroupCleanup(): void {
  if (processGroupCleanupInstalled) return
  processGroupCleanupInstalled = true
  process.on('exit', () => {
    defaultOcBashManager.shutdown({ preserveSurvivors: true })
    killTrackedProcessGroups('SIGKILL')
  })
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const onSignal = () => {
      defaultOcBashManager.shutdown({ preserveSurvivors: true })
      killTrackedProcessGroups('SIGKILL')
      process.removeListener(sig, onSignal)
      process.kill(process.pid, sig)
    }
    process.on(sig, onSignal)
  }
}

function trackProcessGroup(pid: number): void {
  activeProcessGroups.add(pid)
  installProcessGroupCleanup()
}

function untrackProcessGroup(pid: number | undefined): void {
  if (pid && pid > 0) activeProcessGroups.delete(pid)
}

/** Process-group tracking hooks shared with per-connection sessions (see localCliSession.ts). */
export const localCliProcessGroupTracker = { track: trackProcessGroup, untrack: untrackProcessGroup }

/** `detached` puts the child in its own process group so a timeout can signal `bash -lc` and its child. */
export function runCaptured(spec: RunCapturedSpec): Promise<RunCapturedResult> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: RunCapturedResult) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let child: ChildProcess
    try {
      child = spawn(spec.bin, spec.args, {
        cwd: spec.cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: scrubToolBrokerEnv(currentProcessEnv(spec.env)),
      })
      if (child.pid && child.pid > 0) trackProcessGroup(child.pid)
    } catch (err) {
      finish({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: null,
        timedOut: false,
        truncated: false,
        spawnError: err instanceof Error ? err.message : String(err),
      })
      return
    }

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let truncated = false
    child.stdout?.on('data', (chunk: Buffer) => {
      const next = takeBytes(chunk, outChunks, outBytes, spec.maxBytes)
      outBytes = next.count
      if (next.truncated) truncated = true
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const next = takeBytes(chunk, errChunks, errBytes, spec.maxBytes)
      errBytes = next.count
      if (next.truncated) truncated = true
    })

    let timedOut = false
    let killTimer: NodeJS.Timeout | null = null
    const timer = setTimeout(() => {
      timedOut = true
      killChildProcessGroup(child, 'SIGTERM')
      killTimer = setTimeout(() => killChildProcessGroup(child, 'SIGKILL'), KILL_GRACE_MS)
    }, spec.timeoutMs)

    const snapshot = (extra: Partial<RunCapturedResult>): RunCapturedResult => ({
      stdout: Buffer.concat(outChunks).toString('utf8'),
      stderr: Buffer.concat(errChunks).toString('utf8'),
      exitCode: null,
      signal: null,
      timedOut,
      truncated,
      ...extra,
    })

    const clearAndForget = () => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      untrackProcessGroup(child.pid)
    }
    child.on('error', (err) => {
      clearAndForget()
      finish(snapshot({ spawnError: err.message }))
    })
    child.on('close', (code, signal) => {
      if (timedOut) killChildProcessGroup(child, 'SIGKILL')
      clearAndForget()
      finish(snapshot({ exitCode: code, signal }))
    })
  })
}

const defaultOcBashManager = new OcBashJobManager({
  trackProcessGroup,
  untrackProcessGroup,
})

/** Reap ephemeral `oc_bash` / `oc_*` child process groups on MCP shutdown or stdin disconnect. */
export function shutdownLocalCliTools(opts?: { preserveSurvivors?: boolean }): void {
  defaultOcBashManager.shutdown({ preserveSurvivors: opts?.preserveSurvivors ?? true })
  killTrackedProcessGroups('SIGKILL')
  activeProcessGroups.clear()
}

function appendStreamSections(
  header: string,
  stdoutRaw: string,
  stderrRaw: string,
  footer?: string,
): string {
  const stdout = stdoutRaw.trimEnd()
  const stderr = stderrRaw.trimEnd()
  let text = header
  if (stdout) text += `\n${stdout}`
  if (stderr) text += `\n--- stderr ---\n${stderr}`
  if (footer) text += `\n---\n${footer}`
  return text
}

function formatTombstoneOutcome(t: Extract<OcBashCallOutcome, { kind: 'tombstone' }>['tombstone']): ToolTextResult {
  const bits = [`exit=${t.exitCode ?? 'none'}`, ...(t.signal ? [`signal=${t.signal}`] : [])].join(' ')
  if (t.reason === 'idle_timeout') {
    return textResult(
      `status=terminated_idle job_id=${t.jobId} ${bits} elapsed_ms=${t.elapsedMs}\n[oc_bash] 任务因无人续等超过空闲租约已被自动终止（${t.commandPreview}）。`,
      true,
    )
  }
  if (t.reason === 'max_lifetime') {
    return textResult(
      `status=terminated_max_lifetime job_id=${t.jobId} ${bits} elapsed_ms=${t.elapsedMs}\n[oc_bash] 任务超过总运行上限已被自动终止（${t.commandPreview}）。`,
      true,
    )
  }
  if (t.reason === 'env_migrated') {
    return textResult(
      `status=terminated_env_migrated job_id=${t.jobId} elapsed_ms=${t.elapsedMs}\n[oc_bash] 任务因执行环境迁移已被终止（${t.commandPreview}）。`,
      true,
    )
  }
  const statusLabel = t.reason === 'killed' ? 'already_killed' : 'already_collected'
  return textResult(
    `status=${statusLabel} job_id=${t.jobId} ${bits} elapsed_ms=${t.elapsedMs}\n[oc_bash] 该任务结果此前已回收。`,
  )
}

function formatExitStreamOutcome(
  parts: readonly string[],
  stdout: string,
  stderr: string,
  truncated: boolean,
  isError: boolean,
): ToolTextResult {
  const header = truncated ? [...parts, 'truncated'].join(' ') : parts.join(' ')
  return textResult(appendStreamSections(header, stdout, stderr), isError)
}

function formatRunningOutcome(outcome: Extract<OcBashCallOutcome, { kind: 'running' }>): ToolTextResult {
  const bits = [
    'status=running',
    `job_id=${outcome.jobId}`,
    `elapsed_ms=${outcome.elapsedMs}`,
    ...(outcome.lifecycleClass && outcome.lifecycleClass !== 'ephemeral_turn'
      ? [`lifecycle_class=${outcome.lifecycleClass}`]
      : []),
    ...(outcome.truncated ? ['truncated'] : []),
  ]
  const footer = [
    '[oc_bash] 命令仍在运行（进度已保留，未强杀）。',
    `继续等待: oc_bash({"job_id":"${outcome.jobId}","timeout_ms":600000})`,
    `查看状态: oc_bash({"job_id":"${outcome.jobId}","action":"status"})`,
    `终止进程: oc_bash({"job_id":"${outcome.jobId}","action":"kill"})`,
  ].join('\n')
  return textResult(appendStreamSections(bits.join(' '), outcome.stdout, outcome.stderr, footer), false)
}

function formatOcBashOutcome(outcome: OcBashCallOutcome): ToolTextResult {
  if (outcome.kind === 'spawn_error') return textResult(`oc_bash: 启动失败: ${outcome.error}`, true)
  if (outcome.kind === 'too_many_jobs') {
    const list = outcome.active.length > 0 ? `\n${outcome.active.join('\n')}` : ''
    return textResult(
      `oc_bash: 当前已有 ${outcome.maxActiveJobs} 个在途后台命令（已达并发上限），请先用 job_id 续等或 kill 清理后再启动新命令:${list}`,
      true,
    )
  }
  if (outcome.kind === 'not_found') {
    return textResult(
      `oc_bash: 未找到任务 job_id=${outcome.jobId}（可能已过期清理，或不属于本回合 MCP 进程）`,
      true,
    )
  }
  if (outcome.kind === 'busy') {
    return textResult(`oc_bash: 任务 job_id=${outcome.jobId} 正在等待中，请勿并发重复 wait`, true)
  }
  if (outcome.kind === 'tombstone') return formatTombstoneOutcome(outcome.tombstone)
  if (outcome.kind === 'running') return formatRunningOutcome(outcome)

  const exitBits = [`exit=${outcome.exitCode ?? 'none'}`, ...(outcome.signal ? [`signal=${outcome.signal}`] : [])]
  if (outcome.kind === 'finished') {
    return formatExitStreamOutcome(exitBits, outcome.stdout, outcome.stderr, outcome.truncated, false)
  }
  if (outcome.kind === 'hard_timeout') {
    return formatExitStreamOutcome(
      [...exitBits, `timed out after ${outcome.timeoutMs}ms`],
      outcome.stdout,
      outcome.stderr,
      outcome.truncated,
      true,
    )
  }
  if (outcome.kind === 'terminated') {
    const why =
      outcome.reason === 'idle_timeout'
        ? `terminated after idle timeout (${outcome.elapsedMs}ms)`
        : `terminated after max lifetime (${outcome.elapsedMs}ms)`
    return formatExitStreamOutcome([...exitBits, why], outcome.stdout, outcome.stderr, outcome.truncated, true)
  }
  return formatExitStreamOutcome(
    ['status=killed', `job_id=${outcome.jobId}`, ...exitBits, `elapsed_ms=${outcome.elapsedMs}`],
    outcome.stdout,
    outcome.stderr,
    outcome.truncated,
    false,
  )
}

type ValidatedOcBashArgs =
  | { readonly ok: false; readonly error: ToolTextResult }
  | {
      readonly ok: true
      readonly command: string
      readonly jobId: string
      readonly action: OcBashAction
      readonly killOnTimeout: boolean
      readonly lifecycleClass?: JobLifecycleClass
      readonly timeoutMs: number
    }

function validateOcBashInput(input: Record<string, unknown>): ValidatedOcBashArgs {
  const command = asText(input.command).trim()
  const jobId = asText(input.job_id).trim()
  const rawAction = input.action === undefined ? 'wait' : asText(input.action).trim()
  const rawLifecycleClass = input.lifecycle_class === undefined ? undefined : asText(input.lifecycle_class).trim()

  if (!command && !jobId) {
    return { ok: false, error: textResult('oc_bash: command 不能为空（或传入 job_id 操作在途任务）', true) }
  }
  if (command && jobId) {
    return { ok: false, error: textResult('oc_bash: command 与 job_id 不能同时传入；续等请只传 job_id', true) }
  }
  if (rawAction !== 'wait' && rawAction !== 'status' && rawAction !== 'kill') {
    return { ok: false, error: textResult(`oc_bash: 无效的 action "${rawAction}"（仅支持 wait / status / kill）`, true) }
  }
  if (command && rawAction !== 'wait') {
    return { ok: false, error: textResult('oc_bash: 启动新 command 时不能指定 action="status" 或 "kill"', true) }
  }
  let lifecycleClass: JobLifecycleClass | undefined
  if (rawLifecycleClass !== undefined) {
    if (!command) return { ok: false, error: textResult('oc_bash: 续等已有 job_id 时不能修改 lifecycle_class', true) }
    if (!isJobLifecycleClass(rawLifecycleClass)) {
      return {
        ok: false,
        error: textResult(
          `oc_bash: 无效的 lifecycle_class "${rawLifecycleClass}"（仅支持 ephemeral_turn / managed_job / daemon_service）`,
          true,
        ),
      }
    }
    lifecycleClass = rawLifecycleClass
  }
  return {
    ok: true,
    command,
    jobId,
    action: rawAction,
    killOnTimeout: input.kill_on_timeout === true,
    lifecycleClass,
    timeoutMs: clampInt(input.timeout_ms, OC_BASH_DEFAULT_TIMEOUT_MS, OC_BASH_MIN_TIMEOUT_MS, OC_BASH_MAX_TIMEOUT_MS),
  }
}

export async function handleOcBash(
  args: unknown,
  deps?: BrokerDispatchDeps & { jobManager?: OcBashJobManager },
): Promise<ToolTextResult> {
  const input = asRecord(args)
  const parsed = validateOcBashInput(input)
  if (!parsed.ok) return parsed.error

  if (!deps?.jobManager) {
    const brokered = await dispatchViaBroker('oc_bash', input, deps, parsed.timeoutMs)
    if (brokered) return brokered
  }
  const manager = deps?.jobManager ?? deps?.localSession?.manager ?? defaultOcBashManager
  const cwd = asText(input.cwd).trim() || deps?.cwd || undefined
  const outcome = parsed.command
    ? await manager.startAndWait({
        command: parsed.command,
        cwd,
        timeoutMs: parsed.timeoutMs,
        killOnTimeout: parsed.killOnTimeout,
        ...(parsed.lifecycleClass !== undefined ? { lifecycleClass: parsed.lifecycleClass } : {}),
      })
    : await manager.continueJob({
        jobId: parsed.jobId,
        action: parsed.action,
        timeoutMs: parsed.timeoutMs,
        killOnTimeout: parsed.killOnTimeout,
      })
  return formatOcBashOutcome(outcome)
}

function clipSingleLine(line: string, maxChars: number): { line: string; clipped: boolean } {
  if (line.length <= maxChars) return { line, clipped: false }
  let cut = maxChars
  const prev = line.charCodeAt(cut - 1)
  if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1
  return { line: `${line.slice(0, cut)}…`, clipped: true }
}

function clipLines(text: string, maxLines: number, maxLineChars?: number): { text: string; clipped: boolean } {
  const rawLines = text.trimEnd().split('\n').filter((line) => line.length > 0)
  let clipped = rawLines.length > maxLines
  const kept = clipped ? rawLines.slice(0, maxLines) : rawLines
  if (!maxLineChars || maxLineChars <= 0) return { text: kept.join('\n'), clipped }
  const bounded = kept.map((line) => {
    const res = clipSingleLine(line, maxLineChars)
    if (res.clipped) clipped = true
    return res.line
  })
  return { text: bounded.join('\n'), clipped }
}

async function runLocalRgTool(opts: {
  readonly toolName: 'oc_grep' | 'oc_glob'
  readonly input: Record<string, unknown>
  readonly deps?: BrokerDispatchDeps & { rgBin?: string | null }
  readonly buildArgv: (rg: string) => string[]
  readonly maxLines: number
  readonly maxLineChars?: number
}): Promise<ToolTextResult> {
  if (!(opts.deps && 'rgBin' in opts.deps)) {
    const brokered = await dispatchViaBroker(opts.toolName, opts.input, opts.deps, OC_BASH_DEFAULT_TIMEOUT_MS)
    if (brokered) return brokered
  }
  const rg = opts.deps && 'rgBin' in opts.deps ? opts.deps.rgBin ?? null : await resolveRgBin(opts.deps?.env ?? process.env)
  if (!rg) return textResult('找不到 rg', true)
  const argv = opts.buildArgv(rg)
  const outcome = await runCaptured({
    bin: argv[0]!,
    args: argv.slice(1),
    ...(opts.deps?.env ? { env: opts.deps.env } : {}),
    ...(opts.deps?.cwd ? { cwd: opts.deps.cwd } : {}),
    timeoutMs: OC_BASH_DEFAULT_TIMEOUT_MS,
    maxBytes: OC_BASH_MAX_OUTPUT_BYTES,
  })
  if (outcome.spawnError) return textResult(`${opts.toolName}: 启动失败: ${outcome.spawnError}`, true)
  if (outcome.timedOut) return textResult(`${opts.toolName}: timed out`, true)
  if (outcome.exitCode === 1) return textResult('no matches')
  if (outcome.exitCode !== 0) {
    const detail = (outcome.stderr || outcome.stdout || `exit=${outcome.exitCode ?? 'none'}`).trim()
    return textResult(`${opts.toolName}: ${detail}`, true)
  }
  const clipped = clipLines(outcome.stdout, opts.maxLines, opts.maxLineChars)
  const body = clipped.text || 'no matches'
  return textResult(outcome.truncated || clipped.clipped ? `${body}\n[truncated]` : body)
}

type RgToolDeps = BrokerDispatchDeps & {
  rgBin?: string | null
  containerPathOpts?: ContainerHostPathOptions
}

async function normalizeRgToolPath(
  toolName: 'oc_grep' | 'oc_glob',
  rawPath: string,
  opts?: ContainerHostPathOptions,
): Promise<
  | { readonly ok: true; readonly path: string; readonly hint?: string }
  | { readonly ok: false; readonly error: ToolTextResult }
> {
  if (!rawPath) return { ok: true, path: '' }
  const resolved = await resolveContainerHostRepoPath(rawPath, opts)
  if (resolved.kind === 'error') return { ok: false, error: textResult(`${toolName}: ${resolved.message}`, true) }
  if (resolved.kind === 'remapped') return { ok: true, path: resolved.path, hint: resolved.hint }
  return { ok: true, path: resolved.path }
}

function attachPathHint(res: ToolTextResult, hint: string | undefined): ToolTextResult {
  if (!hint) return res
  const first = res.content[0]?.text ?? ''
  return textResult(first ? `${hint}\n${first}` : hint, res.isError === true)
}

export async function handleOcGrep(
  args: unknown,
  deps?: RgToolDeps,
): Promise<ToolTextResult> {
  const input = asRecord(args)
  const pattern = asText(input.pattern)
  if (!pattern) return textResult('oc_grep: pattern 不能为空', true)
  const maxMatches = clampInt(input.max_matches, OC_GREP_DEFAULT_MAX_MATCHES, 1, OC_GREP_MAX_MATCHES)
  const pathNorm = await normalizeRgToolPath('oc_grep', asText(input.path).trim(), deps?.containerPathOpts)
  if (!pathNorm.ok) return pathNorm.error
  const path = pathNorm.path
  const glob = asText(input.glob).trim()
  const effectiveInput = pathNorm.hint ? { ...input, path } : input
  const result = await runLocalRgTool({
    toolName: 'oc_grep',
    input: effectiveInput,
    deps,
    maxLines: maxMatches,
    maxLineChars: OC_GREP_MAX_LINE_CHARS,
    buildArgv: (rg) => ocGrepArgv(rg, { pattern, maxMatches, ...(path ? { path } : {}), ...(glob ? { glob } : {}) }),
  })
  return attachPathHint(result, pathNorm.hint)
}

export async function handleOcGlob(
  args: unknown,
  deps?: RgToolDeps,
): Promise<ToolTextResult> {
  const input = asRecord(args)
  const pattern = asText(input.pattern).trim()
  if (!pattern) return textResult('oc_glob: pattern 不能为空', true)
  const maxResults = clampInt(input.max_results, OC_GLOB_DEFAULT_MAX_RESULTS, 1, OC_GLOB_MAX_RESULTS)
  const pathNorm = await normalizeRgToolPath('oc_glob', asText(input.path).trim(), deps?.containerPathOpts)
  if (!pathNorm.ok) return pathNorm.error
  const path = pathNorm.path
  const effectiveInput = pathNorm.hint ? { ...input, path } : input
  const result = await runLocalRgTool({
    toolName: 'oc_glob',
    input: effectiveInput,
    deps,
    maxLines: maxResults,
    buildArgv: (rg) => ocGlobArgv(rg, { pattern, ...(path ? { path } : {}) }),
  })
  return attachPathHint(result, pathNorm.hint)
}

async function listWalkEntries(rootDir: string, maxDepth: number, maxEntries: number): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || out.length >= maxEntries) return
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (out.length >= maxEntries) break
      if (ent.name === '.git' || ent.name === 'node_modules') continue
      const full = join(dir, ent.name)
      const rel = relative(rootDir, full)
      out.push(ent.isDirectory() ? `${rel}/` : rel)
      if (ent.isDirectory() && !ent.isSymbolicLink() && depth < maxDepth) await walk(full, depth + 1)
    }
  }
  await walk(rootDir, 0)
  return out
}

export async function handleOcRead(args: unknown, deps?: BrokerDispatchDeps): Promise<ToolTextResult> {
  const input = asRecord(args)
  const target = asText(input.path).trim()
  if (!target) return textResult('oc_read: path 不能为空', true)
  const brokered = await dispatchViaBroker('oc_read', input, deps)
  if (brokered) return brokered
  try {
    const st = await lstat(target)
    if (!st.isFile() || st.isSymbolicLink()) return textResult('oc_read: 目标不是常规文件', true)
    return textResult(await readFile(target, 'utf8'))
  } catch (err) {
    return textResult(`oc_read: ${err instanceof Error ? err.message : String(err)}`, true)
  }
}

async function handleLocalWalkTool(
  toolName: 'oc_find' | 'oc_tree',
  args: unknown,
  deps: BrokerDispatchDeps | undefined,
  opts: { defaultDepth: number; maxDepthCap: number; maxEntries: (input: Record<string, unknown>) => number; emptyText: string },
): Promise<ToolTextResult> {
  const input = asRecord(args)
  const brokered = await dispatchViaBroker(toolName, input, deps)
  if (brokered) return brokered
  try {
    const rootDir = resolvePath(asText(input.path).trim() || '.')
    const maxDepth = clampInt(input.max_depth, opts.defaultDepth, 0, opts.maxDepthCap)
    const entries = await listWalkEntries(rootDir, maxDepth, opts.maxEntries(input))
    return textResult(entries.join('\n') || opts.emptyText)
  } catch (err) {
    return textResult(`${toolName}: ${err instanceof Error ? err.message : String(err)}`, true)
  }
}

export async function handleOcFind(args: unknown, deps?: BrokerDispatchDeps): Promise<ToolTextResult> {
  return await handleLocalWalkTool('oc_find', args, deps, {
    defaultDepth: 4,
    maxDepthCap: 8,
    maxEntries: (input) => clampInt(input.max_results, 200, 1, 500),
    emptyText: 'no matches',
  })
}

export async function handleOcTree(args: unknown, deps?: BrokerDispatchDeps): Promise<ToolTextResult> {
  return await handleLocalWalkTool('oc_tree', args, deps, {
    defaultDepth: 3,
    maxDepthCap: 6,
    maxEntries: () => 250,
    emptyText: '(empty)',
  })
}
