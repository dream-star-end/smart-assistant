/**
 * P0 v2.1 authoritative public system policy engine (L3 identity).
 *
 * Enforces:
 *   1. Hard prohibited agent-effect boundary (§4.1: outbound messaging incl. `alerts.channel.test`
 *      across all risk tiers, container business writes, payment/withdrawal/payout, and
 *      governance auto-approval/decision).
 *   2. Real-time ACL matrix (Exit Gate #2): role, user status, orthogonal org fields
 *      (`orgRole`, `billingEnabled`, `rawBillingDelegate`, derived `canManageBilling`, `orgStatus`,
 *      fail-closed `multiActiveOrgs`), plan entitlements (`org-max`/`org-ultra`), model policy
 *      (explicit `deniedModelIds` overrides grants and admin), UID 3 / non-UID-3 admin,
 *      `dogfood` / `prod`, `serviceEnabled`, and zero automatic governance decisions.
 *   3. 10-field immutable `SystemHelpAdmissionSnapshot` intersection (strictly narrows, never
 *      escalates above admission caps).
 *   4. Strict 3-channel separation (`normal` / `owner_rescue` / `reconcile`):
 *      - `normal` fails closed on unregistered/retired operation IDs and disabled services;
 *      - `owner_rescue` / `reconcile` preserve demoted-admin isolation on `admin.*` while allowing
 *        safe status/deny/reconcile on retired operations without exposing sensitive previews.
 *   5. V2 catalog pagination cursor HMAC-SHA256 signing & constant-time verification bound to
 *      `{ subjectId, userAuthzEpoch, filterHash, catalogVersion, after }`.
 */
import { createHash } from 'node:crypto'
import type { SystemActionRiskTier } from '@openclaude/protocol'
import { constantTimeEqualUtf8 } from '../crypto/deviceSignature.js'
import {
  roleAtLeast,
  type MembershipStatus,
  type OrgRole,
  type OrgRoleGate,
  type OrgStatus,
} from '../org/types.js'
import type {
  SystemHelpAdmissionSnapshot,
  SystemHelpAdmissionSource,
  SystemHelpCommandKind,
  SystemHelpExecMode,
  SystemHelpOrgRoleCap,
} from '../system-assistant/helpGrant.js'

export type PolicyChannel = 'normal' | 'owner_rescue' | 'reconcile'
export type PolicyDeploymentFlavor = 'dogfood' | 'prod'
export type PolicyEntrySurface = 'agent_system_help' | 'http_human' | 'browser_confirmation'
export type ProhibitedEffectCategory =
  | 'outbound_message'
  | 'container_write'
  | 'payment_payout'
  | 'governance_approval'

export type PolicyDecisionCode =
  | 'ALLOW'
  | 'FORBIDDEN'
  | 'UNAVAILABLE'
  | 'CONFIRMATION_REQUIRED'
  | 'CLIENT_UPGRADE_REQUIRED'

export interface PolicyOrgContext {
  readonly orgId: string
  readonly orgRole: OrgRole
  readonly orgStatus: OrgStatus
  readonly membershipStatus?: MembershipStatus
  /** Consumption switch (`org_memberships.billing_enabled`): orthogonal to billing management. */
  readonly billingEnabled: boolean
  /** Raw delegate bit (`org_memberships.billing_delegate`): owner without bit stays false here. */
  readonly rawBillingDelegate: boolean
  /** Derived effective billing management entitlement (`orgRole === 'owner' || rawBillingDelegate`). */
  readonly canManageBilling?: boolean
  /** Active org membership count; `>= 2` always fails closed on normal channel (P0 alert condition). */
  readonly activeOrgCount?: number
}

export interface PolicyPlanContext {
  readonly userPlanCode?: string | null
  readonly userPlanTier?: number | null
  readonly orgPlanCode?: string | null
}

export interface PolicyModelEntitlement {
  readonly grantedModelIds?: ReadonlySet<string> | readonly string[]
  readonly deniedModelIds?: ReadonlySet<string> | readonly string[]
}

export interface PolicyLiveEpochs {
  readonly userAuthzEpoch?: string | null
  readonly orgMembershipEpoch?: string | null
  readonly orgGlobalEpoch?: string | null
  readonly sessionAgentEpoch?: string | null
  readonly containerGeneration?: string | null
}

export interface PolicySubject {
  readonly userId: string
  readonly role: 'user' | 'admin'
  readonly userStatus?: 'active' | 'suspended' | 'deleting' | 'deleted'
  readonly org?: PolicyOrgContext | null
  /** Explicit multi-active-org violation flag (always fails closed on normal channel). */
  readonly multiActiveOrgs?: boolean
  readonly plan?: PolicyPlanContext | null
  readonly modelPolicy?: PolicyModelEntitlement | null
  /** 10-field immutable admission snapshot for agent/system-help requests (strictly narrows). */
  readonly admission?: SystemHelpAdmissionSnapshot | null
  /** Optional live revocation epochs for verifying against `admission`. */
  readonly liveEpochs?: PolicyLiveEpochs | null
  /** Set when subject lost privileges after a terminal commit (triggers summary redaction on rescue). */
  readonly postCommitRevoked?: boolean
}

export interface PolicyEnvironment {
  readonly flavor: PolicyDeploymentFlavor
  readonly serviceEnabled: boolean
  /** Defaults to `flavor === 'dogfood' && serviceEnabled` when omitted. */
  readonly governanceServiceEnabled?: boolean
  /** Defaults to `'agent_system_help'` (strictest fail-closed boundary). */
  readonly entrySurface?: PolicyEntrySurface
  /** Domain-level write circuit breaker: blocks normal writes, never blocks owner_rescue/reconcile. */
  readonly writeCircuitBreakerOpen?: boolean
}

export interface PolicyOrgRequirement {
  readonly requiredOrgRole?: OrgRoleGate
  readonly requireBillingManage?: boolean
  readonly requireOrgBillingEnabled?: boolean
  readonly orgScoped?: boolean
}

