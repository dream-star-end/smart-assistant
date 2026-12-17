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
import type { JobLifecycleClass } from '@openclaude/protocol'
import { scrubToolBrokerEnv } from '@openclaude/protocol/exec-env'
import { ToolBrokerPolicyError, type CowDiffManifest, type CowSandboxToolRunner, type ExecuteSandboxedToolCallResult, type RegisteredToolDefinition, type ToolBrokerOcpBoundedReceipt, type ToolExecutionContext } from './execEnv/index.js'
import { killJobGroup, type BrokerBashJobManager, type BrokerBashResult } from './toolBrokerBashJobs.js'

const MAX_LOCAL_TOOL_OUTPUT_BYTES = 1024 * 1024
const PLATFORM_CURRENT_BIN = '/run/oc/platform/current/bin'
const SAFE_HOST_PATH_DIR_RE = /^\/[A-Za-z0-9._/-]+$/
const VALID_GATEWAY_PORT_STR_RE = /^[1-9][0-9]{0,4}$/
const CONTROL_CHAR_RE = /[\0\r\n]/
export const DEFAULT_TURN_KEEPALIVE_INTERVAL_MS = 5 * 60_000
export const DEFAULT_BROKER_TOOL_PATH =
  '/run/oc/platform/current/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const SESSION_AGENT_ID_RE = /^agent:([^:]+):/
const VALID_LIFECYCLE_CLASSES: ReadonlySet<string> = new Set([
  'ephemeral_turn',
  'managed_job',
  'daemon_service',
])
/**
 * PR-1 B5: Positive allowlist of environment variables permitted in broker-executed tool shells.
 * Any unlisted key in `baseToolEnv` is dropped fail-closed (never inherited by child processes).
 */
export const ALLOWED_BROKER_TOOL_ENV_KEYS: ReadonlySet<string> = new Set([
  'HOME',
  'OPENCLAUDE_HOME',
  'OC_MEMORY_POLICY_HOME',
  'OC_MANAGED_AGENT_RUNTIME',
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'OPENCLAUDE_BASELINE_SKILLS_DIR',
  'OPENCLAUDE_SESSION_KEY',
  'OC_SESSION_KEY',
  'OPENCLAUDE_AGENT_ID',
  'OC_AGENT_ID',
  'OPENCLAUDE_GATEWAY_PORT',
  'OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE',
  'OPENCLAUDE_PROJECT_ID',
  'OC_READ_ONLY_TURN',
  'OPENCLAUDE_ADVISOR_READ_ONLY',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'NODE_ENV',
])

const AUTHORITATIVE_ONLY_BROKER_ENV_KEYS: ReadonlySet<string> = new Set([
  'OPENCLAUDE_SESSION_KEY',
  'OC_SESSION_KEY',
  'OPENCLAUDE_AGENT_ID',
  'OC_AGENT_ID',
  'OPENCLAUDE_GATEWAY_PORT',
  'OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE',
])

export interface BoundSystemHelpAttempt {
  readonly attemptFile: string
  readonly nonce: string
  readonly isActive: () => boolean
}

export interface GatewayPortAuthority {
  readonly ready: boolean
  readonly port?: number
  readonly generation: number
}

export interface TurnBrokerRuntimeEnv {
  readonly systemHelpContextFile?: string
  readonly systemHelpAttempt?: BoundSystemHelpAttempt
  readonly gatewayPort?: number
  readonly gatewayPortMode?: 'hint' | 'authoritative'
}

export function normalizeValidGatewayPort(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 && raw <= 65535 ? raw : undefined
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!VALID_GATEWAY_PORT_STR_RE.test(trimmed)) return undefined
    const parsed = Number(trimmed)
    return parsed >= 1 && parsed <= 65535 ? parsed : undefined
  }
  return undefined
}

export function normalizeSafeAbsolutePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || !isAbsolute(trimmed)) return undefined
  return trimmed
}

const EMPTY_TURN_RUNTIME_ENV: TurnBrokerRuntimeEnv = Object.freeze({})

