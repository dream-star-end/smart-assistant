/**
 * L0 pure-read organization operations (`org.self.permissions`, `org.summary.get`,
 * `org.members.list`, `org.teams.list`, `org.invitations.list`).
 *
 * Security invariants:
 *   - Single-connection PG `BEGIN READ ONLY` snapshot verifying active user, active membership,
 *     and active organization (100% aligned with HTTP `requireOrgRole`).
 *   - Fail-closed `FORBIDDEN` on 0 active orgs, inactive/suspended org or membership, or `>= 2`
 *     active orgs (emitting a non-sensitive structured P0 alert without orgId or orgName).
 *   - Admission snapshot / `orgScopeCap` narrowing via `evaluateSystemPolicy` (strictly intersects,
 *     never escalates).
 *   - Zero sensitive fields: never exposes invitation tokens/hashes, raw member emails, or org
 *     balance/billing secrets.
 */
import type { Pool } from 'pg'
import { z } from 'zod'
import {
  evaluateSystemPolicy,
  ORG_SELF_PERMISSIONS_POLICY_META,
  type PolicyOperationMeta,
} from '../auth/policyEngine.js'
import { getPool } from '../db/index.js'
import type { QueryRunner } from '../db/queries.js'
import type { InvitationStatus } from '../org/invitations.js'
import { getOrgSummary, type OrgSummary } from '../org/orgs.js'
import { listOrgTeams, type OrgTeamView } from '../org/orgTeams.js'
import { maskDirectoryEmail, roleAtLeast, type OrgRole } from '../org/types.js'
import type { SystemHelpAdmissionSnapshot, SystemHelpOrgScopeCap } from './helpGrant.js'
import {
  adaptCapabilitySpecToOperation,
  type ReadCapabilitySpec,
  type SystemActor,
  type SystemOperation,
  SystemOperationRejected,
} from './operations.js'
import { boundUntrustedText } from './readBounds.js'
import { type PgReadOnlySource, withPgReadOnlyTx } from './readOnlyTx.js'

export const ORG_SELF_PERMISSIONS_OP_ID = 'org.self.permissions'
export const ORG_SUMMARY_GET_OP_ID = 'org.summary.get'
export const ORG_MEMBERS_LIST_OP_ID = 'org.members.list'
export const ORG_TEAMS_LIST_OP_ID = 'org.teams.list'
export const ORG_INVITATIONS_LIST_OP_ID = 'org.invitations.list'
export const ORG_SELF_PERMISSIONS_MAX_BYTES = 512

const ORG_NAME_MAX_BYTES = 256
const ORG_DESC_MAX_BYTES = 512
const ORG_SLUG_MAX_BYTES = 128
const MEMBER_NAME_MAX_BYTES = 160
const TEAM_NAME_MAX_BYTES = 160
const TEAM_DESC_MAX_BYTES = 512

const POSITIVE_BIGINT_RE = /^[1-9][0-9]{0,18}$/
const ORG_ROLE_RANK: Readonly<Record<OrgRole, number>> = Object.freeze({
  member: 0,
  admin: 1,
  owner: 2,
})
const ORG_SCOPE_CAP_KEYS_SORTED = ['canManageBillingCap', 'orgId', 'orgRoleCap'].join(',')

const SQL_SELECT_SELF_ORG_PERMISSIONS = `SELECT o.id::text AS org_id, om.org_role, om.billing_delegate, om.billing_enabled
  FROM users u
  JOIN org_memberships om ON om.user_id = u.id AND om.status = 'active'
  JOIN orgs o ON o.id = om.org_id AND o.status = 'active'
 WHERE u.id = $1::bigint AND u.status = 'active' AND u.deleted_at IS NULL
 ORDER BY o.id ASC
 LIMIT 2`

const SQL_SELECT_ORG_ALLOW_DIRECTORY = `SELECT allow_member_directory FROM orgs WHERE id = $1::bigint AND status = 'active'`

const SQL_SELECT_ORG_MEMBERS_ALL = `SELECT m.user_id::text AS user_id,
       u.display_name,
       u.email,
       m.org_role,
       m.status,
       m.joined_at
  FROM org_memberships m
  JOIN users u ON u.id = m.user_id
 WHERE m.org_id = $1::bigint
 ORDER BY CASE m.org_role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
          m.joined_at ASC, m.user_id ASC
 LIMIT $2`