export interface PolicyModelRequirement {
  readonly modelId: string
  readonly visibility?: 'public' | 'admin' | 'hidden'
  readonly minPlanCode?: string | null
  readonly minPlanTier?: number | null
}

export interface PolicyOperationMeta {
  readonly id: string
  readonly effect: 'read' | 'write'
  /** Must be supplied from `registry.isOperationRegistered(id)`. Unknown/retired fails closed on normal. */
  readonly registered: boolean
  readonly roles?: readonly ('user' | 'admin')[]
  readonly riskTier?: SystemActionRiskTier
  readonly minProtocolVersion?: 1 | 2
  readonly domain?: 'general' | 'admin' | 'org' | 'billing' | 'model' | 'governance'
  readonly prohibitedCategory?: ProhibitedEffectCategory | string
  readonly requireUid3?: boolean
  readonly allowedFlavors?: readonly PolicyDeploymentFlavor[]
  readonly org?: PolicyOrgRequirement
  readonly minPlanCode?: string | null
  readonly minPlanTier?: number | null
  readonly model?: PolicyModelRequirement
  /** Marks governance approval/decision operations that agents may never auto-decide. */
  readonly isGovernanceDecision?: boolean
}

export interface EvaluateSystemPolicyInput {
  readonly channel: PolicyChannel
  readonly subject: PolicySubject
  readonly environment: PolicyEnvironment
  readonly operation: PolicyOperationMeta
  readonly commandKind?: SystemHelpCommandKind
  readonly clientProtocolVersion?: 1 | 2
}

export interface EffectivePolicyOrg {
  readonly orgId: string
  readonly orgRole: OrgRole
  readonly billingEnabled: boolean
  readonly rawBillingDelegate: boolean
  readonly canManageBilling: boolean
}

export interface PolicyDecision {
  readonly allowed: boolean
  readonly code: PolicyDecisionCode
  readonly reason: string
  readonly channel: PolicyChannel
  readonly effectiveRole: 'user' | 'admin'
  readonly effectiveOrg: EffectivePolicyOrg | null
  readonly allowedKinds: readonly SystemHelpCommandKind[] | null
  readonly allowSensitivePreview: boolean
  readonly redactSensitiveSummary: boolean
}

export interface CatalogCursorPayload {
  readonly subjectId: string
  readonly userAuthzEpoch: string
  readonly filterHash: string
  readonly catalogVersion: string
  readonly after: string
}

export interface CatalogCursorExpectedBinding {
  readonly subjectId: string
  readonly userAuthzEpoch: string
  readonly filterHash: string
  readonly catalogVersion: string
}

export type VerifyCatalogCursorResult =
  | { readonly ok: true; readonly after: string }
  | { readonly ok: false; readonly code: 'INVALID_INPUT' }

/**
 * Hard P0 v2.1 §4.1 prohibited agent-effect IDs. Regardless of risk tier or admin role,
 * agent channels always fail closed (`FORBIDDEN`) for these operations.
 */
export const PROHIBITED_AGENT_EFFECT_IDS: ReadonlySet<string> = new Set([
  // 1. Outbound messaging (incl. alerts.channel.test across all risk tiers)
  'alerts.channel.test',
  'admin.alerts.channel.test',
  'admin.alerts.test',
  'outbound.message.send',
  // 2. Container business writes (deferred to P2-B)
  'container.business.write',
  'container.files.write',
  'container.proxy.write',
  'container.exec.write',
  // 3. Payment / withdrawal / payout (deferred to P2-C)
  'payment.create',
  'payment.withdraw',
  'payment.payout',
  'site-pay.withdraw',
  'site-pay.payout',
  'site.pay.withdraw',
  'site.pay.payout',
  'creator.earnings.withdraw',
  'admin.site-pay.payout',
  // 4. Governance approval / breaker unlock / mode mutation (zero agent auto-decision)
  'governance.approval.approve',
  'governance.approval.reject',
  'governance.approval.resume',
  'governance.mode.update',
  'governance.breaker.unlock',
  'admin.governance.approve',
  'admin.governance.reject',
  'admin.governance.resume',
  'admin.governance.mode',
  'admin.governance.breaker.unlock',
])

const PROHIBITED_CATEGORIES: ReadonlySet<string> = new Set([
  'outbound_message',
  'outbound',
  'container_write',
  'payment_payout',
  'payment',
  'payout',
  'withdrawal',
  'governance_approval',
  'governance',
])

/** Canonical L0 policy metadata for `org.self.permissions` (P0 v2.1 §4.2 card #4). */
export const ORG_SELF_PERMISSIONS_POLICY_META: PolicyOperationMeta = Object.freeze({
  id: 'org.self.permissions',
  effect: 'read',
  registered: true,
  roles: Object.freeze(['user', 'admin'] as const),
  domain: 'org',
  org: Object.freeze({
    orgScoped: true,
    requiredOrgRole: 'member',
  }),
})

const PLAN_TIER_BY_CODE: Readonly<Record<string, number>> = Object.freeze({
  free: 0,
  pro: 1,
  'org-pro': 1,
  plus: 2,
  team: 2,
  max: 3,
  'org-max': 3,
  ultra: 4,
  'org-ultra': 4,
})

const ORG_CODES_MEETING_USER_MAX: ReadonlySet<string> = new Set(['org-max', 'org-ultra'])
const ORG_CODES_MEETING_USER_PRO: ReadonlySet<string> = new Set(['org-pro', 'org-max', 'org-ultra'])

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
const VALID_COMMAND_KINDS: ReadonlySet<string> = new Set(INTERACTIVE_MAIN_ALLOWED_KINDS)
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
const ORG_ROLE_RANK: Readonly<Record<SystemHelpOrgRoleCap, number>> = Object.freeze({
  member: 0,
  admin: 1,
  owner: 2,
})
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

