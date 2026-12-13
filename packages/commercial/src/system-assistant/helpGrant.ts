/** Dedicated help authentication: bootstrap can only refresh; short grants carry explicit command caps and immutable admission snapshots. */
import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto'

export const SYSTEM_HELP_GRANT_TTL_MS = 60_000
export const SYSTEM_HELP_BOOTSTRAP_TTL_MS = 13 * 60 * 60 * 1000
const DOMAIN = 'openclaude.system-help.v1.'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type SystemHelpCommandKind =
  | 'catalog'
  | 'describe'
  | 'read'
  | 'prepare'
  | 'apply'
  | 'result'
  | 'lookup-by-key'

export type SystemHelpAdmissionSource =
  | 'interactive_main'
  | 'subagent'
  | 'swarm_readonly'
  | 'delegate'
  | 'browser_direct'

export type SystemHelpExecMode =
  | 'interactive'
  | 'subagent'
  | 'swarm_readonly'
  | 'delegate'

export type SystemHelpOrgRoleCap = 'member' | 'admin' | 'owner'

export interface SystemHelpOrgScopeCap {
  readonly orgId: string
  readonly orgRoleCap: SystemHelpOrgRoleCap
  readonly canManageBillingCap: boolean
}

/** 10-field immutable admission authorization snapshot (P0 v2.1 §2.2). */
export interface SystemHelpAdmissionSnapshot {
  readonly source: SystemHelpAdmissionSource
  readonly execMode: SystemHelpExecMode
  readonly allowedKinds: readonly SystemHelpCommandKind[]
  readonly actorRoleCap: 'user' | 'admin'
  readonly orgScopeCap: SystemHelpOrgScopeCap | null
  readonly userAuthzEpoch: string
  readonly orgMembershipEpoch: string | null
  readonly orgGlobalEpoch: string | null
  readonly sessionAgentEpoch: string
  readonly containerGeneration: string
}

export interface LiveOrgCapabilities {
  readonly orgId: string
  readonly orgRole: SystemHelpOrgRoleCap
  readonly canManageBilling: boolean
}

export interface LiveActorCapabilities {
  readonly role: 'user' | 'admin'
  readonly org: LiveOrgCapabilities | null
}

export interface IntersectedAdmissionCapabilities {
  readonly role: 'user' | 'admin'
  readonly org: SystemHelpOrgScopeCap | null
  readonly allowedKinds: readonly SystemHelpCommandKind[]
}

export interface SystemHelpIdentityScope {
  uid: string
  containerId: string
  sessionId: string
  agentId: string
  dispatchId: string
  attemptNo: number
  ownerId: string
  dispatchLeaseEpoch: string
  admission?: SystemHelpAdmissionSnapshot
}

export interface SystemHelpScope extends SystemHelpIdentityScope {
  securityEpoch: string
  allowedKinds?: readonly SystemHelpCommandKind[]
}

interface HelpStampV1 {
  version: 1
  purpose: 'system-help'
  audience: 'master-system-actions'
  nonce: string
  issuedAt: number
  expiresAt: number
}

interface HelpStampV2 {
  version: 2
  purpose: 'system-help'
  audience: 'master-system-actions'
  nonce: string
  issuedAt: number
  expiresAt: number
}

export interface SystemHelpBootstrapV1 extends SystemHelpIdentityScope, HelpStampV1 {
  scope: 'bootstrap_refresh'
  admission?: undefined
}

export interface SystemHelpBootstrapV2 extends SystemHelpIdentityScope, HelpStampV2 {
  scope: 'bootstrap_refresh'
  admission: SystemHelpAdmissionSnapshot
}

export type SystemHelpBootstrap = SystemHelpBootstrapV1 | SystemHelpBootstrapV2

export interface SystemHelpGrantV1 extends SystemHelpScope, HelpStampV1 {
  scope: 'read_prepare'
  admission?: undefined
  allowedKinds?: undefined
}

export interface SystemHelpGrantV2 extends SystemHelpScope, HelpStampV2 {
  scope: 'scoped_grant'
  allowedKinds: readonly SystemHelpCommandKind[]
  admission?: SystemHelpAdmissionSnapshot
}

export type SystemHelpGrant = SystemHelpGrantV1 | SystemHelpGrantV2

