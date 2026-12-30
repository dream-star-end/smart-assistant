/**
 * OCV5-915 P3-2 — Default Local MCP Tool Handlers for `GatewayToolBrokerRuntime` (`rt-misc` rank 2).
 *
 * Enforces Steward S2: every local MCP tool (`oc_bash`, `oc_read`, `oc_grep`, `oc_glob`,
 * `oc_find`, `oc_tree`) resolves default `cwd` and relative `cwd`/`path` arguments strictly
 * against the authoritative turn/session `workspaceCwd`, never leaking Gateway's `process.cwd()`.
 * Zero syncIo / process.env / emptyCatch / typeEscape.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access, lstat, mkdir, readdir, readFile, readlink, realpath, rename, symlink, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { EXPERIENCE_DEFAULTS, type JobLifecycleClass } from '@openclaude/protocol'
import { ToolBrokerPolicyError, readProcStartTimeTicksAsync, sendVerifiedGroupSignalAsync, type CowDiffManifest, type CowSandboxToolRunner, type ExecuteSandboxedToolCallResult, type RegisteredToolDefinition, type ToolBrokerOcpBoundedReceipt, type ToolExecutionContext } from './execEnv/index.js'
import { killJobGroup, type BrokerBashJobManager, type BrokerBashResult } from './toolBrokerBashJobs.js'

import {
  ActiveTurnKeepaliveRegistry,
  ALLOWED_BROKER_TOOL_ENV_KEYS,
  buildDefaultBrokerToolEnv,
  buildScrubbedSessionToolEnv,
  CallScopedOwnerMap,
  DEFAULT_BROKER_TOOL_PATH,
  DEFAULT_TURN_KEEPALIVE_INTERVAL_MS,
  normalizeSafeAbsolutePath,
  normalizeValidGatewayPort,
  PLATFORM_CURRENT_BIN,
  SAFE_HOST_PATH_DIR_RE,
  TurnRuntimeEnvRegistry,
  type BoundRuntimeVerificationResult,
  type BoundSystemHelpAttempt,
  type GatewayPortAuthority,
  type TurnBrokerRuntimeEnv,
} from './toolBrokerTurnEnv.js'

export {
  ActiveTurnKeepaliveRegistry,
  ALLOWED_BROKER_TOOL_ENV_KEYS,
  buildDefaultBrokerToolEnv,
  buildScrubbedSessionToolEnv,
  CallScopedOwnerMap,
  DEFAULT_BROKER_TOOL_PATH,
  DEFAULT_TURN_KEEPALIVE_INTERVAL_MS,
  normalizeSafeAbsolutePath,
  normalizeValidGatewayPort,
  TurnRuntimeEnvRegistry,
  type BoundRuntimeVerificationResult,
  type BoundSystemHelpAttempt,
  type GatewayPortAuthority,
  type TurnBrokerRuntimeEnv,
}

const MAX_LOCAL_TOOL_OUTPUT_BYTES = 1024 * 1024
const VALID_LIFECYCLE_CLASSES: ReadonlySet<string> = new Set([
  'ephemeral_turn',
  'managed_job',
  'daemon_service',
])

export function resolveBrokerWorkspacePath(
  rawPath: unknown,
  workspaceCwd: string | undefined,
): string | undefined {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (trimmed.length > 0) {
    return workspaceCwd ? resolve(workspaceCwd, trimmed) : trimmed
  }
  return workspaceCwd
}

function appendCappedBytes(chunk: Buffer, arr: Buffer[], cur: number): number {
  if (cur >= MAX_LOCAL_TOOL_OUTPUT_BYTES) return cur
  const room = MAX_LOCAL_TOOL_OUTPUT_BYTES - cur
  const slice = chunk.byteLength <= room ? chunk : chunk.subarray(0, room)
  arr.push(slice)
  return cur + slice.byteLength
}

const LOCAL_SPAWN_KILL_GRACE_MS = 500
const LOCAL_SPAWN_CLOSE_DRAIN_MS = 500

async function runSpawnCaptured(
  bin: string,
  args: readonly string[],
  opts: {
    readonly cwd?: string
    readonly env: Record<string, string>
    readonly signal: AbortSignal
    readonly timeoutMs: number
    readonly killGraceMs?: number
    readonly closeDrainMs?: number
    readonly onStdout?: (chunk: string) => void
    readonly onStderr?: (chunk: string) => void
  },
): Promise<{
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
  readonly signal: string | null
}> {
  if (opts.signal.aborted) {
    throw new Error(String(opts.signal.reason ?? 'TOOL_CALL_CANCELLED'))
  }
  const killGraceMs = Math.max(20, Math.floor(opts.killGraceMs ?? LOCAL_SPAWN_KILL_GRACE_MS))
  const closeDrainMs = Math.max(20, Math.floor(opts.closeDrainMs ?? LOCAL_SPAWN_CLOSE_DRAIN_MS))
  return await new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let terminating = false
    let terminationReason: string | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let drainTimer: ReturnType<typeof setTimeout> | null = null
    const clearAllTimers = () => {
      if (timer) { clearTimeout(timer); timer = null }
      if (killTimer) { clearTimeout(killTimer); killTimer = null }
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null }
    }
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearAllTimers()
      opts.signal.removeEventListener('abort', onAbort)
      fn()
    }
    let child: ChildProcess
    try {
      child = spawn(bin, [...args], {
        cwd: opts.cwd,
        env: opts.env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      rejectPromise(err instanceof Error ? err : new Error(String(err)))
      return
    }
    const pgid = child.pid
    const ticksPromise: Promise<number | null> =
      pgid && pgid > 1
        ? readProcStartTimeTicksAsync(pgid).catch(() => null)
        : Promise.resolve(null)
    const signalVerifiedGroup = async (sig: NodeJS.Signals) => {
      const ticks = await ticksPromise
      if (pgid && pgid > 1) {
        await sendVerifiedGroupSignalAsync(pgid, child, ticks, sig)
        return
      }
      killJobGroup(child, sig)
    }
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    child.stdout?.on('data', (chunk: Buffer) => {
      outBytes = appendCappedBytes(chunk, outChunks, outBytes)
      opts.onStdout?.(chunk.toString('utf8'))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      errBytes = appendCappedBytes(chunk, errChunks, errBytes)
      opts.onStderr?.(chunk.toString('utf8'))
    })
    const terminate = (reason: string) => {
      if (settled || terminating) return
      terminating = true
      terminationReason = reason
      if (timer) { clearTimeout(timer); timer = null }
      opts.signal.removeEventListener('abort', onAbort)
      void signalVerifiedGroup('SIGTERM').catch(() => {
        // best-effort: child process group may already have exited before SIGTERM
      })
      killTimer = setTimeout(() => {
        killTimer = null
        if (settled) return
        void signalVerifiedGroup('SIGKILL').catch(() => {
          // best-effort: child process group may already have exited before SIGKILL
        })
        drainTimer = setTimeout(() => {
          drainTimer = null
          if (settled) return
          child.stdout?.destroy()
          child.stderr?.destroy()
          try {
            child.unref()
          } catch {
            // best-effort: child handle may already be unreffed or closed
          }
          finish(() => rejectPromise(new Error(reason)))
        }, closeDrainMs)
        drainTimer.unref()
      }, killGraceMs)
      killTimer.unref()
    }
    const onAbort = () => {
      const reason = opts.signal.reason
      terminate(reason instanceof Error ? reason.message : String(reason ?? 'TOOL_CALL_CANCELLED'))
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => terminate(`TOOL_CALL_TIMEOUT:${opts.timeoutMs}ms`), opts.timeoutMs)
    timer.unref()
    child.on('error', (err) => {
      finish(() => rejectPromise(err))
    })
    child.on('close', (code, sig) => {
      if (terminating) {
        void signalVerifiedGroup('SIGKILL').catch(() => {
          // best-effort: ensure no sibling members linger in the terminated process group
        })
        finish(() => rejectPromise(new Error(terminationReason ?? 'TOOL_CALL_CANCELLED')))
        return
      }
      finish(() =>
        resolvePromise({
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          exitCode: code,
          signal: sig,
        }),
      )
    })
  })
}

async function walkDirectoryEntries(
  rootDir: string,
  maxDepth: number,
  maxEntries: number,
): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || out.length >= maxEntries) return
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (out.length >= maxEntries) break
      if (ent.name === '.git' || ent.name === 'node_modules') continue
      const full = join(dir, ent.name)
      out.push(ent.isDirectory() ? `${relative(rootDir, full)}/` : relative(rootDir, full))
      if (ent.isDirectory() && !ent.isSymbolicLink() && depth < maxDepth) {
        await walk(full, depth + 1)
      }
    }
  }
  await walk(rootDir, 0)
  return out
}

export type CowSandboxHotpathMode = 'off' | 'shadow' | 'auto' | 'enforce'
export type CowSandboxHotpathStatKey = 'attempted' | 'sandboxExecuted' | 'shadowVerified' | 'fallbackToHost' | 'errors'
export interface CowSandboxHotpathStats {
  readonly mode: CowSandboxHotpathMode
  readonly attempted: number
  readonly sandboxExecuted: number
  readonly shadowVerified: number
  readonly fallbackToHost: number
  readonly errors: number
}
export interface TurnCowSandboxBinding {
  readonly runner?: CowSandboxToolRunner
  readonly issueCapabilityToken: (toolName: string, action?: string) => {
    readonly token: string
    readonly leaseEpoch: string
    readonly leaseId: string
    readonly capabilityRef: string
  }
  readonly verifyShadowToken: (token: string, leaseEpoch: string, leaseId: string) => boolean
}
export type CowSandboxBashResult = BrokerBashResult & {
  readonly sandboxed?: boolean
  readonly stdoutReceipt?: ToolBrokerOcpBoundedReceipt
  readonly stderrReceipt?: ToolBrokerOcpBoundedReceipt
  readonly manifest?: CowDiffManifest
}
const HOST_BRIDGE_CMD_RE = /(?:^|[\s;|&(`/])host(?:\s|$)/
export function parseCowSandboxHotpathMode(raw: unknown): CowSandboxHotpathMode | undefined {
  if (typeof raw !== 'string') return undefined
  const v = raw.trim().toLowerCase()
  return v === 'off' || v === 'shadow' || v === 'auto' || v === 'enforce' ? v : undefined
}
export interface BrokerLocalToolsDeps {
  readonly registerTool: (def: RegisteredToolDefinition) => void
  readonly bashJobs: BrokerBashJobManager
  readonly baseToolEnv: Readonly<Record<string, string | undefined>>
  readonly homeDir?: string
  readonly hostBin?: string | null
  readonly resolveWorkspaceCwd: (ctx: ToolExecutionContext) => string | undefined
  readonly resolveTurnEnv?: (ctx: ToolExecutionContext) => TurnBrokerRuntimeEnv | undefined
  readonly resolveGatewayPort?: () => number | undefined
  readonly cowSandboxMode?: CowSandboxHotpathMode | (() => CowSandboxHotpathMode)
  readonly resolveCowSandboxRunner?: (ctx: ToolExecutionContext) => TurnCowSandboxBinding | undefined
  readonly recordCowSandboxStat?: (event: CowSandboxHotpathStatKey) => void
  readonly onCowSandboxShadowProbe?: (telemetry: {
    readonly sessionKey: string; readonly turnId: string; readonly callId: string
    readonly verified: boolean; readonly capabilityRef?: string
  }) => void
}

/**
 * OCV5-974: Expose ONLY the probed selfhost `host` wrapper via a private `0700`
 * single-symlink directory (never adding `~/.local/bin` where user shims could
 * shadow system binaries). Returns null on commercial / non-admin containers.
 */