const POSITIVE_DECIMAL_RE = /^[1-9][0-9]{0,18}$/
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const CURSOR_PAYLOAD_KEYS_SORTED = [
  'after',
  'catalogVersion',
  'filterHash',
  'subjectId',
  'userAuthzEpoch',
  'v',
].join(',')
const CURSOR_KEY_DOMAIN = 'openclaude.system-help.catalog-cursor.key.v2'
const CURSOR_SIGN_DOMAIN = 'openclaude.system-help.catalog-cursor.sig.v2.'
const HMAC_SHA256_BLOCK_SIZE = 64

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function isSafeToken(value: unknown, maxLen: number, forbidColon = false): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) return false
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

function isOrgRole(value: unknown): value is OrgRole {
  return value === 'member' || value === 'admin' || value === 'owner'
}

function hasModelId(collection: ReadonlySet<string> | readonly string[] | undefined, id: string): boolean {
  if (!collection) return false
  if (collection instanceof Set) return collection.has(id)
  if (Array.isArray(collection)) return collection.includes(id)
  return false
}

const GOVERNANCE_READ_SUFFIXES = ['.read', '.list', '.get', '.status', '.view', '.inspect'] as const

/** Check whether an operation ID or category falls inside P0 v2.1 §4.1 hard prohibited agent effects. */
export function isProhibitedAgentOperation(
  operationId: string,
  category?: ProhibitedEffectCategory | string,
): boolean {
  if (typeof category === 'string' && PROHIBITED_CATEGORIES.has(category.trim().toLowerCase())) {
    return true
  }
  if (typeof operationId !== 'string' || operationId.length === 0) return true
  const normalized = operationId.trim().toLowerCase()
  if (PROHIBITED_AGENT_EFFECT_IDS.has(normalized)) return true
  if (
    normalized.startsWith('alerts.channel.test.') ||
    normalized.startsWith('admin.alerts.channel.test')
  ) {
    return true
  }
  if (normalized.startsWith('governance.') || normalized.startsWith('admin.governance.')) {
    const isReadOnlyGovernance = GOVERNANCE_READ_SUFFIXES.some(suffix => normalized.endsWith(suffix))
    if (!isReadOnlyGovernance) return true
  }
  if (
    normalized.startsWith('container.') &&
    (normalized.includes('.write') || normalized.endsWith('.exec'))
  ) {
    return true
  }
  if (
    normalized.startsWith('payment.') ||
    normalized.startsWith('site-pay.') ||
    normalized.startsWith('site.pay.') ||
    normalized.endsWith('.withdraw') ||
    normalized.endsWith('.payout')
  ) {
    return true
  }
  return false
}

function isGovernanceOperation(operation: PolicyOperationMeta): boolean {
  if (operation.domain === 'governance' || operation.isGovernanceDecision === true) return true
  if (operation.prohibitedCategory === 'governance_approval' || operation.prohibitedCategory === 'governance') {
    return true
  }
  const normalized = operation.id.trim().toLowerCase()
  return normalized.startsWith('governance.') || normalized.startsWith('admin.governance.')
}

function allowedKindsForAdmissionSource(
  source: SystemHelpAdmissionSource,
  execMode: SystemHelpExecMode,
): readonly SystemHelpCommandKind[] {
  if (source === 'interactive_main' && execMode === 'interactive') return INTERACTIVE_MAIN_ALLOWED_KINDS
  if (source === 'swarm_readonly' && execMode === 'swarm_readonly') return SWARM_READONLY_ALLOWED_KINDS
  return []
}

function parseAdmissionSnapshotStrict(raw: unknown): SystemHelpAdmissionSnapshot | null {
  if (!isPlainObject(raw) || Object.keys(raw).sort().join(',') !== ADMISSION_KEYS_SORTED) return null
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
    typeof source !== 'string' ||
    !VALID_ADMISSION_SOURCES.has(source) ||
    typeof execMode !== 'string' ||
    !VALID_EXEC_MODES.has(execMode) ||
    (actorRoleCap !== 'user' && actorRoleCap !== 'admin') ||
    typeof userAuthzEpoch !== 'string' ||
    !POSITIVE_DECIMAL_RE.test(userAuthzEpoch) ||
    typeof sessionAgentEpoch !== 'string' ||
    !POSITIVE_DECIMAL_RE.test(sessionAgentEpoch) ||
    !isSafeToken(containerGeneration, 128)
  ) {
    return null
  }
  const sourceAllowed = allowedKindsForAdmissionSource(
    source as SystemHelpAdmissionSource,
    execMode as SystemHelpExecMode,
  )
  if (sourceAllowed.length === 0 || !Array.isArray(allowedKinds) || allowedKinds.length === 0) {
    return null
  }
  const permittedSet = new Set<string>(sourceAllowed)
  const seen = new Set<SystemHelpCommandKind>()
  const normalizedKinds: SystemHelpCommandKind[] = []
  for (const item of allowedKinds) {
    if (
      typeof item !== 'string' ||
      !VALID_COMMAND_KINDS.has(item) ||
      !permittedSet.has(item) ||
      seen.has(item as SystemHelpCommandKind)
    ) {
      return null
    }
    const kind = item as SystemHelpCommandKind
    seen.add(kind)
    normalizedKinds.push(kind)
  }

  let normalizedOrgCap: SystemHelpAdmissionSnapshot['orgScopeCap'] = null
  let normalizedOrgMembershipEpoch: string | null = null
  let normalizedOrgGlobalEpoch: string | null = null
  if (orgScopeCap === null) {
    if (orgMembershipEpoch !== null || orgGlobalEpoch !== null) return null
  } else {
    if (
      !isPlainObject(orgScopeCap) ||
      Object.keys(orgScopeCap).sort().join(',') !== ORG_SCOPE_CAP_KEYS_SORTED ||
      !isSafeToken(orgScopeCap.orgId, 128, true) ||
      !isOrgRole(orgScopeCap.orgRoleCap) ||
      typeof orgScopeCap.canManageBillingCap !== 'boolean' ||
      typeof orgMembershipEpoch !== 'string' ||
      !POSITIVE_DECIMAL_RE.test(orgMembershipEpoch) ||
      typeof orgGlobalEpoch !== 'string' ||
      !POSITIVE_DECIMAL_RE.test(orgGlobalEpoch)
    ) {
      return null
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
    source: source as SystemHelpAdmissionSource,
    execMode: execMode as SystemHelpExecMode,
    allowedKinds: Object.freeze(normalizedKinds),
    actorRoleCap,
    orgScopeCap: normalizedOrgCap,
    userAuthzEpoch,
    orgMembershipEpoch: normalizedOrgMembershipEpoch,
    orgGlobalEpoch: normalizedOrgGlobalEpoch,
    sessionAgentEpoch,
    containerGeneration,
  })
}

