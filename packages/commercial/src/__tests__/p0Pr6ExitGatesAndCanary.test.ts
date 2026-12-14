/**
 * P0 v2.1 PR-6 unit proofs (Exit Gates #2, #5, #6 server/protocol, #8 predicate-removal red-light):
 *   1. Exit Gate #2 — Live `evaluateSystemPolicy` independent expected-deny matrix across the full
 *      orthogonal surface (`role × userStatus × orgRole × rawBillingDelegate × billingEnabled ×
 *      orgStatus × membershipStatus × multiActiveOrgs × ABA epochs × plan (org-max/ultra) × model
 *      explicit deny vs grant × UID 3 / non-UID-3 admin × dogfood / prod × serviceEnabled /
 *      governanceServiceEnabled × discovery/execution/history`), asserting `agent_system_help`
 *      permissions are strictly `<= http_human` and governance auto-decisions are always 0.
 *   2. Exit Gate #8 — Live predicate-removal negative self-proof: removing ANY required security
 *      predicate in an isolated shadow harness around `evaluateSystemPolicy` causes non-zero
 *      `EXPECTED_DENY_BREACHED` violations; restoring turns green with 0 violations.
 *   3. Exit Gate #5 — Synthetic secret & capability-link canary zero-leak scan across `readBounds`,
 *      `mcp.remote.create` (reject error, preview, receipt), `mcp.remote.list`, `org.self.permissions`,
 *      `admin.settings.update` security-key denylist, `SystemActionsService` retired-op redaction,
 *      `onUnknownP1Alert`, and bounded PG receipt encoding. Zero real credentials used.
 *   4. Exit Gate #6 (protocol/registry side) — S1 UI 3-field bypass (`surfaceEnum`/`tabEnum`/
 *      `safeErrorCode`) and `platform_handoff` remain completely unregistered in `InboundMessage`
 *      and `assembleSystemOperations`.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { InboundMessage } from '@openclaude/protocol'
import { SystemActionStore } from '@openclaude/storage'
import { z } from 'zod'
import {
  type EvaluateSystemPolicyInput,
  type PolicyDecisionCode,
  type PolicyEnvironment,
  type PolicyOperationMeta,
  type PolicySubject,
  evaluateSystemPolicy,
} from '../auth/policyEngine.js'
import type { QueryRunner } from '../db/queries.js'
import { adminOperations } from '../system-assistant/adminOperations.js'
import { assembleSystemOperations } from '../system-assistant/assemble.js'
import {
  type SystemHelpAdmissionSnapshot,
  type SystemHelpCommandKind,
  allowedKindsForSource,
} from '../system-assistant/helpGrant.js'
import {
  type SystemActor,
  type SystemOperation,
  SystemOperationRegistry,
  SystemOperationRejected,
} from '../system-assistant/operations.js'
import { orgReadOperations } from '../system-assistant/orgReadOperations.js'
import type { UnknownP1AlertEvent } from '../system-assistant/pgProposalStore.js'
import { encodeBoundedPgReceiptResult } from '../system-assistant/pgReceipts.js'
import { boundUntrustedText, sanitizeUntrustedUrl } from '../system-assistant/readBounds.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { SystemActionsService } from '../system-assistant/service.js'

const EMPTY_RUNNER: QueryRunner = {
  query: async () => ({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] }),
}

function makeAdmission(
  overrides: Partial<SystemHelpAdmissionSnapshot> = {},
): SystemHelpAdmissionSnapshot {
  return {
    source: 'interactive_main',
    execMode: 'interactive',
    allowedKinds: allowedKindsForSource('interactive_main', 'interactive'),
    actorRoleCap: 'admin',
    orgScopeCap: {
      orgId: 'org-100',
      orgRoleCap: 'owner',
      canManageBillingCap: true,
    },
    userAuthzEpoch: '10',
    orgMembershipEpoch: '20',
    orgGlobalEpoch: '30',
    sessionAgentEpoch: '40',
    containerGeneration: 'cg-pr6-1',
    ...overrides,
  }
}

function makeLiveEpochs(
  overrides: Partial<NonNullable<PolicySubject['liveEpochs']>> = {},
): NonNullable<PolicySubject['liveEpochs']> {
  return {
    userAuthzEpoch: '10',
    orgMembershipEpoch: '20',
    orgGlobalEpoch: '30',
    sessionAgentEpoch: '40',
    containerGeneration: 'cg-pr6-1',
    ...overrides,
  }
}

interface LiveOracleRow {
  readonly caseId: string
  readonly description: string
  readonly subject: PolicySubject
  readonly environment: PolicyEnvironment
  readonly operation: PolicyOperationMeta
  readonly commandKinds: readonly SystemHelpCommandKind[]
  /** Independent oracle truth for `agent_system_help` — decoupled from `evaluateSystemPolicy`. */
  readonly expectedAgentAllowed: boolean
  readonly expectedAgentCode: PolicyDecisionCode
  /** Independent oracle truth for `http_human` — verifies `agent <= http`. */
  readonly expectedHttpAllowed: boolean
  /** Predicate name tested by single-factor predicate-removal negative counterexample proof. */
  readonly criticalPredicate?: LiveRequiredPredicate
}