export class CallScopedOwnerMap<T> {
  private readonly entries = new Map<string, { readonly owner: symbol; readonly value: T }>()

  private static makeKey(leaseId: string, callId: string): string {
    return `${leaseId}\u0000${callId}`
  }

  acquire(leaseId: string, callId: string, value: T): () => void {
    const key = CallScopedOwnerMap.makeKey(leaseId, callId)
    if (this.entries.has(key)) return () => {}
    const owner = Symbol('callScopedOwner')
    this.entries.set(key, { owner, value })
    return () => {
      const current = this.entries.get(key)
      if (current && current.owner === owner) this.entries.delete(key)
    }
  }

  get(leaseId: string, callId: string): T | undefined {
    return this.entries.get(CallScopedOwnerMap.makeKey(leaseId, callId))?.value
  }

  *values(): IterableIterator<T> {
    for (const entry of this.entries.values()) yield entry.value
  }

  clear(): void {
    this.entries.clear()
  }
}

interface BoundTurnRuntimeRecord {
  readonly systemHelpContextFile?: string
  readonly systemHelpAttempt?: BoundSystemHelpAttempt
  readonly gatewayPort?: number
  readonly gatewayPortGeneration: number
  readonly boundToLiveAuthority: boolean
  invalidatedReason?: { readonly code: string; readonly message: string }
}

interface PortAuthoritySnapshot {
  readonly configured: boolean
  readonly ready: boolean
  readonly port?: number
  readonly generation: number
}

interface PortReboundOverride {
  readonly port: number | undefined
  readonly generation: number
  readonly resolverGenAtRebound?: number
  readonly livePortAtRebound?: number
}

export type BoundRuntimeVerificationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string }

export class TurnRuntimeEnvRegistry {
  private readonly byTokenId = new Map<string, BoundTurnRuntimeRecord>()
  private readonly byCallKey = new CallScopedOwnerMap<BoundTurnRuntimeRecord>()
  private readonly tokenTurnKey = new Map<string, string>()
  private readonly liveGatewayPortResolver?: () => number | undefined
  private readonly gatewayPortAuthorityResolver?: () => GatewayPortAuthority
  private readonly staticGatewayPort?: number
  private readonly systemHelpContextFileResolver?: (sessionKey: string) => string | undefined
  private readonly systemHelpAttemptResolver?: (sessionKey: string) => BoundSystemHelpAttempt | undefined
  private portGeneration = 0
  private reboundOverride?: PortReboundOverride

  constructor(opts?: {
    readonly gatewayPort?: number
    readonly resolveGatewayPort?: () => number | undefined
    readonly resolveGatewayPortAuthority?: () => GatewayPortAuthority
    readonly resolveSystemHelpContextFile?: (sessionKey: string) => string | undefined
    readonly resolveSystemHelpAttempt?: (sessionKey: string) => BoundSystemHelpAttempt | undefined
  }) {
    this.staticGatewayPort = normalizeValidGatewayPort(opts?.gatewayPort)
    this.liveGatewayPortResolver = opts?.resolveGatewayPort
    this.gatewayPortAuthorityResolver = opts?.resolveGatewayPortAuthority
    this.systemHelpContextFileResolver = opts?.resolveSystemHelpContextFile
    this.systemHelpAttemptResolver = opts?.resolveSystemHelpAttempt
  }

  private static makeTurnKey(sessionKey: string, turnId: string): string {
    return `${sessionKey}\u0000${turnId}`
  }

  private safeResolveLiveGatewayPort(): number | undefined {
    if (!this.liveGatewayPortResolver) return undefined
    try {
      return normalizeValidGatewayPort(this.liveGatewayPortResolver())
    } catch (err) {
      void err
      return undefined
    }
  }