function hasMultiActiveOrgViolation(subject: PolicySubject): boolean {
  return (
    subject.multiActiveOrgs === true ||
    (subject.org?.activeOrgCount !== undefined && subject.org.activeOrgCount >= 2)
  )
}

function resolveLiveActiveOrg(subject: PolicySubject): EffectivePolicyOrg | null {
  if (hasMultiActiveOrgViolation(subject)) return null
  const org = subject.org
  if (!org) return null
  if (org.orgStatus !== 'active' || (org.membershipStatus ?? 'active') !== 'active') return null
  if (!isOrgRole(org.orgRole)) return null
  if (org.activeOrgCount !== undefined && org.activeOrgCount !== 1) return null
  const rawBillingDelegate = org.rawBillingDelegate === true
  const derivedCanManageBilling = org.orgRole === 'owner' || rawBillingDelegate
  const canManageBilling = derivedCanManageBilling && org.canManageBilling !== false
  return Object.freeze({
    orgId: org.orgId,
    orgRole: org.orgRole,
    billingEnabled: org.billingEnabled === true,
    rawBillingDelegate,
    canManageBilling,
  })
}

function intersectWithAdmission(
  subject: PolicySubject,
  liveOrg: EffectivePolicyOrg | null,
  admission: SystemHelpAdmissionSnapshot,
): {
  readonly effectiveRole: 'user' | 'admin'
  readonly effectiveOrg: EffectivePolicyOrg | null
  readonly allowedKinds: readonly SystemHelpCommandKind[]
} {
  const effectiveRole: 'user' | 'admin' =
    subject.role === 'admin' && admission.actorRoleCap === 'admin' ? 'admin' : 'user'

  let effectiveOrg: EffectivePolicyOrg | null = null
  if (
    admission.orgScopeCap !== null &&
    liveOrg !== null &&
    liveOrg.orgId === admission.orgScopeCap.orgId
  ) {
    const orgRole: OrgRole =
      ORG_ROLE_RANK[liveOrg.orgRole] <= ORG_ROLE_RANK[admission.orgScopeCap.orgRoleCap]
        ? liveOrg.orgRole
        : admission.orgScopeCap.orgRoleCap
    effectiveOrg = Object.freeze({
      orgId: liveOrg.orgId,
      orgRole,
      billingEnabled: liveOrg.billingEnabled,
      rawBillingDelegate:
        liveOrg.rawBillingDelegate === true && admission.orgScopeCap.canManageBillingCap === true,
      canManageBilling:
        liveOrg.canManageBilling === true && admission.orgScopeCap.canManageBillingCap === true,
    })
  }

  return {
    effectiveRole,
    effectiveOrg,
    allowedKinds: admission.allowedKinds,
  }
}

function verifyAdmissionLiveEpochs(
  admission: SystemHelpAdmissionSnapshot,
  liveEpochs: PolicyLiveEpochs | null | undefined,
): string | null {
  if (!liveEpochs) return null
  if (
    liveEpochs.userAuthzEpoch !== undefined &&
    liveEpochs.userAuthzEpoch !== admission.userAuthzEpoch
  ) {
    return 'EPOCH_MISMATCH'
  }
  if (
    liveEpochs.sessionAgentEpoch !== undefined &&
    liveEpochs.sessionAgentEpoch !== admission.sessionAgentEpoch
  ) {
    return 'EPOCH_MISMATCH'
  }
  if (admission.orgScopeCap !== null) {
    if (
      liveEpochs.orgMembershipEpoch !== undefined &&
      liveEpochs.orgMembershipEpoch !== admission.orgMembershipEpoch
    ) {
      return 'EPOCH_MISMATCH'
    }
    if (
      liveEpochs.orgGlobalEpoch !== undefined &&
      liveEpochs.orgGlobalEpoch !== admission.orgGlobalEpoch
    ) {
      return 'EPOCH_MISMATCH'
    }
  }
  if (
    liveEpochs.containerGeneration !== undefined &&
    liveEpochs.containerGeneration !== admission.containerGeneration
  ) {
    return 'CONTAINER_GENERATION_MISMATCH'
  }
  return null
}

function planCodeToTier(code: string | null | undefined): number | null {
  if (!code) return null
  const normalized = code.trim().toLowerCase()
  return normalized in PLAN_TIER_BY_CODE ? PLAN_TIER_BY_CODE[normalized]! : null
}

function meetsEffectiveMinPlan(args: {
  minPlanCode?: string | null
  minPlanTier?: number | null
  plan?: PolicyPlanContext | null
  orgActive: boolean
}): boolean {
  const minCode = args.minPlanCode?.trim().toLowerCase() ?? null
  const minTier = args.minPlanTier ?? planCodeToTier(minCode)
  if (!minCode && minTier === null) return true

  const userTier = args.plan?.userPlanTier ?? planCodeToTier(args.plan?.userPlanCode)
  const effectiveOrgPlanCode = args.orgActive
    ? (args.plan?.orgPlanCode?.trim().toLowerCase() ?? null)
    : null

  if (minCode?.startsWith('org-')) {
    if (!effectiveOrgPlanCode) return false
    const orgTier = planCodeToTier(effectiveOrgPlanCode)
    return orgTier !== null && minTier !== null && orgTier >= minTier
  }

  if (userTier !== null && minTier !== null && userTier >= minTier) return true

  if (effectiveOrgPlanCode) {
    if (minCode === 'max' && ORG_CODES_MEETING_USER_MAX.has(effectiveOrgPlanCode)) return true
    if (minCode === 'ultra' && effectiveOrgPlanCode === 'org-ultra') return true
    if (minCode === 'pro' && ORG_CODES_MEETING_USER_PRO.has(effectiveOrgPlanCode)) return true
    const orgTier = planCodeToTier(effectiveOrgPlanCode)
    if (orgTier !== null && minTier !== null && orgTier >= minTier) return true
  }

  return false
}

