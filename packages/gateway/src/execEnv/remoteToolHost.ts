/**
 * UID-local tool-only MCP client. Fixed entry point, no model or credential transport.
 * Lives in `rt-exec-env` (rank 0) with zero `syncIo`, zero `R3-env`, and zero subdomain crossings.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { open, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import {
  DesktopNodeToolHost,
  isDesktopExecEnvEnabled,
  type DesktopNodeToolHostOptions,
} from './desktopNodeToolHost.js'
import type { Cc5HostProfile, Cc5HostTool } from './remoteToolCatalog.js'
import {
  CC5_TOOLHOST_CALL_TIMEOUT_MS,
  CC5_TOOL_RESULT_MAX_BYTES,
  type Cc5ToolResult,
  assertCc5ToolResult,
  boundCc5ToolResult,
} from './remoteToolPrimitives.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.remote_tool_host', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/
const INIT_TIMEOUT_MS = reg('gateway.remote_tool_host.init_timeout_ms', 90000, 'ms', 'Startup tools/list handshake timeout for UID-local RemoteToolHost')
// The supervisor first reaps the leader and adopted descendants, then fsyncs
// the proof AND its parent. Under cutover load this outlives the old 4s race.
// Bound the caller, not the supervisor: a late exit can still prove this stop.
const STOP_PROOF_TIMEOUT_MS = reg('gateway.remote_tool_host.stop_proof_timeout_ms', 12_000, 'ms', 'Caller wait cap for supervisor stop-proof fsync under cutover load')
/** tools/list and large image/file tool results can exceed 2 MiB; match v4 line bound. */
const MAX_LINE_BYTES = reg('gateway.remote_tool_host.max_line_bytes', 24 * 1024 * 1024, 'bytes', 'NDJSON stdio frame line cap matching v4 large image/file tool results', 'L0_physical')
const MAX_INFLIGHT_REQUESTS = reg('gateway.remote_tool_host.max_inflight_requests', 16, 'requests', 'Max concurrent pending RPC requests to UID-local tool host', 'L2_budget', 'backpressure')
const MAX_CANCELLED_IDS = reg('gateway.remote_tool_host.max_cancelled_ids', 512, 'ids', 'Bounded set size for tracked cancelled toolUseIds per tool host instance', 'L0_physical')

interface PendingRpcRequest {
  readonly id: number
  readonly method: string
  readonly toolUseId?: string
  readonly resolve: (value: Record<string, unknown>) => void
  readonly reject: (error: Error) => void
  readonly cleanup: () => void
}

/**
 * Builds the child tool-host environment from an explicit caller-supplied `source`.
 * Strips `NODE_OPTIONS` so ambient preload hooks cannot rewrite the child runtime.
 */
export function buildToolHostChildEnv(source: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' }
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && key !== 'NODE_OPTIONS') env[key] = value
  }
  const explicitBashDefault = env.BASH_DEFAULT_TIMEOUT_MS?.trim()
  return {
    ...env,
    // Native Bash can be asked to resume a delegated job after its MCP wait.
    OC_CC5_TOOL_CALL_TIMEOUT_MS: String(CC5_TOOLHOST_CALL_TIMEOUT_MS),
    BASH_DEFAULT_TIMEOUT_MS:
      explicitBashDefault && explicitBashDefault.length > 0 ? explicitBashDefault : '600000',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  }
}

export const DEFAULT_TOOLHOST_SUPERVISOR_PATH = fileURLToPath(
  new URL('../../../../scripts/agent-remote/cc5-toolhost-supervisor.py', import.meta.url),
)

const BLOCKED_ENV_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
])

interface SupervisorExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly witnessed?: boolean
}

/** Subscribe at spawn (also for standby). Never treat EOF or a disk file alone
 * as authority after an abnormal exit. The independent reaper owns fd 3 until
 * it has reached ECHILD and durably published this exact lifecycle's proof. */
