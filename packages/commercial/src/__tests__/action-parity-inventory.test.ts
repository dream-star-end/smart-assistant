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
  type EvaluateSystemPolicyInput,
  type PolicyEnvironment,
  type PolicyOperationMeta,
  type PolicySubject,
  evaluateSystemPolicy,
} from '../auth/policyEngine.js'
import {
  ACTION_PARITY_BASELINE_JSON,
  type ActionParityEntry,
  type ActionParityInventoryFile,
  buildCurrentActionParityInventory,
  buildGatewayBridgeEntries,
  buildOrgEntries,
  getRegisteredSystemOperationIds,
  instantiateSystemOperations,
  readActionParityBaseline,
  validateActionParityInventory,
} from '../../scripts/action-parity-inventory.js'
import { wrapLegacyWriteOperations } from '../system-assistant/legacyWriteAdapter.js'
import { isProtectedWriteOperation } from '../system-assistant/legacyWriteAdapter.js'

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
    // Dynamic structural invariants for registered system operations (no hardcoded total counts
    // or static directSelfService allowlists so adding new operations never requires bumping magic numbers).
    const rawOps = instantiateSystemOperations()
    const wrappedOps = wrapLegacyWriteOperations(rawOps, { flavor: 'dogfood' })
    assert.ok(
      summary.bySurface.system_operation >= 56,
      `expected system_operation >= 56, got ${summary.bySurface.system_operation}`,
    )
    assert.equal(
      summary.bySurface.system_operation,
      rawOps.length,
      'system_operation surface count must equal live instantiated registry size',
    )
    const byKey = new Map(currentInventory.entries.map((e) => [e.actionKey, e]))
    for (const op of wrappedOps) {
      assert.ok(op.schema, `operation ${op.id} must declare a Zod schema`)
      const entry = byKey.get(`system_operation:${op.id}`)
      assert.ok(entry, `missing inventory entry for system_operation:${op.id}`)
      assert.equal(entry.coverageStatus, 'full', `${op.id} must have coverageStatus=full`)
      assert.ok(
        entry.authoritativePolicyId.trim().length > 0,
        `${op.id} must have non-empty authoritativePolicyId`,
      )
      if (op.effect === 'write') {
        assert.ok(
          isProtectedWriteOperation(op),
          `write operation ${op.id} must be protected by WriteCapabilitySpec or legacyWriteAdapter`,
        )
        assert.ok(
          typeof op.policyId === 'string' && op.policyId.trim().length > 0,
          `write operation ${op.id} must have non-empty policyId`,
        )
        assert.ok(
          op.riskTier === 'low' || op.riskTier === 'medium' || op.riskTier === 'high',
          `write operation ${op.id} must declare valid riskTier, got ${String(op.riskTier)}`,
        )
        const expectedCapability = op.riskTier === 'low' ? 'direct_writable' : 'confirm_required'
        assert.equal(
          entry.businessCapability,
          expectedCapability,
          `write operation ${op.id} capability mismatch`,
        )
      } else {
        assert.equal(entry.businessCapability, 'readable', `read operation ${op.id} must be readable`)
      }
    }
    assert.ok(
      summary.bySurface.gateway_bridge >= 80,
      `expected gateway_bridge >= 80, got ${summary.bySurface.gateway_bridge}`,
    )

    // Verify user-facing preRouteDispatch.ts routes are extracted and resolved
    for (const preRouteKey of [
      'http_commercial:POST:/api/sessions/:id/swarm/command',
      'http_commercial:ANY:/api/sessions/:id/background-tasks',
      'http_commercial:ANY:/api/sessions/:id/codex-ultra',
      'http_commercial:POST:/api/agents/:id/browser/stream-ticket',
      'http_commercial:ANY:/api/v1/',
      'http_commercial:POST:/api/anthropic/v1/messages',
    ]) {
      const entry = byKey.get(preRouteKey)
      assert.ok(entry, `expected preRouteDispatch entry "${preRouteKey}" to be extracted`)
      assert.notEqual(
        entry.coverageStatus,
        'unresolved',
        `preRouteDispatch entry "${preRouteKey}" must not be unresolved`,
      )
    }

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

    // 7. Unknown new /api/assistant/* bridge route must NOT silently pass as partial
    {
      const entries = buildGatewayBridgeEntries([
        {
          label: '/api/assistant/new-unregistered-endpoint',
          methods: new Set(['POST']),
          proxyFromCommercial: true,
          re: /^\/api\/assistant\/new-unregistered-endpoint$/,
        },
      ])
      assert.equal(entries.length, 1)
      assert.equal(
        entries[0]?.coverageStatus,
        'unresolved',
        'new /api/assistant/* bridge route must fail closed as unresolved until explicitly classified',
      )
    }

    // 8. Unknown new http_org route must NOT silently pass as partial
    {
      const entries = buildOrgEntries([
        {
          method: 'POST',
          pattern: '/api/org/new-unregistered-route',
          minRole: 'admin',
          handler: (async () => {}) as never,
        },
      ])
      assert.equal(entries.length, 1)
      assert.equal(entries[0]?.coverageStatus, 'unresolved')
      assert.equal(entries[0]?.criticalDomain, true)
    }
  })
})