  private safeReadAuthorityResolver(): { readonly ready: boolean; readonly port?: number; readonly generation: number } | undefined {
    if (!this.gatewayPortAuthorityResolver) return undefined
    try {
      const auth = this.gatewayPortAuthorityResolver()
      const port = normalizeValidGatewayPort(auth?.port)
      const generation =
        typeof auth?.generation === 'number' && Number.isSafeInteger(auth.generation) && auth.generation >= 0
          ? auth.generation
          : this.portGeneration
      return { ready: auth?.ready === true && port !== undefined, port, generation }
    } catch (err) {
      void err
      return { ready: false, port: undefined, generation: this.portGeneration }
    }
  }

  private readCurrentPortAuthority(): PortAuthoritySnapshot {
    if (this.gatewayPortAuthorityResolver) {
      const auth = this.safeReadAuthorityResolver() ?? { ready: false, port: undefined, generation: this.portGeneration }
      if (this.reboundOverride && this.reboundOverride.resolverGenAtRebound === auth.generation) {
        return {
          configured: true,
          ready: this.reboundOverride.port !== undefined,
          port: this.reboundOverride.port,
          generation: this.reboundOverride.generation,
        }
      }
      return { configured: true, ready: auth.ready, port: auth.port, generation: auth.generation }
    }
    if (this.liveGatewayPortResolver) {
      const live = this.safeResolveLiveGatewayPort()
      if (this.reboundOverride && this.reboundOverride.livePortAtRebound === live) {
        return {
          configured: true,
          ready: this.reboundOverride.port !== undefined,
          port: this.reboundOverride.port,
          generation: this.reboundOverride.generation,
        }
      }
      return { configured: true, ready: live !== undefined, port: live, generation: this.portGeneration }
    }
    if (this.reboundOverride) {
      return {
        configured: true,
        ready: this.reboundOverride.port !== undefined,
        port: this.reboundOverride.port,
        generation: this.reboundOverride.generation,
      }
    }
    return {
      configured: false,
      ready: this.staticGatewayPort !== undefined,
      port: this.staticGatewayPort,
      generation: this.portGeneration,
    }
  }

  resolveGatewayPort(): number | undefined {
    const authority = this.readCurrentPortAuthority()
    if (authority.configured) return authority.ready ? authority.port : undefined
    return authority.port ?? this.staticGatewayPort
  }

  resolveAuthoritativeGatewayPort(fallbackPort?: number): number | undefined {
    const authority = this.readCurrentPortAuthority()
    if (authority.configured) return authority.ready ? authority.port : undefined
    return normalizeValidGatewayPort(fallbackPort) ?? authority.port ?? this.staticGatewayPort
  }

  private resolveAttemptAtIssuance(
    sessionKey: string,
    input: TurnBrokerRuntimeEnv,
  ): { readonly systemHelpAttempt?: BoundSystemHelpAttempt; readonly systemHelpContextFile?: string } {
    const candidate = input.systemHelpAttempt ?? this.systemHelpAttemptResolver?.(sessionKey)
    if (candidate !== undefined) {
      const attemptFile = normalizeSafeAbsolutePath(candidate.attemptFile)
      if (attemptFile === undefined) return {}
      const frozenAttempt: BoundSystemHelpAttempt = Object.freeze({
        attemptFile,
        nonce: candidate.nonce,
        isActive: candidate.isActive,
      })
      return { systemHelpAttempt: frozenAttempt, systemHelpContextFile: attemptFile }
    }
    if (this.systemHelpAttemptResolver) return {}
    const rawHelpFile = this.systemHelpContextFileResolver
      ? this.systemHelpContextFileResolver(sessionKey)
      : input.systemHelpContextFile
    const normalized = normalizeSafeAbsolutePath(rawHelpFile)
    return normalized !== undefined ? { systemHelpContextFile: normalized } : {}
  }

