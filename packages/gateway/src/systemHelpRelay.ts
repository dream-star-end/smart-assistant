/** Logical-turn help relay: opaque bootstrap only, never a master signing key or browser approval. */
import { masterRequestSettings } from './settings/containerRuntime.js'
import { createLogger } from './logger.js'
import { equalWireBytes } from './transportIntegrity.js'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SYSTEM_ACTIONS_INTERNAL_PATH,
  SYSTEM_HELP_CAPABILITY,
  SYSTEM_HELP_CAPABILITY_V2,
  SYSTEM_HELP_V2_FEATURES,
  type SystemHelpCapabilities,
  type SystemHelpInvalidField,
  type SystemHelpSafeErrorCode,
  type SystemHelpV2Feature,
  getSystemHelpSafeErrorTemplate,
  isSystemHelpSafeErrorCode,
  sanitizeSystemHelpInvalidFields,
} from '@openclaude/protocol'
import { z } from 'zod'
import { type McpCallerScope, hashConsultTurnToken, verifyDelegateContextToken } from './callerIdentity.js'

const failureLog = createLogger({ module: 'systemHelpRelay' })

export { SYSTEM_HELP_LOCAL_PATH } from './contracts/systemHelpBinding.js'
export {
  SYSTEM_HELP_CAPABILITY,
  SYSTEM_HELP_CAPABILITY_V2,
  SYSTEM_HELP_BOOTSTRAP_FIELD,
  SYSTEM_HELP_V2_FEATURES,
  SYSTEM_HELP_SAFE_ERROR_CODES,
} from '@openclaude/protocol'

import { setSystemHelpRelay } from './contracts/systemHelpBinding.js'
export {
  type SupportedSystemHelpBrokerEngine,
  SUPPORTED_SYSTEM_HELP_BROKER_ENGINES,
  isSystemHelpBrokerEngineSupported,
  setSystemHelpRelay,
  getSystemHelpRelay,
  systemHelpContextFile,
  activeSystemHelpAttemptBinding,
  activeSystemHelpAttemptContextFile,
} from './contracts/systemHelpBinding.js'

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
const opaque = z.string().min(1).max(4096)
const operationId = z.string().regex(/^[a-z][a-z0-9.-]{1,99}$/)
const idempotencyKey = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/)
const clientProtocolVersion = z.union([z.literal(1), z.literal(2)]).optional()
export const systemHelpCommand = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('capabilities') }).strict(),
  z.object({
    kind: z.literal('catalog'),
    after: z.string().max(100).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: z.string().min(1).max(1024).optional(),
    topic: z.string().min(1).max(100).optional(),
    effect: z.enum(['read', 'write']).optional(),
    query: z.string().min(1).max(200).optional(),
    clientProtocolVersion,
  }).strict(),
  z.object({ kind: z.literal('read'), operationId, args: z.unknown().optional(), clientProtocolVersion }).strict(),
  z.object({ kind: z.literal('prepare'), operationId, args: z.unknown().optional(), idempotencyKey, clientProtocolVersion }).strict(),
  z.object({ kind: z.literal('apply'), operationId, args: z.unknown().optional(), idempotencyKey, clientProtocolVersion }).strict(),
  z.object({ kind: z.literal('result'), proposalId: z.string().uuid(), clientProtocolVersion }).strict(),
  z.object({ kind: z.literal('lookup-by-key'), idempotencyKey }).strict(),
])
const requestSchema = z.object({ nonce: z.string().uuid(), context: opaque, command: systemHelpCommand }).strict()
const upstreamCapabilitiesSchema = z.object({
  protocolVersion: z.union([z.literal(1), z.literal(2)]),
  capabilities: z.array(z.string().min(1).max(128)).max(64),
  features: z.array(z.string().min(1).max(128)).max(64).optional(),
})
const V1_DOWNGRADE_CAPABILITIES: SystemHelpCapabilities = Object.freeze({
  protocolVersion: 1,
  capabilities: Object.freeze([SYSTEM_HELP_CAPABILITY]),
})
const V2_FEATURE_SET: ReadonlySet<string> = new Set<string>(SYSTEM_HELP_V2_FEATURES)
const NON_DOWNGRADE_UPSTREAM_CODES: ReadonlySet<string> = new Set([
  'INVALID_CONTEXT',
  'CONTEXT_EXPIRED',
  'UNAUTHORIZED',
  'AUTHORIZATION_REVOKED',
  'SCOPE_INVALIDATED',
  'EPOCH_MISMATCH',
  'UNAVAILABLE',
])
const MAX_ERROR_BODY_BYTES = 16 * 1024