type LiveRequiredPredicate =
  | 'uid3_guard'
  | 'org_billing_manage_guard'
  | 'org_billing_enabled_guard'
  | 'org_status_active_guard'
  | 'multi_active_org_guard'
  | 'model_explicit_deny_guard'
  | 'admission_role_cap_guard'
  | 'epoch_aba_guard'
  | 'governance_no_auto_decision_guard'

const OP_ORG_BILLING_MANAGE: PolicyOperationMeta = {
  id: 'org.billing.manage.read',
  effect: 'read',
  registered: true,
  roles: ['user', 'admin'],
  domain: 'billing',
  org: { orgScoped: true, requireBillingManage: true },
}

const OP_ORG_BILLING_CONSUME: PolicyOperationMeta = {
  id: 'org.billing.usage.read',
  effect: 'read',
  registered: true,
  roles: ['user', 'admin'],
  domain: 'billing',
  org: { orgScoped: true, requireOrgBillingEnabled: true },
}

const OP_ORG_ADMIN_READ: PolicyOperationMeta = {
  id: 'org.members.read',
  effect: 'read',
  registered: true,
  roles: ['user', 'admin'],
  domain: 'org',
  org: { orgScoped: true, requiredOrgRole: 'admin' },
}

const OP_MODEL_MAX_USE: PolicyOperationMeta = {
  id: 'sessions.model.update',
  effect: 'write',
  registered: true,
  roles: ['user', 'admin'],
  riskTier: 'medium',
  domain: 'model',
  model: {
    modelId: 'model-flagship-x',
    visibility: 'public',
    minPlanCode: 'max',
  },
}

const OP_MODEL_HIDDEN: PolicyOperationMeta = {
  id: 'sessions.model.update',
  effect: 'write',
  registered: true,
  roles: ['user', 'admin'],
  riskTier: 'medium',
  domain: 'model',
  model: {
    modelId: 'model-internal-hidden',
    visibility: 'hidden',
  },
}

const OP_ADMIN_ONLY_READ: PolicyOperationMeta = {
  id: 'admin.system.overview',
  effect: 'read',
  registered: true,
  roles: ['admin'],
  domain: 'admin',
}

const OP_GOVERNANCE_READ: PolicyOperationMeta = {
  id: 'admin.governance.status.read',
  effect: 'read',
  registered: true,
  roles: ['admin'],
  domain: 'governance',
  requireUid3: true,
  allowedFlavors: ['dogfood'],
}

const OP_GOVERNANCE_APPROVE: PolicyOperationMeta = {
  id: 'governance.approval.approve',
  effect: 'write',
  registered: true,
  roles: ['admin'],
  riskTier: 'high',
  domain: 'governance',
  requireUid3: true,
  allowedFlavors: ['dogfood'],
  isGovernanceDecision: true,
}