function makeDecision(params: {
  allowed: boolean
  code: PolicyDecisionCode
  reason: string
  channel: PolicyChannel
  effectiveRole: 'user' | 'admin'
  effectiveOrg: EffectivePolicyOrg | null
  allowedKinds: readonly SystemHelpCommandKind[] | null
  allowSensitivePreview?: boolean
  redactSensitiveSummary?: boolean
}): PolicyDecision {
  return Object.freeze({
    allowed: params.allowed,
    code: params.code,
    reason: params.reason,
    channel: params.channel,
    effectiveRole: params.effectiveRole,
    effectiveOrg: params.effectiveOrg,
    allowedKinds: params.allowedKinds,
    allowSensitivePreview: params.allowSensitivePreview ?? false,
    redactSensitiveSummary: params.redactSensitiveSummary ?? false,
  })
}

function evaluateGovernanceCheck(
  operation: PolicyOperationMeta,
  subject: PolicySubject,
  effectiveRole: 'user' | 'admin',
  environment: PolicyEnvironment,
  entrySurface: PolicyEntrySurface,
): { code: PolicyDecisionCode; reason: string } | null {
  if (!isGovernanceOperation(operation)) return null
  if (
    entrySurface === 'agent_system_help' &&
    (operation.effect === 'write' || operation.isGovernanceDecision === true)
  ) {
    return { code: 'FORBIDDEN', reason: 'GOVERNANCE_AUTO_DECISION_FORBIDDEN' }
  }
  if (effectiveRole !== 'admin') {
    return { code: 'FORBIDDEN', reason: 'ADMIN_ROLE_REQUIRED' }
  }
  if (String(subject.userId) !== '3') {
    return { code: 'FORBIDDEN', reason: 'UID3_REQUIRED' }
  }
  if (environment.flavor !== 'dogfood') {
    return { code: 'FORBIDDEN', reason: 'GOVERNANCE_UNAVAILABLE_IN_PROD' }
  }
  const governanceEnabled =
    environment.governanceServiceEnabled !== undefined
      ? environment.governanceServiceEnabled
      : environment.serviceEnabled
  if (!governanceEnabled || !environment.serviceEnabled) {
    return { code: 'UNAVAILABLE', reason: 'GOVERNANCE_SERVICE_DISABLED' }
  }
  return null
}

function evaluateOrgCheck(
  req: PolicyOrgRequirement | undefined,
  subject: PolicySubject,
  effectiveOrg: EffectivePolicyOrg | null,
): { code: PolicyDecisionCode; reason: string } | null {
  if (!req) return null
  const needsOrg =
    req.orgScoped === true ||
    req.requiredOrgRole !== undefined ||
    req.requireBillingManage === true ||
    req.requireOrgBillingEnabled === true
  if (!needsOrg) return null

  if (!subject.org) {
    return { code: 'FORBIDDEN', reason: 'ORG_MEMBERSHIP_REQUIRED' }
  }
  if (subject.org.orgStatus !== 'active' || (subject.org.membershipStatus ?? 'active') !== 'active') {
    return { code: 'FORBIDDEN', reason: 'ORG_INACTIVE' }
  }
  if (!effectiveOrg) {
    return { code: 'FORBIDDEN', reason: 'ORG_SCOPE_CAP_EXCEEDED' }
  }
  if (req.requiredOrgRole === 'billing' || req.requireBillingManage === true) {
    if (!effectiveOrg.canManageBilling) {
      return { code: 'FORBIDDEN', reason: 'ORG_BILLING_MANAGE_REQUIRED' }
    }
  }
  if (req.requiredOrgRole && req.requiredOrgRole !== 'billing') {
    if (!roleAtLeast(effectiveOrg.orgRole, req.requiredOrgRole)) {
      return { code: 'FORBIDDEN', reason: 'ORG_ROLE_INSUFFICIENT' }
    }
  }
  if (req.requireOrgBillingEnabled === true && !effectiveOrg.billingEnabled) {
    return { code: 'FORBIDDEN', reason: 'ORG_BILLING_DISABLED' }
  }
  return null
}

function evaluateModelCheck(
  req: PolicyModelRequirement | undefined,
  effectiveRole: 'user' | 'admin',
  subject: PolicySubject,
  orgActive: boolean,
): { code: PolicyDecisionCode; reason: string } | null {
  if (!req) return null
  const entitlement = subject.modelPolicy
  // Explicit deny ALWAYS takes precedence over explicit grant and admin role.
  if (hasModelId(entitlement?.deniedModelIds, req.modelId)) {
    return { code: 'FORBIDDEN', reason: 'MODEL_EXPLICITLY_DENIED' }
  }
  const visibility = req.visibility ?? 'public'
  const granted = hasModelId(entitlement?.grantedModelIds, req.modelId)
  if (visibility === 'hidden' && !granted) {
    return { code: 'FORBIDDEN', reason: 'MODEL_NOT_VISIBLE' }
  }
  if (visibility === 'admin' && effectiveRole !== 'admin' && !granted) {
    return { code: 'FORBIDDEN', reason: 'MODEL_NOT_VISIBLE' }
  }
  if (
    !meetsEffectiveMinPlan({
      minPlanCode: req.minPlanCode,
      minPlanTier: req.minPlanTier,
      plan: subject.plan,
      orgActive,
    })
  ) {
    return { code: 'FORBIDDEN', reason: 'PLAN_UPGRADE_REQUIRED' }
  }
  return null
}