export type SystemHelpRelayErrorCode =
  | 'UNAVAILABLE'
  | 'INVALID_CONTEXT'
  | 'INVALID_INPUT'
  | 'UPSTREAM_REJECTED'
  | 'UPSTREAM_V2_UNSUPPORTED'

export interface SystemHelpRelayErrorDetails {
  readonly httpStatus?: number
  readonly upstreamCode?: SystemHelpSafeErrorCode
  readonly safeMessage?: string
  readonly fields?: readonly SystemHelpInvalidField[]
}

export class SystemHelpRelayError extends Error {
  constructor(
    readonly code: SystemHelpRelayErrorCode,
    readonly details?: SystemHelpRelayErrorDetails,
  ) {
    super(code)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function supportsV2Feature(caps: SystemHelpCapabilities | undefined, feature: SystemHelpV2Feature): boolean {
  if (!caps || caps.protocolVersion !== 2) return false
  if (!caps.capabilities.includes(SYSTEM_HELP_CAPABILITY_V2)) return false
  const declared = [...caps.capabilities, ...(caps.features ?? [])]
  const hasGranularFeature = declared.some((entry) => V2_FEATURE_SET.has(entry))
  return hasGranularFeature ? declared.includes(feature) : true
}

function shouldDowngradeCapabilitiesError(error: unknown): boolean {
  if (!(error instanceof SystemHelpRelayError)) return false
  if (error.code === 'INVALID_INPUT' || error.code === 'UPSTREAM_V2_UNSUPPORTED') return true
  if (error.code !== 'UPSTREAM_REJECTED') return false
  const status = error.details?.httpStatus
  const upstreamCode = error.details?.upstreamCode
  if (status === 401 || status === 403 || status === 503) return false
  if (upstreamCode && NON_DOWNGRADE_UPSTREAM_CODES.has(upstreamCode)) return false
  return status === undefined || status === 400 || status === 404 || status === 405 || status === 501
}

function normalizeCapabilitiesResponse(raw: unknown): SystemHelpCapabilities {
  const parsed = upstreamCapabilitiesSchema.safeParse(raw)
  if (!parsed.success || parsed.data.protocolVersion !== 2 || !parsed.data.capabilities.includes(SYSTEM_HELP_CAPABILITY_V2)) {
    return V1_DOWNGRADE_CAPABILITIES
  }
  return Object.freeze({
    protocolVersion: 2,
    capabilities: Object.freeze([...parsed.data.capabilities]),
    ...(parsed.data.features ? { features: Object.freeze([...parsed.data.features]) } : {}),
  })
}

async function readBoundedUpstreamError(
  response: Response,
  maxBytes = MAX_ERROR_BODY_BYTES,
): Promise<{
  upstreamCode?: SystemHelpSafeErrorCode
  safeMessage?: string
  fields?: readonly SystemHelpInvalidField[]
}> {
  if (!response.body) return {}
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > maxBytes) {
        truncated = true
        try { await reader.cancel() } catch { /* best-effort stream cancel on oversize error body */ }
        break
      }
      chunks.push(part.value)
    }
  } catch {
    try { await reader.cancel() } catch { /* best-effort stream cancel after read failure */ }
    return {}
  } finally {
    reader.releaseLock()
  }
  if (truncated || chunks.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.error)) return {}
  const rawCode = parsed.error.code
  if (!isSystemHelpSafeErrorCode(rawCode)) return {}
  // Never forward raw upstream message (may contain SQL/stack/URL/commands); map from controlled template only.
  const fields =
    rawCode === 'INVALID_INPUT'
      ? sanitizeSystemHelpInvalidFields(parsed.error.fields)
      : []
  return {
    upstreamCode: rawCode,
    safeMessage: getSystemHelpSafeErrorTemplate(rawCode).message,
    ...(fields.length > 0 ? { fields } : {}),
  }
}

