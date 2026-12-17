/**
 * OCV5-915 / OCV5-928 — Persistent BrokerBashJobManager (`rt-misc` rank 2).
 *
 * Thin delegation adapter over authoritative `@openclaude/storage` `ExecEnvJobRegistry`
 * (`./execEnv/jobRegistry.js`), inheriting `startTimeTicks`-verified process-group
 * signaling, survivable rotating stdio sinks for `managed_job` / `daemon_service`,
 * bounded output buffers, and Steward S1/S6 capacity & turn-reap isolation.
 * Zero syncIo / process.env / emptyCatch / typeEscape.
 */
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, constants } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import type { JobLifecycleClass } from '@openclaude/protocol'
import { scrubToolBrokerEnv } from '@openclaude/protocol/exec-env'
import {
  ExecEnvJobRegistry,
  sendVerifiedGroupSignal,
  type ExecEnvJobClosedEvent,
  type ExecEnvJobStartResult,
  type ExecEnvJobStartedEvent,
  type ExecEnvWaitJobResult,
} from './execEnv/jobRegistry.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.tool_broker_bash_jobs', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
export const MAX_BASH_ACTIVE_JOBS = reg('gateway.tool_broker_bash_jobs.max_bash_active_jobs', 16, 'jobs', 'Maximum concurrent active bash jobs per broker instance', 'L0_physical', 'backpressure')
export const MAX_FINISHED_JOBS = reg('gateway.tool_broker_bash_jobs.max_finished_jobs', 64, 'jobs', 'Maximum finished bash job metadata entries retained in memory', 'L0_physical', 'truncate_with_ref')
export const FINISHED_JOB_TTL_MS = reg('gateway.tool_broker_bash_jobs.finished_job_ttl_ms', 10 * 60_000, 'ms', 'Retention window for finished bash job records before eviction', 'L2_budget')
export const EPHEMERAL_IDLE_TTL_MS = reg('gateway.tool_broker_bash_jobs.ephemeral_idle_ttl_ms', 10 * 60_000, 'ms', 'Idle timeout before reaping ephemeral bash jobs', 'L2_budget')
export const EPHEMERAL_MAX_LIFETIME_MS = 30 * 60_000
const MAX_BASH_OUTPUT_BYTES = reg('gateway.tool_broker_bash_jobs.max_bash_output_bytes', 1024 * 1024, 'bytes', 'Per-job stdout/stderr buffer cap to bound broker memory', 'L0_physical', 'truncate_with_ref')
const KILL_GRACE_MS = 1500
const SHELL_SENSITIVE_ENV_KEYS: readonly string[] = [
  'BASH_ENV',
  'ENV',
  'OPENCLAUDE_GATEWAY_TOKEN',
  'OPENCLAUDE_GATEWAY_TOKEN_FILE',
  'OPENCLAUDE_V3_CONTAINER_TOKEN',
  'OPENCLAUDE_V3_CONTAINER_TOKEN_FILE',
  'OPENCLAUDE_DELEGATE_TOKEN',
  'OPENCLAUDE_DELEGATE_CONTEXT_FILE',
  'OPENCLAUDE_TOOL_BROKER_URL',
  'OPENCLAUDE_TOOL_BROKER_HOOK_TOKEN',
  'OPENCLAUDE_TOOL_BROKER_HOOK_TOKEN_FILE',
  'OPENCLAUDE_TOOL_BROKER_MCP_TOKEN',
  'OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE',
  'OC_TOOL_BROKER_SECRET',
  'OC_TOOL_BROKER_HOOK_TOKEN',
  'OC_TOOL_BROKER_MCP_TOKEN',
]
const SHELL_STRIPPED_ENV_KEYS: ReadonlySet<string> = new Set([
  ...SHELL_SENSITIVE_ENV_KEYS,
  '__OC_BROKER_INIT_PATH',
])
const LOGIN_SHELL_PATH_RESTORE_SCRIPT = [
  'unset BASH_ENV ENV;',
  '__oc_p="${__OC_BROKER_INIT_PATH:-}"; unset __OC_BROKER_INIT_PATH;',
  'if [ -r /etc/profile ]; then . /etc/profile >/dev/null 2>&1 || true; fi;',
  'if [ -n "$__oc_p" ]; then',
  '  set -f; __oc_merged=""; __oc_ifs="$IFS"; IFS=":"; __oc_all="${__oc_p}:${PATH:-}";',
  '  for __oc_d in $__oc_all; do',
  '    [ -n "$__oc_d" ] || continue;',
  '    case ":${__oc_merged}:" in *":${__oc_d}:"*) ;; *) __oc_merged="${__oc_merged:+${__oc_merged}:}${__oc_d}" ;; esac;',
  '  done;',
  '  IFS="$__oc_ifs"; set +f; unset __oc_ifs __oc_d __oc_all;',
  '  [ -n "$__oc_merged" ] && export PATH="$__oc_merged";',
  '  unset __oc_merged;',
  'fi;',
  `unset __oc_p ${SHELL_SENSITIVE_ENV_KEYS.join(' ')};`,
  'exec /bin/bash --noprofile --norc -c "$1" /bin/bash',
].join(' ')

