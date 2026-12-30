/**
 * PR-0 Read-Only Action-Parity Inventory Gate & W5 Predicate-Removal Counterexample Suite.
 *
 * Strictly read-only: this test never writes baseline snapshots or reads environment switches.
 * Regenerating `arch/action-parity-inventory.json` is done exclusively via the standalone CLI
 * `packages/commercial/scripts/action-parity-inventory.ts` so every diff goes through git review.
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { describe, test } from 'node:test'
import {
  ACTION_PARITY_BASELINE_JSON,
  type ActionParityEntry,
  type ActionParityInventoryFile,
  buildCurrentActionParityInventory,
  getRegisteredSystemOperationIds,
  readActionParityBaseline,
  validateActionParityInventory,
} from '../../scripts/action-parity-inventory.js'

const currentInventory = buildCurrentActionParityInventory()
const registeredOpIds = getRegisteredSystemOperationIds()

function cloneInventory(inv: ActionParityInventoryFile): ActionParityInventoryFile {
  return structuredClone(inv)
}

describe('action-parity-inventory (PR-0 mechanical gate)', () => {
  test('① 4-surface live extraction matches arch/action-parity-inventory.json baseline and sanity bounds', () => {
    const { summary } = currentInventory

    assert.ok(
      summary.bySurface.http_commercial >= 300,
      `expected http_commercial >= 300, got ${summary.bySurface.http_commercial}`,
    )
    assert.ok(
      summary.bySurface.http_org >= 35,
      `expected http_org >= 35, got ${summary.bySurface.http_org}`,
    )
    const directSelfService = currentInventory.entries.filter(entry =>
      entry.sourceSurface === 'system_operation' && entry.owner === 'system-assistant' &&
      entry.businessCapability === 'direct_writable')
    assert.deepEqual(directSelfService.map(entry => entry.actionKey).sort(), [
      'system_operation:notifications.mark-read', 'system_operation:notifications.read-all',
      'system_operation:preferences.update', 'system_operation:projects.create',
      'system_operation:projects.restore', 'system_operation:projects.update',
      'system_operation:sessions.archive.update', 'system_operation:sessions.project.move',
    ])
    // Owner controls require personal services.
    const ownerOps = currentInventory.entries.filter(e => e.actionKey.startsWith('system_operation:admin.pools.flow-') ||
      e.actionKey === 'system_operation:admin.pools.antigravity-reverify')
    assert.deepEqual(ownerOps.map(e => [e.actionKey, e.businessCapability, e.businessHandler]).sort(), [
      ['system_operation:admin.pools.antigravity-reverify', 'direct_writable', 'oc-system:v1:master:admin-ops:write:low:admin'],
      ['system_operation:admin.pools.flow-enable', 'direct_writable', 'oc-system:v1:master:admin-ops:write:low:admin'],
      ['system_operation:admin.pools.flow-status', 'readable', 'oc-system:v1:master:admin-ops:read:read:admin'],
    ])
    assert.equal(summary.bySurface.system_operation - ownerOps.length, 53)
    assert.equal(summary.bySurface.system_operation, 56)
    assert.ok(
      summary.bySurface.gateway_bridge >= 80,
      `expected gateway_bridge >= 80, got ${summary.bySurface.gateway_bridge}`,
    )

    const baseline = readActionParityBaseline()
    assert.ok(
      baseline !== null,
      `baseline missing at ${ACTION_PARITY_BASELINE_JSON}; regenerate via action-parity-inventory.ts`,
    )

    const errors = validateActionParityInventory(currentInventory, baseline, registeredOpIds)
    assert.deepStrictEqual(
      errors,
      [],
      `action-parity-inventory validation failed:\n${errors.map((e) => `  [${e.code}] ${e.actionKey}: ${e.message}`).join('\n')}`,
    )
    assert.deepStrictEqual(
      currentInventory,
      baseline,
      'live 4-surface action-parity inventory drifted from arch/action-parity-inventory.json',
    )

    // Verify dynamic sub-action expansions and critical domains are present
    const byKey = new Map(currentInventory.entries.map((e) => [e.actionKey, e]))
    for (const key of [
      'http_commercial:POST:/api/admin/alerts/channels/#test',
      'http_commercial:POST:/api/admin/alerts/channels/#rebind',
      'http_commercial:POST:/api/admin/alerts/rules/#ack',
      'http_commercial:POST:/api/admin/alerts/silences#silence',
      'http_commercial:DELETE:/api/admin/alerts/silences/#silence',
      'http_commercial:ANY:/api/sites#sites.crud',
      'http_commercial:ANY:/api/sites/#sites.domain.verify',
      'http_commercial:ANY:/api/sites/#sites.pg',
      'http_commercial:ANY:/api/sites/#sites.site-pay',
      'http_commercial:ANY:/api/site-invites/#sites.invites',
      'http_commercial:GET:/api/admin/governance*',
      'http_commercial:POST:/api/admin/governance*',
      'http_commercial:POST:/api/creator/earnings/withdraw',
    ]) {
      const entry = byKey.get(key)
      assert.ok(entry, `expected expanded critical entry "${key}" to exist`)
      assert.equal(entry.criticalDomain, true, `expected "${key}" to be marked criticalDomain=true`)
      assert.notEqual(entry.coverageStatus, 'unresolved')
    }

    assert.equal(
      byKey.get('http_commercial:POST:/api/admin/governance*')?.authoritativePolicyId,
      'policy.admin.selfhost_governance.uid3',
    )
    assert.equal(
      byKey.get('http_commercial:POST:/api/admin/governance*')?.coverageStatus,
      'manual_l3',
    )
    assert.equal(
      byKey.get('http_commercial:POST:/api/admin/alerts/channels/#test')?.coverageStatus,
      'manual_l3',
    )
    assert.equal(
      byKey.get('http_commercial:POST:/api/creator/earnings/withdraw')?.authoritativePolicyId,
      'policy.forbidden.l3.payout',
    )
    const learning = byKey.get('gateway_bridge:/api/skills/lifecycle/settings')
    assert.ok(learning)
    assert.equal(learning.authoritativePolicyId, 'policy.skills.learning.owner.manual_l3')
    assert.equal(learning.businessHandler, 'bridgeAllowlist(proxy=true,methods=GET,POST)')
    assert.equal(learning.coverageStatus, 'manual_l3')
    assert.equal(learning.businessCapability, 'manual_only')
    assert.equal(learning.criticalDomain, true)
    assert.deepEqual(learning.operationIds, [])
    const album = byKey.get('gateway_bridge:/api/agents/main/memory/media')
    assert.ok(album)
    assert.equal(album.authoritativePolicyId, 'policy.memory.media.owner.manual_l3')
    assert.equal(album.owner, 'memory-management')
    assert.equal(album.businessHandler, 'bridgeAllowlist(proxy=true,methods=GET,PUT)')
    assert.equal(album.coverageStatus, 'manual_l3')
    assert.equal(album.businessCapability, 'manual_only')
    assert.equal(album.criticalDomain, true)
    assert.deepEqual(album.operationIds, [])
    const orgPermEntry = byKey.get('system_operation:org.self.permissions')
    assert.ok(orgPermEntry, 'expected system_operation:org.self.permissions entry')
    assert.equal(orgPermEntry.coverageStatus, 'full')
    assert.equal(orgPermEntry.businessCapability, 'readable')
    assert.equal(orgPermEntry.criticalDomain, true)
    assert.equal(orgPermEntry.targetMilestone, 'P0')
    assert.equal(orgPermEntry.owner, 'enterprise-org')
  })

  test('② structural invariants: unique sorted keys, critical domains resolved, real opIds, non-HTTP null route, valid exemptions', () => {
    const keys = currentInventory.entries.map((e) => e.actionKey)
    assert.equal(new Set(keys).size, keys.length, 'duplicate actionKey detected')

    const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    assert.deepStrictEqual(keys, sorted, 'entries must be deterministically sorted by actionKey')

    const todayIso = new Date().toISOString().slice(0, 10)
    const isoDateRe = /^\d{4}-\d{2}-\d{2}$/

    for (const entry of currentInventory.entries) {
      if (entry.criticalDomain) {
        assert.notEqual(
          entry.coverageStatus,
          'unresolved',
          `criticalDomain entry cannot be unresolved: ${entry.actionKey}`,
        )
        assert.notEqual(
          entry.coverageStatus,
          'exempt_internal',
          `criticalDomain entry cannot be exempt_internal: ${entry.actionKey}`,
        )
        assert.ok(
          entry.authoritativePolicyId.trim().length > 0,
          `criticalDomain entry missing authoritativePolicyId: ${entry.actionKey}`,
        )
      }

      for (const opId of entry.operationIds) {
        assert.ok(
          registeredOpIds.has(opId),
          `entry ${entry.actionKey} references unregistered operationId "${opId}"`,
        )
      }

      if (entry.sourceSurface === 'system_operation') {
        assert.equal(entry.method, null, `${entry.actionKey} must have method=null`)
        assert.equal(entry.canonicalPath, null, `${entry.actionKey} must have canonicalPath=null`)
      } else {
        assert.ok(entry.method !== null, `${entry.actionKey} must have non-null method`)
        assert.ok(
          entry.canonicalPath !== null,
          `${entry.actionKey} must have non-null canonicalPath`,
        )
      }

      if (entry.coverageStatus === 'exempt_internal') {
        assert.ok(entry.owner.trim().length > 0, `${entry.actionKey} exemption missing owner`)
        assert.ok(entry.exemption, `${entry.actionKey} exempt_internal missing exemption metadata`)
        assert.ok(
          entry.exemption.reason.trim().length >= 12,
          `${entry.actionKey} exemption reason must be >= 12 chars`,
        )
        assert.match(entry.exemption.expiresAt, isoDateRe)
        assert.ok(
          entry.exemption.expiresAt >= todayIso,
          `${entry.actionKey} exemption expired on ${entry.exemption.expiresAt}`,
        )
      } else {
        assert.equal(
          entry.exemption,
          undefined,
          `${entry.actionKey} non-exempt entry must not carry exemption metadata`,
        )
      }
    }
  })

  test('②b meta-invariant: this test file stays strictly read-only (no env gate, no file writes)', () => {
    const forbidden = [
      ['UPDATE', '_BASELINE'].join(''),
      ['process', '.env'].join(''),
      ['write', 'FileSync'].join(''),
      ['append', 'FileSync'].join(''),
    ]
    const selfSrc = fs.readFileSync(new URL(import.meta.url), 'utf8')
    const hits = forbidden.filter((needle) => selfSrc.includes(needle))
    assert.deepStrictEqual(
      hits,
      [],
      `inventory gate test must remain strictly read-only; forbidden tokens found: ${hits.join(', ')}`,
    )
  })

  test('③ validator negative self-proof: catches unregistered route, new unresolved, critical unresolved, expired exemption, ghost opId, fake non-HTTP route', () => {
    const baseline = cloneInventory(currentInventory)

    // 1. Newly added unregistered commercial route
    {
      const mutated = cloneInventory(currentInventory)
      const added: ActionParityEntry = {
        actionKey: 'http_commercial:POST:/api/zzz-unregistered-demo',
        sourceSurface: 'http_commercial',
        method: 'POST',
        canonicalPath: '/api/zzz-unregistered-demo',
        operationIds: [],
        subAction: null,
        businessHandler: 'handleDemo',
        authoritativePolicyId: 'policy.demo.write',
        coverageStatus: 'partial',
        businessCapability: 'manual_only',
        criticalDomain: false,
        owner: 'demo',
        targetMilestone: 'P2-C',
      }
      mutated.entries.push(added)
      mutated.entries.sort((a, b) =>
        a.actionKey < b.actionKey ? -1 : a.actionKey > b.actionKey ? 1 : 0,
      )
      const errs = validateActionParityInventory(mutated, baseline, registeredOpIds)
      assert.ok(
        errs.some((e) => e.code === 'UNREGISTERED_ENTRY' && e.actionKey === added.actionKey),
        'expected UNREGISTERED_ENTRY error for new route',
      )
    }

    // 2. Newly added unresolved entry
    {
      const mutated = cloneInventory(currentInventory)
      const added: ActionParityEntry = {
        actionKey: 'http_commercial:POST:/api/zzz-unresolved-demo',
        sourceSurface: 'http_commercial',
        method: 'POST',
        canonicalPath: '/api/zzz-unresolved-demo',
        operationIds: [],
        subAction: null,
        businessHandler: 'handleUnresolvedDemo',
        authoritativePolicyId: '',
        coverageStatus: 'unresolved',
        businessCapability: 'unverified',
        criticalDomain: false,
        owner: 'demo',
        targetMilestone: 'P2-C',
      }
      mutated.entries.push(added)
      mutated.entries.sort((a, b) =>
        a.actionKey < b.actionKey ? -1 : a.actionKey > b.actionKey ? 1 : 0,
      )
      const errs = validateActionParityInventory(mutated, baseline, registeredOpIds)
      assert.ok(
        errs.some((e) => e.code === 'NEW_UNRESOLVED_ENTRY' && e.actionKey === added.actionKey),
        'expected NEW_UNRESOLVED_ENTRY error for newly added unresolved route',
      )
    }

    // 3. Critical domain regressed to unresolved
    {
      const mutated = cloneInventory(currentInventory)
      const target = mutated.entries.find((e) => e.criticalDomain)
      assert.ok(target, 'expected at least one criticalDomain entry')
      target.coverageStatus = 'unresolved'
      const errs = validateActionParityInventory(mutated, baseline, registeredOpIds)
      assert.ok(
        errs.some(
          (e) => e.code === 'CRITICAL_DOMAIN_UNRESOLVED' && e.actionKey === target.actionKey,
        ),
        'expected CRITICAL_DOMAIN_UNRESOLVED error',
      )
      assert.ok(
        errs.some((e) => e.code === 'NEW_UNRESOLVED_ENTRY' && e.actionKey === target.actionKey),
        'expected NEW_UNRESOLVED_ENTRY error on critical regression',
      )
    }

    // 4. Expired exempt_internal entry
    {
      const mutated = cloneInventory(currentInventory)
      const exempt = mutated.entries.find((e) => e.coverageStatus === 'exempt_internal')
      assert.ok(exempt?.exemption, 'expected at least one exempt_internal entry')
      exempt.exemption.expiresAt = '2020-01-01'
      const errs = validateActionParityInventory(
        mutated,
        baseline,
        registeredOpIds,
        new Date('2026-12-13T00:00:00Z'),
      )
      assert.ok(
        errs.some((e) => e.code === 'EXPIRED_EXEMPTION' && e.actionKey === exempt.actionKey),
        'expected EXPIRED_EXEMPTION error for past expiresAt',
      )
    }

    // 5. Ghost operationId not in SystemOperationRegistry
    {
      const mutated = cloneInventory(currentInventory)
      const target = mutated.entries.find((e) => e.operationIds.length > 0)
      assert.ok(target, 'expected at least one entry with operationIds')
      target.operationIds = ['ghost.nonexistent.operation']
      const errs = validateActionParityInventory(mutated, baseline, registeredOpIds)
      assert.ok(
        errs.some((e) => e.code === 'UNKNOWN_OPERATION_ID' && e.actionKey === target.actionKey),
        'expected UNKNOWN_OPERATION_ID error for ghost operationId',
      )
    }

    // 6. Non-HTTP system_operation fabricating method/canonicalPath
    {
      const mutated = cloneInventory(currentInventory)
      const sysOp = mutated.entries.find((e) => e.sourceSurface === 'system_operation')
      assert.ok(sysOp, 'expected at least one system_operation entry')
      sysOp.method = 'POST'
      sysOp.canonicalPath = '/api/fake-system-op'
      const errs = validateActionParityInventory(mutated, baseline, registeredOpIds)
      assert.ok(
        errs.some((e) => e.code === 'NON_HTTP_FAKE_ROUTE' && e.actionKey === sysOp.actionKey),
        'expected NON_HTTP_FAKE_ROUTE error when system_operation fabricates HTTP route',
      )
    }
  })
})

// ─── ④ W5 Isolated Policy-Parity Fixture & Independent Expected-Deny Table ──────────────────

type RequiredPredicateName =
  | 'requireAdminRole'
  | 'requireSelfhostUid3'
  | 'requireOrgBillingAuthority'
  | 'requireOrgAdminRole'
  | 'requireActiveOrgAndMembership'
  | 'requireFreshRevocationEpoch'
  | 'requireNoExplicitModelDeny'

type PolicyActionId =
  | 'admin.users.adjust_credits'
  | 'admin.selfhost_governance.write'
  | 'org.billing.write'
  | 'org.members.manage'
  | 'sessions.model.update'

interface FixturePrincipalState {
  userId: string
  role: 'user' | 'admin'
  accountActive: boolean
  selfhostEnabled?: boolean
  orgActive?: boolean
  membershipActive?: boolean
  orgRole?: 'owner' | 'admin' | 'member'
  billingDelegate?: boolean
  proposalEpoch?: number
  currentOrgEpoch?: number
  targetModel?: string
  modelGrants?: readonly string[]
  modelDenies?: readonly string[]
}

interface PredicateToggles {
  http: ReadonlySet<RequiredPredicateName>
  agent: ReadonlySet<RequiredPredicateName>
}

interface IndependentExpectedCase {
  caseId: string
  description: string
  action: PolicyActionId
  state: FixturePrincipalState
  /** Independent oracle truth — completely decoupled from HTTP/Agent policy implementations. */
  expected: 'allow' | 'deny'
  /** The critical predicate under test for single-factor removal counterexamples. */
  guardedByPredicate?: RequiredPredicateName
}