// ─── ④ W5 Live Production Policy Gate (`evaluateSystemPolicy` from auth/policyEngine.ts) ─────

interface LivePolicyCase {
  readonly caseId: string
  readonly description: string
  readonly input: EvaluateSystemPolicyInput
  readonly expectedAllowed: boolean
  readonly expectedReason?: string
}

const DOGFOOD_HTTP_ENV: PolicyEnvironment = {
  flavor: 'dogfood',
  serviceEnabled: true,
  governanceServiceEnabled: true,
  entrySurface: 'http_human',
}

const DOGFOOD_AGENT_ENV: PolicyEnvironment = {
  flavor: 'dogfood',
  serviceEnabled: true,
  governanceServiceEnabled: true,
  entrySurface: 'agent_system_help',
}

function makeAdmission(overrides?: {
  orgRoleCap?: 'owner' | 'admin' | 'member' | null
  orgMembershipEpoch?: string | null
  orgGlobalEpoch?: string | null
  roleCap?: 'user' | 'admin'
}): NonNullable<PolicySubject['admission']> {
  const hasOrg = Boolean(overrides?.orgRoleCap)
  return {
    source: 'interactive_main',
    execMode: 'interactive',
    allowedKinds: ['catalog', 'describe', 'read', 'prepare', 'apply', 'result', 'lookup-by-key'],
    actorRoleCap: overrides?.roleCap ?? 'user',
    orgScopeCap: hasOrg
      ? {
          orgId: 'org-1',
          orgRoleCap: overrides!.orgRoleCap!,
          canManageBillingCap: true,
        }
      : null,
    userAuthzEpoch: '1',
    orgMembershipEpoch: hasOrg ? (overrides?.orgMembershipEpoch ?? '5') : null,
    orgGlobalEpoch: hasOrg ? (overrides?.orgGlobalEpoch ?? '5') : null,
    sessionAgentEpoch: '1',
    containerGeneration: 'c-gen-1',
  }
}

const ADJUST_CREDITS_OP: PolicyOperationMeta = {
  id: 'admin.users.adjust-credits',
  effect: 'write',
  registered: true,
  roles: ['admin'],
  riskTier: 'high',
  domain: 'admin',
}

const SELFHOST_GOVERNANCE_OP: PolicyOperationMeta = {
  id: 'admin.selfhost_governance.write',
  effect: 'write',
  registered: true,
  roles: ['admin'],
  riskTier: 'high',
  domain: 'governance',
  requireUid3: true,
  allowedFlavors: ['dogfood'],
}