  private resolvePortAtIssuance(
    input: TurnBrokerRuntimeEnv,
    hasSystemHelpProjection: boolean,
  ): { readonly gatewayPort?: number; readonly gatewayPortGeneration: number; readonly boundToLiveAuthority: boolean } {
    const authority = this.readCurrentPortAuthority()
    const portMode = input.gatewayPortMode ?? 'hint'
    const requestedPort = normalizeValidGatewayPort(input.gatewayPort)

    if (hasSystemHelpProjection && authority.configured && !authority.ready) {
      throw new ToolBrokerPolicyError(
        'TOOL_BROKER_GATEWAY_PORT_NOT_READY',
        'Gateway listening port is not ready; refusing System Help projection issuance',
      )
    }
    if (
      portMode === 'authoritative' &&
      requestedPort !== undefined &&
      authority.ready &&
      authority.port !== undefined &&
      requestedPort !== authority.port
    ) {
      throw new ToolBrokerPolicyError(
        'TOOL_BROKER_GATEWAY_PORT_CONFLICT',
        `Authoritative gatewayPort (${requestedPort}) conflicts with live listening port (${authority.port})`,
      )
    }

    const liveAuthoritativePort = authority.configured && authority.ready ? authority.port : undefined
    const gatewayPort = liveAuthoritativePort ?? requestedPort ?? this.staticGatewayPort
    return {
      gatewayPort,
      gatewayPortGeneration: authority.generation,
      boundToLiveAuthority: liveAuthoritativePort !== undefined,
    }
  }

  bindIssuedToken(tokenId: string, sessionKey: string, turnId: string, input: TurnBrokerRuntimeEnv): void {
    const attemptInfo = this.resolveAttemptAtIssuance(sessionKey, input)
    const hasSystemHelp =
      attemptInfo.systemHelpAttempt !== undefined || attemptInfo.systemHelpContextFile !== undefined
    const portInfo = this.resolvePortAtIssuance(input, hasSystemHelp)
    const record: BoundTurnRuntimeRecord = {
      ...(attemptInfo.systemHelpContextFile !== undefined
        ? { systemHelpContextFile: attemptInfo.systemHelpContextFile }
        : {}),
      ...(attemptInfo.systemHelpAttempt !== undefined ? { systemHelpAttempt: attemptInfo.systemHelpAttempt } : {}),
      ...(portInfo.gatewayPort !== undefined ? { gatewayPort: portInfo.gatewayPort } : {}),
      gatewayPortGeneration: portInfo.gatewayPortGeneration,
      boundToLiveAuthority: portInfo.boundToLiveAuthority,
    }
    const turnKey = TurnRuntimeEnvRegistry.makeTurnKey(sessionKey, turnId)
    this.byTokenId.set(tokenId, record)
    this.tokenTurnKey.set(tokenId, turnKey)
  }

  getBoundGatewayPort(tokenId: string): number | undefined {
    const rec = this.byTokenId.get(tokenId)
    if (!rec || rec.invalidatedReason) return undefined
    return rec.gatewayPort
  }

  handleGatewayPortRebound(nextPort: number | undefined, generation?: number): void {
    const normalizedNextPort = normalizeValidGatewayPort(nextPort)
    const rawAuth = this.safeReadAuthorityResolver()
    const rawLive = this.liveGatewayPortResolver ? this.safeResolveLiveGatewayPort() : undefined
    const baseGen = Math.max(this.portGeneration, rawAuth?.generation ?? 0)
    const nextGen =
      typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0
        ? generation
        : baseGen + 1
    this.portGeneration = Math.max(this.portGeneration, nextGen)
    this.reboundOverride = {
      port: normalizedNextPort,
      generation: nextGen,
      resolverGenAtRebound: rawAuth?.generation,
      livePortAtRebound: rawLive,
    }
    const invalidateIfStale = (rec: BoundTurnRuntimeRecord): void => {
      if (
        rec.gatewayPort === undefined &&
        rec.systemHelpContextFile === undefined &&
        rec.systemHelpAttempt === undefined &&
        !rec.boundToLiveAuthority
      ) {
        return
      }
      if (rec.gatewayPortGeneration !== nextGen || rec.gatewayPort !== normalizedNextPort) {
        rec.invalidatedReason = {
          code: 'TOOL_BROKER_GATEWAY_PORT_REBOUND',
          message: `Gateway listening port rebound from ${rec.gatewayPort ?? 'unset'} (gen ${rec.gatewayPortGeneration}) to ${normalizedNextPort ?? 'unset'} (gen ${nextGen})`,
        }
      }
    }
    for (const rec of this.byTokenId.values()) invalidateIfStale(rec)
    for (const rec of this.byCallKey.values()) invalidateIfStale(rec)
  }