export async function ensureBrokerHostPathDir(
  homeDir: string | undefined,
  hostBin: string | null | undefined,
): Promise<string | null> {
  const trimmedHome = homeDir?.trim()
  const trimmedBin = hostBin?.trim()
  if (!trimmedHome || !trimmedBin || !isAbsolute(trimmedHome) || !isAbsolute(trimmedBin)) return null
  const dir = join(trimmedHome, 'tool-broker-runtime', 'host-bin')
  if (!SAFE_HOST_PATH_DIR_RE.test(dir) || !SAFE_HOST_PATH_DIR_RE.test(trimmedBin)) return null
  try {
    await access(trimmedBin, fsConstants.X_OK)
  } catch {
    // best-effort: a missing or non-executable host bridge is optional
    return null
  }
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const linkPath = join(dir, 'host')
    try {
      if ((await readlink(linkPath)) === trimmedBin) return dir
    } catch {
      // best-effort: a first launch has no previous link to reuse
    }
    const tmpLink = join(dir, `.host.tmp.${randomBytes(6).toString('hex')}`)
    await symlink(trimmedBin, tmpLink)
    try {
      await rename(tmpLink, linkPath)
    } catch (err) {
      await unlink(tmpLink).catch(() => { /* best-effort: preserve the original rename failure */ })
      throw err
    }
    return dir
  } catch {
    // best-effort: omit the optional host path when projection is unavailable
    return null
  }
}