export function observeSupervisorExit(
  child: ChildProcessWithoutNullStreams,
  lifecycleId: string,
): Promise<SupervisorExit> {
  const expected = Buffer.from(`${child.pid}:${lifecycleId}`)
  const witness = new Promise<boolean>((resolve) => {
    const stream = child.stdio[3]
    if (!stream || !('read' in stream)) return resolve(false)
    let offset = 0
    stream.on('data', (chunk: Buffer) => {
      if (!expected.subarray(offset, offset + chunk.length).equals(chunk)) resolve(false)
      offset += chunk.length
    })
    stream.once('end', () => resolve(offset === expected.length))
    stream.once('error', () => resolve(false))
    stream.once('close', () => resolve(false))
  })
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      if (code === 0 && !signal) resolve({ code, signal })
      else void witness.then((witnessed) => resolve({ code, signal, witnessed }))
    })
  })
}

export interface PreboundStandbyToolHost {
  readonly root: string
  readonly lifecycleId: string
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<SupervisorExit>
  readonly standbyEnv: NodeJS.ProcessEnv
  readonly leftoverStdout?: string
}

export interface RemoteToolHostOptions {
  readonly maxInputBytes?: number
  readonly maxResultBytes?: number
  readonly supervisorPath?: string
  readonly standby?: PreboundStandbyToolHost
}

export function computeStandbyEnvOverrides(
  standbyEnv: NodeJS.ProcessEnv,
  targetEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const overrides: Record<string, string> = {}
  for (const [key, value] of Object.entries(targetEnv)) {
    if (value === undefined || BLOCKED_ENV_OVERRIDE_KEYS.has(key)) continue
    if (standbyEnv[key] !== value) {
      overrides[key] = value
    }
  }
  return overrides
}

async function writeHostProfileAsync(profilePath: string, profile: Cc5HostProfile): Promise<void> {
  const body = JSON.stringify({
    version: 1,
    ...(profile.advisorParent ? { advisorParent: true } : {}),
    cwd: profile.cwd,
    mcpConfigPath: profile.mcpConfigPath,
    settingsPath: profile.settingsPath,
    disallowedTools: profile.disallowedTools,
  })
  const tmpPath = `${profilePath}.tmp`
  const fh = await open(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await fh.writeFile(body)
  } finally {
    await fh.close()
  }
  await rename(tmpPath, profilePath)
}

function buildEffectiveEnv(
  environment: NodeJS.ProcessEnv | undefined,
  options: RemoteToolHostOptions | undefined,
): NodeJS.ProcessEnv {
  const base = environment ?? {}
  if (options?.maxInputBytes === undefined && options?.maxResultBytes === undefined) {
    return buildToolHostChildEnv(base)
  }
  return buildToolHostChildEnv({
    ...base,
    ...(options.maxInputBytes !== undefined
      ? { OC_CC5_TOOL_INPUT_MAX_BYTES: String(options.maxInputBytes) }
      : {}),
    ...(options.maxResultBytes !== undefined
      ? { OC_CC5_TOOL_RESULT_MAX_BYTES: String(options.maxResultBytes) }
      : {}),
  })
}

function parseValidatedHostTools(tools: unknown): Cc5HostTool[] {
  if (!Array.isArray(tools) || tools.length < 1 || tools.length > 128) {
    throw new Error('CC5_TOOLHOST_PROFILE_INVALID')
  }
  const names = new Set<string>()
  return tools.map((value) => {
    const tool =
      value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
    const inputSchema = tool?.inputSchema
    const valid =
      Boolean(tool) &&
      typeof tool!.name === 'string' &&
      TOOL_NAME.test(tool!.name) &&
      !names.has(tool!.name) &&
      typeof tool!.description === 'string' &&
      Boolean(inputSchema) &&
      typeof inputSchema === 'object' &&
      !Array.isArray(inputSchema) &&
      (inputSchema as Record<string, unknown>).type === 'object'
    if (!valid) throw new Error('CC5_TOOLHOST_PROFILE_INVALID')
    names.add(tool!.name as string)
    return {
      name: tool!.name as string,
      description: tool!.description as string,
      inputSchema: inputSchema as Record<string, unknown>,
    }
  })
}