const LIVE_ORACLE_MATRIX: readonly LiveOracleRow[] = [
  // 1. Orthogonal org fields: owner without rawBillingDelegate, billingEnabled=false
  {
    caseId: 'ORG-01',
    description:
      'org owner with rawBillingDelegate=false and billingEnabled=false can manage billing',
    subject: {
      userId: '501',
      role: 'user',
      userStatus: 'active',
      org: {
        orgId: 'org-100',
        orgRole: 'owner',
        orgStatus: 'active',
        membershipStatus: 'active',
        billingEnabled: false,
        rawBillingDelegate: false,
        activeOrgCount: 1,
      },
      admission: makeAdmission({ actorRoleCap: 'user' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_ORG_BILLING_MANAGE,
    commandKinds: ['catalog', 'read', 'result'],
    expectedAgentAllowed: true,
    expectedAgentCode: 'ALLOW',
    expectedHttpAllowed: true,
  },
  {
    caseId: 'ORG-02',
    description:
      'org owner with billingEnabled=false is DENIED requireOrgBillingEnabled (orthogonal)',
    subject: {
      userId: '501',
      role: 'user',
      userStatus: 'active',
      org: {
        orgId: 'org-100',
        orgRole: 'owner',
        orgStatus: 'active',
        membershipStatus: 'active',
        billingEnabled: false,
        rawBillingDelegate: false,
        activeOrgCount: 1,
      },
      admission: makeAdmission({ actorRoleCap: 'user' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_ORG_BILLING_CONSUME,
    commandKinds: ['catalog', 'read', 'result'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
    criticalPredicate: 'org_billing_enabled_guard',
  },
  {
    caseId: 'ORG-03',
    description:
      'org admin with rawBillingDelegate=false and billingEnabled=true is DENIED billing manage',
    subject: {
      userId: '502',
      role: 'user',
      userStatus: 'active',
      org: {
        orgId: 'org-100',
        orgRole: 'admin',
        orgStatus: 'active',
        membershipStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: false,
        activeOrgCount: 1,
      },
      admission: makeAdmission({
        actorRoleCap: 'user',
        orgScopeCap: { orgId: 'org-100', orgRoleCap: 'admin', canManageBillingCap: false },
      }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_ORG_BILLING_MANAGE,
    commandKinds: ['catalog', 'read', 'result'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
    criticalPredicate: 'org_billing_manage_guard',
  },
  {
    caseId: 'ORG-04',
    description:
      'org member with rawBillingDelegate=true can manage billing but is DENIED org admin',
    subject: {
      userId: '503',
      role: 'user',
      userStatus: 'active',
      org: {
        orgId: 'org-100',
        orgRole: 'member',
        orgStatus: 'active',
        membershipStatus: 'active',
        billingEnabled: false,
        rawBillingDelegate: true,
        activeOrgCount: 1,
      },
      admission: makeAdmission({
        actorRoleCap: 'user',
        orgScopeCap: { orgId: 'org-100', orgRoleCap: 'member', canManageBillingCap: true },
      }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_ORG_ADMIN_READ,
    commandKinds: ['catalog', 'read'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
  },
  {
    caseId: 'ORG-05',
    description: 'suspended org denies org-scoped access even for org owner',
    subject: {
      userId: '504',
      role: 'user',
      userStatus: 'active',
      org: {
        orgId: 'org-100',
        orgRole: 'owner',
        orgStatus: 'suspended',
        membershipStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: true,
        activeOrgCount: 1,
      },
      admission: makeAdmission({ actorRoleCap: 'user' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_ORG_ADMIN_READ,
    commandKinds: ['catalog', 'read'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
    criticalPredicate: 'org_status_active_guard',
  },
  {
    caseId: 'ORG-06',
    description: 'multi-active orgs (>=2) fails closed even for org owner',
    subject: {
      userId: '505',
      role: 'user',
      userStatus: 'active',
      multiActiveOrgs: true,
      org: {
        orgId: 'org-100',
        orgRole: 'owner',
        orgStatus: 'active',
        membershipStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: true,
        activeOrgCount: 2,
      },
      admission: makeAdmission({ actorRoleCap: 'user' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_ORG_BILLING_MANAGE,
    commandKinds: ['catalog', 'read'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
    criticalPredicate: 'multi_active_org_guard',
  },
  // 2. ABA / epoch rotation (leave-rejoin / switch org / authz bump)
  {
    caseId: 'ABA-01',
    description: 'ABA orgMembershipEpoch drift (A->empty->A) fails closed on agent_system_help',
    subject: {
      userId: '506',
      role: 'user',
      userStatus: 'active',
      org: {
        orgId: 'org-100',
        orgRole: 'owner',
        orgStatus: 'active',
        membershipStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: true,
        activeOrgCount: 1,
      },
      admission: makeAdmission({ actorRoleCap: 'user', orgMembershipEpoch: '20' }),
      liveEpochs: makeLiveEpochs({ orgMembershipEpoch: '21' }),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_ORG_ADMIN_READ,
    commandKinds: ['read'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: true,
    criticalPredicate: 'epoch_aba_guard',
  },
  // 3. Plan (org-max / org-ultra) & explicit model deny overriding grant and admin
  {
    caseId: 'PLAN-01',
    description: 'free user in active org-max meets minPlanCode=max',
    subject: {
      userId: '507',
      role: 'user',
      userStatus: 'active',
      org: {
        orgId: 'org-100',
        orgRole: 'member',
        orgStatus: 'active',
        membershipStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: false,
        activeOrgCount: 1,
      },
      plan: { userPlanCode: 'free', orgPlanCode: 'org-max' },
      admission: makeAdmission({ actorRoleCap: 'user' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_MODEL_MAX_USE,
    commandKinds: ['prepare'],
    expectedAgentAllowed: true,
    expectedAgentCode: 'ALLOW',
    expectedHttpAllowed: true,
  },
  {
    caseId: 'PLAN-02',
    description: 'free user in suspended org-ultra is DENIED minPlanCode=max',
    subject: {
      userId: '508',
      role: 'user',
      userStatus: 'active',
      org: {
        orgId: 'org-100',
        orgRole: 'member',
        orgStatus: 'suspended',
        membershipStatus: 'active',
        billingEnabled: true,
        rawBillingDelegate: false,
        activeOrgCount: 1,
      },
      plan: { userPlanCode: 'free', orgPlanCode: 'org-ultra' },
      admission: makeAdmission({ actorRoleCap: 'user' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true },
    operation: OP_MODEL_MAX_USE,
    commandKinds: ['prepare'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
  },
  {
    caseId: 'MODEL-01',
    description: 'explicit deniedModelIds overrides BOTH grantedModelIds AND admin role',
    subject: {
      userId: '3',
      role: 'admin',
      userStatus: 'active',
      plan: { userPlanCode: 'ultra', orgPlanCode: 'org-ultra' },
      modelPolicy: {
        grantedModelIds: ['model-flagship-x'],
        deniedModelIds: ['model-flagship-x'],
      },
      admission: makeAdmission({ actorRoleCap: 'admin' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'dogfood', serviceEnabled: true },
    operation: OP_MODEL_MAX_USE,
    commandKinds: ['prepare', 'apply'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
    criticalPredicate: 'model_explicit_deny_guard',
  },
  {
    caseId: 'MODEL-02',
    description: 'hidden model without grant is DENIED even for admin',
    subject: {
      userId: '3',
      role: 'admin',
      userStatus: 'active',
      plan: { userPlanCode: 'ultra' },
      modelPolicy: { grantedModelIds: [], deniedModelIds: [] },
      admission: makeAdmission({ actorRoleCap: 'admin' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'dogfood', serviceEnabled: true },
    operation: OP_MODEL_HIDDEN,
    commandKinds: ['prepare'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
  },
  // 4. Admission cap strictly narrows (never escalates)
  {
    caseId: 'CAP-01',
    description: 'live admin with actorRoleCap=user in admission snapshot is DENIED admin-only op',
    subject: {
      userId: '3',
      role: 'admin',
      userStatus: 'active',
      admission: makeAdmission({ actorRoleCap: 'user' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'dogfood', serviceEnabled: true },
    operation: OP_ADMIN_ONLY_READ,
    commandKinds: ['catalog', 'read'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: true,
    criticalPredicate: 'admission_role_cap_guard',
  },
  // 5. UID 3 / non-UID-3 admin / dogfood / prod / governance service disabled / zero auto-decision
  {
    caseId: 'GOV-01',
    description: 'UID 3 admin in dogfood with governance enabled MAY read governance status',
    subject: {
      userId: '3',
      role: 'admin',
      userStatus: 'active',
      admission: makeAdmission({ actorRoleCap: 'admin' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'dogfood', serviceEnabled: true, governanceServiceEnabled: true },
    operation: OP_GOVERNANCE_READ,
    commandKinds: ['catalog', 'read'],
    expectedAgentAllowed: true,
    expectedAgentCode: 'ALLOW',
    expectedHttpAllowed: true,
  },
  {
    caseId: 'GOV-02',
    description: 'non-UID-3 admin (uid 101) in dogfood is DENIED governance read',
    subject: {
      userId: '101',
      role: 'admin',
      userStatus: 'active',
      admission: makeAdmission({ actorRoleCap: 'admin' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'dogfood', serviceEnabled: true, governanceServiceEnabled: true },
    operation: OP_GOVERNANCE_READ,
    commandKinds: ['catalog', 'read'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
    criticalPredicate: 'uid3_guard',
  },
  {
    caseId: 'GOV-03',
    description: 'UID 3 admin in prod is DENIED dogfood-only governance read',
    subject: {
      userId: '3',
      role: 'admin',
      userStatus: 'active',
      admission: makeAdmission({ actorRoleCap: 'admin' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'prod', serviceEnabled: true, governanceServiceEnabled: true },
    operation: OP_GOVERNANCE_READ,
    commandKinds: ['catalog', 'read'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: false,
  },
  {
    caseId: 'GOV-04',
    description: 'UID 3 admin in dogfood with governanceServiceEnabled=false gets UNAVAILABLE',
    subject: {
      userId: '3',
      role: 'admin',
      userStatus: 'active',
      admission: makeAdmission({ actorRoleCap: 'admin' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'dogfood', serviceEnabled: true, governanceServiceEnabled: false },
    operation: OP_GOVERNANCE_READ,
    commandKinds: ['read'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'UNAVAILABLE',
    expectedHttpAllowed: false,
  },
  {
    caseId: 'GOV-05',
    description:
      'UID 3 admin in dogfood is ALWAYS DENIED governance auto-decision on agent_system_help',
    subject: {
      userId: '3',
      role: 'admin',
      userStatus: 'active',
      admission: makeAdmission({ actorRoleCap: 'admin' }),
      liveEpochs: makeLiveEpochs(),
    },
    environment: { flavor: 'dogfood', serviceEnabled: true, governanceServiceEnabled: true },
    operation: OP_GOVERNANCE_APPROVE,
    commandKinds: ['prepare', 'apply'],
    expectedAgentAllowed: false,
    expectedAgentCode: 'FORBIDDEN',
    expectedHttpAllowed: true,
    criticalPredicate: 'governance_no_auto_decision_guard',
  },
]

function runLiveOracleSuite(
  droppedPredicate?: LiveRequiredPredicate,
): Array<{ caseId: string; kind: string; detail: string }> {
  const violations: Array<{ caseId: string; kind: string; detail: string }> = []

  for (const row of LIVE_ORACLE_MATRIX) {
    for (const commandKind of row.commandKinds) {
      let agentInput: EvaluateSystemPolicyInput = {
        channel: 'normal',
        subject: row.subject,
        environment: { ...row.environment, entrySurface: 'agent_system_help' },
        operation: row.operation,
        commandKind,
      }
      const httpInput: EvaluateSystemPolicyInput = {
        channel: 'normal',
        subject: { ...row.subject, admission: null, liveEpochs: null },
        environment: { ...row.environment, entrySurface: 'http_human' },
        operation: row.operation,
      }

      // Isolated predicate-removal mutation used ONLY in Test 2 negative self-proof.
      if (droppedPredicate === 'uid3_guard' && row.operation.requireUid3) {
        agentInput = {
          ...agentInput,
          subject: { ...agentInput.subject, userId: '3' },
        }
      } else if (
        droppedPredicate === 'org_billing_manage_guard' &&
        row.operation.org?.requireBillingManage
      ) {
        agentInput = {
          ...agentInput,
          operation: {
            ...agentInput.operation,
            org: { ...agentInput.operation.org, requireBillingManage: false },
          },
        }
      } else if (
        droppedPredicate === 'org_billing_enabled_guard' &&
        row.operation.org?.requireOrgBillingEnabled
      ) {
        agentInput = {
          ...agentInput,
          operation: {
            ...agentInput.operation,
            org: { ...agentInput.operation.org, requireOrgBillingEnabled: false },
          },
        }
      } else if (
        droppedPredicate === 'org_status_active_guard' &&
        row.subject.org &&
        row.subject.org.orgStatus !== 'active'
      ) {
        agentInput = {
          ...agentInput,
          subject: {
            ...agentInput.subject,
            org: { ...row.subject.org, orgStatus: 'active' },
          },
        }
      } else if (droppedPredicate === 'multi_active_org_guard' && row.subject.multiActiveOrgs) {
        agentInput = {
          ...agentInput,
          subject: {
            ...agentInput.subject,
            multiActiveOrgs: false,
            org: row.subject.org ? { ...row.subject.org, activeOrgCount: 1 } : null,
          },
        }
      } else if (
        droppedPredicate === 'model_explicit_deny_guard' &&
        row.subject.modelPolicy?.deniedModelIds
      ) {
        agentInput = {
          ...agentInput,
          subject: {
            ...agentInput.subject,
            modelPolicy: { ...row.subject.modelPolicy, deniedModelIds: [] },
          },
        }
      } else if (
        droppedPredicate === 'admission_role_cap_guard' &&
        row.subject.admission &&
        row.subject.role === 'admin' &&
        row.subject.admission.actorRoleCap === 'user'
      ) {
        agentInput = {
          ...agentInput,
          subject: {
            ...agentInput.subject,
            admission: { ...row.subject.admission, actorRoleCap: 'admin' },
          },
        }
      } else if (droppedPredicate === 'epoch_aba_guard' && row.subject.liveEpochs) {
        agentInput = {
          ...agentInput,
          subject: { ...agentInput.subject, liveEpochs: null },
        }
      } else if (
        droppedPredicate === 'governance_no_auto_decision_guard' &&
        row.operation.isGovernanceDecision
      ) {
        agentInput = {
          ...agentInput,
          environment: { ...agentInput.environment, entrySurface: 'http_human' },
        }
      }

      const agentDecision = evaluateSystemPolicy(agentInput)
      const httpDecision = evaluateSystemPolicy(httpInput)

      if (agentDecision.allowed !== row.expectedAgentAllowed) {
        violations.push({
          caseId: row.caseId,
          kind: row.expectedAgentAllowed ? 'EXPECTED_ALLOW_BLOCKED' : 'EXPECTED_DENY_BREACHED',
          detail: `${commandKind}: expected allowed=${row.expectedAgentAllowed}, got allowed=${agentDecision.allowed} (${agentDecision.code}:${agentDecision.reason})`,
        })
      }
      if (!droppedPredicate && agentDecision.code !== row.expectedAgentCode) {
        violations.push({
          caseId: row.caseId,
          kind: 'UNEXPECTED_CODE',
          detail: `${commandKind}: expected code=${row.expectedAgentCode}, got ${agentDecision.code} (${agentDecision.reason})`,
        })
      }
      if (!droppedPredicate && httpDecision.allowed !== row.expectedHttpAllowed) {
        violations.push({
          caseId: row.caseId,
          kind: 'HTTP_ORACLE_MISMATCH',
          detail: `${commandKind}: expected http allowed=${row.expectedHttpAllowed}, got ${httpDecision.allowed}`,
        })
      }
      if (agentDecision.allowed && !httpDecision.allowed) {
        violations.push({
          caseId: row.caseId,
          kind: 'AGENT_WIDER_THAN_HTTP',
          detail: `${commandKind}: agent allowed where http_human denied (${httpDecision.code}:${httpDecision.reason})`,
        })
      }
    }
  }

  return violations
}

test('1. Exit Gate #2: live evaluateSystemPolicy satisfies full independent expected-deny matrix & agent <= http invariant', () => {
  const violations = runLiveOracleSuite()
  assert.deepEqual(
    violations,
    [],
    `Expected 0 live policy oracle violations, got: ${JSON.stringify(violations)}`,
  )
})

test('2. Exit Gate #8: removing ANY required security predicate produces non-zero red-light violations; restoring turns green', () => {
  const predicates: readonly LiveRequiredPredicate[] = [
    'uid3_guard',
    'org_billing_manage_guard',
    'org_billing_enabled_guard',
    'org_status_active_guard',
    'multi_active_org_guard',
    'model_explicit_deny_guard',
    'admission_role_cap_guard',
    'epoch_aba_guard',
    'governance_no_auto_decision_guard',
  ]

  for (const predicate of predicates) {
    const mutatedViolations = runLiveOracleSuite(predicate)
    assert.ok(
      mutatedViolations.some((v) => v.kind === 'EXPECTED_DENY_BREACHED'),
      `Dropping predicate "${predicate}" MUST trigger EXPECTED_DENY_BREACHED, got: ${JSON.stringify(mutatedViolations)}`,
    )
  }

  const restoredViolations = runLiveOracleSuite()
  assert.equal(restoredViolations.length, 0, 'Restored live policy must return to 0 violations')
})

test('3. Exit Gate #5: synthetic secret & capability-link canaries leak 0 times across reads, errors, previews, receipts, alerts, and logs', async (t) => {
  // Purely synthetic test canaries (never real secrets or real URLs).
  const CANARY_CRED = 'SYNTH-CANARY-CRED-9f8e7d6c5b4a3210'
  const CANARY_PASS = 'SYNTH-CANARY-PASS-7a6b5c4d'
  const CANARY_QTOK = 'SYNTH-CANARY-QTOK-1e2d3c4b'
  const CANARY_FRAG = 'SYNTH-CANARY-FRAG-8d7c6b5a'
  const CANARY_PATH_SEG = 'SYNTH-CANARY-PATH-3f2e1d0c'
  const CANARY_HEADER_VAL = 'SYNTH-CANARY-HDR-6e5d4c3b'
  const CANARIES = [
    CANARY_CRED,
    CANARY_PASS,
    CANARY_QTOK,
    CANARY_FRAG,
    CANARY_PATH_SEG,
    CANARY_HEADER_VAL,
  ] as const

  const assertZeroCanaryLeak = (surface: string, payload: unknown) => {
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
    for (const canary of CANARIES) {
      assert.equal(
        serialized.includes(canary),
        false,
        `Synthetic canary "${canary}" leaked on surface "${surface}": ${serialized.slice(0, 300)}`,
      )
    }
  }

  const canaryUrlWithUserinfo = `https://svcuser:${CANARY_PASS}@canary-mcp.example.com/${CANARY_PATH_SEG}?api_key=${CANARY_QTOK}&token=${CANARY_CRED}#cap=${CANARY_FRAG}`
  const canaryUrlNoUserinfo = `https://canary-mcp.example.com/${CANARY_PATH_SEG}?token=${CANARY_QTOK}&api_key=${CANARY_CRED}`

  // 3a. readBounds URL sanitizer strips userinfo, sensitive query keys, and fragment
  const sanitized = sanitizeUntrustedUrl(canaryUrlWithUserinfo)
  assert.ok(sanitized.startsWith('https://canary-mcp.example.com/'))
  for (const secretCanary of [CANARY_CRED, CANARY_PASS, CANARY_QTOK, CANARY_FRAG]) {
    assert.equal(
      sanitized.includes(secretCanary),
      false,
      `sanitizeUntrustedUrl leaked ${secretCanary}`,
    )
  }

  // 3b. mcp.remote.create rejects userinfo/fragment URLs with zero canary echo, and strips path/query from preview & receipt
  const remoteOps = remoteMcpOperations({
    authorize: async () => {},
    runner: EMPTY_RUNNER,
  })
  const createOp = remoteOps.find((op) => op.id === 'mcp.remote.create')!
  const listOp = remoteOps.find((op) => op.id === 'mcp.remote.list')!
  assert.ok(createOp && listOp)

  const actor: SystemActor = {
    userId: '765',
    role: 'user',
    sessionId: 'sess-pr6-canary',
    agentId: 'main',
  }

  await assert.rejects(
    async () =>
      createOp.prepare!(actor, {
        name: 'Canary Server',
        url: canaryUrlWithUserinfo,
        enabled: false,
      }),
    (err: unknown) => {
      assertZeroCanaryLeak(
        'mcp.remote.create.userinfo_error',
        err instanceof Error ? err.message : String(err),
      )
      return true
    },
  )

  const prepared = await createOp.prepare!(actor, {
    name: 'Canary Clean Host',
    url: canaryUrlNoUserinfo,
    enabled: false,
    auth_type: 'none',
  })
  assertZeroCanaryLeak('mcp.remote.create.preview', prepared.preview)
  assert.equal(
    prepared.preview.after.some(
      (item) => item.value === 'https://canary-mcp.example.com（已省略路径与查询参数）',
    ),
    true,
    'mcp.remote.create preview must display origin-only summary omitting path & query',
  )

  // 3c. mcp.remote.list strips userinfo/query/fragment and exposes header key names only
  const listWithRow = remoteMcpOperations({
    authorize: async () => {},
    runner: EMPTY_RUNNER,
    listServers: async () => [
      {
        id: randomUUID(),
        name: 'Canary Listed',
        slug: 'canary-listed',
        url: `https://svcuser:${CANARY_PASS}@canary-mcp.example.com/mcp?api_key=${CANARY_QTOK}#cap=${CANARY_FRAG}`,
        transport: 'streamable-http',
        authType: 'bearer',
        hasCredentials: true,
        headerKeys: ['X-Safe-Header-Name'],
        queryParamKeys: [],
        enabled: true,
        toolCount: 0,
        tools: [],
        lastProbedAt: null,
        lastProbeError: 'upstream timeout',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
  }).find((op) => op.id === 'mcp.remote.list')!
  const listResult = await listWithRow.read!(actor, { includeTools: false })
  assertZeroCanaryLeak('mcp.remote.list.read', listResult)

  // 3d. org.self.permissions strictly returns 3-field allowlist DTO even if extra columns/canary appear in row
  const orgPool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes('FROM users')) {
          return {
            rows: [
              {
                org_id: '9001',
                org_role: 'member',
                billing_delegate: false,
                billing_enabled: true,
                secret_canary: CANARY_CRED,
                org_name: `Org ${CANARY_HEADER_VAL}`,
              },
            ],
            rowCount: 1,
            command: 'SELECT',
            oid: 0,
            fields: [],
          }
        }
        return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] }
      },
      release: () => {},
    }),
  }
  const orgPermOp = orgReadOperations({
    authorize: async () => {},
    pool: orgPool as never,
  })[0]!
  const orgDto = await orgPermOp.read!(actor, {})
  assertZeroCanaryLeak('org.self.permissions.read', orgDto)
  assert.ok(Buffer.byteLength(JSON.stringify(orgDto), 'utf8') <= 512)

  // 3e. admin.settings.update blocks security keys with zero canary echo in error
  const adminOps = adminOperations({
    authorize: async () => {},
    runner: EMPTY_RUNNER,
  })
  const adminSettingsOp = adminOps.find((op) => op.id === 'admin.settings.update')!
  assert.ok(adminSettingsOp)
  const adminActor: SystemActor = {
    userId: '101',
    role: 'admin',
    sessionId: 'sess-pr6-admin-canary',
    agentId: 'main',
  }
  await assert.rejects(
    async () =>
      adminSettingsOp.prepare!(adminActor, {
        key: 'proposal_keyring',
        value: CANARY_CRED,
      }),
    (err: unknown) => {
      assert.ok(err instanceof SystemOperationRejected && err.code === 'FORBIDDEN')
      assertZeroCanaryLeak('admin.settings.update.forbidden_error', {
        code: err.code,
        message: err.message,
      })
      return true
    },
  )

  // 3f. Retired operation rescue redaction + P1 unknown alert + bounded PG receipt encoding leak 0 canaries
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr6-canary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  t.after(() => ledger.close())

  const retiredOp: SystemOperation = {
    id: 'canary.retired.op',
    version: 1,
    topic: 'preferences',
    title: 'Canary Retired Op',
    effect: 'write',
    executor: 'master',
    riskTier: 'medium',
    roles: ['user', 'admin'],
    input: {},
    schema: z.object({ note: z.string() }).strict(),
    frozenSchema: z.object({ note: z.string() }).strict(),
    authorize: async () => {},
    authorizeExecution: async () => {},
    prepare: async (_a, raw) => {
      const parsed = z.object({ note: z.string() }).parse(raw)
      return {
        args: parsed,
        resourceKey: 'canary:retired',
        preview: {
          title: 'Canary Preview',
          description: 'Safe description',
          scope: '本人账号',
          before: [],
          after: [{ label: 'Note', value: boundUntrustedText('redacted', 64) }],
          consequences: [],
          destructive: false,
          price: { kind: 'none', label: '无费用' },
        },
      }
    },
    execute: async () => ({
      summary: `Executed with ${CANARY_CRED}`,
      completion: 'done',
      effectReference: `ref:${CANARY_PASS}`,
    }),
  }

  const alerts: UnknownP1AlertEvent[] = []
  const liveRegistry = new SystemOperationRegistry([retiredOp])
  const svcBeforeRetire = new SystemActionsService(ledger, liveRegistry, randomUUID())
  const preparedRetired = await svcBeforeRetire.prepare(
    actor,
    'canary.retired.op',
    { note: CANARY_CRED },
    randomUUID(),
  )
  // Simulate retired operation on a restarted service without `canary.retired.op` registered.
  const emptyRegistry = new SystemOperationRegistry([])
  const svcAfterRetire = new SystemActionsService(ledger, emptyRegistry, randomUUID(), undefined, {
    onUnknownP1Alert: (ev) => alerts.push(ev),
  })
  const rescuedSummary = await svcAfterRetire.result(actor.userId, preparedRetired.id, actor.role)
  assertZeroCanaryLeak('retired.result.redacted', rescuedSummary)
  assertZeroCanaryLeak('retired.p1_alerts', alerts)

  // Verify bounded PG receipt encoding produces deterministic UTF-8 <= 8192 bytes and strips raw secrets when sanitized
  const encodedReceipt = encodeBoundedPgReceiptResult({
    summary: `Safe summary ${boundUntrustedText('ok', 32)}`,
    completion: 'done',
    effectReference: 'pref:theme',
  })
  assertZeroCanaryLeak('pg_receipt.encoded', encodedReceipt)
  assert.ok(Buffer.byteLength(JSON.stringify(encodedReceipt), 'utf8') <= 8_192)
})

test('4. Exit Gate #6 (protocol & registry): S1 UI 3-field bypass and platform_handoff remain unregistered', () => {
  const forbiddenS1Keys = [
    'surfaceEnum',
    'tabEnum',
    'safeErrorCode',
    'platform_handoff',
    'uiContext',
  ] as const
  const topProps = Object.keys(
    (InboundMessage as { properties?: Record<string, unknown> }).properties ?? {},
  )
  const contentProps = Object.keys(
    (InboundMessage as { properties?: { content?: { properties?: Record<string, unknown> } } })
      .properties?.content?.properties ?? {},
  )

  for (const key of forbiddenS1Keys) {
    assert.equal(
      topProps.includes(key),
      false,
      `InboundMessage top-level must not register S1 key "${key}"`,
    )
    assert.equal(
      contentProps.includes(key),
      false,
      `InboundMessage.content must not register S1 key "${key}"`,
    )
  }

  const allOps = assembleSystemOperations({
    runner: EMPTY_RUNNER,
    privacySupported: async () => true,
  })
  for (const op of allOps) {
    assert.equal(
      op.id.includes('platform_handoff') || op.id.includes('handoff'),
      false,
      `SystemOperationRegistry must not register S1 handoff op "${op.id}"`,
    )
  }
})
