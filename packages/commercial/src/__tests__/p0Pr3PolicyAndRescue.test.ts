import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import { SystemActionStore } from '../../../storage/src/systemActions.js'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { signAccess } from '../auth/jwt.js'
import { bindNativeDevice, deviceCertBindingPayload } from '../auth/nativeDeviceBinding.js'
import { reauthSigningPayload, type ReauthOperation, type ReauthProof } from '../auth/nativeReauthProof.js'
import {
  computeCatalogFilterHash,
  evaluateSystemPolicy,
  isProhibitedAgentOperation,
  PROHIBITED_AGENT_EFFECT_IDS,
  signCatalogCursor,
  SystemPolicyEngine,
  verifyCatalogCursor,
  type EvaluateSystemPolicyInput,
  type PolicyEnvironment,
  type PolicyOperationMeta,
  type PolicySubject,
} from '../auth/policyEngine.js'
import { makeSystemActionsBrowserHandler } from '../system-assistant/browserHttp.js'
import {
  allowedKindsForSource,
  type SystemHelpAdmissionSnapshot,
  SystemHelpGrantSigner,
  type SystemHelpIdentityScope,
} from '../system-assistant/helpGrant.js'
import { INTERNAL_SYSTEM_ACTIONS_PATH, makeInternalSystemActionsHandler } from '../system-assistant/internalHttp.js'
import {
  adaptCapabilitySpecToOperation,
  SystemOperationRegistry,
  SystemOperationRejected,
  type ReadCapabilitySpec,
  type SystemActor,
  type SystemOperation,
  type WriteCapabilitySpec,
} from '../system-assistant/operations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import type { QueryRunner } from '../db/queries.js'
import { JWT_SECRET, makeEnrolledCert, makeFakeDb, makeReq, makeRes, TEST_KMS_KEY } from './helpers/nativeAuthFakes.js'

function makeBaseSubject(overrides: Partial<PolicySubject> = {}): PolicySubject {
  return {
    userId: '765',
    role: 'user',
    userStatus: 'active',
    org: {
      orgId: '10',
      orgRole: 'member',
      orgStatus: 'active',
      membershipStatus: 'active',
      billingEnabled: true,
      rawBillingDelegate: false,
      activeOrgCount: 1,
    },
    plan: { userPlanCode: 'free', orgPlanCode: null },
    modelPolicy: null,
    ...overrides,
  }
}

function makeBaseEnv(overrides: Partial<PolicyEnvironment> = {}): PolicyEnvironment {
  return {
    flavor: 'dogfood',
    serviceEnabled: true,
    governanceServiceEnabled: true,
    entrySurface: 'agent_system_help',
    ...overrides,
  }
}

function makeBaseOp(overrides: Partial<PolicyOperationMeta> = {}): PolicyOperationMeta {
  return {
    id: 'preferences.update',
    effect: 'write',
    registered: true,
    roles: ['user', 'admin'],
    riskTier: 'low',
    ...overrides,
  }
}

function makeAdmissionSnapshot(
  overrides: Partial<SystemHelpAdmissionSnapshot> = {},
): SystemHelpAdmissionSnapshot {
  return {
    source: 'interactive_main',
    execMode: 'interactive',
    allowedKinds: allowedKindsForSource('interactive_main', 'interactive'),
    actorRoleCap: 'user',
    orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
    userAuthzEpoch: '1',
    orgMembershipEpoch: '1',
    orgGlobalEpoch: '1',
    sessionAgentEpoch: '1',
    containerGeneration: 'cg-pr3-1',
    ...overrides,
  }
}