/**
 * OCV5-974 + PR-1 B5: Harden shell startup by stripping `BASH_ENV`/`ENV` and sensitive
 * `OPENCLAUDE_*` token keys, using `/bin/bash --noprofile --norc -c` so user-writable
 * `$HOME/.profile` / `$HOME/.bash_profile` / `$HOME/.bash_login` / `$HOME/.bashrc` are
 * NEVER executed. Safely source only `/etc/profile`, merge caller authoritative `PATH`
 * entries ahead of `/etc/profile` entries without leaking helper env vars, scrub any
 * sensitive token vars before exec, and `exec /bin/bash --noprofile --norc -c "$1" /bin/bash`
 * so PID/PGID, line numbers, heredocs, exit codes, and nested `bash -c` / `sh -c` stay intact.
 */
async function findWindowsGitBashAsync(env: Record<string, string>): Promise<string | null> {
  const explicit = env.CLAUDE_CODE_GIT_BASH_PATH?.trim() || env.OPENCLAUDE_GIT_BASH_PATH?.trim()
  if (explicit) return explicit
  const seen = new Set<string>()
  const candidates: string[] = []
  const add = (p: string | undefined) => {
    if (!p) return
    const trimmed = p.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(trimmed)
  }
  if (env.ProgramFiles?.trim()) {
    add(join(env.ProgramFiles.trim(), 'Git', 'bin', 'bash.exe'))
    add(join(env.ProgramFiles.trim(), 'Git', 'usr', 'bin', 'bash.exe'))
  }
  if (env['ProgramFiles(x86)']?.trim()) {
    add(join(env['ProgramFiles(x86)'].trim(), 'Git', 'bin', 'bash.exe'))
    add(join(env['ProgramFiles(x86)'].trim(), 'Git', 'usr', 'bin', 'bash.exe'))
  }
  if (env.LOCALAPPDATA?.trim()) {
    add(join(env.LOCALAPPDATA.trim(), 'Programs', 'Git', 'bin', 'bash.exe'))
    add(join(env.LOCALAPPDATA.trim(), 'Programs', 'Git', 'usr', 'bin', 'bash.exe'))
  }
  if (env.USERPROFILE?.trim()) {
    add(join(env.USERPROFILE.trim(), 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe'))
  }
  add('C:\\Program Files\\Git\\bin\\bash.exe')
  add('C:\\Program Files\\Git\\usr\\bin\\bash.exe')
  add('C:\\Program Files (x86)\\Git\\bin\\bash.exe')
  const pathVal = env.PATH || env.Path || ''
  for (const dir of pathVal.split(';')) {
    const trimmedDir = dir.trim()
    if (!trimmedDir || /\\system32(?:\\|$)/i.test(trimmedDir)) continue
    add(join(trimmedDir, 'bash.exe'))
  }
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.F_OK)
      return candidate
    } catch {
      // best-effort: probe next candidate Git Bash path when current path is absent
    }
  }
  return null
}