export function injectHostPathDir(
  pathValue: string | undefined,
  hostPathDir: string | null,
): string | undefined {
  if (!hostPathDir) return pathValue
  const parts = (pathValue ?? '').split(':').filter((part) => part.length > 0)
  if (parts.includes(hostPathDir)) return pathValue
  if (parts[0] === PLATFORM_CURRENT_BIN) {
    return [parts[0], hostPathDir, ...parts.slice(1)].join(':')
  }
  return [hostPathDir, ...parts].join(':')
}

function clampBrokerInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  return Math.max(min, Math.min(max, Math.floor(val)))
}

function formatCowSandboxBashResult(
  sandboxRes: Extract<ExecuteSandboxedToolCallResult, { readonly ok: true }>,
  cwd: string,
  lifecycleClass: JobLifecycleClass,
  elapsedMs: number,
): CowSandboxBashResult {
  const truncated = sandboxRes.stdoutReceipt.truncated || sandboxRes.stderrReceipt.truncated
  const header = `exit=${sandboxRes.exitCode}${truncated ? ' truncated' : ''}`
  const out = sandboxRes.stdout.trimEnd()
  const errText = sandboxRes.stderr.trimEnd()
  const refs: string[] = []
  if (sandboxRes.stdoutReceipt.truncated) refs.push(`stdout=${sandboxRes.stdoutReceipt.artifactRef}`)
  if (sandboxRes.stderrReceipt.truncated) refs.push(`stderr=${sandboxRes.stderrReceipt.artifactRef}`)
  const footer = refs.length > 0 ? `[ocp05:artifact_ref] ${refs.join(' ')}` : undefined
  return {
    kind: 'finished',
    exitCode: sandboxRes.exitCode,
    signal: null,
    elapsedMs,
    cwd,
    lifecycleClass,
    truncated,
    isError: sandboxRes.exitCode !== 0,
    text: `${header}${out ? `\n${out}` : ''}${errText ? `\n--- stderr ---\n${errText}` : ''}${footer ? `\n---\n${footer}` : ''}`,
    sandboxed: true,
    stdoutReceipt: sandboxRes.stdoutReceipt,
    stderrReceipt: sandboxRes.stderrReceipt,
    manifest: sandboxRes.manifest,
  }
}