test('policyEngine enforces orthogonal ACL matrix, UID3/flavor/service gates, multiActiveOrgs fail-closed, planCode, model explicit deny, and zero governance auto-decision', () => {
  // 1. Orthogonal org fields: role x orgRole x billingEnabled x rawBillingDelegate x canManageBilling x orgStatus x multiActiveOrgs
  const orgBillingOp = makeBaseOp({
    id: 'org.billing.subscribe',
    domain: 'org',
    riskTier: 'high',
    org: { requiredOrgRole: 'billing', requireBillingManage: true },
  })
  const orgSpendOp = makeBaseOp({
    id: 'org.usage.consume',
    domain: 'org',
    effect: 'read',
    org: { orgScoped: true, requireOrgBillingEnabled: true },
  })
  const orgAdminOp = makeBaseOp({
    id: 'org.members.list',
    domain: 'org',
    effect: 'read',
    org: { requiredOrgRole: 'admin' },
  })

  // Owner with rawBillingDelegate=false still derives canManageBilling=true
  const ownerRes = evaluateSystemPolicy({
    channel: 'normal',
    subject: makeBaseSubject({
      org: {
        orgId: '10',
        orgRole: 'owner',
        orgStatus: 'active',
        billingEnabled: false,
        rawBillingDelegate: false,
        activeOrgCount: 1,
      },
    }),
    environment: makeBaseEnv(),
    operation: orgBillingOp,
  })
  assert.equal(ownerRes.allowed, true)
  assert.equal(ownerRes.effectiveOrg?.rawBillingDelegate, false)
  assert.equal(ownerRes.effectiveOrg?.canManageBilling, true)
  assert.equal(ownerRes.effectiveOrg?.billingEnabled, false)

  // Owner with billingEnabled=false is blocked on requireOrgBillingEnabled, orthogonal to canManageBilling
  const ownerSpendRes = evaluateSystemPolicy({
    channel: 'normal',
    subject: makeBaseSubject({
      org: {
        orgId: '10',
        orgRole: 'owner',
        orgStatus: 'active',
        billingEnabled: false,
        rawBillingDelegate: false,
        activeOrgCount: 1,
      },
    }),
    environment: makeBaseEnv(),
    operation: orgSpendOp,
  })
  assert.equal(ownerSpendRes.allowed, false)
  assert.equal(ownerSpendRes.code, 'FORBIDDEN')
  assert.equal(ownerSpendRes.reason, 'ORG_BILLING_DISABLED')

  // Member with billingEnabled=true and rawBillingDelegate=false cannot manage billing
  const memberNoDelegate = evaluateSystemPolicy({
    channel: 'normal',
    subject: makeBaseSubject({
      org: {
        orgId: '10',
        orgRole: 'member',
        orgStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: false,
        activeOrgCount: 1,
      },
    }),
    environment: makeBaseEnv(),
    operation: orgBillingOp,
  })
  assert.equal(memberNoDelegate.allowed, false)
  assert.equal(memberNoDelegate.reason, 'ORG_BILLING_MANAGE_REQUIRED')

  // Member with rawBillingDelegate=true CAN manage billing, CANNOT pass requiredOrgRole='admin'
  const memberWithDelegate = makeBaseSubject({
    org: {
      orgId: '10',
      orgRole: 'member',
      orgStatus: 'active',
      billingEnabled: true,
      rawBillingDelegate: true,
      activeOrgCount: 1,
    },
  })
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: memberWithDelegate,
      environment: makeBaseEnv(),
      operation: orgBillingOp,
    }).allowed,
    true,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: memberWithDelegate,
      environment: makeBaseEnv(),
      operation: orgAdminOp,
    }).allowed,
    false,
  )

  // Suspended/deleting/deleted orgStatus fails closed
  for (const orgStatus of ['suspended', 'deleting', 'deleted'] as const) {
    const res = evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({
        org: {
          orgId: '10',
          orgRole: 'owner',
          orgStatus,
          billingEnabled: true,
          rawBillingDelegate: true,
          activeOrgCount: 1,
        },
      }),
      environment: makeBaseEnv(),
      operation: orgBillingOp,
    })
    assert.equal(res.allowed, false)
    assert.equal(res.code, 'FORBIDDEN')
  }

  // multiActiveOrgs (either flag or activeOrgCount >= 2) always fails closed on normal channel
  for (const badSubject of [
    makeBaseSubject({ multiActiveOrgs: true }),
    makeBaseSubject({
      org: {
        orgId: '10',
        orgRole: 'owner',
        orgStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: true,
        activeOrgCount: 2,
      },
    }),
  ]) {
    const res = evaluateSystemPolicy({
      channel: 'normal',
      subject: badSubject,
      environment: makeBaseEnv(),
      operation: makeBaseOp(),
    })
    assert.equal(res.allowed, false)
    assert.equal(res.reason, 'MULTIPLE_ACTIVE_ORG_MEMBERSHIPS')
  }

  // 2. Plan codes: org-max satisfies minPlanCode:'max', org-ultra satisfies 'ultra'/'org-ultra', inactive org strips org plan
  const maxOp = makeBaseOp({ id: 'models.max.read', effect: 'read', minPlanCode: 'max' })
  const ultraOp = makeBaseOp({ id: 'models.ultra.read', effect: 'read', minPlanCode: 'ultra' })
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ plan: { userPlanCode: 'free', orgPlanCode: 'org-max' } }),
      environment: makeBaseEnv(),
      operation: maxOp,
    }).allowed,
    true,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ plan: { userPlanCode: 'free', orgPlanCode: 'org-max' } }),
      environment: makeBaseEnv(),
      operation: ultraOp,
    }).allowed,
    false,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ plan: { userPlanCode: 'free', orgPlanCode: 'org-ultra' } }),
      environment: makeBaseEnv(),
      operation: ultraOp,
    }).allowed,
    true,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({
        org: {
          orgId: '10',
          orgRole: 'member',
          orgStatus: 'suspended',
          billingEnabled: true,
          rawBillingDelegate: false,
          activeOrgCount: 1,
        },
        plan: { userPlanCode: 'free', orgPlanCode: 'org-ultra' },
      }),
      environment: makeBaseEnv(),
      operation: maxOp,
    }).allowed,
    false,
  )

  // 3. Model policy: explicit deny ALWAYS overrides explicit grant and admin role
  const modelOp = makeBaseOp({
    id: 'models.switch',
    effect: 'read',
    roles: ['user', 'admin'],
    model: { modelId: 'deepseek-v4-pro', visibility: 'admin', minPlanCode: 'pro' },
  })
  const adminWithGrantAndDeny = makeBaseSubject({
    userId: '3',
    role: 'admin',
    plan: { userPlanCode: 'ultra', orgPlanCode: 'org-ultra' },
    modelPolicy: {
      grantedModelIds: new Set(['deepseek-v4-pro']),
      deniedModelIds: new Set(['deepseek-v4-pro']),
    },
  })
  const modelDenied = evaluateSystemPolicy({
    channel: 'normal',
    subject: adminWithGrantAndDeny,
    environment: makeBaseEnv(),
    operation: modelOp,
  })
  assert.equal(modelDenied.allowed, false)
  assert.equal(modelDenied.reason, 'MODEL_EXPLICITLY_DENIED')

  // Without deny, user with explicit grant can access admin-visibility model if plan qualifies
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({
        role: 'user',
        plan: { userPlanCode: 'pro' },
        modelPolicy: { grantedModelIds: ['deepseek-v4-pro'], deniedModelIds: [] },
      }),
      environment: makeBaseEnv(),
      operation: modelOp,
    }).allowed,
    true,
  )

  // 4. UID 3 / non-UID 3 admin / dogfood / prod / serviceEnabled + zero governance auto-decision
  const uid3Op = makeBaseOp({
    id: 'admin.selfhost.inspect',
    effect: 'read',
    roles: ['admin'],
    requireUid3: true,
    allowedFlavors: ['dogfood'],
  })
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ userId: '3', role: 'admin' }),
      environment: makeBaseEnv({ flavor: 'dogfood' }),
      operation: uid3Op,
    }).allowed,
    true,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ userId: '202', role: 'admin' }),
      environment: makeBaseEnv({ flavor: 'dogfood' }),
      operation: uid3Op,
    }).allowed,
    false,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ userId: '3', role: 'admin' }),
      environment: makeBaseEnv({ flavor: 'prod' }),
      operation: uid3Op,
    }).allowed,
    false,
  )
  const serviceOff = evaluateSystemPolicy({
    channel: 'normal',
    subject: makeBaseSubject({ userId: '3', role: 'admin' }),
    environment: makeBaseEnv({ serviceEnabled: false }),
    operation: uid3Op,
  })
  assert.equal(serviceOff.allowed, false)
  assert.equal(serviceOff.code, 'UNAVAILABLE')

  // Governance zero auto-decision on agent_system_help (even for UID 3 admin on dogfood)
  const govApproveOp = makeBaseOp({
    id: 'governance.approval.approve',
    domain: 'governance',
    effect: 'write',
    roles: ['admin'],
    requireUid3: true,
    isGovernanceDecision: true,
    riskTier: 'high',
  })
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ userId: '3', role: 'admin' }),
      environment: makeBaseEnv({ flavor: 'dogfood', entrySurface: 'agent_system_help' }),
      operation: govApproveOp,
    }).allowed,
    false,
  )
  // Human UI governance route works ONLY for UID 3 admin on dogfood when governanceServiceEnabled=true
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ userId: '3', role: 'admin' }),
      environment: makeBaseEnv({ flavor: 'dogfood', entrySurface: 'http_human' }),
      operation: govApproveOp,
    }).allowed,
    true,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ userId: '3', role: 'admin' }),
      environment: makeBaseEnv({ flavor: 'prod', entrySurface: 'http_human' }),
      operation: govApproveOp,
    }).allowed,
    false,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: makeBaseSubject({ userId: '99', role: 'admin' }),
      environment: makeBaseEnv({ flavor: 'dogfood', entrySurface: 'http_human' }),
      operation: govApproveOp,
    }).allowed,
    false,
  )
})