export function buildBrokerLoginShellSpec(
  command: string,
  scrubbedEnv: Record<string, string>,
  opts?: { readonly platform?: NodeJS.Platform; readonly windowsBashPath?: string | null },
): { readonly argv: readonly string[]; readonly env: Record<string, string> } {
  const sanitizedEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(scrubbedEnv)) {
    if (SHELL_STRIPPED_ENV_KEYS.has(key)) continue
    sanitizedEnv[key] = value
  }
  const platform = opts?.platform ?? process.platform
  if (platform === 'win32') {
    const bashBin =
      opts?.windowsBashPath?.trim() ||
      sanitizedEnv.CLAUDE_CODE_GIT_BASH_PATH?.trim() ||
      sanitizedEnv.OPENCLAUDE_GIT_BASH_PATH?.trim() ||
      ''
    if (bashBin) {
      return {
        argv: [bashBin, '--noprofile', '--norc', '-c', command],
        env: sanitizedEnv,
      }
    }
    const comspec = sanitizedEnv.ComSpec?.trim() || 'cmd.exe'
    return {
      argv: [comspec, '/d', '/s', '/c', command],
      env: sanitizedEnv,
    }
  }
  const initPath = sanitizedEnv.PATH?.trim()
  return {
    argv: ['/bin/bash', '--noprofile', '--norc', '-c', LOGIN_SHELL_PATH_RESTORE_SCRIPT, '/bin/bash', command],
    env: initPath ? { ...sanitizedEnv, __OC_BROKER_INIT_PATH: initPath } : sanitizedEnv,
  }
}

export interface BrokerBashJobManagerOptions {
  readonly ephemeralIdleTtlMs?: number
  readonly ephemeralMaxLifetimeMs?: number
  readonly survivableStdioDir?: string | null
  readonly envId?: string
}

export interface BrokerBashResult {
  readonly kind:
    | 'finished' | 'running' | 'killed' | 'hard_timeout'
    | 'not_found' | 'busy' | 'spawn_error' | 'too_many_jobs'
  readonly jobId?: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly elapsedMs: number
  readonly cwd?: string
  readonly lifecycleClass?: JobLifecycleClass
  readonly truncated?: boolean
  readonly isError: boolean
  readonly text: string
}

export interface BrokerBashExecuteInput {
  readonly sessionKey: string
  readonly turnId?: string
  readonly leaseId?: string
  readonly command?: string
  readonly jobId?: string
  readonly action?: 'wait' | 'status' | 'kill'
  readonly cwd?: string
  readonly timeoutMs: number
  readonly killOnTimeout: boolean
  readonly lifecycleClass: JobLifecycleClass
  readonly env: Record<string, string>
  readonly signal: AbortSignal
  readonly onStdout?: (chunk: string) => void
  readonly onStderr?: (chunk: string) => void
}

interface BrokerJobMeta {
  readonly jobId: string
  readonly sessionKey: string
  readonly turnId?: string
  readonly leaseId?: string
  readonly registryLeaseId: string
  readonly cwd?: string
  readonly lifecycleClass: JobLifecycleClass
  readonly startedAtMs: number
  lastActivityAtMs: number
  pgid?: number
  startTimeTicks: number | null
  exited: boolean
  reaped: boolean
  finishedAtMs: number | null
  waiting: boolean
  closeWaiters: Array<() => void>
  detachAbortCleanup?: () => void
  streamDone?: Promise<void>
}

interface OutputSnapshot {
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
}

const KILLED_FALLBACK_SNAP: OutputSnapshot = {
  exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', truncated: false,
}