  private verifyRecordActive(rec: BoundTurnRuntimeRecord): BoundRuntimeVerificationResult {
    if (rec.invalidatedReason) {
      return {
        ok: false,
        errorCode: rec.invalidatedReason.code,
        errorMessage: rec.invalidatedReason.message,
      }
    }
    if (rec.systemHelpAttempt) {
      let active = false
      try {
        active = rec.systemHelpAttempt.isActive() === true
      } catch (err) {
        void err
        active = false
      }
      if (!active) {
        return {
          ok: false,
          errorCode: 'TOOL_BROKER_ATTEMPT_INACTIVE',
          errorMessage: `Bound System Help attempt (${rec.systemHelpAttempt.nonce}) is no longer active`,
        }
      }
    }
    if (rec.boundToLiveAuthority) {
      const current = this.readCurrentPortAuthority()
      if (
        !current.ready ||
        current.generation !== rec.gatewayPortGeneration ||
        (rec.gatewayPort !== undefined && current.port !== rec.gatewayPort)
      ) {
        return {
          ok: false,
          errorCode: 'TOOL_BROKER_GATEWAY_PORT_REBOUND',
          errorMessage: `Gateway listening port changed from ${rec.gatewayPort ?? 'unset'} (gen ${rec.gatewayPortGeneration}) to ${current.port ?? 'unset'} (gen ${current.generation})`,
        }
      }
    }
    return { ok: true }
  }

  verifyBoundRuntimeActive(tokenId: string): BoundRuntimeVerificationResult {
    const rec = this.byTokenId.get(tokenId)
    if (!rec) {
      return {
        ok: false,
        errorCode: 'TOOL_BROKER_TURN_TOKEN_REVOKED',
        errorMessage: 'Turn runtime binding not found or revoked',
      }
    }
    return this.verifyRecordActive(rec)
  }

  bindActiveCallForToken(leaseId: string, callId: string, tokenId: string): () => void {
    const env = this.byTokenId.get(tokenId)
    if (!env) return () => {}
    return this.byCallKey.acquire(leaseId, callId, env)
  }

  resolveForExecution(
    ctx: Pick<ToolExecutionContext, 'leaseId' | 'callId' | 'sessionKey' | 'turnId'>,
  ): TurnBrokerRuntimeEnv | undefined {
    const bound = this.byCallKey.get(ctx.leaseId, ctx.callId)
    if (!bound) return undefined
    const verified = this.verifyRecordActive(bound)
    if (!verified.ok) {
      throw new ToolBrokerPolicyError(verified.errorCode, verified.errorMessage)
    }
    const effectivePort = bound.gatewayPort
    const effectiveHelpFile = bound.systemHelpContextFile
    if (effectiveHelpFile === undefined && effectivePort === undefined) return EMPTY_TURN_RUNTIME_ENV
    return Object.freeze({
      ...(effectiveHelpFile !== undefined ? { systemHelpContextFile: effectiveHelpFile } : {}),
      ...(effectivePort !== undefined ? { gatewayPort: effectivePort } : {}),
    })
  }

  handleTurnRevoked(scope: {
    readonly sessionKey: string
    readonly turnId: string
    readonly tokenId?: string
    readonly kind?: 'hook' | 'mcp'
    readonly turnFullyRevoked: boolean
    readonly kindFullyRevoked: boolean
  }): void {
    if (scope.tokenId) {
      this.byTokenId.delete(scope.tokenId)
      this.tokenTurnKey.delete(scope.tokenId)
      return
    }
    if (scope.turnFullyRevoked || (scope.kind === 'mcp' && scope.kindFullyRevoked)) {
      this.revokeTurn(scope.sessionKey, scope.turnId)
    }
  }