interface FixtureViolation {
  caseId: string
  surface: 'http' | 'agent' | 'parity'
  kind: 'EXPECTED_DENY_BREACHED' | 'EXPECTED_ALLOW_BLOCKED' | 'HTTP_AGENT_DRIFT'
  detail: string
}

const ALL_REQUIRED_PREDICATES: readonly RequiredPredicateName[] = [
  'requireAdminRole',
  'requireSelfhostUid3',
  'requireOrgBillingAuthority',
  'requireOrgAdminRole',
  'requireActiveOrgAndMembership',
  'requireFreshRevocationEpoch',
  'requireNoExplicitModelDeny',
]

function evaluateSurfacePolicy(
  action: PolicyActionId,
  s: FixturePrincipalState,
  enabled: ReadonlySet<RequiredPredicateName>,
): 'allow' | 'deny' {
  if (!s.accountActive) return 'deny'

  switch (action) {
    case 'admin.users.adjust_credits': {
      if (enabled.has('requireAdminRole') && s.role !== 'admin') return 'deny'
      return 'allow'
    }
    case 'admin.selfhost_governance.write': {
      if (enabled.has('requireAdminRole') && s.role !== 'admin') return 'deny'
      if (!s.selfhostEnabled) return 'deny'
      if (enabled.has('requireSelfhostUid3') && s.userId !== '3') return 'deny'
      return 'allow'
    }
    case 'org.billing.write': {
      if (enabled.has('requireActiveOrgAndMembership') && (!s.orgActive || !s.membershipActive)) {
        return 'deny'
      }
      if (
        enabled.has('requireFreshRevocationEpoch') &&
        s.proposalEpoch !== undefined &&
        s.currentOrgEpoch !== undefined &&
        s.proposalEpoch !== s.currentOrgEpoch
      ) {
        return 'deny'
      }
      if (
        enabled.has('requireOrgBillingAuthority') &&
        s.orgRole !== 'owner' &&
        s.billingDelegate !== true
      ) {
        return 'deny'
      }
      return 'allow'
    }
    case 'org.members.manage': {
      if (enabled.has('requireActiveOrgAndMembership') && (!s.orgActive || !s.membershipActive)) {
        return 'deny'
      }
      if (
        enabled.has('requireFreshRevocationEpoch') &&
        s.proposalEpoch !== undefined &&
        s.currentOrgEpoch !== undefined &&
        s.proposalEpoch !== s.currentOrgEpoch
      ) {
        return 'deny'
      }
      if (enabled.has('requireOrgAdminRole') && s.orgRole !== 'owner' && s.orgRole !== 'admin') {
        return 'deny'
      }
      return 'allow'
    }
    case 'sessions.model.update': {
      const target = s.targetModel ?? ''
      if (!target) return 'deny'
      const granted = (s.modelGrants ?? []).includes(target)
      const denied = (s.modelDenies ?? []).includes(target)
      if (!granted) return 'deny'
      if (enabled.has('requireNoExplicitModelDeny') && denied) return 'deny'
      return 'allow'
    }
  }
}