export async function verifyStoppedProofFileAsync(
  root: string,
  lifecycleId: string,
  supervisorPid: number | undefined,
): Promise<void> {
  const fh = await open(
    join(root, 'stopped.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const st = await fh.stat()
    const validMeta =
      st.isFile() &&
      st.uid === process.getuid?.() &&
      st.nlink === 1 &&
      (st.mode & 0o077) === 0 &&
      st.size <= 4096
    if (!validMeta) throw new Error('CC5_TOOLHOST_STOP_UNKNOWN')
    const proof = JSON.parse(await fh.readFile('utf8')) as Record<string, unknown>
    const validProof =
      proof.version === 1 &&
      proof.lifecycleId === lifecycleId &&
      proof.supervisorPid === supervisorPid &&
      proof.localStopped === true
    if (!validProof) throw new Error('CC5_TOOLHOST_STOP_UNKNOWN')
  } finally {
    await fh.close()
  }
}

export class RemoteToolHost {
  private child?: ChildProcessWithoutNullStreams
  private exited?: Promise<SupervisorExit>
  private readonly pending = new Map<number, PendingRpcRequest>()
  private readonly rpcIdByToolUseId = new Map<string, number>()
  private readonly cancelledIds = new Set<number>()
  private sequence = 0
  private closing = false
  private stopSignalled = false
  private closePromise?: Promise<void>
  private readonly ready: Promise<void>
  private toolList?: Cc5HostTool[]
  private readonly maxResultBytes: number

  constructor(
    private readonly root: string,
    private readonly lifecycleId: string,
    profile: Cc5HostProfile,
    private readonly onPermission?: (
      request: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>,
    environment?: NodeJS.ProcessEnv,
    options?: RemoteToolHostOptions,
  ) {
    this.maxResultBytes = options?.maxResultBytes ?? CC5_TOOL_RESULT_MAX_BYTES
    // Claim custody before the first asynchronous profile write. If binding
    // fails, close() must still drain this exact prewarmed tree.
    if (options?.standby) {
      this.child = options.standby.child
      this.exited = options.standby.exited
    }
    this.ready = this.startAndLoad(profile, environment, options)
    void this.ready.catch(() => this.fail())
  }

  private async startAndLoad(
    profile: Cc5HostProfile,
    environment: NodeJS.ProcessEnv | undefined,
    options: RemoteToolHostOptions | undefined,
  ): Promise<void> {
    const profilePath = join(this.root, 'host-profile.json')
    await writeHostProfileAsync(profilePath, profile)
    if (this.closing) throw new Error('CC5_TOOLHOST_STOPPED_DURING_EXECUTION')
    const effectiveEnv = buildEffectiveEnv(environment, options)
    if (options?.standby) {
      const standby = options.standby
      this.attachChildStreams(standby.child, standby.leftoverStdout ?? '')
      if (standby.child.exitCode !== null || standby.child.signalCode !== null) {
        throw new Error('CC5_TOOLHOST_STANDBY_EXITED')
      }
      const envOverrides = computeStandbyEnvOverrides(standby.standbyEnv, effectiveEnv)
      const bindResult = await this.request(
        'openclaude/bind_profile',
        { profilePath, envOverrides },
        INIT_TIMEOUT_MS,
      )
      if (bindResult.bound !== true) {
        throw new Error('CC5_TOOLHOST_STANDBY_BIND_INVALID')
      }
      await this.load(standby.child)
      return
    }
    const supervisor = options?.supervisorPath ?? DEFAULT_TOOLHOST_SUPERVISOR_PATH
    const child = spawn(
      '/usr/bin/python3',
      [
        '-I',
        '-B',
        supervisor,
        process.execPath,
        join(this.root, 'stopped.json'),
        this.lifecycleId,
        profilePath,
      ],
      {
        env: effectiveEnv,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      },
    )
    this.child = child
    this.exited = observeSupervisorExit(child, this.lifecycleId)
    this.attachChildStreams(child)
    await this.load(child)
  }

  private attachChildStreams(child: ChildProcessWithoutNullStreams, initialBuffer = ''): void {
    child.stderr.resume()
    const decoder = new StringDecoder('utf8')
    let buffer = initialBuffer
    const drainLines = (): void => {
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) throw new Error('limit')
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        this.handleStdoutRow(JSON.parse(line) as Record<string, unknown>)
      }
    }
    if (buffer.length > 0) {
      try {
        drainLines()
      } catch (err) {
        void err
        this.fail()
        return
      }
    }
    child.stdout.on('data', (chunk: Buffer) => {
      try {
        buffer += decoder.write(chunk)
        drainLines()
      } catch (err) {
        void err
        this.fail()
      }
    })
    // Standby slots pause stdout after `openclaude/standby_ready`; explicitly resume flowing mode.
    child.stdout.resume()
    child.once('error', () => this.fail())
    child.once('exit', () => {
      if (!this.closing) this.fail()
    })
    child.stdin.on('error', () => this.fail())
  }

  private handleStdoutRow(row: Record<string, unknown>): void {
    if (row.id === undefined) return
    if (typeof row.method === 'string') {
      this.answer(row)
      return
    }
    if (row.jsonrpc !== '2.0' || typeof row.id !== 'number') {
      throw new Error('correlation')
    }
    if (this.cancelledIds.has(row.id)) {
      this.cancelledIds.delete(row.id)
      return
    }
    const pending = this.pending.get(row.id)
    if (!pending) throw new Error('correlation')
    this.pending.delete(row.id)
    if (pending.toolUseId !== undefined && this.rpcIdByToolUseId.get(pending.toolUseId) === row.id) {
      this.rpcIdByToolUseId.delete(pending.toolUseId)
    }
    pending.cleanup()
    if (row.error !== undefined) {
      pending.reject(new Error('CC5_TOOLHOST_REQUEST_REJECTED'))
    } else if (!row.result || typeof row.result !== 'object' || Array.isArray(row.result)) {
      pending.reject(new Error('CC5_TOOLHOST_RESPONSE_INVALID'))
    } else {
      pending.resolve(row.result as Record<string, unknown>)
    }
  }

  private async load(child: ChildProcessWithoutNullStreams): Promise<void> {
    await this.request(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'cc5-uid-local', version: '2' },
      },
      INIT_TIMEOUT_MS,
    )
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    )
    const result = await this.request('tools/list', {}, INIT_TIMEOUT_MS)
    this.toolList = parseValidatedHostTools(result.tools)
  }

  private answer(row: Record<string, unknown>): void {
    const id = row.id
    const child = this.child
    const valid =
      Boolean(child) &&
      row.jsonrpc === '2.0' &&
      row.method === 'openclaude/can_use_tool' &&
      this.pending.size > 0 &&
      this.toolList !== undefined &&
      (typeof id === 'string' || typeof id === 'number') &&
      Boolean(row.params) &&
      typeof row.params === 'object' &&
      Boolean(this.onPermission)
    if (!valid) throw new Error('correlation')
    const write = (value: Record<string, unknown>): void => {
      if (!this.closing) {
        child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...value })}\n`)
      }
    }
    this.onPermission!(row.params as Record<string, unknown>).then(
      (result) => write({ result }),
      () => write({ error: { code: -32000, message: 'permission request not answered' } }),
    )
  }

  private rejectAllPending(error: Error): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    this.rpcIdByToolUseId.clear()
    this.cancelledIds.clear()
    for (const entry of entries) {
      entry.cleanup()
      entry.reject(error)
    }
  }

  private fail(): void {
    this.rejectAllPending(new Error('CC5_TOOLHOST_EXECUTION_UNKNOWN'))
    if (!this.closing) void this.close().catch((err) => void err)
  }

  private rememberCancelledId(id: number): void {
    this.cancelledIds.add(id)
    if (this.cancelledIds.size > MAX_CANCELLED_IDS) {
      const oldest = this.cancelledIds.values().next().value
      if (oldest !== undefined) this.cancelledIds.delete(oldest)
    }
  }

  private cancelPendingById(id: number, reason: string, errorCode = 'CC5_TOOLHOST_CALL_CANCELLED'): boolean {
    const pending = this.pending.get(id)
    if (!pending) return false
    this.pending.delete(id)
    if (pending.toolUseId !== undefined && this.rpcIdByToolUseId.get(pending.toolUseId) === id) {
      this.rpcIdByToolUseId.delete(pending.toolUseId)
    }
    pending.cleanup()
    this.rememberCancelledId(id)
    const child = this.child
    if (child && !this.closing) {
      const safeReason = reason.trim().slice(0, 256) || 'cancelled'
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id, reason: safeReason },
        })}\n`,
      )
    }
    pending.reject(new Error(errorCode))
    return true
  }

  cancel(toolUseId: string, reason = 'cancelled'): boolean {
    const id = this.rpcIdByToolUseId.get(toolUseId)
    if (id === undefined) return false
    return this.cancelPendingById(id, reason)
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    opts?: { readonly toolUseId?: string; readonly signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const child = this.child
    if (this.closing || !child || this.pending.size >= MAX_INFLIGHT_REQUESTS) {
      return Promise.reject(new Error('CC5_TOOLHOST_CLOSED_OR_BUSY'))
    }
    if (opts?.signal?.aborted) {
      return Promise.reject(new Error('CC5_TOOLHOST_CALL_CANCELLED'))
    }
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      const onAbort = () => {
        const rawReason = opts?.signal?.reason
        const reason =
          rawReason instanceof Error
            ? rawReason.message
            : typeof rawReason === 'string' && rawReason.length > 0
              ? rawReason
              : 'cancelled'
        this.cancelPendingById(id, reason)
      }
      const timer = setTimeout(() => {
        if (method === 'tools/call') {
          this.cancelPendingById(id, 'tool_call_timeout', 'CC5_TOOLHOST_CALL_TIMEOUT')
        } else {
          this.fail()
        }
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        opts?.signal?.removeEventListener('abort', onAbort)
      }
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        id,
        method,
        ...(opts?.toolUseId !== undefined ? { toolUseId: opts.toolUseId } : {}),
        resolve,
        reject,
        cleanup,
      })
      if (opts?.toolUseId !== undefined) {
        this.rpcIdByToolUseId.set(opts.toolUseId, id)
      }
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  waitReady(): Promise<void> {
    return this.ready
  }

  get closed(): boolean {
    return this.closing || this.child?.exitCode != null || this.child?.signalCode != null
  }

  async tools(): Promise<Cc5HostTool[]> {
    await this.ready
    return structuredClone(this.toolList!)
  }

  async execute(
    name: string,
    args: unknown,
    identity: { nativeSessionId: string; turnKey: string; toolUseId: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<Cc5ToolResult> {
    await this.ready
    const value = await this.request(
      'tools/call',
      {
        name,
        arguments: args,
        _meta: {
          'claudecode/toolUseId': identity.toolUseId,
          'openclaude/nativeSessionId': identity.nativeSessionId,
          'openclaude/turnKey': identity.turnKey,
        },
      },
      CC5_TOOLHOST_CALL_TIMEOUT_MS,
      { toolUseId: identity.toolUseId, signal: options?.signal },
    )
    const result = boundCc5ToolResult(
      { content: value.content, isError: value.isError === true },
      this.maxResultBytes,
    )
    assertCc5ToolResult(result, this.maxResultBytes)
    return structuredClone(result)
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.rejectAllPending(new Error('CC5_TOOLHOST_STOPPED_DURING_EXECUTION'))
    this.closePromise = (async () => {
      if (!this.child) {
        await this.ready.catch((err) => void err)
      }
      const child = this.child
      if (!child || !this.exited) return
      if (!this.stopSignalled && child.exitCode === null && child.signalCode === null) {
        this.stopSignalled = child.kill('SIGTERM')
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const status = await Promise.race([
        this.exited,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('CC5_TOOLHOST_STOP_UNKNOWN')), STOP_PROOF_TIMEOUT_MS)
        }),
      ]).finally(() => clearTimeout(timer))
      if ((status.code !== 0 || status.signal) && !status.witnessed) {
        throw new Error('CC5_TOOLHOST_STOP_UNKNOWN')
      }
      await verifyStoppedProofFileAsync(this.root, this.lifecycleId, child.pid)
    })().catch((error) => {
      this.closePromise = undefined
      throw error
    })
    return this.closePromise
  }
}

export { DesktopNodeToolHost, isDesktopExecEnvEnabled, type DesktopNodeToolHostOptions }

/**
 * Factory selecting `DesktopNodeToolHost` when `OPENCLAUDE_DESKTOP_EXEC_ENV=1`,
 * or preserving the Linux Python-supervised `RemoteToolHost` otherwise.
 */
export function createRemoteToolHost(
  root: string,
  lifecycleId: string,
  profile: Cc5HostProfile,
  onPermission?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>,
  environment?: NodeJS.ProcessEnv,
  options?: RemoteToolHostOptions & DesktopNodeToolHostOptions,
): RemoteToolHost | DesktopNodeToolHost {
  if (isDesktopExecEnvEnabled(environment)) {
    return new DesktopNodeToolHost(profile, onPermission, environment, options)
  }
  return new RemoteToolHost(root, lifecycleId, profile, onPermission, environment, options)
}