export function killJobGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid && child.pid > 0) {
    try {
      process.kill(-child.pid, sig)
      return
    } catch {
      // best-effort: process group may not exist or already exited; fall back to direct child.kill
    }
  }
  try {
    child.kill(sig)
  } catch {
    // best-effort: child process may already have exited before signal delivery
  }
}

function formatSections(header: string, stdout: string, stderr: string, footer?: string): string {
  const out = stdout.trimEnd()
  const err = stderr.trimEnd()
  return `${header}${out ? `\n${out}` : ''}${err ? `\n--- stderr ---\n${err}` : ''}${footer ? `\n---\n${footer}` : ''}`
}

function simpleErrorResult(
  kind: 'not_found' | 'busy' | 'spawn_error' | 'too_many_jobs',
  text: string,
  extra?: { readonly jobId?: string; readonly elapsedMs?: number },
): BrokerBashResult {
  return {
    kind,
    ...(extra?.jobId ? { jobId: extra.jobId } : {}),
    exitCode: null,
    signal: null,
    elapsedMs: extra?.elapsedMs ?? 0,
    isError: true,
    text,
  }
}

function waitJobMetaEvent(
  meta: BrokerJobMeta,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<'exited' | 'timeout' | 'aborted'> {
  return new Promise<'exited' | 'timeout' | 'aborted'>((resolveWait) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = (kind: 'exited' | 'timeout' | 'aborted') => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      const idx = meta.closeWaiters.indexOf(onClose)
      if (idx >= 0) meta.closeWaiters.splice(idx, 1)
      resolveWait(kind)
    }
    const onClose = () => done('exited')
    const onAbort = () => done('aborted')
    if (meta.exited || meta.reaped) return done('exited')
    if (signal.aborted) return done('aborted')
    meta.closeWaiters.push(onClose)
    signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => done('timeout'), timeoutMs)
    timer.unref()
  })
}

export class BrokerBashJobManager {
  readonly registry: ExecEnvJobRegistry
  private readonly jobs = new Map<string, BrokerJobMeta>()
  private readonly ephemeralIdleTtlMs: number
  private readonly ephemeralMaxLifetimeMs: number
  private nextSeq = 0

  constructor(private readonly clock: () => number, opts?: BrokerBashJobManagerOptions) {
    this.ephemeralIdleTtlMs = Math.max(1, Math.floor(opts?.ephemeralIdleTtlMs ?? EPHEMERAL_IDLE_TTL_MS))
    this.ephemeralMaxLifetimeMs = Math.max(1, Math.floor(opts?.ephemeralMaxLifetimeMs ?? EPHEMERAL_MAX_LIFETIME_MS))
    const survivableStdioDir =
      opts?.survivableStdioDir !== undefined
        ? opts.survivableStdioDir
        : join(tmpdir(), `oc-broker-bash-${process.pid}`)
    this.registry = new ExecEnvJobRegistry({
      maxOutputBytes: MAX_BASH_OUTPUT_BYTES,
      killGraceMs: KILL_GRACE_MS,
      clock: this.clock,
      envId: opts?.envId ?? 'tool-broker-runtime',
      survivableStdioDir,
      onJobStarted: (ev) => this.handleJobStarted(ev),
      onJobClosed: (ev) => this.handleJobClosed(ev),
    })
  }

  private handleJobStarted(ev: ExecEnvJobStartedEvent): void {
    const meta = this.jobs.get(ev.jobId)
    if (!meta) return
    meta.pgid = ev.pgid
    meta.startTimeTicks = ev.startTimeTicks
  }

  private handleJobClosed(ev: ExecEnvJobClosedEvent): void {
    const meta = this.jobs.get(ev.jobId)
    if (!meta || meta.exited) return
    meta.exited = true
    meta.finishedAtMs = Math.floor(this.clock())
    meta.detachAbortCleanup?.()
    meta.detachAbortCleanup = undefined
    for (const wake of meta.closeWaiters.splice(0, meta.closeWaiters.length)) wake()
    this.pruneFinishedJobs(meta.finishedAtMs)
  }