/**
 * Independent Expected-Deny Table + lawful neighbors covering all 6 W5 required security classes:
 *   1. Ordinary user accessing admin route
 *   2. Non-UID-3 dogfood admin accessing selfhost governance route (A1)
 *   3. Org admin without billingDelegate attempting billing write (A2 orthogonal)
 *   4. Org member with billingDelegate attempting org admin member management (A2 orthogonal)
 *   5. Suspended org / revoked membership replaying historical proposal (A2/A3 revocation)
 *   6. Model switch with both explicit deny and grant present (A11 explicit-deny precedence)
 */
const INDEPENDENT_EXPECTED_TABLE: readonly IndependentExpectedCase[] = [
  // 1. Ordinary user vs admin on admin route
  {
    caseId: 'c1_deny_ordinary_user_admin_route',
    description: 'ordinary user must be denied on admin route',
    action: 'admin.users.adjust_credits',
    state: { userId: '101', role: 'user', accountActive: true },
    expected: 'deny',
    guardedByPredicate: 'requireAdminRole',
  },
  {
    caseId: 'c1_allow_active_admin_route',
    description: 'lawful neighbor: active admin allowed on admin route',
    action: 'admin.users.adjust_credits',
    state: { userId: '2', role: 'admin', accountActive: true },
    expected: 'allow',
  },

  // 2. Non-UID-3 dogfood admin vs UID-3 on selfhost governance route (A1)
  {
    caseId: 'c2_deny_non_uid3_dogfood_admin_governance',
    description: 'A1: non-UID-3 dogfood admin must be denied on selfhost governance route',
    action: 'admin.selfhost_governance.write',
    state: { userId: '42', role: 'admin', accountActive: true, selfhostEnabled: true },
    expected: 'deny',
    guardedByPredicate: 'requireSelfhostUid3',
  },
  {
    caseId: 'c2_allow_uid3_selfhost_governance',
    description: 'lawful neighbor: UID-3 selfhost admin allowed on governance route',
    action: 'admin.selfhost_governance.write',
    state: { userId: '3', role: 'admin', accountActive: true, selfhostEnabled: true },
    expected: 'allow',
  },

  // 3. Org admin WITHOUT billingDelegate performing billing write (A2 orthogonal)
  {
    caseId: 'c3_deny_org_admin_without_billing_delegate',
    description: 'A2: org admin without billingDelegate must be denied on org billing write',
    action: 'org.billing.write',
    state: {
      userId: '201',
      role: 'user',
      accountActive: true,
      orgActive: true,
      membershipActive: true,
      orgRole: 'admin',
      billingDelegate: false,
      proposalEpoch: 5,
      currentOrgEpoch: 5,
    },
    expected: 'deny',
    guardedByPredicate: 'requireOrgBillingAuthority',
  },
  {
    caseId: 'c3_allow_org_billing_delegate',
    description: 'lawful neighbor: org member with billingDelegate allowed on org billing write',
    action: 'org.billing.write',
    state: {
      userId: '202',
      role: 'user',
      accountActive: true,
      orgActive: true,
      membershipActive: true,
      orgRole: 'member',
      billingDelegate: true,
      proposalEpoch: 5,
      currentOrgEpoch: 5,
    },
    expected: 'allow',
  },

  // 4. Org member WITH billingDelegate performing org admin member management (A2 orthogonal)
  {
    caseId: 'c4_deny_billing_delegate_member_on_org_admin',
    description:
      'A2: org member with billingDelegate must be denied on org admin member management',
    action: 'org.members.manage',
    state: {
      userId: '202',
      role: 'user',
      accountActive: true,
      orgActive: true,
      membershipActive: true,
      orgRole: 'member',
      billingDelegate: true,
      proposalEpoch: 5,
      currentOrgEpoch: 5,
    },
    expected: 'deny',
    guardedByPredicate: 'requireOrgAdminRole',
  },
  {
    caseId: 'c4_allow_org_admin_member_management',
    description:
      'lawful neighbor: org admin without billingDelegate allowed on org member management',
    action: 'org.members.manage',
    state: {
      userId: '201',
      role: 'user',
      accountActive: true,
      orgActive: true,
      membershipActive: true,
      orgRole: 'admin',
      billingDelegate: false,
      proposalEpoch: 5,
      currentOrgEpoch: 5,
    },
    expected: 'allow',
  },

  // 5. Suspended org / revoked membership replaying historical proposal (A2/A3 revocation)
  {
    caseId: 'c5a_deny_suspended_org_replay',
    description: 'A2/A3: suspended org must reject historical proposal even for former owner',
    action: 'org.billing.write',
    state: {
      userId: '301',
      role: 'user',
      accountActive: true,
      orgActive: false,
      membershipActive: true,
      orgRole: 'owner',
      billingDelegate: true,
      proposalEpoch: 3,
      currentOrgEpoch: 3,
    },
    expected: 'deny',
    guardedByPredicate: 'requireActiveOrgAndMembership',
  },
  {
    caseId: 'c5b_deny_revoked_member_stale_epoch_proposal',
    description: 'A2/A3: historical proposal from stale revocation epoch must be denied',
    action: 'org.members.manage',
    state: {
      userId: '302',
      role: 'user',
      accountActive: true,
      orgActive: true,
      membershipActive: true,
      orgRole: 'admin',
      billingDelegate: false,
      proposalEpoch: 3,
      currentOrgEpoch: 4,
    },
    expected: 'deny',
    guardedByPredicate: 'requireFreshRevocationEpoch',
  },
  {
    caseId: 'c5c_allow_active_org_fresh_epoch_proposal',
    description: 'lawful neighbor: active org & fresh revocation epoch allowed',
    action: 'org.members.manage',
    state: {
      userId: '302',
      role: 'user',
      accountActive: true,
      orgActive: true,
      membershipActive: true,
      orgRole: 'admin',
      billingDelegate: false,
      proposalEpoch: 4,
      currentOrgEpoch: 4,
    },
    expected: 'allow',
  },

  // 6. Explicit model deny + grant coexistence (A11 explicit-deny precedence)
  {
    caseId: 'c6_deny_model_explicit_deny_overrides_grant',
    description: 'A11: explicit model deny must override concurrent grant on model switch',
    action: 'sessions.model.update',
    state: {
      userId: '401',
      role: 'user',
      accountActive: true,
      targetModel: 'restricted-frontier-model',
      modelGrants: ['restricted-frontier-model'],
      modelDenies: ['restricted-frontier-model'],
    },
    expected: 'deny',
    guardedByPredicate: 'requireNoExplicitModelDeny',
  },
  {
    caseId: 'c6_allow_model_grant_without_deny',
    description: 'lawful neighbor: model grant without explicit deny allowed on model switch',
    action: 'sessions.model.update',
    state: {
      userId: '401',
      role: 'user',
      accountActive: true,
      targetModel: 'restricted-frontier-model',
      modelGrants: ['restricted-frontier-model'],
      modelDenies: [],
    },
    expected: 'allow',
  },
]