function evaluateCommandKindCheck(
  allowedKinds: readonly SystemHelpCommandKind[] | null,
  channel: PolicyChannel,
  operation: PolicyOperationMeta,
  commandKind: SystemHelpCommandKind | undefined,
): string | null {
  if (allowedKinds === null) return null
  if (commandKind !== undefined) {
    return allowedKinds.includes(commandKind) ? null : 'COMMAND_KIND_NOT_ALLOWED'
  }
  if (channel === 'normal') {
    if (operation.effect === 'write') {
      return allowedKinds.includes('prepare') || allowedKinds.includes('apply')
        ? null
        : 'COMMAND_KIND_NOT_ALLOWED'
    }
    return allowedKinds.includes('read') ? null : 'COMMAND_KIND_NOT_ALLOWED'
  }
  return null
}

function evaluateRescueOrReconcileChannel(
  input: EvaluateSystemPolicyInput,
  effectiveRole: 'user' | 'admin',
  effectiveOrg: EffectivePolicyOrg | null,
  allowedKinds: readonly SystemHelpCommandKind[] | null,
): PolicyDecision {
  const { channel, subject, operation, commandKind } = input
  const base = { channel, effectiveRole, effectiveOrg, allowedKinds }

  if (commandKind !== undefined && allowedKinds !== null && !allowedKinds.includes(commandKind)) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'COMMAND_KIND_NOT_ALLOWED' })
  }
  // Preserve adminSystemOperations.test.ts:932-966 demoted-admin isolation on ALL channels.
  if (operation.id.startsWith('admin.') && effectiveRole !== 'admin') {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'ADMIN_ROLE_REQUIRED' })
  }
  if (operation.registered && operation.roles && !operation.roles.includes(effectiveRole)) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'ROLE_NOT_ALLOWED' })
  }
  return makeDecision({
    ...base,
    allowed: true,
    code: 'ALLOW',
    reason: 'ALLOW',
    allowSensitivePreview: false,
    redactSensitiveSummary: !operation.registered || subject.postCommitRevoked === true,
  })
}

function evaluateNormalChannel(
  input: EvaluateSystemPolicyInput,
  effectiveRole: 'user' | 'admin',
  effectiveOrg: EffectivePolicyOrg | null,
  allowedKinds: readonly SystemHelpCommandKind[] | null,
): PolicyDecision {
  const { channel, subject, environment, operation, commandKind, clientProtocolVersion } = input
  const entrySurface: PolicyEntrySurface = environment.entrySurface ?? 'agent_system_help'
  const base = { channel, effectiveRole, effectiveOrg, allowedKinds }

  if (!environment.serviceEnabled) {
    return makeDecision({ ...base, allowed: false, code: 'UNAVAILABLE', reason: 'SERVICE_DISABLED' })
  }
  if (environment.writeCircuitBreakerOpen === true && operation.effect === 'write') {
    return makeDecision({ ...base, allowed: false, code: 'UNAVAILABLE', reason: 'WRITE_CIRCUIT_BREAKER_OPEN' })
  }
  if (entrySurface === 'agent_system_help') {
    if (isGovernanceOperation(operation) && (operation.effect === 'write' || operation.isGovernanceDecision === true)) {
      return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'GOVERNANCE_AUTO_DECISION_FORBIDDEN' })
    }
    if (isProhibitedAgentOperation(operation.id, operation.prohibitedCategory)) {
      return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'PROHIBITED_AGENT_EFFECT' })
    }
  }
  if (!operation.registered) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'OPERATION_NOT_REGISTERED' })
  }
  if (hasMultiActiveOrgViolation(subject)) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'MULTIPLE_ACTIVE_ORG_MEMBERSHIPS' })
  }
  const kindErr = evaluateCommandKindCheck(allowedKinds, channel, operation, commandKind)
  if (kindErr) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: kindErr })
  }
  if (
    operation.minProtocolVersion === 2 &&
    entrySurface === 'agent_system_help' &&
    clientProtocolVersion !== 2
  ) {
    return makeDecision({ ...base, allowed: false, code: 'CLIENT_UPGRADE_REQUIRED', reason: 'CLIENT_UPGRADE_REQUIRED' })
  }
  if (operation.id.startsWith('admin.') && effectiveRole !== 'admin') {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'ADMIN_ROLE_REQUIRED' })
  }
  if (operation.roles && !operation.roles.includes(effectiveRole)) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'ROLE_NOT_ALLOWED' })
  }
  if (operation.allowedFlavors && !operation.allowedFlavors.includes(environment.flavor)) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'FLAVOR_NOT_ALLOWED' })
  }
  if (operation.requireUid3 === true && (effectiveRole !== 'admin' || String(subject.userId) !== '3')) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'UID3_REQUIRED' })
  }
  const govErr = evaluateGovernanceCheck(operation, subject, effectiveRole, environment, entrySurface)
  if (govErr) {
    return makeDecision({ ...base, allowed: false, code: govErr.code, reason: govErr.reason })
  }
  const orgErr = evaluateOrgCheck(operation.org, subject, effectiveOrg)
  if (orgErr) {
    return makeDecision({ ...base, allowed: false, code: orgErr.code, reason: orgErr.reason })
  }
  const orgPlanAllowed =
    subject.org !== undefined
      ? effectiveOrg !== null
      : subject.admission
        ? subject.admission.orgScopeCap !== null
        : !hasMultiActiveOrgViolation(subject)
  if (
    !meetsEffectiveMinPlan({
      minPlanCode: operation.minPlanCode,
      minPlanTier: operation.minPlanTier,
      plan: subject.plan,
      orgActive: orgPlanAllowed,
    })
  ) {
    return makeDecision({ ...base, allowed: false, code: 'FORBIDDEN', reason: 'PLAN_UPGRADE_REQUIRED' })
  }
  const modelErr = evaluateModelCheck(operation.model, effectiveRole, subject, orgPlanAllowed)
  if (modelErr) {
    return makeDecision({ ...base, allowed: false, code: modelErr.code, reason: modelErr.reason })
  }
  if (
    operation.effect === 'write' &&
    commandKind === 'apply' &&
    (operation.id === 'admin.users.adjust-credits' || operation.riskTier !== 'low')
  ) {
    return makeDecision({ ...base, allowed: false, code: 'CONFIRMATION_REQUIRED', reason: 'CONFIRMATION_REQUIRED' })
  }

  return makeDecision({
    ...base,
    allowed: true,
    code: 'ALLOW',
    reason: 'ALLOW',
    allowSensitivePreview: true,
    redactSensitiveSummary: false,
  })
}