export class SystemHelpGrantError extends Error {
  constructor(readonly code: 'INVALID_CONTEXT' | 'CONTEXT_EXPIRED' | 'UNAVAILABLE') { super(code) }
}

const INTERACTIVE_MAIN_ALLOWED_KINDS: readonly SystemHelpCommandKind[] = Object.freeze([
  'catalog',
  'describe',
  'read',
  'prepare',
  'apply',
  'result',
  'lookup-by-key',
])

const SWARM_READONLY_ALLOWED_KINDS: readonly SystemHelpCommandKind[] = Object.freeze([
  'catalog',
  'describe',
  'read',
  'result',
  'lookup-by-key',
])

const EMPTY_ALLOWED_KINDS: readonly SystemHelpCommandKind[] = Object.freeze([])

const VALID_COMMAND_KINDS: ReadonlySet<string> = new Set<SystemHelpCommandKind>(INTERACTIVE_MAIN_ALLOWED_KINDS)
const WRITE_COMMAND_KINDS: ReadonlySet<string> = new Set<SystemHelpCommandKind>(['prepare', 'apply'])
const LEGACY_V1_READONLY_KINDS: ReadonlySet<string> = new Set<SystemHelpCommandKind>(SWARM_READONLY_ALLOWED_KINDS)
const VALID_ADMISSION_SOURCES: ReadonlySet<string> = new Set<SystemHelpAdmissionSource>([
  'interactive_main',
  'subagent',
  'swarm_readonly',
  'delegate',
  'browser_direct',
])
const VALID_EXEC_MODES: ReadonlySet<string> = new Set<SystemHelpExecMode>([
  'interactive',
  'subagent',
  'swarm_readonly',
  'delegate',
])
const ORG_ROLE_RANK: Readonly<Record<SystemHelpOrgRoleCap, number>> = {
  member: 0,
  admin: 1,
  owner: 2,
}

const ADMISSION_KEYS_SORTED = [
  'actorRoleCap',
  'allowedKinds',
  'containerGeneration',
  'execMode',
  'orgGlobalEpoch',
  'orgMembershipEpoch',
  'orgScopeCap',
  'sessionAgentEpoch',
  'source',
  'userAuthzEpoch',
].join(',')

const ORG_SCOPE_CAP_KEYS_SORTED = ['canManageBillingCap', 'orgId', 'orgRoleCap'].join(',')

const BASE_KEYS = [
  'version',
  'purpose',
  'audience',
  'scope',
  'nonce',
  'issuedAt',
  'expiresAt',
  'uid',
  'containerId',
  'sessionId',
  'agentId',
  'dispatchId',
  'attemptNo',
  'ownerId',
  'dispatchLeaseEpoch',
]
const BOOTSTRAP_V1_KEYS_SORTED = [...BASE_KEYS].sort().join(',')
const BOOTSTRAP_V2_KEYS_SORTED = [...BASE_KEYS, 'admission'].sort().join(',')
const GRANT_V1_KEYS_SORTED = [...BASE_KEYS, 'securityEpoch'].sort().join(',')
const GRANT_V2_NO_ADMISSION_KEYS_SORTED = [...BASE_KEYS, 'securityEpoch', 'allowedKinds'].sort().join(',')
const GRANT_V2_WITH_ADMISSION_KEYS_SORTED = [...BASE_KEYS, 'securityEpoch', 'allowedKinds', 'admission'].sort().join(',')

function decimal(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value)
}

function nonNegativeDecimal(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value)
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    ![...value].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
}

function safeNonWhitespaceToken(value: unknown, max: number, forbidColon = false): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 32 || code === 127) return false
    if (forbidColon && code === 58) return false
  }
  return true
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isOrgRoleCap(value: unknown): value is SystemHelpOrgRoleCap {
  return value === 'member' || value === 'admin' || value === 'owner'
}

function validIdentity(s: SystemHelpIdentityScope): boolean {
  return decimal(s.uid) && decimal(s.containerId) && text(s.sessionId, 256) && text(s.agentId, 64) &&
    typeof s.dispatchId === 'string' && UUID.test(s.dispatchId) &&
    Number.isSafeInteger(s.attemptNo) && s.attemptNo >= 1 && text(s.ownerId, 200) && decimal(s.dispatchLeaseEpoch)
}

/**
 * Hard mapping from admission source + execMode to maximum allowed command kinds (P0 v2.1 §2.2).
 * Unknown, mismatched, `subagent`, `delegate`, and `browser_direct` combinations fail closed to `[]`.
 */