  activeRunningCount(): number {
    this.reapExpiredEphemeralJobs()
    let count = 0
    for (const meta of this.jobs.values()) {
      if (!meta.exited && !meta.reaped) count += 1
    }
    return count
  }

  private reapMatching(predicate: (meta: BrokerJobMeta) => boolean): number {
    let reaped = 0
    for (const [id, meta] of [...this.jobs]) {
      if (!predicate(meta)) continue
      this.forceReapJob(id, meta)
      reaped += 1
    }
    return reaped
  }

  reapExpiredEphemeralJobs(nowMs = Math.floor(this.clock())): number {
    return this.reapMatching(
      (m) =>
        !m.exited &&
        !m.reaped &&
        m.lifecycleClass === 'ephemeral_turn' &&
        ((!m.waiting && nowMs - m.lastActivityAtMs >= this.ephemeralIdleTtlMs) ||
          nowMs - m.startedAtMs >= this.ephemeralMaxLifetimeMs),
    )
  }

  private forceReapJob(id: string, meta: BrokerJobMeta): void {
    meta.detachAbortCleanup?.()
    meta.detachAbortCleanup = undefined
    meta.reaped = true
    this.jobs.delete(id)
    for (const wake of meta.closeWaiters.splice(0, meta.closeWaiters.length)) wake()
    if (meta.exited) {
      this.registry.pruneJob(id)
      return
    }
    if (meta.pgid && meta.pgid > 0) sendVerifiedGroupSignal(meta.pgid, null, meta.startTimeTicks, 'SIGKILL')
    void this.registry
      .killJob(id, 'SIGKILL')
      .then(() => {
        this.registry.pruneJob(id)
      })
      .catch(() => {
        // best-effort: process may already be reaped or exited during force reap
      })
  }

  pruneFinishedJobs(nowMs = Math.floor(this.clock())): number {
    let pruned = 0
    const finished: BrokerJobMeta[] = []
    for (const [id, meta] of [...this.jobs]) {
      if (!meta.exited) continue
      if (nowMs - (meta.finishedAtMs ?? meta.startedAtMs) >= FINISHED_JOB_TTL_MS) {
        this.jobs.delete(id)
        this.registry.pruneJob(id)
        pruned += 1
      } else {
        finished.push(meta)
      }
    }
    if (finished.length > MAX_FINISHED_JOBS) {
      finished.sort((a, b) => (a.finishedAtMs ?? a.startedAtMs) - (b.finishedAtMs ?? b.startedAtMs))
      for (const victim of finished.slice(0, finished.length - MAX_FINISHED_JOBS)) {
        this.jobs.delete(victim.jobId)
        this.registry.pruneJob(victim.jobId)
        pruned += 1
      }
    }
    return pruned
  }

  async execute(input: BrokerBashExecuteInput): Promise<BrokerBashResult> {
    if (input.jobId) {
      return this.continueJob({
        sessionKey: input.sessionKey,
        jobId: input.jobId,
        action: input.action ?? 'wait',
        timeoutMs: input.timeoutMs,
        killOnTimeout: input.killOnTimeout,
        signal: input.signal,
      })
    }
    return this.startAndWait(input)
  }