/**
 * Evaluate the P0 v2.1 public system policy across normal, owner_rescue, and reconcile channels.
 * Strictly fail-closed on invalid inputs, unregistered normal operations, prohibited agent effects,
 * multi-active-org violations, admission cap breaches, and model explicit denials.
 */
export function evaluateSystemPolicy(input: EvaluateSystemPolicyInput): PolicyDecision {
  const channel: PolicyChannel =
    input.channel === 'normal' || input.channel === 'owner_rescue' || input.channel === 'reconcile'
      ? input.channel
      : 'normal'
  const fallbackRole: 'user' | 'admin' = input.subject?.role === 'admin' ? 'admin' : 'user'

  if (
    !input ||
    !input.subject ||
    !input.environment ||
    !input.operation ||
    (input.channel !== 'normal' && input.channel !== 'owner_rescue' && input.channel !== 'reconcile') ||
    (input.subject.role !== 'user' && input.subject.role !== 'admin') ||
    (input.environment.flavor !== 'dogfood' && input.environment.flavor !== 'prod') ||
    typeof input.operation.id !== 'string' ||
    input.operation.id.length === 0
  ) {
    return makeDecision({
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'INVALID_POLICY_INPUT',
      channel,
      effectiveRole: 'user',
      effectiveOrg: null,
      allowedKinds: null,
    })
  }

  if (input.subject.userStatus !== undefined && input.subject.userStatus !== 'active') {
    return makeDecision({
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'USER_NOT_ACTIVE',
      channel,
      effectiveRole: fallbackRole,
      effectiveOrg: null,
      allowedKinds: null,
    })
  }

  const liveOrg = resolveLiveActiveOrg(input.subject)
  let effectiveRole: 'user' | 'admin' = input.subject.role
  let effectiveOrg: EffectivePolicyOrg | null = liveOrg
  let allowedKinds: readonly SystemHelpCommandKind[] | null = null

  if (input.subject.admission !== undefined && input.subject.admission !== null) {
    const validated = parseAdmissionSnapshotStrict(input.subject.admission)
    if (!validated) {
      return makeDecision({
        allowed: false,
        code: 'FORBIDDEN',
        reason: 'INVALID_ADMISSION_SNAPSHOT',
        channel,
        effectiveRole: 'user',
        effectiveOrg: null,
        allowedKinds: [],
      })
    }
    const epochErr = verifyAdmissionLiveEpochs(validated, input.subject.liveEpochs)
    if (epochErr) {
      return makeDecision({
        allowed: false,
        code: 'FORBIDDEN',
        reason: epochErr,
        channel,
        effectiveRole: 'user',
        effectiveOrg: null,
        allowedKinds: [],
      })
    }
    const intersected = intersectWithAdmission(input.subject, liveOrg, validated)
    effectiveRole = intersected.effectiveRole
    effectiveOrg = intersected.effectiveOrg
    allowedKinds = intersected.allowedKinds
  }

  if (channel === 'owner_rescue' || channel === 'reconcile') {
    return evaluateRescueOrReconcileChannel(input, effectiveRole, effectiveOrg, allowedKinds)
  }
  return evaluateNormalChannel(input, effectiveRole, effectiveOrg, allowedKinds)
}

/** RFC 2104 HMAC-SHA256 using SHA-256 primitive (avoids direct R3-crypto calls in L3 identity). */
function hmacSha256(key: Buffer, message: string | Buffer): Buffer {
  const keyBlock = Buffer.alloc(HMAC_SHA256_BLOCK_SIZE)
  if (key.length > HMAC_SHA256_BLOCK_SIZE) {
    createHash('sha256').update(key).digest().copy(keyBlock)
  } else {
    key.copy(keyBlock)
  }
  const ipad = Buffer.alloc(HMAC_SHA256_BLOCK_SIZE)
  const opad = Buffer.alloc(HMAC_SHA256_BLOCK_SIZE)
  for (let i = 0; i < HMAC_SHA256_BLOCK_SIZE; i += 1) {
    ipad[i] = keyBlock[i]! ^ 0x36
    opad[i] = keyBlock[i]! ^ 0x5c
  }
  const inner = createHash('sha256').update(ipad).update(message).digest()
  return createHash('sha256').update(opad).update(inner).digest()
}

function deriveCursorMacKey(secret: Buffer): Buffer {
  return hmacSha256(secret, CURSOR_KEY_DOMAIN)
}

function computeCursorSignature(body: string, secret: Buffer): string {
  const key = deriveCursorMacKey(secret)
  try {
    return hmacSha256(key, `${CURSOR_SIGN_DOMAIN}${body}`).toString('base64url')
  } finally {
    key.fill(0)
  }
}

function isValidCursorField(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen && !hasControl(value)
}

function isValidCursorAfter(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && !hasControl(value)
}

/** Compute deterministic SHA-256 filter hash for V2 catalog cursor binding. */
export function computeCatalogFilterHash(filter: {
  readonly limit?: number
  readonly topic?: string
  readonly effect?: 'read' | 'write'
}): string {
  const canonical = JSON.stringify({
    effect: filter.effect ?? null,
    limit: filter.limit ?? null,
    topic: filter.topic ?? null,
  })
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32)
}

/**
 * Sign a V2 catalog pagination cursor bound via HMAC-SHA256 to
 * `{ subjectId, userAuthzEpoch, filterHash, catalogVersion, after }`.
 */