test('policyEngine enforces P0 v2.1 §4.1 prohibited agent effects across all risk tiers and 10-field admission snapshot narrowing', () => {
  // 1. Prohibited §4.1 IDs fail closed across ALL risk tiers ('low' | 'medium' | 'high'), even for UID 3 admin
  const prohibitedIds = [
    'alerts.channel.test',
    'admin.alerts.channel.test',
    'container.business.write',
    'container.files.write',
    'payment.withdraw',
    'site-pay.payout',
    'governance.approval.approve',
    'admin.governance.breaker.unlock',
  ]
  for (const id of prohibitedIds) {
    assert.equal(isProhibitedAgentOperation(id), true, `expected prohibited: ${id}`)
    for (const tier of ['low', 'medium', 'high'] as const) {
      const res = evaluateSystemPolicy({
        channel: 'normal',
        subject: makeBaseSubject({ userId: '3', role: 'admin' }),
        environment: makeBaseEnv({ flavor: 'dogfood', entrySurface: 'agent_system_help' }),
        operation: makeBaseOp({ id, effect: 'write', roles: ['user', 'admin'], riskTier: tier }),
        commandKind: 'prepare',
      })
      assert.equal(res.allowed, false, `${id} (${tier}) must be forbidden`)
      assert.equal(res.code, 'FORBIDDEN')
    }
  }
  assert.ok(PROHIBITED_AGENT_EFFECT_IDS.has('alerts.channel.test'))

  // 2. 10-field immutable SystemHelpAdmissionSnapshot intersection: strictly narrows, never escalates
  const liveAdminEscalatedToSnapshotUser = evaluateSystemPolicy({
    channel: 'normal',
    subject: makeBaseSubject({
      role: 'admin',
      org: {
        orgId: '10',
        orgRole: 'owner',
        orgStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: true,
        activeOrgCount: 1,
      },
      admission: makeAdmissionSnapshot({
        actorRoleCap: 'user',
        orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
      }),
    }),
    environment: makeBaseEnv(),
    operation: makeBaseOp({
      id: 'admin.pools.summary',
      effect: 'read',
      roles: ['admin'],
    }),
  })
  assert.equal(liveAdminEscalatedToSnapshotUser.allowed, false)
  assert.equal(liveAdminEscalatedToSnapshotUser.effectiveRole, 'user')

  // Live user cannot escalate via forged/higher actorRoleCap='admin'
  const liveUserWithAdminCap = evaluateSystemPolicy({
    channel: 'normal',
    subject: makeBaseSubject({
      role: 'user',
      admission: makeAdmissionSnapshot({ actorRoleCap: 'admin' }),
    }),
    environment: makeBaseEnv(),
    operation: makeBaseOp({ id: 'admin.pools.summary', effect: 'read', roles: ['admin'] }),
  })
  assert.equal(liveUserWithAdminCap.allowed, false)
  assert.equal(liveUserWithAdminCap.effectiveRole, 'user')

  // Org role intersection: owner live + member cap -> member; canManageBilling intersected to false
  const orgNarrowed = evaluateSystemPolicy({
    channel: 'normal',
    subject: makeBaseSubject({
      role: 'user',
      org: {
        orgId: '10',
        orgRole: 'owner',
        orgStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: true,
        activeOrgCount: 1,
      },
      admission: makeAdmissionSnapshot({
        orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
      }),
    }),
    environment: makeBaseEnv(),
    operation: makeBaseOp({
      id: 'org.billing.subscribe',
      org: { requiredOrgRole: 'billing', requireBillingManage: true },
    }),
  })
  assert.equal(orgNarrowed.allowed, false)
  assert.equal(orgNarrowed.effectiveOrg?.orgRole, 'member')
  assert.equal(orgNarrowed.effectiveOrg?.canManageBilling, false)

  // swarm_readonly rejects prepare/apply while allowing read
  const swarmReadonly = makeBaseSubject({
    admission: makeAdmissionSnapshot({
      source: 'swarm_readonly',
      execMode: 'swarm_readonly',
      allowedKinds: allowedKindsForSource('swarm_readonly', 'swarm_readonly'),
    }),
  })
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: swarmReadonly,
      environment: makeBaseEnv(),
      operation: makeBaseOp({ id: 'preferences.read', effect: 'read' }),
      commandKind: 'read',
    }).allowed,
    true,
  )
  assert.equal(
    evaluateSystemPolicy({
      channel: 'normal',
      subject: swarmReadonly,
      environment: makeBaseEnv(),
      operation: makeBaseOp({ id: 'preferences.update', effect: 'write' }),
      commandKind: 'prepare',
    }).allowed,
    false,
  )
})