const SQL_SELECT_ORG_MEMBERS_BY_STATUS = `SELECT m.user_id::text AS user_id,
       u.display_name,
       u.email,
       m.org_role,
       m.status,
       m.joined_at
  FROM org_memberships m
  JOIN users u ON u.id = m.user_id
 WHERE m.org_id = $1::bigint AND m.status = $2
 ORDER BY CASE m.org_role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
          m.joined_at ASC, m.user_id ASC
 LIMIT $3`

// Never selects token_hash or any secret token column.
const SQL_SELECT_ORG_INVITATIONS = `SELECT i.id::text AS id,
       i.email,
       i.org_role,
       i.team_id::text AS team_id,
       t.name AS team_name,
       i.invited_by::text AS invited_by,
       i.expires_at,
       i.accepted_at,
       i.revoked_at,
       i.created_at
  FROM org_invitations i
  LEFT JOIN org_teams t ON t.id = i.team_id AND t.org_id = i.org_id
 WHERE i.org_id = $1::bigint
 ORDER BY i.created_at DESC, i.id DESC
 LIMIT $2`

export const orgSelfPermissionsInputSchema = z.object({}).strict()

export const orgSelfPermissionsOutputSchema = z
  .object({
    orgRole: z.enum(['owner', 'admin', 'member']),
    canManageBilling: z.boolean(),
    billingEnabled: z.boolean(),
  })
  .strict()
  .refine(
    dto => Buffer.byteLength(JSON.stringify(dto), 'utf8') <= ORG_SELF_PERMISSIONS_MAX_BYTES,
    'org.self.permissions DTO exceeds 512 UTF-8 byte ceiling',
  )

export type OrgSelfPermissionsDto = z.infer<typeof orgSelfPermissionsOutputSchema>

export const orgSummaryInputSchema = z.object({}).strict()

export const orgSummaryOutputSchema = z
  .object({
    org: z
      .object({
        id: z.string().min(1).max(64),
        name: z.string().max(ORG_NAME_MAX_BYTES),
        slug: z.string().max(ORG_SLUG_MAX_BYTES).nullable(),
        description: z.string().max(ORG_DESC_MAX_BYTES),
        status: z.enum(['active', 'suspended', 'deleting', 'deleted']),
        avatarColor: z.string().max(32),
        memberCount: z.number().int().min(0),
        maxMembers: z.number().int().min(0),
        seatsRemaining: z.number().int().min(0),
        teamCount: z.number().int().min(0),
        allowMemberDirectory: z.boolean(),
        defaultBillingEnabled: z.boolean(),
        allowedEmailDomains: z.array(z.string().max(255)).max(50),
        createdAt: z.string().max(64),
        updatedAt: z.string().max(64),
      })
      .strict(),
    myRole: z.enum(['owner', 'admin', 'member']),
    canManageBilling: z.boolean(),
    billingEnabled: z.boolean(),
    myTeams: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            name: z.string().max(TEAM_NAME_MAX_BYTES),
            slug: z.string().max(ORG_SLUG_MAX_BYTES),
            teamRole: z.enum(['lead', 'member']),
          })
          .strict(),
      )
      .max(100),
  })
  .strict()

export type OrgSummaryDto = z.infer<typeof orgSummaryOutputSchema>

export const orgMembersListInputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(50),
    status: z.enum(['active', 'suspended', 'all']).default('active'),
  })
  .strict()

export const orgMembersListOutputSchema = z
  .object({
    members: z
      .array(
        z
          .object({
            userId: z.string().min(1).max(64),
            displayName: z.string().max(MEMBER_NAME_MAX_BYTES).nullable(),
            emailMasked: z.string().max(320),
            orgRole: z.enum(['owner', 'admin', 'member']),
            status: z.enum(['active', 'suspended']),
            joinedAt: z.string().max(64),
          })
          .strict(),
      )
      .max(100),
    totalReturned: z.number().int().min(0).max(100),
    hasMore: z.boolean(),
  })
  .strict()

export type OrgMembersListDto = z.infer<typeof orgMembersListOutputSchema>

export const orgTeamsListInputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(50),
  })
  .strict()