function runCowSandboxShadowProbe(
  deps: BrokerLocalToolsDeps,
  ctx: ToolExecutionContext,
  binding: TurnCowSandboxBinding | undefined,
): null {
  try {
    if (!binding) { deps.recordCowSandboxStat?.('errors'); return null }
    const issued = binding.issueCapabilityToken('oc_bash', 'exec')
    const verified = binding.verifyShadowToken(issued.token, issued.leaseEpoch, issued.leaseId)
    deps.recordCowSandboxStat?.(verified ? 'shadowVerified' : 'errors')
    deps.onCowSandboxShadowProbe?.({
      sessionKey: ctx.sessionKey, turnId: ctx.turnId, callId: ctx.callId, verified, capabilityRef: issued.capabilityRef,
    })
  } catch {
    // best-effort: shadow probes are diagnostic; count the failure below
    deps.recordCowSandboxStat?.('errors')
  }
  return null
}

async function resolveCowSandboxWorkspace(
  mode: 'auto' | 'enforce',
  cwd: string | undefined,
  deps: BrokerLocalToolsDeps,
): Promise<string | null> {
  if (!cwd) {
    if (mode === 'auto') { deps.recordCowSandboxStat?.('fallbackToHost'); return null }
    deps.recordCowSandboxStat?.('errors')
    throw new ToolBrokerPolicyError('COW_SANDBOX_WORKSPACE_REQUIRED', 'oc_bash in enforce mode requires a resolved workspace directory')
  }
  try {
    return await realpath(cwd)
  } catch (err) {
    if (mode === 'auto') { deps.recordCowSandboxStat?.('fallbackToHost'); return null }
    deps.recordCowSandboxStat?.('errors')
    throw err
  }
}