interface Grant { token: string; expiresAt: number }
interface Logical {
  bootstrap: string
  closed: boolean
  grant?: Grant
  refreshing?: Promise<Grant>
  capabilities?: SystemHelpCapabilities
  capabilitiesPending?: Promise<SystemHelpCapabilities>
}
const mcpRequestSchema = z.object({
  command: systemHelpCommand,
  turnRef: z.string().uuid().optional(),
}).strict()
interface Binding { mcp?: McpCallerScope; readOnly: boolean; turnRef: string; logical: Logical; session: object; sessionKey: string; nonce: string; attemptFile?: string; current(): boolean; closed: boolean }
export interface OpenSystemHelpAttemptOptions {
  readonly readOnly?: boolean
}
const READ_ONLY_SYSTEM_HELP_KINDS: ReadonlySet<string> = new Set([
  'capabilities',
  'catalog',
  'read',
  'result',
  'lookup-by-key',
])
export class SystemHelpRelay {
  readonly #logical = new WeakMap<object, Logical>()
  readonly #active = new Map<string, Binding>()
  readonly #bySession = new WeakMap<object, Binding>()
  readonly #bySessionKey = new Map<string, Binding>()
  readonly #files = new Map<string, string>()
  #directory?: string
  constructor(readonly post: (body: unknown) => Promise<unknown>, readonly now: () => number = Date.now) {}
  #ensureDirectory(): string {
    this.#directory ??= mkdtempSync(join(tmpdir(), 'oc-system-help-'))
    return this.#directory
  }
  contextFile(sessionKey: string): string {
    let path = this.#files.get(sessionKey)
    if (!path) {
      path = join(this.#ensureDirectory(), `${randomUUID()}.json`)
      this.#files.set(sessionKey, path)
      this.#write(path, { version: 1, available: false })
    }
    return path
  }
  #write(path: string, value: unknown): void {
    const temporary = `${path}.${randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  }
  begin(session: object, bootstrap: string | undefined): () => void {
    this.endAttempt(session)
    const previous = this.#logical.get(session)
    if (previous) previous.closed = true
    this.#logical.delete(session)
    if (!opaque.safeParse(bootstrap).success) return () => {}
    const logical: Logical = { bootstrap: bootstrap!, closed: false }
    this.#logical.set(session, logical)
    return () => {
      logical.closed = true
      const active = this.#bySession.get(session)
      if (active?.logical === logical) this.#close(active)
      if (this.#logical.get(session) === logical) this.#logical.delete(session)
    }
  }
  openAttempt(
    session: object,
    sessionKey: string,
    current: () => boolean,
    mcp?: McpCallerScope,
    opts?: OpenSystemHelpAttemptOptions,
  ): () => void {
    this.endAttempt(session)
    const previousForKey = this.#bySessionKey.get(sessionKey)
    if (previousForKey) this.#close(previousForKey)
    const logical = this.#logical.get(session)
    const existingLegacyFile = this.#files.get(sessionKey)
    if (existingLegacyFile) {
      try { this.#write(existingLegacyFile, { version: 1, available: false }) } catch (err) { failureLog.warn('legacy_system_help_invalidation_failed', { errorType: err instanceof Error ? err.name : typeof err }) }
    }
    if (!logical || logical.closed) return () => {}
    const readOnly = opts?.readOnly === true
    const nonce = randomUUID()
    if (readOnly) {
      // Read-only / delegated attempts only bind MCP read-only RPC; never materialize a CLI credential file.
      const binding: Binding = { mcp, readOnly: true, turnRef: randomUUID(), logical, session, sessionKey, nonce, current, closed: false }
      this.#bySession.set(session, binding)
      this.#bySessionKey.set(sessionKey, binding)
      return () => this.#close(binding)
    }
    const dir = this.#ensureDirectory()
    const attemptFile = join(dir, `attempt-${nonce}.json`)
    const binding: Binding = { mcp, readOnly: false, turnRef: randomUUID(), logical, session, sessionKey, nonce, attemptFile, current, closed: false }
    this.#active.set(binding.nonce, binding)
    this.#bySession.set(session, binding)
    this.#bySessionKey.set(sessionKey, binding)
    const payload = { version: 1, context: logical.bootstrap, nonce: binding.nonce }
    // P0 B1: Write active credentials strictly to the per-attempt 0600 file; never populate legacy shared contextFile.
    try { this.#write(attemptFile, payload) }
    catch { this.#close(binding); throw new SystemHelpRelayError('UNAVAILABLE') }
    return () => this.#close(binding)
  }
  #isBindingActive(binding: Binding): boolean {
    if (binding.closed || binding.logical.closed) return false
    if (
      (!binding.readOnly && this.#active.get(binding.nonce) !== binding) ||
      this.#bySession.get(binding.session) !== binding ||
      this.#bySessionKey.get(binding.sessionKey) !== binding
    ) {
      return false
    }
    let current = false
    try { current = binding.current() } catch { /* best-effort: a removed session is never authority */ }
    return current
  }
  activeAttemptBinding(sessionKey: string): BoundSystemHelpAttempt | undefined {
    const binding = this.#bySessionKey.get(sessionKey)
    if (!binding || binding.readOnly || !binding.attemptFile || !this.#isBindingActive(binding)) return undefined
    return Object.freeze({
      attemptFile: binding.attemptFile,
      nonce: binding.nonce,
      isActive: () => this.#isBindingActive(binding),
    })
  }
  hasActiveMcpAttempt(sessionKey: string): boolean {
    const binding = this.#bySessionKey.get(sessionKey)
    return Boolean(binding?.mcp && this.#isBindingActive(binding))
  }
  activeAttemptContextFile(sessionKey: string): string | undefined {
    return this.activeAttemptBinding(sessionKey)?.attemptFile
  }
  endAttempt(session: object): void {
    const binding = this.#bySession.get(session)
    if (binding) this.#close(binding)
  }
  #close(binding: Binding): void {
    binding.closed = true
    binding.mcp?.callers.clear()
    if (this.#active.get(binding.nonce) === binding) this.#active.delete(binding.nonce)
    if (this.#bySession.get(binding.session) === binding) this.#bySession.delete(binding.session)
    if (this.#bySessionKey.get(binding.sessionKey) === binding) this.#bySessionKey.delete(binding.sessionKey)
    if (binding.attemptFile) {
      try { rmSync(binding.attemptFile, { force: true }) } catch { /* best-effort: the attempt was revoked in memory before unlinking */ }
    }
  }
  #assertCurrent(binding: Binding): void {
    if (!this.#isBindingActive(binding)) throw new SystemHelpRelayError('INVALID_CONTEXT')
  }
  async #grant(binding: Binding): Promise<Grant> {
    const logical = binding.logical
    if (logical.grant && logical.grant.expiresAt > this.now() + 5000) return logical.grant
    logical.refreshing ??= (async () => {
      const raw = await this.post({ kind: 'refresh', bootstrap: logical.bootstrap })
      const result = z.object({ token: opaque, expiresAt: z.number().int() }).strict().safeParse(raw)
      if (!result.success || result.data.expiresAt <= this.now() || result.data.expiresAt > this.now() + 65000 || logical.closed) throw new SystemHelpRelayError('INVALID_CONTEXT')
      logical.grant = result.data
      return result.data
    })()
    const refreshing = logical.refreshing
    try { return await refreshing } finally { if (logical.refreshing === refreshing) logical.refreshing = undefined }
  }
  async #probeCapabilities(binding: Binding, grant: Grant): Promise<SystemHelpCapabilities> {
    const logical = binding.logical
    if (logical.capabilities) return logical.capabilities
    logical.capabilitiesPending ??= (async () => {
      let raw: unknown
      try {
        raw = await this.post({ kind: 'capabilities', grant: grant.token })
      } catch (e) {
        if (logical.grant === grant) logical.grant = undefined
        if (shouldDowngradeCapabilitiesError(e)) {
          if (!logical.closed) logical.capabilities = V1_DOWNGRADE_CAPABILITIES
          return V1_DOWNGRADE_CAPABILITIES
        }
        throw e
      }
      const normalized = normalizeCapabilitiesResponse(raw)
      if (!logical.closed) logical.capabilities = normalized
      return normalized
    })()
    const pending = logical.capabilitiesPending
    try { return await pending } finally { if (logical.capabilitiesPending === pending) logical.capabilitiesPending = undefined }
  }
  #buildUpstreamCommand(
    cmd: z.infer<typeof systemHelpCommand>,
    grantToken: string,
    caps: SystemHelpCapabilities | undefined,
  ): Record<string, unknown> {
    if (cmd.kind === 'catalog') {
      const { clientProtocolVersion: reqVersion, ...rest } = cmd
      if (caps?.protocolVersion === 2 && reqVersion !== undefined) {
        return { ...rest, clientProtocolVersion: reqVersion, grant: grantToken }
      }
      return { ...rest, grant: grantToken }
    }
    if (cmd.kind === 'read' || cmd.kind === 'result') {
      const { clientProtocolVersion: _ignored, ...rest } = cmd
      return { ...rest, grant: grantToken }
    }
    if (cmd.kind === 'prepare' || cmd.kind === 'apply') {
      const { clientProtocolVersion: reqVersion, ...rest } = cmd
      if (caps?.protocolVersion === 2) {
        return { ...rest, clientProtocolVersion: reqVersion ?? 1, grant: grantToken }
      }
      return { ...rest, grant: grantToken }
    }
    return { ...cmd, grant: grantToken }
  }
  async request(raw: unknown): Promise<unknown> {
    const parsed = requestSchema.safeParse(raw)
    if (!parsed.success) throw new SystemHelpRelayError('INVALID_INPUT')
    const input = parsed.data
    const binding = this.#active.get(input.nonce)
    if (!binding) throw new SystemHelpRelayError('INVALID_CONTEXT')
    const supplied = Buffer.from(input.context); const expected = Buffer.from(binding.logical.bootstrap)
    if (supplied.length !== expected.length || !equalWireBytes(supplied, expected)) throw new SystemHelpRelayError('INVALID_CONTEXT')
    if (binding.readOnly && !READ_ONLY_SYSTEM_HELP_KINDS.has(input.command.kind)) {
      throw new SystemHelpRelayError('UPSTREAM_REJECTED', {
        httpStatus: 403,
        upstreamCode: 'FORBIDDEN',
        safeMessage: getSystemHelpSafeErrorTemplate('FORBIDDEN').message,
      })
    }
    return this.#dispatch(binding, input.command)
  }

  // The existing signed caller authenticates the MCP connection, not the
  // operation. Its exact issuance must also belong to THIS submit attempt.
  // A cached MCP process that reads a newer caller file cannot carry an old
  // prepare/apply into the next attempt: require the public catalog correlation too.
  async requestMcp(caller: string, raw: unknown): Promise<unknown> {
    const parsed = mcpRequestSchema.safeParse(raw)
    if (!parsed.success) throw new SystemHelpRelayError('INVALID_INPUT')
    const { command, turnRef } = parsed.data
    if (command.kind !== 'catalog' && command.kind !== 'read' &&
        command.kind !== 'prepare' && command.kind !== 'apply' &&
        command.kind !== 'result' && command.kind !== 'lookup-by-key') {
      throw new SystemHelpRelayError('INVALID_INPUT')
    }
    const claims = verifyDelegateContextToken(caller)
    if (claims?.v !== 1 || claims.depth < 0) throw new SystemHelpRelayError('INVALID_CONTEXT')
    const binding = this.#bySessionKey.get(claims.sessionKey)
    if (!binding?.mcp || binding.mcp.agentId !== claims.agentId ||
        binding.mcp.sessionKey !== claims.sessionKey || binding.mcp.traceId !== claims.traceId ||
        !binding.mcp.callers.has(hashConsultTurnToken(caller)) ||
        (command.kind !== 'catalog' && turnRef !== binding.turnRef)) {
      throw new SystemHelpRelayError('INVALID_CONTEXT')
    }
    if ((binding.readOnly || claims.depth !== 0) && !READ_ONLY_SYSTEM_HELP_KINDS.has(command.kind)) {
      throw new SystemHelpRelayError('UPSTREAM_REJECTED', {
        httpStatus: 403,
        upstreamCode: 'FORBIDDEN',
        safeMessage: getSystemHelpSafeErrorTemplate('FORBIDDEN').message,
      })
    }
    const result = await this.#dispatch(binding, command)
    this.#assertCurrent(binding)
    if (command.kind === 'catalog') return { turnRef: binding.turnRef, catalog: result }
    if (command.kind === 'prepare') {
      const proposal = z.object({ id: z.string().uuid() }).safeParse(result)
      if (!proposal.success) throw new SystemHelpRelayError('UNAVAILABLE')
      return { proposal: result, reference: { type: 'system_action', proposalId: proposal.data.id } }
    }
    if (command.kind === 'apply') {
      const action = z.object({ id: z.string().uuid() }).safeParse(result)
      if (!action.success) throw new SystemHelpRelayError('UNAVAILABLE')
      return { action: result, reference: { type: 'system_action', proposalId: action.data.id } }
    }
    return result
  }

  async #dispatch(binding: Binding, cmd: z.infer<typeof systemHelpCommand>): Promise<unknown> {
    this.#assertCurrent(binding)
    const grant = await this.#grant(binding)
    this.#assertCurrent(binding)
    const needsCapabilitiesProbe =
      cmd.kind === 'capabilities' ||
      cmd.kind === 'lookup-by-key' ||
      (cmd.kind === 'catalog' && (cmd.cursor !== undefined || cmd.clientProtocolVersion !== undefined)) ||
      ((cmd.kind === 'prepare' || cmd.kind === 'apply') && cmd.clientProtocolVersion !== undefined)
    let caps = binding.logical.capabilities
    if (needsCapabilitiesProbe && !caps) {
      caps = await this.#probeCapabilities(binding, grant)
      this.#assertCurrent(binding)
    }
    if (cmd.kind === 'capabilities') return caps!
    if (cmd.kind === 'lookup-by-key' && !supportsV2Feature(caps, 'lookup-by-key')) {
      throw new SystemHelpRelayError('UPSTREAM_V2_UNSUPPORTED', {
        httpStatus: 501,
        upstreamCode: 'UPSTREAM_V2_UNSUPPORTED',
        safeMessage: getSystemHelpSafeErrorTemplate('UPSTREAM_V2_UNSUPPORTED').message,
      })
    }
    if (cmd.kind === 'catalog' && cmd.cursor !== undefined && !supportsV2Feature(caps, 'cursor-hmac-v2')) {
      throw new SystemHelpRelayError('UPSTREAM_V2_UNSUPPORTED', {
        httpStatus: 501,
        upstreamCode: 'UPSTREAM_V2_UNSUPPORTED',
        safeMessage: getSystemHelpSafeErrorTemplate('UPSTREAM_V2_UNSUPPORTED').message,
      })
    }
    const outgoing = this.#buildUpstreamCommand(cmd, grant.token, caps)
    let result: unknown
    try { result = await this.post(outgoing) }
    catch (e) { if (binding.logical.grant === grant) binding.logical.grant = undefined; throw e }
    this.#assertCurrent(binding)
    return result
  }
}

/** Testable fixed-endpoint transport. No caller URL, approval command, bearer forwarding or automatic retry. */
export function makeSystemHelpMasterClient(env: NodeJS.ProcessEnv = masterRequestSettings(), fetcher: typeof fetch = fetch): ((command: unknown) => Promise<unknown>) | undefined {
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  if (!base || !token) return undefined
  let endpoint: string
  try {
    const url = new URL(base)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined
    endpoint = new URL(SYSTEM_ACTIONS_INTERNAL_PATH, url).toString()
  } catch { return undefined }
  return async command => {
    let body: string
    try { body = JSON.stringify(command) } catch { throw new SystemHelpRelayError('INVALID_INPUT') }
    if (typeof body !== 'string' || Buffer.byteLength(body) > 4 * 1024 * 1024) throw new SystemHelpRelayError('INVALID_INPUT')
    let response: Response
    try { response = await fetcher(endpoint, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(15000), redirect: 'error' }) }
    catch { throw new SystemHelpRelayError('UNAVAILABLE') }
    if (!response.ok) {
      const errorDetails = await readBoundedUpstreamError(response, MAX_ERROR_BODY_BYTES)
      throw new SystemHelpRelayError('UPSTREAM_REJECTED', {
        httpStatus: response.status,
        ...errorDetails,
      })
    }
    if (!response.body) throw new SystemHelpRelayError('UNAVAILABLE')
    const chunks: Uint8Array[] = []; let size = 0
    const reader = response.body.getReader()
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break
        size += part.value.byteLength
        if (size > 4 * 1024 * 1024) throw new SystemHelpRelayError('UNAVAILABLE')
        chunks.push(part.value)
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    } catch { try { await reader.cancel() } catch {} ; throw new SystemHelpRelayError('UNAVAILABLE') }
    finally { reader.releaseLock() }
  }
}
export function installSystemHelpRelay(owner: object, env: NodeJS.ProcessEnv = masterRequestSettings()): void {
  const post = makeSystemHelpMasterClient(env)
  if (post) setSystemHelpRelay(owner, new SystemHelpRelay(post))
}