export const orgTeamsListOutputSchema = z
  .object({
    teams: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            name: z.string().max(TEAM_NAME_MAX_BYTES),
            slug: z.string().max(ORG_SLUG_MAX_BYTES),
            description: z.string().max(TEAM_DESC_MAX_BYTES),
            color: z.string().max(32),
            memberCount: z.number().int().min(0),
            leads: z
              .array(
                z
                  .object({
                    userId: z.string().min(1).max(64),
                    displayName: z.string().max(MEMBER_NAME_MAX_BYTES).nullable(),
                    emailMasked: z.string().max(320),
                  })
                  .strict(),
              )
              .max(50),
            createdAt: z.string().max(64),
            updatedAt: z.string().max(64),
          })
          .strict(),
      )
      .max(100),
    totalReturned: z.number().int().min(0).max(100),
    hasMore: z.boolean(),
  })
  .strict()

export type OrgTeamsListDto = z.infer<typeof orgTeamsListOutputSchema>

export const orgInvitationsListInputSchema = z
  .object({
    status: z.enum(['pending', 'all']).default('pending'),
    limit: z.number().int().min(1).max(100).default(50),
  })
  .strict()

export const orgInvitationsListOutputSchema = z
  .object({
    invitations: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            emailMasked: z.string().max(320),
            orgRole: z.enum(['owner', 'admin', 'member']),
            teamId: z.string().max(64).nullable(),
            teamName: z.string().max(TEAM_NAME_MAX_BYTES).nullable(),
            status: z.enum(['pending', 'accepted', 'revoked', 'expired']),
            invitedBy: z.string().max(64).nullable(),
            expiresAt: z.string().max(64),
            createdAt: z.string().max(64),
          })
          .strict(),
      )
      .max(100),
    totalReturned: z.number().int().min(0).max(100),
    hasMore: z.boolean(),
  })
  .strict()

export type OrgInvitationsListDto = z.infer<typeof orgInvitationsListOutputSchema>

export interface OrgMultiActiveAlertEvent {
  readonly severity: 'P0'
  readonly code: 'MULTIPLE_ACTIVE_ORG_MEMBERSHIPS'
  readonly userId: string
  readonly observedCount: number
}

export interface SystemActorWithAdmission extends SystemActor {
  readonly admission?: SystemHelpAdmissionSnapshot | null
  readonly admissionSnapshot?: SystemHelpAdmissionSnapshot | null
  readonly orgScopeCap?: SystemHelpOrgScopeCap | null
}

export interface OrgReadMemberRow {
  user_id: string
  display_name: string | null
  email: string
  org_role: OrgRole
  status: 'active' | 'suspended'
  joined_at: Date | string
}

export interface OrgReadInvitationRow {
  id: string
  email: string
  org_role: OrgRole
  team_id: string | null
  team_name: string | null
  invited_by: string | null
  expires_at: Date | string
  accepted_at: Date | string | null
  revoked_at: Date | string | null
  created_at: Date | string
}

export interface OrgReadOperationDeps {
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  pool?: Pick<Pool, 'connect'>
  onMultiActiveOrgsAlert?: (event: OrgMultiActiveAlertEvent) => void
  readOrgSummary?: (orgId: string, callerUserId: string, runner: QueryRunner) => Promise<OrgSummary | null>
  readOrgTeams?: (
    orgId: string,
    opts: { viewerRole: OrgRole; viewerUserId: string; onlyViewerTeams: boolean; runner: QueryRunner },
  ) => Promise<OrgTeamView[]>
  now?: () => number
}

interface SelfOrgPermissionRow {
  org_id: string
  org_role: string
  billing_delegate: boolean
  billing_enabled: boolean
}

interface ResolvedActiveOrgContext {
  orgId: string
  orgRole: OrgRole
  canManageBilling: boolean
  billingEnabled: boolean
}

function isValidOrgRole(value: unknown): value is OrgRole {
  return value === 'owner' || value === 'admin' || value === 'member'
}

function minOrgRole(a: OrgRole, b: OrgRole): OrgRole {
  return ORG_ROLE_RANK[a] <= ORG_ROLE_RANK[b] ? a : b
}

function isoOrStr(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v)
}

function makeOrgReadPolicyMeta(id: string, requiredOrgRole: OrgRole): PolicyOperationMeta {
  return Object.freeze({
    id,
    effect: 'read',
    registered: true,
    roles: Object.freeze(['user', 'admin'] as const),
    domain: 'org',
    org: Object.freeze({
      orgScoped: true,
      requiredOrgRole,
    }),
  })
}