export function allowedKindsForSource(
  source: SystemHelpAdmissionSource,
  execMode: SystemHelpExecMode,
): readonly SystemHelpCommandKind[] {
  if (source === 'interactive_main' && execMode === 'interactive') {
    return INTERACTIVE_MAIN_ALLOWED_KINDS
  }
  if (source === 'swarm_readonly' && execMode === 'swarm_readonly') {
    return SWARM_READONLY_ALLOWED_KINDS
  }
  return EMPTY_ALLOWED_KINDS
}

function normalizeUniqueCommandKinds(
  raw: unknown,
  permittedSet: ReadonlySet<string>,
): readonly SystemHelpCommandKind[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }
  const seen = new Set<SystemHelpCommandKind>()
  const out: SystemHelpCommandKind[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_COMMAND_KINDS.has(item) || !permittedSet.has(item)) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
    const kind = item as SystemHelpCommandKind
    if (seen.has(kind)) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
    seen.add(kind)
    out.push(kind)
  }
  return Object.freeze(out)
}

/**
 * Strictly validate all 10 fields of `SystemHelpAdmissionSnapshot` (P0 v2.1 §2.2).
 * Fails closed (`INVALID_CONTEXT`) on missing/extra fields, invalid epochs, empty/disallowed
 * `allowedKinds`, or missing `containerGeneration`.
 */
export function validateAdmissionSnapshot(raw: unknown): SystemHelpAdmissionSnapshot {
  if (!isPlainObject(raw) || Object.keys(raw).sort().join(',') !== ADMISSION_KEYS_SORTED) {
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }
  const {
    source,
    execMode,
    allowedKinds,
    actorRoleCap,
    orgScopeCap,
    userAuthzEpoch,
    orgMembershipEpoch,
    orgGlobalEpoch,
    sessionAgentEpoch,
    containerGeneration,
  } = raw

  if (
    typeof source !== 'string' || !VALID_ADMISSION_SOURCES.has(source) ||
    typeof execMode !== 'string' || !VALID_EXEC_MODES.has(execMode) ||
    (actorRoleCap !== 'user' && actorRoleCap !== 'admin') ||
    !decimal(userAuthzEpoch) ||
    !decimal(sessionAgentEpoch) ||
    !safeNonWhitespaceToken(containerGeneration, 128)
  ) {
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }

  const typedSource = source as SystemHelpAdmissionSource
  const typedExecMode = execMode as SystemHelpExecMode
  const sourceAllowed = allowedKindsForSource(typedSource, typedExecMode)
  if (sourceAllowed.length === 0) {
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }
  const normalizedKinds = normalizeUniqueCommandKinds(allowedKinds, new Set<string>(sourceAllowed))

  let normalizedOrgCap: SystemHelpOrgScopeCap | null = null
  let normalizedOrgMembershipEpoch: string | null = null
  let normalizedOrgGlobalEpoch: string | null = null

  if (orgScopeCap === null) {
    if (orgMembershipEpoch !== null || orgGlobalEpoch !== null) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
  } else {
    if (
      !isPlainObject(orgScopeCap) ||
      Object.keys(orgScopeCap).sort().join(',') !== ORG_SCOPE_CAP_KEYS_SORTED ||
      !safeNonWhitespaceToken(orgScopeCap.orgId, 128, true) ||
      !isOrgRoleCap(orgScopeCap.orgRoleCap) ||
      typeof orgScopeCap.canManageBillingCap !== 'boolean' ||
      !decimal(orgMembershipEpoch) ||
      !decimal(orgGlobalEpoch)
    ) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
    normalizedOrgCap = Object.freeze({
      orgId: orgScopeCap.orgId,
      orgRoleCap: orgScopeCap.orgRoleCap,
      canManageBillingCap: orgScopeCap.canManageBillingCap,
    })
    normalizedOrgMembershipEpoch = orgMembershipEpoch
    normalizedOrgGlobalEpoch = orgGlobalEpoch
  }

  return Object.freeze({
    source: typedSource,
    execMode: typedExecMode,
    allowedKinds: normalizedKinds,
    actorRoleCap,
    orgScopeCap: normalizedOrgCap,
    userAuthzEpoch,
    orgMembershipEpoch: normalizedOrgMembershipEpoch,
    orgGlobalEpoch: normalizedOrgGlobalEpoch,
    sessionAgentEpoch,
    containerGeneration,
  })
}