async function invokeCowSandboxBash(
  deps: BrokerLocalToolsDeps,
  ctx: ToolExecutionContext,
  mode: 'auto' | 'enforce',
  binding: TurnCowSandboxBinding,
  workspaceDir: string,
  input: { readonly command: string; readonly timeoutMs: number; readonly lifecycleClass: JobLifecycleClass },
): Promise<CowSandboxBashResult | null> {
  const issued = binding.issueCapabilityToken('oc_bash', 'exec')
  const startedAtMs = Date.now()
  let sandboxRes: ExecuteSandboxedToolCallResult
  try {
    sandboxRes = await binding.runner!.executeSandboxedToolCall({
      token: issued.token, leaseEpoch: issued.leaseEpoch, expectedTool: 'oc_bash', expectedAction: 'exec',
      expectedSub: ctx.sessionKey, expectedProcessId: issued.leaseId, workspaceDir,
      command: '/bin/bash', args: ['--noprofile', '--norc', '-c', input.command],
      sandboxLimits: { timeoutMs: input.timeoutMs },
      artifactMeta: { sessionKey: ctx.sessionKey, turnId: ctx.turnId, callId: ctx.callId },
    })
  } catch (err) {
    if (!ctx.signal.aborted && mode === 'auto') { deps.recordCowSandboxStat?.('fallbackToHost'); return null }
    deps.recordCowSandboxStat?.('errors')
    throw err
  }
  if (!sandboxRes.ok) {
    deps.recordCowSandboxStat?.('errors')
    throw new ToolBrokerPolicyError(sandboxRes.errorCode, sandboxRes.reason)
  }
  deps.recordCowSandboxStat?.('sandboxExecuted')
  if (sandboxRes.stdout) ctx.emitStdout?.(sandboxRes.stdout)
  if (sandboxRes.stderr) ctx.emitStderr?.(sandboxRes.stderr)
  return formatCowSandboxBashResult(sandboxRes, workspaceDir, input.lifecycleClass, Math.max(0, Date.now() - startedAtMs))
}

async function maybeExecuteBashInCowSandbox(
  deps: BrokerLocalToolsDeps,
  ctx: ToolExecutionContext,
  input: {
    readonly command: string
    readonly jobId: string
    readonly cwd: string | undefined
    readonly timeoutMs: number
    readonly lifecycleClass: JobLifecycleClass
  },
): Promise<CowSandboxBashResult | null> {
  const mode = typeof deps.cowSandboxMode === 'function' ? deps.cowSandboxMode() : (deps.cowSandboxMode ?? 'off')
  if (mode === 'off' || !input.command || input.jobId) return null
  deps.recordCowSandboxStat?.('attempted')
  const binding = deps.resolveCowSandboxRunner?.(ctx)
  if (mode === 'shadow') return runCowSandboxShadowProbe(deps, ctx, binding)
  if (ctx.signal.aborted) throw new Error(String(ctx.signal.reason ?? 'TOOL_CALL_CANCELLED'))
  if (mode === 'auto' && (input.lifecycleClass !== 'ephemeral_turn' || (deps.hostBin && HOST_BRIDGE_CMD_RE.test(input.command)))) {
    deps.recordCowSandboxStat?.('fallbackToHost')
    return null
  }
  const canonicalWorkspaceDir = await resolveCowSandboxWorkspace(mode, input.cwd, deps)
  if (!canonicalWorkspaceDir) return null
  if (!binding?.runner) {
    if (mode === 'auto') { deps.recordCowSandboxStat?.('fallbackToHost'); return null }
    deps.recordCowSandboxStat?.('errors')
    throw new ToolBrokerPolicyError('COW_SANDBOX_RUNNER_UNAVAILABLE', 'CoW sandbox runner is not configured')
  }
  return await invokeCowSandboxBash(deps, ctx, mode, binding, canonicalWorkspaceDir, input)
}