function parseDirectOrgScopeCap(raw: unknown): SystemHelpOrgScopeCap | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (Object.keys(record).sort().join(',') !== ORG_SCOPE_CAP_KEYS_SORTED) return null
  if (typeof record.orgId !== 'string' || record.orgId.length === 0 || record.orgId.length > 128) {
    return null
  }
  for (let i = 0; i < record.orgId.length; i += 1) {
    const code = record.orgId.charCodeAt(i)
    if (code <= 32 || code === 127 || code === 58) return null
  }
  if (!isValidOrgRole(record.orgRoleCap) || typeof record.canManageBillingCap !== 'boolean') {
    return null
  }
  return {
    orgId: record.orgId,
    orgRoleCap: record.orgRoleCap,
    canManageBillingCap: record.canManageBillingCap,
  }
}

async function resolveActiveOrgContextInTx(
  runner: QueryRunner,
  actor: SystemActor,
  deps: OrgReadOperationDeps,
  policyMeta: PolicyOperationMeta,
  requiredOrgRole: OrgRole,
): Promise<ResolvedActiveOrgContext> {
  const result = await runner.query<SelfOrgPermissionRow>(SQL_SELECT_SELF_ORG_PERMISSIONS, [
    actor.userId,
  ])
  const rows = result.rows

  if (rows.length === 0) {
    throw new SystemOperationRejected('FORBIDDEN')
  }

  if (rows.length > 1) {
    const alertEvent: OrgMultiActiveAlertEvent = Object.freeze({
      severity: 'P0',
      code: 'MULTIPLE_ACTIVE_ORG_MEMBERSHIPS',
      userId: actor.userId,
      observedCount: rows.length,
    })
    try {
      console.warn(
        `[system-assistant][${policyMeta.id}] multi-active-org anomaly detected`,
        alertEvent,
      )
    } catch {
      /* never mask fail-closed FORBIDDEN on logging failure */
    }
    try {
      deps.onMultiActiveOrgsAlert?.(alertEvent)
    } catch {
      /* never mask fail-closed FORBIDDEN on alert callback failure */
    }
    throw new SystemOperationRejected('FORBIDDEN')
  }

  const row = rows[0]
  if (!row || typeof row.org_id !== 'string' || row.org_id.length === 0 || !isValidOrgRole(row.org_role)) {
    throw new SystemOperationRejected('FORBIDDEN')
  }

  const liveOrgRole: OrgRole = row.org_role
  const rawBillingDelegate = row.billing_delegate === true
  const liveCanManageBilling = liveOrgRole === 'owner' || rawBillingDelegate
  const liveBillingEnabled = row.billing_enabled === true

  const actorWithAdmission = actor as SystemActorWithAdmission
  const admissions: SystemHelpAdmissionSnapshot[] = []
  if (
    'admission' in actorWithAdmission &&
    actorWithAdmission.admission !== undefined &&
    actorWithAdmission.admission !== null
  ) {
    admissions.push(actorWithAdmission.admission)
  }
  if (
    'admissionSnapshot' in actorWithAdmission &&
    actorWithAdmission.admissionSnapshot !== undefined &&
    actorWithAdmission.admissionSnapshot !== null
  ) {
    admissions.push(actorWithAdmission.admissionSnapshot)
  }

  let effectiveRole: OrgRole = liveOrgRole
  let effectiveCanManageBilling = liveCanManageBilling
  let effectiveBillingEnabled = liveBillingEnabled

  const evaluateAgainstPolicy = (admission?: SystemHelpAdmissionSnapshot): void => {
    const decision = evaluateSystemPolicy({
      channel: 'normal',
      commandKind: 'read',
      environment: {
        flavor: 'dogfood',
        serviceEnabled: true,
        entrySurface: 'agent_system_help',
      },
      operation: policyMeta,
      subject: {
        userId: actor.userId,
        role: actor.role,
        userStatus: 'active',
        org: {
          orgId: row.org_id,
          orgRole: liveOrgRole,
          orgStatus: 'active',
          membershipStatus: 'active',
          billingEnabled: liveBillingEnabled,
          rawBillingDelegate,
          canManageBilling: liveCanManageBilling,
          activeOrgCount: 1,
        },
        ...(admission !== undefined ? { admission } : {}),
      },
    })
    if (!decision.allowed || !decision.effectiveOrg) {
      throw new SystemOperationRejected('FORBIDDEN')
    }
    effectiveRole = minOrgRole(effectiveRole, decision.effectiveOrg.orgRole)
    effectiveCanManageBilling =
      effectiveCanManageBilling && decision.effectiveOrg.canManageBilling
    effectiveBillingEnabled =
      effectiveBillingEnabled && decision.effectiveOrg.billingEnabled
  }

  if (admissions.length === 0) {
    evaluateAgainstPolicy(undefined)
  } else {
    for (const admission of admissions) {
      evaluateAgainstPolicy(admission)
    }
  }

  if ('orgScopeCap' in actorWithAdmission && actorWithAdmission.orgScopeCap !== undefined) {
    if (actorWithAdmission.orgScopeCap === null) {
      throw new SystemOperationRejected('FORBIDDEN')
    }
    const parsedCap = parseDirectOrgScopeCap(actorWithAdmission.orgScopeCap)
    if (!parsedCap || parsedCap.orgId !== row.org_id) {
      throw new SystemOperationRejected('FORBIDDEN')
    }
    effectiveRole = minOrgRole(effectiveRole, parsedCap.orgRoleCap)
    effectiveCanManageBilling =
      effectiveCanManageBilling && parsedCap.canManageBillingCap
  }

  if (!roleAtLeast(effectiveRole, requiredOrgRole)) {
    throw new SystemOperationRejected('FORBIDDEN')
  }

  return {
    orgId: row.org_id,
    orgRole: effectiveRole,
    canManageBilling: effectiveCanManageBilling,
    billingEnabled: effectiveBillingEnabled,
  }
}