  private async startAndWait(input: BrokerBashExecuteInput): Promise<BrokerBashResult> {
    this.reapExpiredEphemeralJobs()
    this.pruneFinishedJobs()
    if (this.activeRunningCount() >= MAX_BASH_ACTIVE_JOBS) {
      return simpleErrorResult('too_many_jobs', `oc_bash: active job limit reached (${MAX_BASH_ACTIVE_JOBS})`)
    }
    const startedAtMs = Math.floor(this.clock())
    const meta: BrokerJobMeta = {
      jobId: `ocb_${++this.nextSeq}_${randomBytes(3).toString('hex')}`,
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      leaseId: input.leaseId,
      registryLeaseId: input.leaseId ?? input.sessionKey,
      cwd: input.cwd,
      lifecycleClass: input.lifecycleClass,
      startedAtMs,
      lastActivityAtMs: startedAtMs,
      startTimeTicks: null,
      exited: false,
      reaped: false,
      finishedAtMs: null,
      waiting: false,
      closeWaiters: [],
    }
    this.jobs.set(meta.jobId, meta)
    if (meta.lifecycleClass === 'ephemeral_turn') {
      const onAbort = () => {
        if (!meta.waiting && !meta.exited && !meta.reaped) this.forceReapJob(meta.jobId, meta)
      }
      input.signal.addEventListener('abort', onAbort, { once: true })
      meta.detachAbortCleanup = () => input.signal.removeEventListener('abort', onAbort)
    }

    const command = input.command ?? ''
    const scrubbedEnv = scrubToolBrokerEnv(input.env)
    const windowsBashPath =
      process.platform === 'win32' ? await findWindowsGitBashAsync(scrubbedEnv) : null
    const shellSpec = buildBrokerLoginShellSpec(command, scrubbedEnv, { windowsBashPath })
    let started: ExecEnvJobStartResult
    try {
      started = await this.registry.startJob({
        jobId: meta.jobId,
        leaseId: meta.registryLeaseId,
        sessionKey: input.sessionKey,
        lifecycleClass: input.lifecycleClass,
        label: command.slice(0, 120),
        command: [...shellSpec.argv],
        cwd: input.cwd,
        env: shellSpec.env,
        maxLifetimeMs: input.lifecycleClass === 'ephemeral_turn' ? this.ephemeralMaxLifetimeMs : undefined,
      })
    } catch (err) {
      meta.detachAbortCleanup?.()
      meta.detachAbortCleanup = undefined
      this.jobs.delete(meta.jobId)
      return simpleErrorResult('spawn_error', `oc_bash: 启动失败: ${err instanceof Error ? err.message : String(err)}`)
    }

    if (meta.reaped || this.jobs.get(meta.jobId) !== meta) {
      this.forceReapJob(meta.jobId, meta)
      return this.formatResult('killed', meta, { ...started, signal: started.signal ?? 'SIGKILL' })
    }
    if (input.onStdout || input.onStderr) {
      meta.streamDone = this.pumpOutputCallbacks(meta, input.onStdout, input.onStderr)
    }
    if (started.status !== 'running') {
      meta.exited = true
      meta.finishedAtMs ??= Math.floor(this.clock())
      meta.detachAbortCleanup?.()
      meta.detachAbortCleanup = undefined
      await this.finishAndPrune(meta)
      if (started.status === 'failed' && started.spawnError) {
        return simpleErrorResult('spawn_error', `oc_bash: 启动失败: ${started.spawnError}`)
      }
      return this.formatResult('finished', meta, started)
    }
    return this.waitForJob(meta, input.timeoutMs, input.killOnTimeout, input.signal)
  }

  private async pumpOutputCallbacks(
    meta: BrokerJobMeta,
    onStdout?: (chunk: string) => void,
    onStderr?: (chunk: string) => void,
  ): Promise<void> {
    try {
      for await (const delta of this.registry.streamOutput(meta.jobId)) {
        meta.lastActivityAtMs = Math.floor(this.clock())
        if (delta.stream === 'stdout') onStdout?.(delta.chunk)
        else onStderr?.(delta.chunk)
      }
    } catch {
      // best-effort: output stream ends when job is reaped or closed
    }
  }

  private async finishAndPrune(meta: BrokerJobMeta): Promise<void> {
    if (meta.streamDone) {
      await meta.streamDone.catch(() => {
        // best-effort: stream pump teardown already handles closed streams before prune
      })
    }
    this.jobs.delete(meta.jobId)
    this.registry.pruneJob(meta.jobId)
  }

