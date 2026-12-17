/**
 * Turn/session runtime env authority, scrubbing, and keepalive registries
 * extracted from `toolBrokerLocalTools.ts` to preserve <=800-line module bounds.
 */
import { isAbsolute, resolve } from 'node:path'
import { scrubToolBrokerEnv } from '@openclaude/protocol/exec-env'
import { ToolBrokerPolicyError, type ToolExecutionContext } from './execEnv/index.js'

export const PLATFORM_CURRENT_BIN = '/run/oc/platform/current/bin'
export const SAFE_HOST_PATH_DIR_RE = /^\/[A-Za-z0-9._/-]+$/
const VALID_GATEWAY_PORT_STR_RE = /^[1-9][0-9]{0,4}$/
const CONTROL_CHAR_RE = /[\0\r\n]/
export const DEFAULT_TURN_KEEPALIVE_INTERVAL_MS = 5 * 60_000
export const DEFAULT_BROKER_TOOL_PATH =
  '/run/oc/platform/current/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const SESSION_AGENT_ID_RE = /^agent:([^:]+):/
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
    } catch {
      // best-effort: an unbound gateway has no usable port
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
    } catch {
      // best-effort: deny readiness when live port authority cannot be read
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
      } catch {
        // best-effort: a removed help attempt grants no authority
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