async function readAllowMemberDirectoryInTx(runner: QueryRunner, orgId: string): Promise<boolean> {
  const res = await runner.query<{ allow_member_directory: boolean }>(
    SQL_SELECT_ORG_ALLOW_DIRECTORY,
    [orgId],
  )
  const row = res.rows[0]
  if (!row) throw new SystemOperationRejected('NOT_FOUND')
  return row.allow_member_directory === true
}

function deriveInvitationStatus(row: OrgReadInvitationRow, nowMs: number): InvitationStatus {
  if (row.accepted_at) return 'accepted'
  if (row.revoked_at) return 'revoked'
  if (new Date(row.expires_at).getTime() <= nowMs) return 'expired'
  return 'pending'
}

export function createOrgSelfPermissionsSpec(
  deps: OrgReadOperationDeps,
): ReadCapabilitySpec<Record<string, never>, OrgSelfPermissionsDto> {
  const resolveSource = (): PgReadOnlySource => deps.runner ?? deps.pool ?? getPool()

  return {
    effect: 'read',
    id: ORG_SELF_PERMISSIONS_OP_ID,
    version: 1,
    title: '查看本人在当前活跃组织中的权限边界',
    topic: 'account-privacy',
    executor: 'master',
    roles: ['user', 'admin'],
    policyId: ORG_SELF_PERMISSIONS_OP_ID,
    input: {},
    publicInputSchema: orgSelfPermissionsInputSchema,
    readOutputSchema: orgSelfPermissionsOutputSchema,
    authorizeSubject: async actor => {
      if (!POSITIVE_BIGINT_RE.test(actor.userId)) {
        throw new SystemOperationRejected('FORBIDDEN')
      }
      await deps.authorize(actor)
    },
    read: async actor => {
      const ctx = await withPgReadOnlyTx(resolveSource(), runner =>
        resolveActiveOrgContextInTx(runner, actor, deps, ORG_SELF_PERMISSIONS_POLICY_META, 'member'),
      )
      const dto: OrgSelfPermissionsDto = {
        orgRole: ctx.orgRole,
        canManageBilling: ctx.canManageBilling,
        billingEnabled: ctx.billingEnabled,
      }
      if (Buffer.byteLength(JSON.stringify(dto), 'utf8') > ORG_SELF_PERMISSIONS_MAX_BYTES) {
        throw new SystemOperationRejected('UNAVAILABLE')
      }
      return dto
    },
  }
}