  private async continueJob(input: {
    readonly sessionKey: string
    readonly jobId: string
    readonly action: 'wait' | 'status' | 'kill'
    readonly timeoutMs: number
    readonly killOnTimeout: boolean
    readonly signal: AbortSignal
  }): Promise<BrokerBashResult> {
    this.reapExpiredEphemeralJobs()
    this.pruneFinishedJobs()
    const meta = this.jobs.get(input.jobId)
    if (!meta || meta.reaped || meta.sessionKey !== input.sessionKey) {
      return simpleErrorResult('not_found', `oc_bash: 未找到任务 job_id=${input.jobId}`, { jobId: input.jobId })
    }
    meta.lastActivityAtMs = Math.floor(this.clock())
    if (input.action === 'status') return this.snapshotJob(meta)
    if (input.action === 'kill') return this.killJob(meta)
    if (meta.waiting) {
      return simpleErrorResult('busy', `oc_bash: 任务 job_id=${meta.jobId} 正在等待中`, {
        jobId: meta.jobId,
        elapsedMs: Math.max(0, Math.floor(this.clock()) - meta.startedAtMs),
      })
    }
    return this.waitForJob(meta, input.timeoutMs, input.killOnTimeout, input.signal)
  }

  private async waitForJob(
    meta: BrokerJobMeta,
    timeoutMs: number,
    killOnTimeout: boolean,
    signal: AbortSignal,
  ): Promise<BrokerBashResult> {
    if (meta.reaped) return this.formatResult('killed', meta, KILLED_FALLBACK_SNAP)
    if (meta.exited) return this.collectFinished(meta)
    meta.waiting = true
    try {
      const outcome = await waitJobMetaEvent(meta, timeoutMs, signal)
      if (meta.reaped) return this.formatResult('killed', meta, KILLED_FALLBACK_SNAP)
      if (outcome === 'exited' || meta.exited) return this.collectFinished(meta)
      if (outcome === 'aborted') {
        return meta.lifecycleClass === 'ephemeral_turn' ? await this.killJob(meta) : await this.snapshotJob(meta)
      }
      return killOnTimeout ? await this.hardTimeoutJob(meta, timeoutMs) : await this.snapshotJob(meta)
    } finally {
      meta.waiting = false
    }
  }

  private async readRegistrySnapshot(meta: BrokerJobMeta, action: 'status' | 'kill'): Promise<ExecEnvWaitJobResult | null> {
    try {
      return await this.registry.waitJob(meta.jobId, {
        leaseId: meta.registryLeaseId,
        action,
        stdoutCursor: 0,
        stderrCursor: 0,
      })
    } catch (err) {
      console.warn('[toolBrokerBashJobs] readRegistrySnapshot failed:', meta.jobId, err)
      return null
    }
  }

  private async hardTimeoutJob(meta: BrokerJobMeta, timeoutMs: number): Promise<BrokerBashResult> {
    const res = await this.readRegistrySnapshot(meta, 'kill')
    await this.finishAndPrune(meta)
    return this.formatResult('hard_timeout', meta, res ?? KILLED_FALLBACK_SNAP, timeoutMs)
  }

  private async snapshotJob(meta: BrokerJobMeta): Promise<BrokerBashResult> {
    if (meta.exited) return this.collectFinished(meta)
    const res = await this.readRegistrySnapshot(meta, 'status')
    if (!res) return this.formatResult('killed', meta, KILLED_FALLBACK_SNAP)
    if (res.status !== 'running') {
      meta.exited = true
      await this.finishAndPrune(meta)
      return this.formatResult('finished', meta, res)
    }
    return this.formatResult('running', meta, res)
  }

  private async collectFinished(meta: BrokerJobMeta): Promise<BrokerBashResult> {
    const res = await this.readRegistrySnapshot(meta, 'status')
    await this.finishAndPrune(meta)
    return res ? this.formatResult('finished', meta, res) : this.formatResult('killed', meta, KILLED_FALLBACK_SNAP)
  }