test('V2 catalog HMAC cursor binds subjectId, userAuthzEpoch, filterHash, and catalogVersion; ReadCapabilitySpec & WriteCapabilitySpec enforce invariants', async () => {
  const secret = randomBytes(32)
  const filterHash = computeCatalogFilterHash({ limit: 20 })
  const expected = {
    subjectId: '765',
    userAuthzEpoch: '3',
    filterHash,
    catalogVersion: 'cat-v1-abc',
  }
  const token = signCatalogCursor({ ...expected, after: 'preferences.read' }, secret)
  assert.deepEqual(verifyCatalogCursor(token, expected, secret), { ok: true, after: 'preferences.read' })

  // Tampering / wrong person / wrong epoch / wrong filter / wrong catalogVersion / wrong secret
  const [body, sig] = token.split('.')
  const tamperedSig = `${body}.${sig!.slice(0, -1)}${sig!.endsWith('A') ? 'B' : 'A'}`
  assert.deepEqual(verifyCatalogCursor(tamperedSig, expected, secret), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(verifyCatalogCursor(token, { ...expected, subjectId: '766' }, secret), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(verifyCatalogCursor(token, { ...expected, userAuthzEpoch: '4' }, secret), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(
    verifyCatalogCursor(token, { ...expected, filterHash: computeCatalogFilterHash({ limit: 10 }) }, secret),
    { ok: false, code: 'INVALID_INPUT' },
  )
  assert.deepEqual(verifyCatalogCursor(token, { ...expected, catalogVersion: 'cat-v2' }, secret), { ok: false, code: 'INVALID_INPUT' })
  assert.deepEqual(verifyCatalogCursor(token, expected, randomBytes(32)), { ok: false, code: 'INVALID_INPUT' })

  const engine = new SystemPolicyEngine({ defaultEnvironment: makeBaseEnv(), cursorSecret: secret })
  assert.deepEqual(engine.verifyCatalogCursor(token, expected), { ok: true, after: 'preferences.read' })

  // ReadCapabilitySpec rejects fake write hooks
  const readSpec: ReadCapabilitySpec<{ limit: number }, { ok: boolean }> = {
    effect: 'read',
    id: 'spec.read',
    version: 1,
    title: 'Spec Read',
    topic: 'preferences',
    executor: 'master',
    roles: ['user'],
    policyId: 'policy.spec.read',
    input: {},
    publicInputSchema: z.object({ limit: z.number().int().min(1) }).strict(),
    readOutputSchema: z.object({ ok: z.boolean() }).strict(),
    authorizeSubject: async () => {},
    read: async () => ({ ok: true }),
  }
  const adaptedRead = adaptCapabilitySpecToOperation(readSpec)
  assert.equal(adaptedRead.effect, 'read')
  assert.throws(() =>
    adaptCapabilitySpecToOperation({
      ...readSpec,
      prepare: async () => ({} as never),
    } as unknown as ReadCapabilitySpec),
  )

  // WriteCapabilitySpec enforces pipeline order parse -> authorizeSubject -> loadSnapshot -> evaluateRiskTier -> freeze
  // and rejects risk elevation / version drift with CONFLICT
  const trace: string[] = []
  let snapshotRisk: 'low' | 'medium' | 'high' = 'low'
  let executeRisk: 'low' | 'medium' | 'high' = 'low'
  const writeSpec: WriteCapabilitySpec<{ count: number }, { version: string }, { count: number }> = {
    effect: 'write',
    id: 'spec.write',
    operationVersion: 2,
    title: 'Spec Write',
    topic: 'preferences',
    executor: 'master',
    roles: ['user'],
    policyId: 'policy.spec.write',
    input: {},
    minProtocolVersion: 2,
    publicInputSchema: z.object({ count: z.number().int().positive() }).strict(),
    frozenArgsSchema: z.object({ count: z.number().int().positive() }).strict(),
    receiptSchema: z.object({ summary: z.string(), completion: z.literal('done') }).strict(),
    maxRiskTier: 'medium',
    baseRiskTier: 'low',
    concurrencyPolicy: 'optimistic_cas',
    auditSpec: { action: 'spec.write', targetType: 'fixture' },
    authorizeSubject: async () => {
      trace.push('authorizeSubject')
    },
    loadSnapshot: async () => {
      trace.push('loadSnapshot')
      return { version: 'v1' }
    },
    evaluateRiskTier: () => {
      trace.push('evaluateRiskTier')
      return snapshotRisk
    },
    freeze: (_actor, input, snapshot, riskTier) => {
      trace.push('freeze')
      return {
        args: input,
        resourceKey: 'spec-res',
        expectedVersion: snapshot.version,
        preview: {
          title: 'Spec Write',
          description: '',
          scope: 'test',
          before: [],
          after: [],
          consequences: [],
          destructive: false,
          price: { kind: 'none', label: '免费' },
          riskTier,
        },
      }
    },
    evaluateExecutionRiskTier: async () => executeRisk,
    authorizeExecution: async () => {},
    execute: async () => ({ summary: 'done', completion: 'done' }),
  }

  const registry = new SystemOperationRegistry([adaptedRead, adaptCapabilitySpecToOperation(writeSpec)])
  const actor: SystemActor = { userId: '765', role: 'user', sessionId: 's1', agentId: 'main' }
  const prepared = await registry.prepare(actor, 'spec.write', { count: 1 })
  assert.deepEqual(trace, ['authorizeSubject', 'loadSnapshot', 'evaluateRiskTier', 'freeze'])
  assert.equal(prepared.riskTier, 'low')

  // Snapshot risk exceeding maxRiskTier -> CONFLICT
  snapshotRisk = 'high'
  await assert.rejects(
    registry.prepare(actor, 'spec.write', { count: 1 }),
    e => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
  )
  snapshotRisk = 'low'

  // Execution risk elevation above approved tier -> CONFLICT
  executeRisk = 'medium'
  await assert.rejects(
    registry.execute(actor, {
      id: randomUUID(),
      userId: '765',
      executorId: randomUUID(),
      operationId: 'spec.write',
      operationVersion: 2,
      sessionId: 's1',
      agentId: 'main',
      executionNonce: 'nonce',
      requestHash: 'a'.repeat(64),
      inputHash: 'b'.repeat(64),
      args: { count: 1 },
      preview: prepared.prepared.preview,
      quoteHash: null,
      expectedVersion: 'v1',
    }),
    e => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
  )
  executeRisk = 'low'

  // Version mismatch at execution -> CONFLICT
  await assert.rejects(
    registry.execute(actor, {
      id: randomUUID(),
      userId: '765',
      executorId: randomUUID(),
      operationId: 'spec.write',
      operationVersion: 1,
      sessionId: 's1',
      agentId: 'main',
      executionNonce: 'nonce',
      requestHash: 'a'.repeat(64),
      inputHash: 'b'.repeat(64),
      args: { count: 1 },
      preview: prepared.prepared.preview,
      quoteHash: null,
      expectedVersion: 'v1',
    }),
    e => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
  )
})

test('3-channel separation + Native browserHttp rescue path works for retired operations without detail().previewHash and preserves cert/proof enforcement', async t => {
  const actor: SystemActor = { userId: '765', role: 'user', sessionId: 'sess-alpha', agentId: 'main' }
  const adminActor: SystemActor = { userId: '765', role: 'admin', sessionId: 'sess-alpha', agentId: 'main' }
  const db = makeFakeDb()
  db.users.set('765', { role: 'user', status: 'active' })
  const deviceId = randomUUID()
  const rawRt = randomBytes(32).toString('base64url')
  const { createHash } = await import('node:crypto')
  const rtHash = createHash('sha256').update(Buffer.from(rawRt, 'base64url')).digest('hex')
  const familyId = randomUUID()
  db.families.push({ userId: '765', familyId, sessionId: '91', role: 'user', live: true, rawTokenHash: rtHash })
  const cert = makeEnrolledCert('ed25519')
  db.enrolledDevices.push({ id: deviceId, userId: '765', certFp: cert.certFp, live: true })
  const bindAt = Date.now()
  const bindMsg = deviceCertBindingPayload({ deviceId, publicKey: cert.publicKey, certFp: cert.certFp, proofAt: bindAt })
  await bindNativeDevice(
    {
      userId: '765',
      deviceId,
      publicKey: cert.publicKey,
      rawRefreshToken: rawRt,
      certPem: cert.certPem,
      certProof: cert.signer(bindMsg),
      certProofAt: bindAt,
    },
    { runner: db.runner, key: TEST_KMS_KEY },
  )

  const ledger = new SystemActionStore({
    dbPath: join(mkdtempSync(join(tmpdir(), 'oc-pr3-rescue-')), 'ledger.sqlite'),
    key: randomBytes(32),
  })
  t.after(() => ledger.close())

  let receiptReady = false
  let failExec = false
  const makeOp = (id: string, roles: readonly ('user' | 'admin')[]): SystemOperation => ({
    id,
    version: 1,
    title: '可下架测试操作',
    topic: 'preferences',
    effect: 'write',
    executor: 'master',
    roles,
    input: {},
    schema: z.object({}).strict(),
    frozenSchema: z.object({}).strict(),
    authorize: async () => {},
    authorizeExecution: async () => {},
    prepare: async () => ({
      args: {},
      resourceKey: `res-${id}-${randomUUID()}`,
      expectedVersion: '1',
      preview: {
        title: '敏感预览',
        description: 'SENSITIVE_PREVIEW_SECRET',
        scope: '测试',
        before: [{ label: 'secret', value: 'SENSITIVE_BEFORE' }],
        after: [{ label: 'secret', value: 'SENSITIVE_AFTER' }],
        consequences: [],
        destructive: false,
        price: { kind: 'none', label: '免费' },
      },
    }),
    execute: async () => {
      if (failExec) throw new Error('synthetic lost reply')
      return { summary: 'SENSITIVE_EXECUTED_DETAIL', completion: 'done' }
    },
  })

  const fullRegistry = new SystemOperationRegistry([
    makeOp('fixture.retired', ['user', 'admin']),
    makeOp('admin.retired', ['admin']),
  ])
  const initialService = new SystemActionsService(ledger, fullRegistry, randomUUID())

  // 1) Prepare two retired-op proposals & one admin.* proposal while registered
  const prepToDenyKey = `key-deny-${randomUUID()}`
  const prepToDeny = await initialService.prepare(actor, 'fixture.retired', {}, prepToDenyKey)
  const prepUnknownKey = `key-unknown-${randomUUID()}`
  const prepUnknown = await initialService.prepare(actor, 'fixture.retired', {}, prepUnknownKey)
  const prepAdminKey = `key-admin-${randomUUID()}`
  const prepAdmin = await initialService.prepare(adminActor, 'admin.retired', {}, prepAdminKey)

  const webPrincipal: BrowserConfirmationPrincipal = {
    id: '765',
    role: 'user',
    accessJti: 'jti-1',
    accessExpiresAt: 9_999_999_999,
    refreshFamilyId: familyId,
    refreshSessionId: '91',
  }
  // Drive prepUnknown to `unknown` while registered
  const uDetail = await initialService.detail('765', prepUnknown.id, 'user')
  const uDev = randomUUID()
  const uChal = await initialService.challenge(webPrincipal, prepUnknown.id, uDev, uDetail.previewHash)
  failExec = true
  const uConfirm = await initialService.confirm(webPrincipal, prepUnknown.id, {
    deviceId: uDev,
    previewHash: uDetail.previewHash,
    nonce: uChal.nonce,
  })
  assert.equal('state' in uConfirm && uConfirm.state, 'unknown')
  failExec = false

  // Now simulate upgrade/retirement: create service with EMPTY registry (both ops removed!)
  const retiredRegistry = new SystemOperationRegistry([])
  assert.equal(retiredRegistry.isRoleAllowedForOperation('user', 'fixture.retired'), false)
  assert.equal(retiredRegistry.isRoleAllowedForOperation('admin', 'admin.retired'), false)
  assert.equal(retiredRegistry.isRoleAllowedForRescue('user', 'fixture.retired'), true)
  assert.equal(retiredRegistry.isRoleAllowedForRescue('user', 'admin.retired'), false)
  assert.equal(retiredRegistry.isRoleAllowedForRescue('admin', 'admin.retired'), true)

  const rescueService = new SystemActionsService(
    ledger,
    retiredRegistry,
    randomUUID(),
    async () => (receiptReady ? { summary: 'SENSITIVE_PG_RECEIPT_DETAIL', completion: 'done' } : null),
  )

  // Channel 1 fails closed with FORBIDDEN and NEVER decrypts/exposes preview
  let ledgerDetailCalls = 0
  const origDetail = ledger.detail.bind(ledger)
  ledger.detail = ((uid: string, id: string) => {
    ledgerDetailCalls += 1
    return origDetail(uid, id)
  }) as typeof ledger.detail
  await assert.rejects(
    rescueService.detail('765', prepToDeny.id, 'user'),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    rescueService.challenge(webPrincipal, prepToDeny.id, uDev, '0'.repeat(64)),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    rescueService.confirm(webPrincipal, prepToDeny.id, { deviceId: uDev, previewHash: '0'.repeat(64), nonce: 'a'.repeat(43) }),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  assert.equal(ledgerDetailCalls, 0, 'Channel 1 FORBIDDEN must not decrypt sealed preview')
  ledger.detail = origDetail

  // Demoted user cannot access admin.retired across ALL 3 channels (result, lookupByKey, rescueBinding, reconcile, deny)
  await assert.rejects(
    rescueService.result('765', prepAdmin.id, 'user'),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    rescueService.rescueBinding('765', prepAdmin.id, 'user'),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    rescueService.reconcile('765', prepAdmin.id, 'user'),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    rescueService.deny(webPrincipal, prepAdmin.id),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  assert.deepEqual(
    await rescueService.lookupByKey({ userId: '765', role: 'user', sessionId: 'sess-alpha' }, prepAdminKey),
    { found: false, safeCode: 'NOT_FOUND' },
  )

  // Native browserHttp rescue path for retired operation:
  // reauth-challenge + reconcile (succeeds with redacted summary!) & reauth-challenge + deny!
  const access = (await signAccess({ sub: '765', role: 'user' }, JWT_SECRET)).token
  const handler = makeSystemActionsBrowserHandler({
    service: rescueService,
    runner: db.runner,
    jwtSecret: JWT_SECRET,
    firstPartyOrigin: 'https://fixture.example',
  })

  const signProof = (op: ReauthOperation, actionId: string, previewHash: string, serverChallenge: string, signer = cert.signer) => {
    const now = Date.now()
    const payload: Omit<ReauthProof, 'signature'> = {
      v: 1,
      operation: op,
      actionId,
      previewHash,
      serverChallenge,
      nonce: randomBytes(24).toString('base64url'),
      timestamp: now,
      biometricAt: now - 200,
      userVerified: true,
      userVerification: 'biometric',
      deviceId,
    }
    return Buffer.from(JSON.stringify({ ...payload, signature: signer(reauthSigningPayload(payload)) })).toString('base64url')
  }

  // Native GET detail -> 403 FORBIDDEN (Channel 1 blocked)
  const getDetailRes = makeRes()
  await assert.rejects(
    handler(
      makeReq({
        method: 'GET',
        url: `/api/me/system-actions/${prepUnknown.id}`,
        headers: { authorization: `Bearer ${access}` },
      }),
      getDetailRes.res,
    ),
    (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'FORBIDDEN',
  )

  // Native /reauth-challenge for reconcile succeeds via rescueBinding (NO detail().previewHash needed!)
  const rcReconcileRes = makeRes()
  await handler(
    makeReq({
      method: 'POST',
      url: `/api/auth/system-actions/${prepUnknown.id}/reauth-challenge`,
      headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native' },
      body: { deviceId, operation: 'reconcile' },
    }),
    rcReconcileRes.res,
  )
  assert.equal(rcReconcileRes.statusCode, 200)
  const rcReconcile = JSON.parse(rcReconcileRes.body) as { serverChallenge: string; previewHash: string }

  // Missing proof or forged signature on native /reconcile MUST fail closed 403 REAUTH_PROOF_REQUIRED
  await assert.rejects(
    handler(
      makeReq({
        method: 'POST',
        url: `/api/auth/system-actions/${prepUnknown.id}/reconcile`,
        headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native' },
        body: {},
      }),
      makeRes().res,
    ),
    (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'REAUTH_PROOF_REQUIRED',
  )
  const wrongKey = makeEnrolledCert('ed25519')
  await assert.rejects(
    handler(
      makeReq({
        method: 'POST',
        url: `/api/auth/system-actions/${prepUnknown.id}/reconcile`,
        headers: {
          authorization: `Bearer ${access}`,
          'x-openclaude-client-mode': 'native',
          'x-openclaude-reauth-proof': signProof('reconcile', prepUnknown.id, rcReconcile.previewHash, rcReconcile.serverChallenge, wrongKey.signer),
        },
        body: {},
      }),
      makeRes().res,
    ),
    (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'REAUTH_PROOF_REQUIRED',
  )

  // Valid native proof reconciles retired `unknown` -> `succeeded` with redacted summary
  receiptReady = true
  const reconcileRes = makeRes()
  await handler(
    makeReq({
      method: 'POST',
      url: `/api/auth/system-actions/${prepUnknown.id}/reconcile`,
      headers: {
        authorization: `Bearer ${access}`,
        'x-openclaude-client-mode': 'native',
        'x-openclaude-reauth-proof': signProof('reconcile', prepUnknown.id, rcReconcile.previewHash, rcReconcile.serverChallenge),
      },
      body: {},
    }),
    reconcileRes.res,
  )
  assert.equal(reconcileRes.statusCode, 200)
  const reconciledBody = JSON.parse(reconcileRes.body) as { state: string; result: { summary: string } | null }
  assert.equal(reconciledBody.state, 'succeeded')
  assert.equal(reconciledBody.result?.summary.includes('SENSITIVE_PG_RECEIPT_DETAIL'), false)

  // Native /reauth-challenge + /deny succeeds for retired prepared proposal
  const rcDenyRes = makeRes()
  await handler(
    makeReq({
      method: 'POST',
      url: `/api/auth/system-actions/${prepToDeny.id}/reauth-challenge`,
      headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native' },
      body: { deviceId, operation: 'deny' },
    }),
    rcDenyRes.res,
  )
  assert.equal(rcDenyRes.statusCode, 200)
  const rcDeny = JSON.parse(rcDenyRes.body) as { serverChallenge: string; previewHash: string }
  const denyRes = makeRes()
  await handler(
    makeReq({
      method: 'POST',
      url: `/api/auth/system-actions/${prepToDeny.id}/deny`,
      headers: {
        authorization: `Bearer ${access}`,
        'x-openclaude-client-mode': 'native',
        'x-openclaude-reauth-proof': signProof('deny', prepToDeny.id, rcDeny.previewHash, rcDeny.serverChallenge),
      },
      body: {},
    }),
    denyRes.res,
  )
  assert.equal(denyRes.statusCode, 200)
  assert.equal((JSON.parse(denyRes.body) as { state: string }).state, 'denied')

  // Revoked enrolled cert rejects native /reauth-challenge
  db.enrolledDevices[0]!.live = false
  await assert.rejects(
    handler(
      makeReq({
        method: 'POST',
        url: `/api/auth/system-actions/${prepUnknown.id}/reauth-challenge`,
        headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native' },
        body: { deviceId, operation: 'reconcile' },
      }),
      makeRes().res,
    ),
    (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'REAUTH_PROOF_REQUIRED',
  )
})

test('internalHttp enforces cross-session and cross-user isolation on result and lookup-by-key', async t => {
  const key = randomBytes(32)
  const grants = new SystemHelpGrantSigner(key)
  const ledger = new SystemActionStore({
    dbPath: join(mkdtempSync(join(tmpdir(), 'oc-pr3-session-iso-')), 'ledger.sqlite'),
    key,
  })
  key.fill(0)
  t.after(() => {
    grants.close()
    ledger.close()
  })

  const empty = z.object({}).strict()
  const registry = new SystemOperationRegistry([
    {
      id: 'fixture.write',
      version: 1,
      title: '会话隔离写入',
      topic: 'preferences',
      effect: 'write',
      executor: 'master',
      roles: ['user'],
      input: {},
      schema: empty,
      frozenSchema: empty,
      authorize: async () => {},
      authorizeExecution: async () => {},
      prepare: async () => ({
        args: {},
        resourceKey: 'res-sess',
        expectedVersion: '1',
        preview: {
          title: '会话隔离写入',
          description: '',
          scope: '测试',
          before: [],
          after: [],
          destructive: false,
          consequences: [],
          price: { kind: 'none', label: '免费' },
        },
      }),
      execute: async () => ({ summary: 'done', completion: 'done' }),
    },
  ])
  const service = new SystemActionsService(ledger, registry, randomUUID())

  const sessA = 'session-alpha'
  const sessB = 'session-beta'
  const didA = randomUUID()
  const didB = randomUUID()
  const ownerA = randomUUID()
  const ownerB = randomUUID()

  const runner: QueryRunner = {
    async query(sql, params = []) {
      if (sql.includes('FROM authz_revocation_epochs')) {
        return { rows: [{ epoch: '1', tombstoned_at: null }], rowCount: 1 } as never
      }
      if (sql.includes('FROM revoked_action_scopes')) {
        return { rows: [], rowCount: 0 } as never
      }
      const dispatchId = String(params[0] ?? '')
      const sessionId = dispatchId === didA ? sessA : sessB
      const ownerId = dispatchId === didA ? ownerA : ownerB
      return {
        rows: [
          {
            user_id: '765',
            role: 'user',
            session_id: sessionId,
            agent_id: 'main',
            dispatch_id: dispatchId,
            attempt_no: 1,
            owner_id: ownerId,
            dispatch_lease_epoch: '1',
            security_epoch: '1',
          },
        ],
        rowCount: 1,
      } as never
    },
  }

  const handler = makeInternalSystemActionsHandler({
    identityRepo: { findActiveByHostAndBoundIp: async () => null },
    runner,
    service,
    grants,
    track: fn => fn(new AbortController().signal),
    verify: async () => ({ userId: 765, containerId: 123, boundIp: '127.0.0.1', hostUuid: 'host-iso' }),
  })
  const server = createServer((req, res) => {
    void handler(req, res, { hostUuid: 'host-iso', boundIp: '127.0.0.1' })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const port = addr.port
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
  })

  const callInternal = async (body: unknown) =>
    await new Promise<{ status: number; body: Record<string, unknown> }>((resolveReq, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path: INTERNAL_SYSTEM_ACTIONS_PATH,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(c))
          res.on('end', () =>
            resolveReq({
              status: res.statusCode ?? 500,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
            }),
          )
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })

  const makeScope = (sessionId: string, dispatchId: string, ownerId: string): SystemHelpIdentityScope => ({
    uid: '765',
    containerId: '123',
    sessionId,
    agentId: 'main',
    dispatchId,
    attemptNo: 1,
    ownerId,
    dispatchLeaseEpoch: '1',
    admission: makeAdmissionSnapshot(),
  })

  const grantA = (
    await callInternal({ kind: 'refresh', bootstrap: grants.issueBootstrap(makeScope(sessA, didA, ownerA)).token })
  ).body.token as string
  const grantB = (
    await callInternal({ kind: 'refresh', bootstrap: grants.issueBootstrap(makeScope(sessB, didB, ownerB)).token })
  ).body.token as string

  const idemA = `iso-key-${randomUUID()}`
  const prepared = await callInternal({
    kind: 'prepare',
    grant: grantA,
    operationId: 'fixture.write',
    args: {},
    idempotencyKey: idemA,
  })
  assert.equal(prepared.status, 200)
  const proposalId = String(prepared.body.id)

  // Same session succeeds
  assert.equal((await callInternal({ kind: 'result', grant: grantA, proposalId })).status, 200)
  const hitA = await callInternal({ kind: 'lookup-by-key', grant: grantA, idempotencyKey: idemA })
  assert.equal(hitA.status, 200)
  assert.equal(hitA.body.found, true)
  assert.equal(hitA.body.proposalId, proposalId)

  // Cross-session (same user 765, session B) MUST return NOT_FOUND on both result and lookup-by-key
  const crossResult = await callInternal({ kind: 'result', grant: grantB, proposalId })
  const missingResult = await callInternal({ kind: 'result', grant: grantB, proposalId: randomUUID() })
  assert.equal(crossResult.status, 404)
  assert.deepEqual(crossResult.body, missingResult.body)

  const crossLookup = await callInternal({ kind: 'lookup-by-key', grant: grantB, idempotencyKey: idemA })
  const missingLookup = await callInternal({ kind: 'lookup-by-key', grant: grantB, idempotencyKey: 'never-created-key' })
  assert.equal(crossLookup.status, 200)
  assert.deepEqual(crossLookup.body, { found: false, safeCode: 'NOT_FOUND' })
  assert.deepEqual(crossLookup.body, missingLookup.body)

  // Cross-user service calls also return NOT_FOUND identically
  assert.deepEqual(
    await service.lookupByKey({ userId: '888', role: 'user', sessionId: sessA }, idemA),
    { found: false, safeCode: 'NOT_FOUND' },
  )
})