const ORG_BILLING_WRITE_OP: PolicyOperationMeta = {
  id: 'org.billing.write',
  effect: 'write',
  registered: true,
  roles: ['user', 'admin'],
  riskTier: 'high',
  domain: 'org',
  org: { orgScoped: true, requireBillingManage: true },
}

const ORG_MEMBERS_MANAGE_OP: PolicyOperationMeta = {
  id: 'org.members.manage',
  effect: 'write',
  registered: true,
  roles: ['user', 'admin'],
  riskTier: 'medium',
  domain: 'org',
  org: { orgScoped: true, requiredOrgRole: 'admin' },
}

const MODEL_SWITCH_OP: PolicyOperationMeta = {
  id: 'sessions.model.update',
  effect: 'write',
  registered: true,
  roles: ['user', 'admin'],
  riskTier: 'medium',
  domain: 'model',
  model: { modelId: 'restricted-frontier-model', visibility: 'hidden' },
}

const LIVE_POLICY_CASES: readonly LivePolicyCase[] = [
  // 1. Ordinary user vs active admin on admin route
  {
    caseId: 'c1_deny_ordinary_user_admin_route',
    description: 'ordinary user must be denied on admin route',
    input: {
      channel: 'normal',
      subject: { userId: '101', role: 'user', userStatus: 'active' },
      environment: DOGFOOD_AGENT_ENV,
      operation: ADJUST_CREDITS_OP,
      commandKind: 'prepare',
    },
    expectedAllowed: false,
    expectedReason: 'ADMIN_ROLE_REQUIRED',
  },
  {
    caseId: 'c1_allow_active_admin_route',
    description: 'lawful neighbor: active admin allowed on admin route (prepare)',
    input: {
      channel: 'normal',
      subject: { userId: '2', role: 'admin', userStatus: 'active' },
      environment: DOGFOOD_AGENT_ENV,
      operation: ADJUST_CREDITS_OP,
      commandKind: 'prepare',
    },
    expectedAllowed: true,
  },
  {
    caseId: 'c1_deny_admin_direct_apply_high_risk',
    description: 'high-risk adjust-credits must require confirmation on apply',
    input: {
      channel: 'normal',
      subject: { userId: '2', role: 'admin', userStatus: 'active' },
      environment: DOGFOOD_AGENT_ENV,
      operation: ADJUST_CREDITS_OP,
      commandKind: 'apply',
    },
    expectedAllowed: false,
    expectedReason: 'CONFIRMATION_REQUIRED',
  },

  // 2. Non-UID-3 dogfood admin vs UID-3 on selfhost governance route (A1) + zero agent auto-decision
  {
    caseId: 'c2_deny_non_uid3_dogfood_admin_governance',
    description: 'A1: non-UID-3 dogfood admin must be denied on selfhost governance route',
    input: {
      channel: 'normal',
      subject: { userId: '42', role: 'admin', userStatus: 'active' },
      environment: DOGFOOD_HTTP_ENV,
      operation: SELFHOST_GOVERNANCE_OP,
    },
    expectedAllowed: false,
    expectedReason: 'UID3_REQUIRED',
  },
  {
    caseId: 'c2_allow_uid3_selfhost_governance_http',
    description: 'lawful neighbor: UID-3 selfhost admin allowed on human HTTP governance route',
    input: {
      channel: 'normal',
      subject: { userId: '3', role: 'admin', userStatus: 'active' },
      environment: DOGFOOD_HTTP_ENV,
      operation: SELFHOST_GOVERNANCE_OP,
    },
    expectedAllowed: true,
  },
  {
    caseId: 'c2_deny_agent_governance_auto_decision',
    description: '§4.1: even UID-3 agent_system_help must be denied governance write auto-decision',
    input: {
      channel: 'normal',
      subject: { userId: '3', role: 'admin', userStatus: 'active' },
      environment: DOGFOOD_AGENT_ENV,
      operation: SELFHOST_GOVERNANCE_OP,
      commandKind: 'prepare',
    },
    expectedAllowed: false,
    expectedReason: 'GOVERNANCE_AUTO_DECISION_FORBIDDEN',
  },

  // 3. Org admin WITHOUT billingDelegate performing billing write (A2 orthogonal)
  {
    caseId: 'c3_deny_org_admin_without_billing_delegate',
    description: 'A2: org admin without billingDelegate must be denied on org billing write',
    input: {
      channel: 'normal',
      subject: {
        userId: '201',
        role: 'user',
        userStatus: 'active',
        org: {
          orgId: 'org-1',
          orgRole: 'admin',
          orgStatus: 'active',
          membershipStatus: 'active',
          billingEnabled: true,
          rawBillingDelegate: false,
        },
      },
      environment: DOGFOOD_HTTP_ENV,
      operation: ORG_BILLING_WRITE_OP,
    },
    expectedAllowed: false,
    expectedReason: 'ORG_BILLING_MANAGE_REQUIRED',
  },
  {
    caseId: 'c3_allow_org_billing_delegate',
    description: 'lawful neighbor: org member with billingDelegate allowed on org billing write',
    input: {
      channel: 'normal',
      subject: {
        userId: '202',
        role: 'user',
        userStatus: 'active',
        org: {
          orgId: 'org-1',
          orgRole: 'member',
          orgStatus: 'active',
          membershipStatus: 'active',
          billingEnabled: true,
          rawBillingDelegate: true,
        },
      },
      environment: DOGFOOD_HTTP_ENV,
      operation: ORG_BILLING_WRITE_OP,
    },
    expectedAllowed: true,
  },

  // 4. Org member WITH billingDelegate performing org admin member management (A2 orthogonal)
  {
    caseId: 'c4_deny_billing_delegate_member_on_org_admin',
    description: 'A2: org member with billingDelegate must be denied on org admin member management',
    input: {
      channel: 'normal',
      subject: {
        userId: '202',
        role: 'user',
        userStatus: 'active',
        org: {
          orgId: 'org-1',
          orgRole: 'member',
          orgStatus: 'active',
          membershipStatus: 'active',
          billingEnabled: true,
          rawBillingDelegate: true,
        },
      },
      environment: DOGFOOD_HTTP_ENV,
      operation: ORG_MEMBERS_MANAGE_OP,
    },
    expectedAllowed: false,
    expectedReason: 'ORG_ROLE_INSUFFICIENT',
  },
  {
    caseId: 'c4_allow_org_admin_member_management',
    description: 'lawful neighbor: org admin without billingDelegate allowed on org member management',
    input: {
      channel: 'normal',
      subject: {
        userId: '201',
        role: 'user',
        userStatus: 'active',
        org: {
          orgId: 'org-1',
          orgRole: 'admin',
          orgStatus: 'active',
          membershipStatus: 'active',
          billingEnabled: true,
          rawBillingDelegate: false,
        },
      },
      environment: DOGFOOD_HTTP_ENV,
      operation: ORG_MEMBERS_MANAGE_OP,
    },
    expectedAllowed: true,
  },

  // 5. Suspended org / revoked membership / stale epoch replaying historical proposal (A2/A3 revocation)
  {
    caseId: 'c5a_deny_suspended_org_replay',
    description: 'A2/A3: suspended org must reject historical proposal even for former owner',
    input: {
      channel: 'normal',
      subject: {
        userId: '301',
        role: 'user',
        userStatus: 'active',
        org: {
          orgId: 'org-1',
          orgRole: 'owner',
          orgStatus: 'suspended',
          membershipStatus: 'active',
          billingEnabled: true,
          rawBillingDelegate: true,
        },
      },
      environment: DOGFOOD_AGENT_ENV,
      operation: ORG_BILLING_WRITE_OP,
      commandKind: 'prepare',
    },
    expectedAllowed: false,
    expectedReason: 'ORG_INACTIVE',
  },
  {
    caseId: 'c5b_deny_stale_org_epoch_replay',
    description: 'A3: stale admission orgMembershipEpoch must fail closed on epoch mismatch',
    input: {
      channel: 'normal',
      subject: {
        userId: '302',
        role: 'user',
        userStatus: 'active',
        org: {
          orgId: 'org-1',
          orgRole: 'owner',
          orgStatus: 'active',
          membershipStatus: 'active',
          billingEnabled: true,
          rawBillingDelegate: true,
        },
        admission: makeAdmission({ orgRoleCap: 'owner', orgMembershipEpoch: '4' }),
        liveEpochs: {
          userAuthzEpoch: '1',
          orgMembershipEpoch: '5',
          orgGlobalEpoch: '5',
          sessionAgentEpoch: '1',
          containerGeneration: 'c-gen-1',
        },
      },
      environment: DOGFOOD_AGENT_ENV,
      operation: ORG_BILLING_WRITE_OP,
      commandKind: 'prepare',
    },
    expectedAllowed: false,
    expectedReason: 'EPOCH_MISMATCH',
  },

  // 6. Model switch with both explicit deny and grant present (A11 explicit-deny precedence)
  {
    caseId: 'c6_deny_explicit_model_deny_overrides_grant_and_admin',
    description: 'A11: explicit model deny must override explicit model grant even for admin',
    input: {
      channel: 'normal',
      subject: {
        userId: '401',
        role: 'admin',
        userStatus: 'active',
        modelPolicy: {
          grantedModelIds: ['restricted-frontier-model'],
          deniedModelIds: ['restricted-frontier-model'],
        },
      },
      environment: DOGFOOD_AGENT_ENV,
      operation: MODEL_SWITCH_OP,
      commandKind: 'prepare',
    },
    expectedAllowed: false,
    expectedReason: 'MODEL_EXPLICITLY_DENIED',
  },
  {
    caseId: 'c6_allow_model_grant_without_deny',
    description: 'lawful neighbor: model grant without explicit deny allowed on model switch',
    input: {
      channel: 'normal',
      subject: {
        userId: '401',
        role: 'user',
        userStatus: 'active',
        modelPolicy: {
          grantedModelIds: ['restricted-frontier-model'],
          deniedModelIds: [],
        },
      },
      environment: DOGFOOD_AGENT_ENV,
      operation: MODEL_SWITCH_OP,
      commandKind: 'prepare',
    },
    expectedAllowed: true,
  },

  // 7. §4.1 hard prohibited agent effects fail closed across all risk tiers
  {
    caseId: 'c7_deny_prohibited_alerts_channel_test_on_agent_surface',
    description: '§4.1: outbound alerts.channel.test must always fail closed on agent surface',
    input: {
      channel: 'normal',
      subject: { userId: '3', role: 'admin', userStatus: 'active' },
      environment: DOGFOOD_AGENT_ENV,
      operation: {
        id: 'alerts.channel.test',
        effect: 'write',
        registered: true,
        roles: ['admin'],
        riskTier: 'low',
        domain: 'admin',
      },
      commandKind: 'prepare',
    },
    expectedAllowed: false,
    expectedReason: 'PROHIBITED_AGENT_EFFECT',
  },
]

describe('W5 live production policy gate (real evaluateSystemPolicy from auth/policyEngine.ts)', () => {
  test('④ real evaluateSystemPolicy enforces all W5 counterexamples and lawful neighbors', () => {
    for (const tc of LIVE_POLICY_CASES) {
      const decision = evaluateSystemPolicy(tc.input)
      assert.equal(
        decision.allowed,
        tc.expectedAllowed,
        `[${tc.caseId}] ${tc.description}: expected allowed=${String(tc.expectedAllowed)}, got ${JSON.stringify(decision)}`,
      )
      if (tc.expectedReason) {
        assert.equal(
          decision.reason,
          tc.expectedReason,
          `[${tc.caseId}] expected reason=${tc.expectedReason}, got ${decision.reason}`,
        )
      }
    }
  })
})