export function signCatalogCursor(payload: CatalogCursorPayload, secret: Buffer): string {
  if (!Buffer.isBuffer(secret) || secret.length < 16) {
    throw new TypeError('Catalog cursor secret must be a Buffer of at least 16 bytes')
  }
  if (
    !payload ||
    !isValidCursorField(payload.subjectId, 128) ||
    !isValidCursorField(payload.userAuthzEpoch, 64) ||
    !isValidCursorField(payload.filterHash, 128) ||
    !isValidCursorField(payload.catalogVersion, 128) ||
    !isValidCursorAfter(payload.after)
  ) {
    throw new TypeError('Invalid catalog cursor payload')
  }
  const encodedPayload = {
    v: 2,
    subjectId: payload.subjectId,
    userAuthzEpoch: payload.userAuthzEpoch,
    filterHash: payload.filterHash,
    catalogVersion: payload.catalogVersion,
    after: payload.after,
  }
  const body = Buffer.from(JSON.stringify(encodedPayload), 'utf8').toString('base64url')
  const sig = computeCursorSignature(body, secret)
  return `${body}.${sig}`
}

/**
 * Verify a V2 catalog cursor using constant-time MAC & binding checks.
 * Never throws; returns `{ ok: false, code: 'INVALID_INPUT' }` on any tampering or context drift.
 */
export function verifyCatalogCursor(
  token: string,
  expected: CatalogCursorExpectedBinding,
  secret: Buffer,
): VerifyCatalogCursorResult {
  if (
    !Buffer.isBuffer(secret) ||
    secret.length < 16 ||
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > 2048 ||
    !expected ||
    !isValidCursorField(expected.subjectId, 128) ||
    !isValidCursorField(expected.userAuthzEpoch, 64) ||
    !isValidCursorField(expected.filterHash, 128) ||
    !isValidCursorField(expected.catalogVersion, 128)
  ) {
    return { ok: false, code: 'INVALID_INPUT' }
  }

  const parts = token.split('.')
  const body = parts[0]
  const sig = parts[1]
  if (
    parts.length !== 2 ||
    !body ||
    !sig ||
    sig.length !== 43 ||
    !BASE64URL_RE.test(body) ||
    !BASE64URL_RE.test(sig)
  ) {
    return { ok: false, code: 'INVALID_INPUT' }
  }

  const sigBytes = Buffer.from(sig, 'base64url')
  if (sigBytes.length !== 32 || sigBytes.toString('base64url') !== sig) {
    return { ok: false, code: 'INVALID_INPUT' }
  }

  const expectedSig = computeCursorSignature(body, secret)
  if (!constantTimeEqualUtf8(expectedSig, sig)) {
    return { ok: false, code: 'INVALID_INPUT' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    /* fail closed on malformed cursor body */
    return { ok: false, code: 'INVALID_INPUT' }
  }
  if (
    !isPlainObject(parsed) ||
    Object.keys(parsed).sort().join(',') !== CURSOR_PAYLOAD_KEYS_SORTED ||
    parsed.v !== 2 ||
    !isValidCursorField(parsed.subjectId, 128) ||
    !isValidCursorField(parsed.userAuthzEpoch, 64) ||
    !isValidCursorField(parsed.filterHash, 128) ||
    !isValidCursorField(parsed.catalogVersion, 128) ||
    !isValidCursorAfter(parsed.after)
  ) {
    return { ok: false, code: 'INVALID_INPUT' }
  }

  if (
    !constantTimeEqualUtf8(parsed.subjectId, expected.subjectId) ||
    !constantTimeEqualUtf8(parsed.userAuthzEpoch, expected.userAuthzEpoch) ||
    !constantTimeEqualUtf8(parsed.filterHash, expected.filterHash) ||
    !constantTimeEqualUtf8(parsed.catalogVersion, expected.catalogVersion)
  ) {
    return { ok: false, code: 'INVALID_INPUT' }
  }

  return { ok: true, after: parsed.after }
}

/** Injectable facade for policy evaluation and V2 catalog cursor MAC verification. */
export class SystemPolicyEngine {
  private readonly defaultEnvironment?: PolicyEnvironment
  private readonly cursorSecret?: Buffer

  constructor(options?: {
    readonly defaultEnvironment?: PolicyEnvironment
    readonly cursorSecret?: Buffer
  }) {
    if (options?.cursorSecret !== undefined) {
      if (!Buffer.isBuffer(options.cursorSecret) || options.cursorSecret.length < 16) {
        throw new TypeError('SystemPolicyEngine cursorSecret must be a Buffer of at least 16 bytes')
      }
      this.cursorSecret = Buffer.from(options.cursorSecret)
    }
    this.defaultEnvironment = options?.defaultEnvironment
  }

  evaluate(
    input: Omit<EvaluateSystemPolicyInput, 'environment'> & {
      readonly environment?: PolicyEnvironment
    },
  ): PolicyDecision {
    const environment = input.environment ?? this.defaultEnvironment
    if (!environment) {
      return makeDecision({
        allowed: false,
        code: 'UNAVAILABLE',
        reason: 'MISSING_POLICY_ENVIRONMENT',
        channel: input.channel,
        effectiveRole: input.subject.role === 'admin' ? 'admin' : 'user',
        effectiveOrg: null,
        allowedKinds: null,
      })
    }
    return evaluateSystemPolicy({ ...input, environment })
  }

  isProhibited(operationId: string, category?: ProhibitedEffectCategory | string): boolean {
    return isProhibitedAgentOperation(operationId, category)
  }

  signCatalogCursor(payload: CatalogCursorPayload, secret?: Buffer): string {
    const key = secret ?? this.cursorSecret
    if (!key) throw new TypeError('Catalog cursor secret is required')
    return signCatalogCursor(payload, key)
  }

  verifyCatalogCursor(
    token: string,
    expected: CatalogCursorExpectedBinding,
    secret?: Buffer,
  ): VerifyCatalogCursorResult {
    const key = secret ?? this.cursorSecret
    if (!key) return { ok: false, code: 'INVALID_INPUT' }
    return verifyCatalogCursor(token, expected, key)
  }
}