export function createOrgSummaryGetSpec(
  deps: OrgReadOperationDeps,
): ReadCapabilitySpec<Record<string, never>, OrgSummaryDto> {
  const resolveSource = (): PgReadOnlySource => deps.runner ?? deps.pool ?? getPool()
  const policyMeta = makeOrgReadPolicyMeta(ORG_SUMMARY_GET_OP_ID, 'member')
  const readSummary = deps.readOrgSummary ?? ((orgId, uid, runner) => getOrgSummary(orgId, uid, runner))

  return {
    effect: 'read',
    id: ORG_SUMMARY_GET_OP_ID,
    version: 1,
    title: '查看当前活跃组织概要、席位统计与本人角色',
    topic: 'organization-admin',
    executor: 'master',
    roles: ['user', 'admin'],
    policyId: ORG_SUMMARY_GET_OP_ID,
    input: {},
    publicInputSchema: orgSummaryInputSchema,
    readOutputSchema: orgSummaryOutputSchema,
    authorizeSubject: async actor => {
      if (!POSITIVE_BIGINT_RE.test(actor.userId)) {
        throw new SystemOperationRejected('FORBIDDEN')
      }
      await deps.authorize(actor)
    },
    read: async actor => {
      return withPgReadOnlyTx(resolveSource(), async runner => {
        const ctx = await resolveActiveOrgContextInTx(runner, actor, deps, policyMeta, 'member')
        const summary = await readSummary(ctx.orgId, actor.userId, runner)
        if (!summary) throw new SystemOperationRejected('NOT_FOUND')
        const memberCount = Math.max(0, Number(summary.member_count) || 0)
        const maxMembers = Math.max(0, Number(summary.max_members) || 0)
        return {
          org: {
            id: summary.id,
            name: boundUntrustedText(summary.name, ORG_NAME_MAX_BYTES, { singleLine: true }),
            slug: summary.slug ? boundUntrustedText(summary.slug, ORG_SLUG_MAX_BYTES, { singleLine: true }) : null,
            description: boundUntrustedText(summary.description, ORG_DESC_MAX_BYTES, { singleLine: true }),
            status: summary.status,
            avatarColor: String(summary.avatar_color ?? 'ocean').slice(0, 32),
            memberCount,
            maxMembers,
            seatsRemaining: Math.max(0, maxMembers - memberCount),
            teamCount: Math.max(0, Number(summary.team_count) || 0),
            allowMemberDirectory: Boolean(summary.allow_member_directory),
            defaultBillingEnabled: Boolean(summary.default_billing_enabled),
            allowedEmailDomains: (summary.allowed_email_domains ?? []).slice(0, 50).map(d =>
              boundUntrustedText(d, 255, { singleLine: true }),
            ),
            createdAt: isoOrStr(summary.created_at),
            updatedAt: isoOrStr(summary.updated_at),
          },
          myRole: ctx.orgRole,
          canManageBilling: ctx.canManageBilling,
          billingEnabled: ctx.billingEnabled,
          myTeams: (summary.my_membership?.teams ?? []).slice(0, 100).map(t => ({
            id: t.id,
            name: boundUntrustedText(t.name, TEAM_NAME_MAX_BYTES, { singleLine: true }),
            slug: boundUntrustedText(t.slug, ORG_SLUG_MAX_BYTES, { singleLine: true }),
            teamRole: t.team_role,
          })),
        }
      })
    },
  }
}