function buildOcBashTool(deps: BrokerLocalToolsDeps): RegisteredToolDefinition {
  return {
    canonicalName: 'oc_bash',
    description: 'Broker-governed resumable shell command execution with scrubbed broker env',
    readOnly: false,
    isShell: true,
    handler: async (args, ctx) => {
      const command = typeof args.command === 'string' ? args.command.trim() : ''
      const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : ''
      if (!command && !jobId) throw new Error('oc_bash: command or job_id is required')
      const rawAction = typeof args.action === 'string' ? args.action.trim() : 'wait'
      const action: 'wait' | 'status' | 'kill' =
        rawAction === 'status' || rawAction === 'kill' ? rawAction : 'wait'
      const cwd = resolveBrokerWorkspacePath(args.cwd, deps.resolveWorkspaceCwd(ctx))
      const timeoutMs = clampBrokerInt(args.timeout_ms, 60_000, 50, 600_000)
      const rawLc = typeof args.lifecycle_class === 'string' ? args.lifecycle_class.trim() : ''
      const lifecycleClass: JobLifecycleClass = VALID_LIFECYCLE_CLASSES.has(rawLc)
        ? (rawLc as JobLifecycleClass)
        : 'ephemeral_turn'
      const turnEnv = deps.resolveTurnEnv?.(ctx)
      const effectiveGatewayPort =
        normalizeValidGatewayPort(turnEnv?.gatewayPort) ??
        normalizeValidGatewayPort(deps.resolveGatewayPort?.())
      const effectiveSystemHelpContextFile =
        lifecycleClass === 'ephemeral_turn' ? turnEnv?.systemHelpContextFile : undefined
      const env = buildScrubbedSessionToolEnv(deps.baseToolEnv, ctx.sessionKey, {
        ...(effectiveSystemHelpContextFile
          ? { systemHelpContextFile: effectiveSystemHelpContextFile }
          : {}),
        ...(effectiveGatewayPort !== undefined ? { gatewayPort: effectiveGatewayPort } : {}),
      })
      if (command && deps.hostBin) {
        const hostPathDir = await ensureBrokerHostPathDir(deps.homeDir, deps.hostBin)
        const nextPath = injectHostPathDir(env.PATH, hostPathDir)
        if (nextPath) env.PATH = nextPath
      }
      const sandboxed = await maybeExecuteBashInCowSandbox(deps, ctx, {
        command, jobId, cwd, timeoutMs, lifecycleClass,
      })
      if (sandboxed) return sandboxed
      return await deps.bashJobs.execute({
        sessionKey: ctx.sessionKey,
        turnId: ctx.turnId,
        leaseId: ctx.leaseId,
        ...(command ? { command } : {}),
        ...(jobId ? { jobId } : {}),
        action,
        cwd,
        timeoutMs,
        killOnTimeout: args.kill_on_timeout === true,
        lifecycleClass,
        env,
        signal: ctx.signal,
        onStdout: ctx.emitStdout,
        onStderr: ctx.emitStderr,
      })
    },
  }
}

function buildOcReadTool(deps: BrokerLocalToolsDeps): RegisteredToolDefinition {
  return {
    canonicalName: 'oc_read',
    description: 'Broker-governed file read',
    readOnly: true,
    handler: async (args, ctx) => {
      const rawTarget = typeof args.path === 'string' ? args.path.trim() : ''
      if (!rawTarget) throw new Error('oc_read: path is required')
      const target = resolveBrokerWorkspacePath(rawTarget, deps.resolveWorkspaceCwd(ctx)) ?? rawTarget
      const st = await lstat(target)
      if (!st.isFile() || st.isSymbolicLink()) throw new Error('oc_read: not a regular file')
      return await readFile(target, 'utf8')
    },
  }
}

async function runBrokerRg(
  argv: readonly string[],
  deps: BrokerLocalToolsDeps,
  ctx: ToolExecutionContext,
): Promise<string | null> {
  const res = await runSpawnCaptured('rg', argv, {
    cwd: deps.resolveWorkspaceCwd(ctx),
    env: buildScrubbedSessionToolEnv(deps.baseToolEnv, ctx.sessionKey),
    signal: ctx.signal,
    timeoutMs: 60_000,
  })
  if (res.exitCode === 1) return null
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || `rg exit=${res.exitCode ?? 'none'}`).trim())
  }
  return res.stdout.trimEnd()
}

