/**
 * L0 pure-read organization self-permission operation (`org.self.permissions`, P0 v2.1 §4.2 card #4).
 *
 * Security invariants:
 *   - Strict empty input `{}` (`z.object({}).strict()`), zero free text, zero pagination.
 *   - Single-connection PG `BEGIN READ ONLY` `LIMIT 2` snapshot verifying active user, active
 *     membership, and active organization (100% aligned with HTTP `requireOrgRole`).
 *   - Fail-closed `FORBIDDEN` on 0 active orgs, inactive/suspended org or membership, or `>= 2`
 *     active orgs (emitting a non-sensitive structured P0 alert without orgId or orgName).
 *   - Admission snapshot / `orgScopeCap` narrowing via `evaluateSystemPolicy` (strictly intersects,
 *     never escalates).
 *   - Strict 3-field whitelist DTO `{ orgRole, canManageBilling, billingEnabled }` with `<= 512`
 *     UTF-8 byte ceiling; never exposes `orgId`, org name, balance, or member lists.
 */
import type { Pool } from 'pg'
import { z } from 'zod'
import {
  evaluateSystemPolicy,
  ORG_SELF_PERMISSIONS_POLICY_META,
} from '../auth/policyEngine.js'
import { getPool } from '../db/index.js'
import type { QueryRunner } from '../db/queries.js'
import type { OrgRole } from '../org/types.js'
import type { SystemHelpAdmissionSnapshot, SystemHelpOrgScopeCap } from './helpGrant.js'
import {
  adaptCapabilitySpecToOperation,
  type ReadCapabilitySpec,
  type SystemActor,
  type SystemOperation,
  SystemOperationRejected,
} from './operations.js'
import { type PgReadOnlySource, withPgReadOnlyTx } from './readOnlyTx.js'

export const ORG_SELF_PERMISSIONS_OP_ID = 'org.self.permissions'
export const ORG_SELF_PERMISSIONS_MAX_BYTES = 512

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

export interface OrgReadOperationDeps {
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  pool?: Pick<Pool, 'connect'>
  onMultiActiveOrgsAlert?: (event: OrgMultiActiveAlertEvent) => void
}

interface SelfOrgPermissionRow {
  org_id: string
  org_role: string
  billing_delegate: boolean
  billing_enabled: boolean
}

function isValidOrgRole(value: unknown): value is OrgRole {
  return value === 'owner' || value === 'admin' || value === 'member'
}

function minOrgRole(a: OrgRole, b: OrgRole): OrgRole {
  return ORG_ROLE_RANK[a] <= ORG_ROLE_RANK[b] ? a : b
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
      const rows = await withPgReadOnlyTx(resolveSource(), async runner => {
        const result = await runner.query<SelfOrgPermissionRow>(SQL_SELECT_SELF_ORG_PERMISSIONS, [
          actor.userId,
        ])
        return result.rows
      })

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
            '[system-assistant][org.self.permissions] multi-active-org anomaly detected',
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
          operation: ORG_SELF_PERMISSIONS_POLICY_META,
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

      const dto: OrgSelfPermissionsDto = {
        orgRole: effectiveRole,
        canManageBilling: effectiveCanManageBilling,
        billingEnabled: effectiveBillingEnabled,
      }
      if (Buffer.byteLength(JSON.stringify(dto), 'utf8') > ORG_SELF_PERMISSIONS_MAX_BYTES) {
        throw new SystemOperationRejected('UNAVAILABLE')
      }
      return dto
    },
  }
}

export function orgReadOperations(deps: OrgReadOperationDeps): SystemOperation[] {
  return [adaptCapabilitySpecToOperation(createOrgSelfPermissionsSpec(deps))]
}