  private async killJob(meta: BrokerJobMeta): Promise<BrokerBashResult> {
    const res = await this.readRegistrySnapshot(meta, 'kill')
    await this.finishAndPrune(meta)
    return this.formatResult('killed', meta, res ?? KILLED_FALLBACK_SNAP)
  }

  private formatResult(
    kind: 'finished' | 'running' | 'killed' | 'hard_timeout',
    meta: BrokerJobMeta,
    snap: OutputSnapshot,
    timeoutMs?: number,
  ): BrokerBashResult {
    const elapsedMs = Math.max(0, Math.floor(this.clock()) - meta.startedAtMs)
    const exitBits = [`exit=${snap.exitCode ?? 'none'}`, ...(snap.signal ? [`signal=${snap.signal}`] : [])]
    const trunc = snap.truncated ? ['truncated'] : []
    const header =
      kind === 'running'
        ? [
            'status=running',
            `job_id=${meta.jobId}`,
            `elapsed_ms=${elapsedMs}`,
            ...(meta.lifecycleClass !== 'ephemeral_turn' ? [`lifecycle_class=${meta.lifecycleClass}`] : []),
            ...trunc,
          ].join(' ')
        : kind === 'killed'
          ? ['status=killed', `job_id=${meta.jobId}`, ...exitBits, `elapsed_ms=${elapsedMs}`, ...trunc].join(' ')
          : kind === 'hard_timeout'
            ? [...exitBits, `timed out after ${timeoutMs ?? 0}ms`, ...trunc].join(' ')
            : [...exitBits, ...trunc].join(' ')
    const footer =
      kind === 'running'
        ? `[oc_bash] 命令仍在运行（进度已保留，未强杀）。\n继续等待: oc_bash({"job_id":"${meta.jobId}","timeout_ms":600000})\n查看状态: oc_bash({"job_id":"${meta.jobId}","action":"status"})\n终止进程: oc_bash({"job_id":"${meta.jobId}","action":"kill"})`
        : undefined
    return {
      kind,
      jobId: meta.jobId,
      exitCode: kind === 'running' ? null : snap.exitCode,
      signal: kind === 'running' ? null : snap.signal,
      elapsedMs,
      cwd: meta.cwd,
      lifecycleClass: meta.lifecycleClass,
      truncated: snap.truncated,
      isError: kind === 'hard_timeout' || (kind === 'finished' && (snap.exitCode !== 0 || snap.signal !== null)),
      text: formatSections(header, snap.stdout, snap.stderr, footer),
    }
  }

  listActiveEphemeralTurnIds(sessionKey: string): string[] {
    const turnIds = new Set<string>()
    for (const meta of this.jobs.values()) {
      if (!meta.exited && !meta.reaped && meta.sessionKey === sessionKey && meta.lifecycleClass === 'ephemeral_turn' && meta.turnId) {
        turnIds.add(meta.turnId)
      }
    }
    return [...turnIds]
  }

  reapTurn(sessionKey: string, turnId: string): number {
    return this.reapMatching(
      (m) => m.sessionKey === sessionKey && m.turnId === turnId && m.lifecycleClass === 'ephemeral_turn',
    )
  }

  reapLease(leaseId: string): number {
    return this.reapMatching((m) => m.leaseId === leaseId && m.lifecycleClass === 'ephemeral_turn')
  }

  reapSession(sessionKey: string, opts?: { readonly includeSurvivors?: boolean }): void {
    this.reapMatching(
      (m) => m.sessionKey === sessionKey && (opts?.includeSurvivors === true || m.lifecycleClass === 'ephemeral_turn'),
    )
  }

  disposeAll(): void {
    for (const meta of this.jobs.values()) {
      meta.detachAbortCleanup?.()
      meta.detachAbortCleanup = undefined
      meta.reaped = true
      for (const wake of meta.closeWaiters.splice(0, meta.closeWaiters.length)) wake()
    }
    this.jobs.clear()
    this.registry.shutdownSync()
  }
}