function buildOcGrepTool(deps: BrokerLocalToolsDeps): RegisteredToolDefinition {
  return {
    canonicalName: 'oc_grep',
    description: 'Broker-governed ripgrep content search',
    readOnly: true,
    handler: async (args, ctx) => {
      const pattern = typeof args.pattern === 'string' ? args.pattern : ''
      if (!pattern) throw new Error('oc_grep: pattern is required')
      const maxMatches = clampBrokerInt(args.max_matches, EXPERIENCE_DEFAULTS.grepDefault.value, 1, EXPERIENCE_DEFAULTS.grepMax.value)
      const argv = ['--line-number', '--no-heading', '--color', 'never', '--max-count', String(maxMatches)]
      if (typeof args.glob === 'string' && args.glob.trim()) argv.push('--glob', args.glob.trim())
      argv.push('--', pattern)
      const resolved = resolveBrokerWorkspacePath(args.path, deps.resolveWorkspaceCwd(ctx))
      if (typeof args.path === 'string' && args.path.trim() && resolved) argv.push(resolved)
      const stdout = await runBrokerRg(argv, deps, ctx)
      return stdout || 'no matches'
    },
  }
}

function buildOcGlobTool(deps: BrokerLocalToolsDeps): RegisteredToolDefinition {
  return {
    canonicalName: 'oc_glob',
    description: 'Broker-governed ripgrep file glob',
    readOnly: true,
    handler: async (args, ctx) => {
      const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : ''
      if (!pattern) throw new Error('oc_glob: pattern is required')
      const maxResults = clampBrokerInt(args.max_results, EXPERIENCE_DEFAULTS.globDefault.value, 1, EXPERIENCE_DEFAULTS.globMax.value)
      const argv = ['--files', '--hidden', '--iglob', pattern, '--glob', '!.git/**', '--color', 'never']
      const resolved = resolveBrokerWorkspacePath(args.path, deps.resolveWorkspaceCwd(ctx))
      if (typeof args.path === 'string' && args.path.trim() && resolved) argv.push('--', resolved)
      const stdout = await runBrokerRg(argv, deps, ctx)
      if (!stdout) return 'no matches'
      const lines = stdout.split('\n').filter(Boolean)
      return lines.length > maxResults
        ? `${lines.slice(0, maxResults).join('\n')}\n[truncated]`
        : lines.join('\n') || 'no matches'
    },
  }
}

function buildOcFindTool(deps: BrokerLocalToolsDeps): RegisteredToolDefinition {
  return {
    canonicalName: 'oc_find',
    description: 'Broker-governed recursive file discovery',
    readOnly: true,
    handler: async (args, ctx) => {
      const rootDir = resolve(resolveBrokerWorkspacePath(args.path, deps.resolveWorkspaceCwd(ctx)) ?? '.')
      const maxDepth = clampBrokerInt(args.max_depth, 4, 0, 8)
      const maxResults = clampBrokerInt(args.max_results, 200, 1, 500)
      return (await walkDirectoryEntries(rootDir, maxDepth, maxResults)).join('\n') || 'no matches'
    },
  }
}

function buildOcTreeTool(deps: BrokerLocalToolsDeps): RegisteredToolDefinition {
  return {
    canonicalName: 'oc_tree',
    description: 'Broker-governed workspace tree listing',
    readOnly: true,
    handler: async (args, ctx) => {
      const rootDir = resolve(resolveBrokerWorkspacePath(args.path, deps.resolveWorkspaceCwd(ctx)) ?? '.')
      const maxDepth = clampBrokerInt(args.max_depth, 3, 0, 6)
      return (await walkDirectoryEntries(rootDir, maxDepth, 250)).join('\n') || '(empty)'
    },
  }
}

export function registerDefaultBrokerLocalTools(deps: BrokerLocalToolsDeps): void {
  deps.registerTool(buildOcBashTool(deps))
  deps.registerTool(buildOcReadTool(deps))
  deps.registerTool(buildOcGrepTool(deps))
  deps.registerTool(buildOcGlobTool(deps))
  deps.registerTool(buildOcFindTool(deps))
  deps.registerTool(buildOcTreeTool(deps))
}