export function createOrgMembersListSpec(
  deps: OrgReadOperationDeps,
): ReadCapabilitySpec<z.infer<typeof orgMembersListInputSchema>, OrgMembersListDto> {
  const resolveSource = (): PgReadOnlySource => deps.runner ?? deps.pool ?? getPool()
  const policyMeta = makeOrgReadPolicyMeta(ORG_MEMBERS_LIST_OP_ID, 'member')

  return {
    effect: 'read',
    id: ORG_MEMBERS_LIST_OP_ID,
    version: 1,
    title: '查看当前活跃组织成员列表（脱敏）',
    topic: 'organization-admin',
    executor: 'master',
    roles: ['user', 'admin'],
    policyId: ORG_MEMBERS_LIST_OP_ID,
    input: {
      limit: 'integer 1..100 (default 50)',
      status: "optional status filter: 'active' | 'suspended' | 'all' (default 'active'; non-admin restricted to 'active')",
    },
    publicInputSchema: orgMembersListInputSchema,
    readOutputSchema: orgMembersListOutputSchema,
    authorizeSubject: async actor => {
      if (!POSITIVE_BIGINT_RE.test(actor.userId)) {
        throw new SystemOperationRejected('FORBIDDEN')
      }
      await deps.authorize(actor)
    },
    read: async (actor, input) => {
      return withPgReadOnlyTx(resolveSource(), async runner => {
        const ctx = await resolveActiveOrgContextInTx(runner, actor, deps, policyMeta, 'member')
        const isAdminOrOwner = roleAtLeast(ctx.orgRole, 'admin')
        if (!isAdminOrOwner) {
          if (input.status !== 'active') {
            throw new SystemOperationRejected('FORBIDDEN')
          }
          const directoryAllowed = await readAllowMemberDirectoryInTx(runner, ctx.orgId)
          if (!directoryAllowed) {
            throw new SystemOperationRejected('FORBIDDEN')
          }
        }

        const fetchLimit = input.limit + 1
        const res =
          input.status === 'all'
            ? await runner.query<OrgReadMemberRow>(SQL_SELECT_ORG_MEMBERS_ALL, [ctx.orgId, fetchLimit])
            : await runner.query<OrgReadMemberRow>(SQL_SELECT_ORG_MEMBERS_BY_STATUS, [
                ctx.orgId,
                input.status,
                fetchLimit,
              ])

        const hasMore = res.rows.length > input.limit
        const slice = res.rows.slice(0, input.limit)
        return {
          members: slice.map(row => ({
            userId: row.user_id,
            displayName: row.display_name
              ? boundUntrustedText(row.display_name, MEMBER_NAME_MAX_BYTES, { singleLine: true })
              : null,
            emailMasked: maskDirectoryEmail(row.email),
            orgRole: row.org_role,
            status: row.status,
            joinedAt: isoOrStr(row.joined_at),
          })),
          totalReturned: slice.length,
          hasMore,
        }
      })
    },
  }
}

export function createOrgTeamsListSpec(
  deps: OrgReadOperationDeps,
): ReadCapabilitySpec<z.infer<typeof orgTeamsListInputSchema>, OrgTeamsListDto> {
  const resolveSource = (): PgReadOnlySource => deps.runner ?? deps.pool ?? getPool()
  const policyMeta = makeOrgReadPolicyMeta(ORG_TEAMS_LIST_OP_ID, 'member')
  const readTeams =
    deps.readOrgTeams ??
    ((orgId, opts) =>
      listOrgTeams(orgId, {
        viewerRole: opts.viewerRole,
        viewerUserId: opts.viewerUserId,
        onlyViewerTeams: opts.onlyViewerTeams,
        runner: opts.runner,
      }))

  return {
    effect: 'read',
    id: ORG_TEAMS_LIST_OP_ID,
    version: 1,
    title: '查看当前活跃组织团队列表',
    topic: 'organization-admin',
    executor: 'master',
    roles: ['user', 'admin'],
    policyId: ORG_TEAMS_LIST_OP_ID,
    input: {
      limit: 'integer 1..100 (default 50)',
    },
    publicInputSchema: orgTeamsListInputSchema,
    readOutputSchema: orgTeamsListOutputSchema,
    authorizeSubject: async actor => {
      if (!POSITIVE_BIGINT_RE.test(actor.userId)) {
        throw new SystemOperationRejected('FORBIDDEN')
      }
      await deps.authorize(actor)
    },
    read: async (actor, input) => {
      return withPgReadOnlyTx(resolveSource(), async runner => {
        const ctx = await resolveActiveOrgContextInTx(runner, actor, deps, policyMeta, 'member')
        let onlyViewerTeams = false
        if (ctx.orgRole === 'member') {
          const directoryAllowed = await readAllowMemberDirectoryInTx(runner, ctx.orgId)
          onlyViewerTeams = !directoryAllowed
        }
        const teams = await readTeams(ctx.orgId, {
          viewerRole: ctx.orgRole,
          viewerUserId: actor.userId,
          onlyViewerTeams,
          runner,
        })
        const hasMore = teams.length > input.limit
        const slice = teams.slice(0, input.limit)
        return {
          teams: slice.map(team => ({
            id: team.id,
            name: boundUntrustedText(team.name, TEAM_NAME_MAX_BYTES, { singleLine: true }),
            slug: boundUntrustedText(team.slug, ORG_SLUG_MAX_BYTES, { singleLine: true }),
            description: boundUntrustedText(team.description, TEAM_DESC_MAX_BYTES, { singleLine: true }),
            color: String(team.color ?? 'ocean').slice(0, 32),
            memberCount: Math.max(0, Number(team.member_count) || 0),
            leads: (team.leads ?? []).slice(0, 50).map(lead => ({
              userId: lead.user_id,
              displayName: lead.display_name
                ? boundUntrustedText(lead.display_name, MEMBER_NAME_MAX_BYTES, { singleLine: true })
                : null,
              emailMasked: maskDirectoryEmail(lead.email),
            })),
            createdAt: isoOrStr(team.created_at),
            updatedAt: isoOrStr(team.updated_at),
          })),
          totalReturned: slice.length,
          hasMore,
        }
      })
    },
  }
}