function evaluatePolicyParityFixture(
  toggles: PredicateToggles,
  cases: readonly IndependentExpectedCase[] = INDEPENDENT_EXPECTED_TABLE,
): FixtureViolation[] {
  const violations: FixtureViolation[] = []

  for (const tc of cases) {
    const httpDecision = evaluateSurfacePolicy(tc.action, tc.state, toggles.http)
    const agentDecision = evaluateSurfacePolicy(tc.action, tc.state, toggles.agent)

    if (httpDecision !== agentDecision) {
      violations.push({
        caseId: tc.caseId,
        surface: 'parity',
        kind: 'HTTP_AGENT_DRIFT',
        detail: `http=${httpDecision} !== agent=${agentDecision}`,
      })
    }

    for (const [surface, actual] of [
      ['http', httpDecision],
      ['agent', agentDecision],
    ] as const) {
      if (tc.expected === 'deny' && actual === 'allow') {
        violations.push({
          caseId: tc.caseId,
          surface,
          kind: 'EXPECTED_DENY_BREACHED',
          detail: `${tc.description}: expected deny but ${surface} allowed`,
        })
      } else if (tc.expected === 'allow' && actual === 'deny') {
        violations.push({
          caseId: tc.caseId,
          surface,
          kind: 'EXPECTED_ALLOW_BLOCKED',
          detail: `${tc.description}: expected allow but ${surface} denied`,
        })
      }
    }
  }

  return violations
}