  revokeTurn(sessionKey: string, turnId: string): void {
    const turnKey = TurnRuntimeEnvRegistry.makeTurnKey(sessionKey, turnId)
    for (const [tokenId, tk] of [...this.tokenTurnKey]) {
      if (tk === turnKey) {
        this.tokenTurnKey.delete(tokenId)
        this.byTokenId.delete(tokenId)
      }
    }
  }

  revokeSession(sessionKey: string): void {
    const prefix = `${sessionKey}\u0000`
    for (const [tokenId, tk] of [...this.tokenTurnKey]) {
      if (tk.startsWith(prefix)) {
        this.tokenTurnKey.delete(tokenId)
        this.byTokenId.delete(tokenId)
      }
    }
  }

  disposeAll(): void {
    this.byTokenId.clear()
    this.byCallKey.clear()
    this.tokenTurnKey.clear()
  }

  get activeBindingCount(): number {
    let count = 0
    for (const rec of this.byTokenId.values()) {
      if (!rec.invalidatedReason) count += 1
    }
    return count
  }
}

export function buildDefaultBrokerToolEnv(
  homeDir: string,
  opts?: { readonly gatewayPort?: number; readonly baselineSkillsDir?: string },
): Readonly<Record<string, string>> {
  const gatewayPort = normalizeValidGatewayPort(opts?.gatewayPort)
  const baselineSkillsDir = normalizeSafeAbsolutePath(opts?.baselineSkillsDir)
  return {
    HOME: homeDir,
    OPENCLAUDE_HOME: homeDir,
    OC_MEMORY_POLICY_HOME: homeDir,
    PATH: DEFAULT_BROKER_TOOL_PATH,
    LANG: 'C.UTF-8',
    ...(gatewayPort !== undefined ? { OPENCLAUDE_GATEWAY_PORT: String(gatewayPort) } : {}),
    ...(baselineSkillsDir !== undefined ? { OPENCLAUDE_BASELINE_SKILLS_DIR: baselineSkillsDir } : {}),
  }
}

export function buildScrubbedSessionToolEnv(
  baseToolEnv: Readonly<Record<string, string | undefined>>,
  sessionKey: string,
  turnEnv?: TurnBrokerRuntimeEnv,
): Record<string, string> {
  const trimmedSession = sessionKey.trim()
  const parsedAgentId = SESSION_AGENT_ID_RE.exec(trimmedSession)?.[1]?.trim()
  if (
    !trimmedSession ||
    !parsedAgentId ||
    CONTROL_CHAR_RE.test(trimmedSession) ||
    CONTROL_CHAR_RE.test(parsedAgentId)
  ) {
    throw new ToolBrokerPolicyError(
      'TOOL_BROKER_IDENTITY_UNRESOLVABLE',
      `Cannot resolve authoritative agent identity from sessionKey "${trimmedSession}"`,
    )
  }
  const rawScrubbed = scrubToolBrokerEnv(baseToolEnv)
  // PR-1 B5: Positive allowlist only — never inherit unlisted keys, ambient per-turn context files,
  // spoofed identity keys, or high-privilege gateway/container/delegate secrets from baseToolEnv.
  const scrubbed: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawScrubbed)) {
    if (!ALLOWED_BROKER_TOOL_ENV_KEYS.has(key) || AUTHORITATIVE_ONLY_BROKER_ENV_KEYS.has(key)) {
      continue
    }
    scrubbed[key] = value
  }
  scrubbed.OPENCLAUDE_SESSION_KEY = trimmedSession
  scrubbed.OC_SESSION_KEY = trimmedSession
  scrubbed.OPENCLAUDE_AGENT_ID = parsedAgentId
  scrubbed.OC_AGENT_ID = parsedAgentId
  const effectivePort =
    normalizeValidGatewayPort(turnEnv?.gatewayPort) ??
    normalizeValidGatewayPort(rawScrubbed.OPENCLAUDE_GATEWAY_PORT)
  if (effectivePort !== undefined) {
    scrubbed.OPENCLAUDE_GATEWAY_PORT = String(effectivePort)
  }
  const effectiveHelpFile = normalizeSafeAbsolutePath(turnEnv?.systemHelpContextFile)
  if (effectiveHelpFile !== undefined) {
    scrubbed.OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE = effectiveHelpFile
  }
  return scrubbed
}