/**
 * Compute `liveCapabilities ∩ admissionSnapshotCap` (P0 v2.1 §2.2).
 * Never escalates above the immutable admission cap when a user is promoted after admission,
 * and immediately narrows when a user is demoted or loses/switches active organization scope.
 */
export function intersectAdmissionGrantCapabilities(
  live: LiveActorCapabilities,
  admission: SystemHelpAdmissionSnapshot,
): IntersectedAdmissionCapabilities {
  if (
    (live.role !== 'user' && live.role !== 'admin') ||
    (admission.actorRoleCap !== 'user' && admission.actorRoleCap !== 'admin')
  ) {
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }

  const role: 'user' | 'admin' = live.role === 'admin' && admission.actorRoleCap === 'admin' ? 'admin' : 'user'

  let org: SystemHelpOrgScopeCap | null = null
  if (admission.orgScopeCap !== null && live.org !== null && live.org.orgId === admission.orgScopeCap.orgId) {
    if (!isOrgRoleCap(live.org.orgRole) || !isOrgRoleCap(admission.orgScopeCap.orgRoleCap)) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
    const orgRoleCap: SystemHelpOrgRoleCap =
      ORG_ROLE_RANK[live.org.orgRole] <= ORG_ROLE_RANK[admission.orgScopeCap.orgRoleCap]
        ? live.org.orgRole
        : admission.orgScopeCap.orgRoleCap
    org = Object.freeze({
      orgId: admission.orgScopeCap.orgId,
      orgRoleCap,
      canManageBillingCap: live.org.canManageBilling === true && admission.orgScopeCap.canManageBillingCap === true,
    })
  }

  const sourceAllowedSet = new Set<string>(allowedKindsForSource(admission.source, admission.execMode))
  const seen = new Set<SystemHelpCommandKind>()
  const allowedKinds: SystemHelpCommandKind[] = []
  if (Array.isArray(admission.allowedKinds)) {
    for (const kind of admission.allowedKinds) {
      if (typeof kind === 'string' && sourceAllowedSet.has(kind) && !seen.has(kind as SystemHelpCommandKind)) {
        seen.add(kind as SystemHelpCommandKind)
        allowedKinds.push(kind as SystemHelpCommandKind)
      }
    }
  }

  return Object.freeze({
    role,
    org,
    allowedKinds: Object.freeze(allowedKinds),
  })
}

/**
 * Authorize an individual command kind against a verified short grant (P0 v2.1 §2.2).
 * - v2 `scoped_grant`: requires explicit membership in `grant.allowedKinds`, plus immutable
 *   `admission` proof (with valid `containerGeneration` and source cap) for any write kind.
 * - legacy v1 `read_prepare` (no admission snapshot): read-only kinds only; `prepare`/`apply`
 *   always fail closed (`false`).
 */
export function isCommandKindAllowedByGrant(
  grant: SystemHelpGrant,
  kind: SystemHelpCommandKind,
): boolean {
  if (typeof kind !== 'string' || !VALID_COMMAND_KINDS.has(kind)) return false
  if (grant.scope === 'read_prepare') {
    return LEGACY_V1_READONLY_KINDS.has(kind)
  }
  if (grant.scope !== 'scoped_grant') return false
  if (!Array.isArray(grant.allowedKinds) || !grant.allowedKinds.includes(kind)) return false
  if (grant.admission === undefined) {
    return !WRITE_COMMAND_KINDS.has(kind)
  }
  try {
    const admission = validateAdmissionSnapshot(grant.admission)
    return admission.allowedKinds.includes(kind) &&
      allowedKindsForSource(admission.source, admission.execMode).includes(kind)
  } catch {
    return false
  }
}