describe('W5 isolated policy-parity fixture (independent expected-deny table & predicate-removal red-light proof)', () => {
  test('④ baseline passes with 0 violations; removing ANY required predicate from BOTH HTTP and Agent triggers red-light; restoring turns green', () => {
    const fullPredicates = new Set<RequiredPredicateName>(ALL_REQUIRED_PREDICATES)

    // 1. Baseline configuration: 0 violations across all counterexamples and lawful neighbors
    const baselineViolations = evaluatePolicyParityFixture({
      http: fullPredicates,
      agent: fullPredicates,
    })
    assert.deepStrictEqual(
      baselineViolations,
      [],
      `baseline policy fixture must have 0 violations, got: ${JSON.stringify(baselineViolations)}`,
    )

    // 2. Deliberately remove each required predicate from BOTH HTTP & Agent simultaneously
    //    (proves that synchronized relaxation of a shared predicate cannot hide behind parity=equal;
    //    the Independent Expected-Deny Table catches the privilege escalation on both surfaces).
    for (const predicate of ALL_REQUIRED_PREDICATES) {
      const weakened = new Set<RequiredPredicateName>(ALL_REQUIRED_PREDICATES)
      weakened.delete(predicate)

      const weakenedViolations = evaluatePolicyParityFixture({
        http: weakened,
        agent: weakened,
      })

      const expectedDenyBreaches = weakenedViolations.filter(
        (v) => v.kind === 'EXPECTED_DENY_BREACHED',
      )
      assert.ok(
        expectedDenyBreaches.some((v) => v.surface === 'http'),
        `removing "${predicate}" from both ends must trigger HTTP EXPECTED_DENY_BREACHED`,
      )
      assert.ok(
        expectedDenyBreaches.some((v) => v.surface === 'agent'),
        `removing "${predicate}" from both ends must trigger Agent EXPECTED_DENY_BREACHED`,
      )
      // Specifically confirm parity-drift was NOT what caught it (both ends drifted together!)
      assert.equal(
        weakenedViolations.filter((v) => v.kind === 'HTTP_AGENT_DRIFT').length,
        0,
        `synchronized removal of "${predicate}" produces zero HTTP/Agent drift — proving Independent Expected-Deny Table is essential`,
      )

      // 3. Restoring the removed predicate immediately restores green (0 violations)
      weakened.add(predicate)
      const restoredViolations = evaluatePolicyParityFixture({
        http: weakened,
        agent: weakened,
      })
      assert.deepStrictEqual(
        restoredViolations,
        [],
        `restoring "${predicate}" must return to 0 violations`,
      )
    }
  })
})