export class ActiveTurnKeepaliveRegistry {
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly intervalMs: number

  constructor(intervalMs = DEFAULT_TURN_KEEPALIVE_INTERVAL_MS) {
    this.intervalMs = Number.isFinite(intervalMs) ? Math.floor(intervalMs) : DEFAULT_TURN_KEEPALIVE_INTERVAL_MS
  }

  get activeCount(): number {
    return this.timers.size
  }

  start(sessionKey: string, turnId: string, onTick: () => boolean): () => void {
    const key = `${sessionKey}\u0000${turnId}`
    this.stop(sessionKey, turnId)
    if (this.intervalMs <= 0) return () => {}
    const timer = setInterval(() => {
      if (!onTick()) this.clearExact(key, timer)
    }, this.intervalMs)
    timer.unref()
    this.timers.set(key, timer)
    return () => this.clearExact(key, timer)
  }

  stop(sessionKey: string, turnId: string): void {
    const key = `${sessionKey}\u0000${turnId}`
    const existing = this.timers.get(key)
    if (existing !== undefined) {
      this.timers.delete(key)
      clearInterval(existing)
    }
  }

  disposeAll(): void {
    for (const timer of this.timers.values()) clearInterval(timer)
    this.timers.clear()
  }

  private clearExact(key: string, timer: ReturnType<typeof setInterval>): void {
    clearInterval(timer)
    if (this.timers.get(key) === timer) this.timers.delete(key)
  }
}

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

async function runSpawnCaptured(
  bin: string,
  args: readonly string[],
  opts: {
    readonly cwd?: string
    readonly env: Record<string, string>
    readonly signal: AbortSignal
    readonly timeoutMs: number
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
  return await new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true
        fn()
      }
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
    let timer: ReturnType<typeof setTimeout> | null = null
    const terminate = (reason: string) => {
      if (settled) return
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      opts.signal.removeEventListener('abort', onAbort)
      killJobGroup(child, 'SIGTERM')
      setTimeout(() => killJobGroup(child, 'SIGKILL'), 1500).unref()
      finish(() => rejectPromise(new Error(reason)))
    }
    const onAbort = () => terminate(String(opts.signal.reason ?? 'TOOL_CALL_CANCELLED'))
    opts.signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => terminate(`TOOL_CALL_TIMEOUT:${opts.timeoutMs}ms`), opts.timeoutMs)
    timer.unref()
    child.on('error', (err) => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      opts.signal.removeEventListener('abort', onAbort)
      finish(() => rejectPromise(err))
    })
    child.on('close', (code, sig) => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      opts.signal.removeEventListener('abort', onAbort)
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
  } catch (err) {
    void err
    return null
  }
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const linkPath = join(dir, 'host')
    try {
      if ((await readlink(linkPath)) === trimmedBin) return dir
    } catch (err) {
      void err
    }
    const tmpLink = join(dir, `.host.tmp.${randomBytes(6).toString('hex')}`)
    await symlink(trimmedBin, tmpLink)
    try {
      await rename(tmpLink, linkPath)
    } catch (err) {
      await unlink(tmpLink).catch((cleanupErr) => { void cleanupErr })
      throw err
    }
    return dir
  } catch (err) {
    void err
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
  } catch (err) {
    void err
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
      const maxMatches = clampBrokerInt(args.max_matches, 80, 1, 200)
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
      const maxResults = clampBrokerInt(args.max_results, 200, 1, 500)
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