export function createOrgInvitationsListSpec(
  deps: OrgReadOperationDeps,
): ReadCapabilitySpec<z.infer<typeof orgInvitationsListInputSchema>, OrgInvitationsListDto> {
  const resolveSource = (): PgReadOnlySource => deps.runner ?? deps.pool ?? getPool()
  const policyMeta = makeOrgReadPolicyMeta(ORG_INVITATIONS_LIST_OP_ID, 'admin')
  const now = deps.now ?? Date.now

  return {
    effect: 'read',
    id: ORG_INVITATIONS_LIST_OP_ID,
    version: 1,
    title: '查看当前活跃组织待处理邀请（仅管理员/所有者，不含令牌）',
    topic: 'organization-admin',
    executor: 'master',
    roles: ['user', 'admin'],
    policyId: ORG_INVITATIONS_LIST_OP_ID,
    input: {
      status: "optional status filter: 'pending' | 'all' (default 'pending')",
      limit: 'integer 1..100 (default 50)',
    },
    publicInputSchema: orgInvitationsListInputSchema,
    readOutputSchema: orgInvitationsListOutputSchema,
    authorizeSubject: async actor => {
      if (!POSITIVE_BIGINT_RE.test(actor.userId)) {
        throw new SystemOperationRejected('FORBIDDEN')
      }
      await deps.authorize(actor)
    },
    read: async (actor, input) => {
      return withPgReadOnlyTx(resolveSource(), async runner => {
        const ctx = await resolveActiveOrgContextInTx(runner, actor, deps, policyMeta, 'admin')
        const fetchLimit = input.status === 'pending' ? 200 : input.limit + 1
        const res = await runner.query<OrgReadInvitationRow>(SQL_SELECT_ORG_INVITATIONS, [
          ctx.orgId,
          fetchLimit,
        ])
        const nowMs = now()
        const mapped = res.rows
          .map(row => ({
            row,
            status: deriveInvitationStatus(row, nowMs),
          }))
          .filter(item => input.status === 'all' || item.status === 'pending')

        const hasMore = mapped.length > input.limit
        const slice = mapped.slice(0, input.limit)
        return {
          invitations: slice.map(({ row, status }) => ({
            id: row.id,
            emailMasked: maskDirectoryEmail(row.email),
            orgRole: row.org_role,
            teamId: row.team_id ?? null,
            teamName: row.team_name
              ? boundUntrustedText(row.team_name, TEAM_NAME_MAX_BYTES, { singleLine: true })
              : null,
            status,
            invitedBy: row.invited_by ?? null,
            expiresAt: isoOrStr(row.expires_at),
            createdAt: isoOrStr(row.created_at),
          })),
          totalReturned: slice.length,
          hasMore,
        }
      })
    },
  }
}

export function orgReadOperations(deps: OrgReadOperationDeps): SystemOperation[] {
  return [
    adaptCapabilitySpecToOperation(createOrgSelfPermissionsSpec(deps)),
    adaptCapabilitySpecToOperation(createOrgSummaryGetSpec(deps)),
    adaptCapabilitySpecToOperation(createOrgMembersListSpec(deps)),
    adaptCapabilitySpecToOperation(createOrgTeamsListSpec(deps)),
    adaptCapabilitySpecToOperation(createOrgInvitationsListSpec(deps)),
  ]
}