export class SystemHelpGrantSigner {
  readonly #key: Buffer
  #closed = false
  constructor(masterLedgerKey: Buffer, private readonly now: () => number = Date.now) {
    if (!Buffer.isBuffer(masterLedgerKey) || masterLedgerKey.length !== 32) throw new SystemHelpGrantError('INVALID_CONTEXT')
    this.#key = Buffer.from(hkdfSync('sha256', masterLedgerKey, Buffer.alloc(0), Buffer.from(DOMAIN), 32))
  }
  private mac(body: string): Buffer { return createHmac('sha256', this.#key).update(DOMAIN).update(body).digest() }
  private stamp<V extends 1 | 2>(version: V, ttl: number): V extends 1 ? HelpStampV1 : HelpStampV2 {
    if (this.#closed) throw new SystemHelpGrantError('UNAVAILABLE')
    const issuedAt = this.now()
    if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) throw new SystemHelpGrantError('INVALID_CONTEXT')
    return { version, purpose: 'system-help', audience: 'master-system-actions', nonce: randomUUID(), issuedAt, expiresAt: issuedAt + ttl } as V extends 1 ? HelpStampV1 : HelpStampV2
  }
  private identity(input: SystemHelpIdentityScope): Omit<SystemHelpIdentityScope, 'admission'> {
    if (!validIdentity(input)) throw new SystemHelpGrantError('INVALID_CONTEXT')
    // Explicit fields never carry cached role, business operation or browser approval material.
    return {
      uid: input.uid,
      containerId: input.containerId,
      sessionId: input.sessionId,
      agentId: input.agentId,
      dispatchId: input.dispatchId,
      attemptNo: input.attemptNo,
      ownerId: input.ownerId,
      dispatchLeaseEpoch: input.dispatchLeaseEpoch,
    }
  }
  private sign(payload: SystemHelpBootstrap | SystemHelpGrant): { token: string; expiresAt: number } {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    return { token: `${body}.${this.mac(body).toString('base64url')}`, expiresAt: payload.expiresAt }
  }
  /** Issued only alongside the original server-admitted frame; never from a caller's current-owner lookup. */
  issueBootstrap(input: SystemHelpIdentityScope): { token: string; expiresAt: number } {
    const base = this.identity(input)
    if (input.admission !== undefined) {
      const admission = validateAdmissionSnapshot(input.admission)
      return this.sign({
        ...base,
        ...this.stamp(2, SYSTEM_HELP_BOOTSTRAP_TTL_MS),
        scope: 'bootstrap_refresh',
        admission,
      })
    }
    return this.sign({
      ...base,
      ...this.stamp(1, SYSTEM_HELP_BOOTSTRAP_TTL_MS),
      scope: 'bootstrap_refresh',
    })
  }
  issue(input: SystemHelpScope): { token: string; expiresAt: number } {
    if (!nonNegativeDecimal(input.securityEpoch)) throw new SystemHelpGrantError('INVALID_CONTEXT')
    const base = this.identity(input)
    if (input.admission !== undefined) {
      const admission = validateAdmissionSnapshot(input.admission)
      const allowedKinds = input.allowedKinds !== undefined
        ? normalizeUniqueCommandKinds(input.allowedKinds, new Set<string>(admission.allowedKinds))
        : admission.allowedKinds
      return this.sign({
        ...base,
        ...this.stamp(2, SYSTEM_HELP_GRANT_TTL_MS),
        scope: 'scoped_grant',
        securityEpoch: input.securityEpoch,
        allowedKinds,
        admission,
      })
    }
    if (input.allowedKinds !== undefined) {
      const allowedKinds = normalizeUniqueCommandKinds(input.allowedKinds, LEGACY_V1_READONLY_KINDS)
      return this.sign({
        ...base,
        ...this.stamp(2, SYSTEM_HELP_GRANT_TTL_MS),
        scope: 'scoped_grant',
        securityEpoch: input.securityEpoch,
        allowedKinds,
      })
    }
    return this.sign({
      ...base,
      ...this.stamp(1, SYSTEM_HELP_GRANT_TTL_MS),
      scope: 'read_prepare',
      securityEpoch: input.securityEpoch,
    })
  }
  private verifyMacAndDecode(token: string): Record<string, unknown> {
    if (this.#closed) throw new SystemHelpGrantError('UNAVAILABLE')
    if (typeof token !== 'string' || token.length > 4096) throw new SystemHelpGrantError('INVALID_CONTEXT')
    const parts = token.split('.')
    const body = parts[0]
    const signature = parts[1]
    if (parts.length !== 2 || !body || !/^[A-Za-z0-9_-]+$/.test(body) || !signature || !/^[A-Za-z0-9_-]{43}$/.test(signature)) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
    const actual = Buffer.from(signature, 'base64url')
    if (actual.length !== 32 || actual.toString('base64url') !== signature || !timingSafeEqual(this.mac(body), actual)) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
    let raw: unknown
    try { raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { throw new SystemHelpGrantError('INVALID_CONTEXT') }
    if (!isPlainObject(raw)) throw new SystemHelpGrantError('INVALID_CONTEXT')
    return raw
  }
  private validateCommonStamp(raw: Record<string, unknown>, ttl: number): void {
    const now = this.now()
    if (
      raw.purpose !== 'system-help' ||
      raw.audience !== 'master-system-actions' ||
      typeof raw.nonce !== 'string' || !UUID.test(raw.nonce) ||
      !validIdentity(raw as unknown as SystemHelpIdentityScope) ||
      typeof raw.issuedAt !== 'number' || !Number.isSafeInteger(raw.issuedAt) || raw.issuedAt < 0 ||
      typeof raw.expiresAt !== 'number' || !Number.isSafeInteger(raw.expiresAt) ||
      raw.expiresAt - raw.issuedAt !== ttl ||
      raw.issuedAt > now
    ) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
    if (raw.expiresAt <= now) throw new SystemHelpGrantError('CONTEXT_EXPIRED')
  }
  /** Refresh authentication only. Caller must recheck its ORIGINAL owner/epoch and active durable scope. */
  verifyBootstrap(token: string): SystemHelpBootstrap {
    const raw = this.verifyMacAndDecode(token)
    const keysSorted = Object.keys(raw).sort().join(',')
    if (raw.scope !== 'bootstrap_refresh') throw new SystemHelpGrantError('INVALID_CONTEXT')
    if (raw.version === 1) {
      if (keysSorted !== BOOTSTRAP_V1_KEYS_SORTED) throw new SystemHelpGrantError('INVALID_CONTEXT')
      this.validateCommonStamp(raw, SYSTEM_HELP_BOOTSTRAP_TTL_MS)
      return raw as unknown as SystemHelpBootstrapV1
    }
    if (raw.version === 2) {
      if (keysSorted !== BOOTSTRAP_V2_KEYS_SORTED) throw new SystemHelpGrantError('INVALID_CONTEXT')
      const admission = validateAdmissionSnapshot(raw.admission)
      this.validateCommonStamp(raw, SYSTEM_HELP_BOOTSTRAP_TTL_MS)
      return { ...(raw as unknown as SystemHelpBootstrapV2), admission }
    }
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }
  /** Authentication only. PG must still match all scope fields, current account role/status, revocation epochs and security epoch. */
  verify(token: string): SystemHelpGrant {
    const raw = this.verifyMacAndDecode(token)
    const keysSorted = Object.keys(raw).sort().join(',')
    if (!nonNegativeDecimal(raw.securityEpoch)) throw new SystemHelpGrantError('INVALID_CONTEXT')
    if (raw.version === 1) {
      if (raw.scope !== 'read_prepare' || keysSorted !== GRANT_V1_KEYS_SORTED) {
        throw new SystemHelpGrantError('INVALID_CONTEXT')
      }
      this.validateCommonStamp(raw, SYSTEM_HELP_GRANT_TTL_MS)
      return raw as unknown as SystemHelpGrantV1
    }
    if (raw.version === 2) {
      if (raw.scope !== 'scoped_grant') throw new SystemHelpGrantError('INVALID_CONTEXT')
      if (keysSorted === GRANT_V2_WITH_ADMISSION_KEYS_SORTED) {
        const admission = validateAdmissionSnapshot(raw.admission)
        const allowedKinds = normalizeUniqueCommandKinds(raw.allowedKinds, new Set<string>(admission.allowedKinds))
        this.validateCommonStamp(raw, SYSTEM_HELP_GRANT_TTL_MS)
        return { ...(raw as unknown as SystemHelpGrantV2), allowedKinds, admission }
      }
      if (keysSorted === GRANT_V2_NO_ADMISSION_KEYS_SORTED) {
        const allowedKinds = normalizeUniqueCommandKinds(raw.allowedKinds, LEGACY_V1_READONLY_KINDS)
        this.validateCommonStamp(raw, SYSTEM_HELP_GRANT_TTL_MS)
        return { ...(raw as unknown as SystemHelpGrantV2), allowedKinds }
      }
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }
  close(): void { this.#closed = true; this.#key.fill(0) }
}

