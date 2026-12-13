/**
 * Pure unit tests for PR-2b (§2.2 immutable 10-field admission snapshot, source-based
 * command authorization, grant command split, demotion-only re-sign intersection, and
 * §2.3 requireOrgRole LIMIT 2 + 3-field orthogonal billing semantics).
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { describe, test } from 'node:test'
import { DISPATCH_AUTHORITY_FIELD, SYSTEM_HELP_BOOTSTRAP_FIELD } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { signAccess } from '../auth/jwt.js'
import type { QueryRunner } from '../db/queries.js'
import { HttpError } from '../http/util.js'
import {
  type MultiActiveOrgAlertEvent,
  requireOrgRole,
} from '../org/requireOrgRole.js'
import { resolveCurrentSystemHelpActor } from '../system-assistant/helpActor.js'
import { systemHelpDispatchFields } from '../system-assistant/helpBridge.js'
import {
  allowedKindsForSource,
  intersectAdmissionGrantCapabilities,
  isCommandKindAllowedByGrant,
  type SystemHelpAdmissionSnapshot,
  type SystemHelpAdmissionSource,
  type SystemHelpCommandKind,
  type SystemHelpExecMode,
  type SystemHelpGrant,
  SystemHelpGrantError,
  SystemHelpGrantSigner,
  type SystemHelpIdentityScope,
  validateAdmissionSnapshot,
} from '../system-assistant/helpGrant.js'
import { AuthoritySigner } from '../ws/authoritySigner.js'

const ALL_7_KINDS: readonly SystemHelpCommandKind[] = [
  'catalog',
  'describe',
  'read',
  'prepare',
  'apply',
  'result',
  'lookup-by-key',
]

const READONLY_5_KINDS: readonly SystemHelpCommandKind[] = [
  'catalog',
  'describe',
  'read',
  'result',
  'lookup-by-key',
]

function makeAdmission(
  overrides: Partial<SystemHelpAdmissionSnapshot> = {},
): SystemHelpAdmissionSnapshot {
  return {
    source: 'interactive_main',
    execMode: 'interactive',
    allowedKinds: ALL_7_KINDS,
    actorRoleCap: 'user',
    orgScopeCap: null,
    userAuthzEpoch: '1',
    orgMembershipEpoch: null,
    orgGlobalEpoch: null,
    sessionAgentEpoch: '1',
    containerGeneration: 'cg-20261213-01',
    ...overrides,
  }
}

function makeIdentityScope(
  overrides: Partial<SystemHelpIdentityScope> = {},
): SystemHelpIdentityScope {
  return {
    uid: '765',
    containerId: '123',
    sessionId: 'sess-pr2b-unit',
    agentId: 'main',
    dispatchId: randomUUID(),
    attemptNo: 1,
    ownerId: randomUUID(),
    dispatchLeaseEpoch: '7',
    ...overrides,
  }
}

const isInvalidContext = (err: unknown): boolean =>
  err instanceof SystemHelpGrantError && err.code === 'INVALID_CONTEXT'

describe('PR-2b §2.2: 10-field SystemHelpAdmissionSnapshot validation & signing', () => {
  test('validates, signs, and verifies complete 10-field snapshots (with and without orgScopeCap)', () => {
    const key = randomBytes(32)
    let now = 1_700_000_000_000
    const signer = new SystemHelpGrantSigner(key, () => now)
    key.fill(0)

    try {
      const personalAdmission = makeAdmission()
      const personalScope = makeIdentityScope({ admission: personalAdmission })
      const b1 = signer.issueBootstrap(personalScope)
      const verifiedB1 = signer.verifyBootstrap(b1.token)
      assert.equal(verifiedB1.version, 2)
      assert.equal(verifiedB1.scope, 'bootstrap_refresh')
      assert.deepEqual(verifiedB1.admission, personalAdmission)

      const g1 = signer.issue({ ...personalScope, securityEpoch: '12' })
      const verifiedG1 = signer.verify(g1.token)
      assert.equal(verifiedG1.version, 2)
      assert.equal(verifiedG1.scope, 'scoped_grant')
      assert.deepEqual(verifiedG1.allowedKinds, ALL_7_KINDS)
      assert.deepEqual(verifiedG1.admission, personalAdmission)

      const orgAdmission = makeAdmission({
        actorRoleCap: 'admin',
        orgScopeCap: { orgId: '42', orgRoleCap: 'admin', canManageBillingCap: true },
        userAuthzEpoch: '5',
        orgMembershipEpoch: '9',
        orgGlobalEpoch: '3',
        sessionAgentEpoch: '2',
        containerGeneration: 'cg-org-42-gen-7',
      })
      const orgScope = makeIdentityScope({ admission: orgAdmission })
      const b2 = signer.issueBootstrap(orgScope)
      const verifiedB2 = signer.verifyBootstrap(b2.token)
      assert.equal(verifiedB2.version, 2)
      assert.deepEqual(verifiedB2.admission, orgAdmission)

      const g2 = signer.issue({
        ...orgScope,
        securityEpoch: '12',
        allowedKinds: ['catalog', 'read', 'prepare'],
      })
      const verifiedG2 = signer.verify(g2.token)
      assert.equal(verifiedG2.version, 2)
      assert.deepEqual(verifiedG2.allowedKinds, ['catalog', 'read', 'prepare'])
      assert.deepEqual(verifiedG2.admission, orgAdmission)
      now += 1000
      assert.equal(signer.verify(g2.token).version, 2)
    } finally {
      signer.close()
    }
  })

  test('rejects snapshot missing any of the 10 required fields or carrying extra fields', () => {
    const full = makeAdmission({
      orgScopeCap: { orgId: '10', orgRoleCap: 'owner', canManageBillingCap: true },
      orgMembershipEpoch: '2',
      orgGlobalEpoch: '3',
    })
    const keys = Object.keys(full) as Array<keyof SystemHelpAdmissionSnapshot>
    assert.equal(keys.length, 10, 'admission snapshot must have exactly 10 fields')

    for (const missingKey of keys) {
      const partial: Record<string, unknown> = { ...full }
      delete partial[missingKey]
      assert.throws(
        () => validateAdmissionSnapshot(partial),
        isInvalidContext,
        `missing field ${missingKey} must fail closed`,
      )
    }

    assert.throws(
      () => validateAdmissionSnapshot({ ...full, extraField: 'unexpected' }),
      isInvalidContext,
      'extra unexpected field must fail closed',
    )
  })

  test('rejects invalid epochs (0, negative, non-numeric), org/epoch mismatch, and missing containerGeneration', () => {
    const key = randomBytes(32)
    const signer = new SystemHelpGrantSigner(key)
    key.fill(0)

    try {
      for (const badEpoch of ['0', '-1', 'abc', '', '01', 1 as unknown as string]) {
        assert.throws(
          () => validateAdmissionSnapshot(makeAdmission({ userAuthzEpoch: badEpoch })),
          isInvalidContext,
          `invalid userAuthzEpoch=${String(badEpoch)} must fail closed`,
        )
        assert.throws(
          () => validateAdmissionSnapshot(makeAdmission({ sessionAgentEpoch: badEpoch })),
          isInvalidContext,
          `invalid sessionAgentEpoch=${String(badEpoch)} must fail closed`,
        )
        assert.throws(
          () =>
            validateAdmissionSnapshot(
              makeAdmission({
                orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
                orgMembershipEpoch: badEpoch,
                orgGlobalEpoch: '1',
              }),
            ),
          isInvalidContext,
          `invalid orgMembershipEpoch=${String(badEpoch)} must fail closed`,
        )
        assert.throws(
          () =>
            validateAdmissionSnapshot(
              makeAdmission({
                orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
                orgMembershipEpoch: '1',
                orgGlobalEpoch: badEpoch,
              }),
            ),
          isInvalidContext,
          `invalid orgGlobalEpoch=${String(badEpoch)} must fail closed`,
        )
      }

      // orgScopeCap === null requires both org epochs to be null
      assert.throws(
        () => validateAdmissionSnapshot(makeAdmission({ orgScopeCap: null, orgGlobalEpoch: '1' })),
        isInvalidContext,
      )
      assert.throws(
        () =>
          validateAdmissionSnapshot(makeAdmission({ orgScopeCap: null, orgMembershipEpoch: '1' })),
        isInvalidContext,
      )

      // non-null orgScopeCap requires both org epochs and valid orgId without ':' or whitespace
      assert.throws(
        () =>
          validateAdmissionSnapshot(
            makeAdmission({
              orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
              orgMembershipEpoch: null,
              orgGlobalEpoch: '1',
            }),
          ),
        isInvalidContext,
      )
      assert.throws(
        () =>
          validateAdmissionSnapshot(
            makeAdmission({
              orgScopeCap: { orgId: '10:evil', orgRoleCap: 'member', canManageBillingCap: false },
              orgMembershipEpoch: '1',
              orgGlobalEpoch: '1',
            }),
          ),
        isInvalidContext,
      )

      // containerGeneration missing / empty / whitespace / overlong
      for (const badGen of ['', '   ', 'gen with space', 'gen\n1', 'g'.repeat(129)]) {
        assert.throws(
          () =>
            signer.issueBootstrap(
              makeIdentityScope({ admission: makeAdmission({ containerGeneration: badGen }) }),
            ),
          isInvalidContext,
          `invalid containerGeneration=${JSON.stringify(badGen)} must fail closed`,
        )
      }

      // Tampering containerGeneration or stripping admission breaks MAC verification
      const valid = signer.issueBootstrap(makeIdentityScope({ admission: makeAdmission() }))
      const [body, sig] = valid.token.split('.')
      assert.ok(body && sig)
      const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >
      const mutated = {
        ...decoded,
        admission: {
          ...(decoded.admission as Record<string, unknown>),
          containerGeneration: 'cg-forged',
        },
      }
      assert.throws(
        () =>
          signer.verifyBootstrap(
            `${Buffer.from(JSON.stringify(mutated)).toString('base64url')}.${sig}`,
          ),
        isInvalidContext,
      )
    } finally {
      signer.close()
    }
  })
})

describe('PR-2b §2.2: allowedKindsForSource (5 sources) & helpBridge admission gating', () => {
  test('allowedKindsForSource maps all 5 sources strictly and fails closed on mismatch', () => {
    assert.deepEqual(allowedKindsForSource('interactive_main', 'interactive'), ALL_7_KINDS)
    assert.deepEqual(allowedKindsForSource('swarm_readonly', 'swarm_readonly'), READONLY_5_KINDS)
    assert.equal(allowedKindsForSource('swarm_readonly', 'swarm_readonly').includes('prepare'), false)
    assert.equal(allowedKindsForSource('swarm_readonly', 'swarm_readonly').includes('apply'), false)

    assert.deepEqual(allowedKindsForSource('subagent', 'subagent'), [])
    assert.deepEqual(allowedKindsForSource('delegate', 'delegate'), [])

    for (const mode of [
      'interactive',
      'subagent',
      'swarm_readonly',
      'delegate',
    ] as const satisfies readonly SystemHelpExecMode[]) {
      assert.deepEqual(allowedKindsForSource('browser_direct', mode), [])
    }

    // Cross-mode mismatches fail closed
    assert.deepEqual(allowedKindsForSource('interactive_main', 'swarm_readonly'), [])
    assert.deepEqual(allowedKindsForSource('interactive_main', 'subagent'), [])
    assert.deepEqual(allowedKindsForSource('swarm_readonly', 'interactive'), [])
  })

  test('helpBridge systemHelpDispatchFields issues bootstrap for interactive_main/swarm_readonly and denies subagent/delegate/browser_direct', () => {
    const key = randomBytes(32)
    const helpSigner = new SystemHelpGrantSigner(key)
    key.fill(0)

    const mockDispatchSigner = AuthoritySigner.createEphemeral()
    const record = {
      sessionId: 'sess-bridge-1',
      clientMessageId: 'cm-1',
      dispatchId: randomUUID(),
      attemptNo: 1,
      requestHash: 'a'.repeat(64),
      billingRequestId: 'bill-1',
      agentId: 'main',
      leaseOwnerId: 'owner-1',
      leaseEpoch: 3,
    }

    try {
      // 1. interactive_main with full 10-field admission -> issues bootstrap with admission
      const interactiveAdmission = makeAdmission()
      const okInteractive = systemHelpDispatchFields({
        record,
        signer: mockDispatchSigner,
        uid: 765n,
        containerId: 123,
        connectionChallenge: 'challenge-1',
        supported: true,
        source: 'interactive_main',
        execMode: 'interactive',
        admission: interactiveAdmission,
        issueBootstrap: (scope) => helpSigner.issueBootstrap(scope),
        onUnavailable: () => assert.fail('unexpected onUnavailable'),
      })
      assert.equal(typeof okInteractive[DISPATCH_AUTHORITY_FIELD], 'string')
      assert.ok((okInteractive[DISPATCH_AUTHORITY_FIELD] as string).length > 0)
      assert.equal(typeof okInteractive[SYSTEM_HELP_BOOTSTRAP_FIELD], 'string')
      const verifiedInteractive = helpSigner.verifyBootstrap(
        okInteractive[SYSTEM_HELP_BOOTSTRAP_FIELD] as string,
      )
      assert.equal(verifiedInteractive.version, 2)
      assert.deepEqual(verifiedInteractive.admission, interactiveAdmission)

      // 2. swarm_readonly -> issues read-only bootstrap without prepare/apply
      const swarmAdmission = makeAdmission({
        source: 'swarm_readonly',
        execMode: 'swarm_readonly',
        allowedKinds: READONLY_5_KINDS,
      })
      const okSwarm = systemHelpDispatchFields({
        record,
        signer: mockDispatchSigner,
        uid: 765n,
        containerId: 123,
        connectionChallenge: 'challenge-1',
        supported: true,
        source: 'swarm_readonly',
        execMode: 'swarm_readonly',
        admission: swarmAdmission,
        issueBootstrap: (scope) => helpSigner.issueBootstrap(scope),
        onUnavailable: () => assert.fail('unexpected onUnavailable'),
      })
      assert.equal(typeof okSwarm[SYSTEM_HELP_BOOTSTRAP_FIELD], 'string')
      const verifiedSwarm = helpSigner.verifyBootstrap(
        okSwarm[SYSTEM_HELP_BOOTSTRAP_FIELD] as string,
      )
      assert.equal(verifiedSwarm.version, 2)
      assert.deepEqual(verifiedSwarm.admission.allowedKinds, READONLY_5_KINDS)

      // 3. subagent, delegate, browser_direct -> MUST NOT issue bootstrap
      for (const denied of [
        { source: 'subagent', execMode: 'subagent' },
        { source: 'delegate', execMode: 'delegate' },
        { source: 'browser_direct', execMode: 'interactive' },
      ] as const satisfies ReadonlyArray<{
        source: SystemHelpAdmissionSource
        execMode: SystemHelpExecMode
      }>) {
        let called = false
        const fields = systemHelpDispatchFields({
          record,
          signer: mockDispatchSigner,
          uid: 765n,
          containerId: 123,
          connectionChallenge: 'challenge-1',
          supported: true,
          source: denied.source,
          execMode: denied.execMode,
          issueBootstrap: (scope) => {
            called = true
            return helpSigner.issueBootstrap(scope)
          },
          onUnavailable: () => assert.fail('denied source should skip bootstrap silently'),
        })
        assert.equal(typeof fields[DISPATCH_AUTHORITY_FIELD], 'string')
        assert.ok((fields[DISPATCH_AUTHORITY_FIELD] as string).length > 0)
        assert.equal(
          SYSTEM_HELP_BOOTSTRAP_FIELD in fields,
          false,
          `${denied.source} must never receive bootstrap token`,
        )
        assert.equal(called, false)
      }

      // 4. Missing source & admission -> fail closed (no bootstrap)
      let missingCalled = false
      const missingFields = systemHelpDispatchFields({
        record,
        signer: mockDispatchSigner,
        uid: 765n,
        containerId: 123,
        connectionChallenge: 'challenge-1',
        supported: true,
        issueBootstrap: (scope) => {
          missingCalled = true
          return helpSigner.issueBootstrap(scope)
        },
        onUnavailable: () => {},
      })
      assert.equal(SYSTEM_HELP_BOOTSTRAP_FIELD in missingFields, false)
      assert.equal(missingCalled, false)

      // 5. Source/admission mismatch -> fail closed (no bootstrap)
      const mismatchedFields = systemHelpDispatchFields({
        record,
        signer: mockDispatchSigner,
        uid: 765n,
        containerId: 123,
        connectionChallenge: 'challenge-1',
        supported: true,
        source: 'swarm_readonly',
        admission: interactiveAdmission,
        issueBootstrap: (scope) => helpSigner.issueBootstrap(scope),
        onUnavailable: () => {},
      })
      assert.equal(SYSTEM_HELP_BOOTSTRAP_FIELD in mismatchedFields, false)
    } finally {
      helpSigner.close()
    }
  })
})

describe('PR-2b §2.2: grant command separation & legacy v1 fail-closed writes', () => {
  test('apply cannot piggyback on read_prepare; legacy v1 grants without admission can read but fail-closed on prepare/apply', () => {
    const key = randomBytes(32)
    const signer = new SystemHelpGrantSigner(key)
    key.fill(0)

    try {
      // Legacy v1 grant (no admission snapshot)
      const legacyScope = makeIdentityScope()
      const legacyToken = signer.issue({ ...legacyScope, securityEpoch: '12' }).token
      const legacyGrant = signer.verify(legacyToken)
      assert.equal(legacyGrant.version, 1)
      assert.equal(legacyGrant.scope, 'read_prepare')

      for (const roKind of READONLY_5_KINDS) {
        assert.equal(
          isCommandKindAllowedByGrant(legacyGrant, roKind),
          true,
          `legacy v1 grant should still permit readonly kind ${roKind}`,
        )
      }
      assert.equal(
        isCommandKindAllowedByGrant(legacyGrant, 'prepare'),
        false,
        'legacy v1 grant without admission MUST fail-closed on prepare',
      )
      assert.equal(
        isCommandKindAllowedByGrant(legacyGrant, 'apply'),
        false,
        'legacy v1 grant without admission MUST fail-closed on apply',
      )

      // v2 grant without admission cannot be issued with prepare or apply
      assert.throws(
        () =>
          signer.issue({
            ...legacyScope,
            securityEpoch: '12',
            allowedKinds: ['catalog', 'prepare'],
          }),
        isInvalidContext,
      )
      assert.throws(
        () =>
          signer.issue({
            ...legacyScope,
            securityEpoch: '12',
            allowedKinds: ['catalog', 'apply'],
          }),
        isInvalidContext,
      )

      // Even a hand-constructed v2 grant object without admission fails closed on write kinds
      const forgedNoAdmissionGrant = {
        ...legacyGrant,
        version: 2,
        scope: 'scoped_grant',
        allowedKinds: ['catalog', 'prepare', 'apply'],
        admission: undefined,
      } as unknown as SystemHelpGrant
      assert.equal(isCommandKindAllowedByGrant(forgedNoAdmissionGrant, 'catalog'), true)
      assert.equal(isCommandKindAllowedByGrant(forgedNoAdmissionGrant, 'prepare'), false)
      assert.equal(isCommandKindAllowedByGrant(forgedNoAdmissionGrant, 'apply'), false)

      // v2 grant with admission narrowing out 'apply': prepare allowed, apply rejected
      const prepareOnlyAdmission = makeAdmission({
        allowedKinds: ['catalog', 'describe', 'read', 'prepare', 'result', 'lookup-by-key'],
      })
      const prepareOnlyGrant = signer.verify(
        signer.issue({
          ...makeIdentityScope({ admission: prepareOnlyAdmission }),
          securityEpoch: '12',
        }).token,
      )
      assert.equal(isCommandKindAllowedByGrant(prepareOnlyGrant, 'prepare'), true)
      assert.equal(isCommandKindAllowedByGrant(prepareOnlyGrant, 'apply'), false)

      // v2 swarm_readonly grant: reads allowed, prepare & apply rejected
      const swarmAdmission = makeAdmission({
        source: 'swarm_readonly',
        execMode: 'swarm_readonly',
        allowedKinds: READONLY_5_KINDS,
      })
      const swarmGrant = signer.verify(
        signer.issue({
          ...makeIdentityScope({ admission: swarmAdmission }),
          securityEpoch: '12',
        }).token,
      )
      assert.equal(isCommandKindAllowedByGrant(swarmGrant, 'read'), true)
      assert.equal(isCommandKindAllowedByGrant(swarmGrant, 'lookup-by-key'), true)
      assert.equal(isCommandKindAllowedByGrant(swarmGrant, 'prepare'), false)
      assert.equal(isCommandKindAllowedByGrant(swarmGrant, 'apply'), false)
    } finally {
      signer.close()
    }
  })
})

describe('PR-2b §2.2: intersectAdmissionGrantCapabilities (demote immediately, never escalate)', () => {
  test('user -> admin promotion stays locked at actorRoleCap=user; admin -> user demotion drops immediately', () => {
    const admittedAsUser = makeAdmission({
      actorRoleCap: 'user',
      orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
      orgMembershipEpoch: '1',
      orgGlobalEpoch: '1',
    })
    const promoted = intersectAdmissionGrantCapabilities(
      {
        role: 'admin',
        org: { orgId: '10', orgRole: 'owner', canManageBilling: true },
      },
      admittedAsUser,
    )
    assert.equal(promoted.role, 'user', 'refresh after promotion must stay capped at user')
    assert.deepEqual(promoted.org, {
      orgId: '10',
      orgRoleCap: 'member',
      canManageBillingCap: false,
    })

    const admittedAsAdmin = makeAdmission({
      actorRoleCap: 'admin',
      orgScopeCap: { orgId: '10', orgRoleCap: 'owner', canManageBillingCap: true },
      orgMembershipEpoch: '1',
      orgGlobalEpoch: '1',
    })
    const demoted = intersectAdmissionGrantCapabilities(
      {
        role: 'user',
        org: { orgId: '10', orgRole: 'admin', canManageBilling: false },
      },
      admittedAsAdmin,
    )
    assert.equal(demoted.role, 'user', 'refresh after demotion must immediately narrow to user')
    assert.deepEqual(demoted.org, {
      orgId: '10',
      orgRoleCap: 'admin',
      canManageBillingCap: false,
    })

    // Cross-org switch or removed org drops org scope to null
    const switchedOrg = intersectAdmissionGrantCapabilities(
      { role: 'admin', org: { orgId: '20', orgRole: 'owner', canManageBilling: true } },
      admittedAsAdmin,
    )
    assert.equal(switchedOrg.org, null)
    const removedOrg = intersectAdmissionGrantCapabilities(
      { role: 'admin', org: null },
      admittedAsAdmin,
    )
    assert.equal(removedOrg.org, null)
  })

  test('resolveCurrentSystemHelpActor enforces admission cap on refresh (never escalates promoted user, narrows demoted admin)', async () => {
    const scopeBase = makeIdentityScope()
    const makeRunner = (liveRole: 'user' | 'admin'): QueryRunner => ({
      async query(sql, params) {
        if (sql.includes('FROM turn_dispatches')) {
          return {
            rows: [
              {
                user_id: scopeBase.uid,
                role: liveRole,
                session_id: scopeBase.sessionId,
                agent_id: scopeBase.agentId,
                dispatch_id: scopeBase.dispatchId,
                attempt_no: scopeBase.attemptNo,
                owner_id: scopeBase.ownerId,
                dispatch_lease_epoch: scopeBase.dispatchLeaseEpoch,
                security_epoch: '12',
              },
            ],
          } as never
        }
        if (sql.includes('FROM authz_revocation_epochs')) {
          return { rows: [{ epoch: '1', tombstoned_at: null }] } as never
        }
        if (sql.includes('FROM revoked_action_scopes')) {
          assert.ok(Array.isArray(params?.[0]))
          return { rows: [] } as never
        }
        throw new Error(`unexpected SQL in unit test: ${sql}`)
      },
    })

    // Admitted as user, DB now says admin -> actor.role stays 'user'
    const promotedRes = await resolveCurrentSystemHelpActor(
      makeRunner('admin'),
      { userId: 765, containerId: 123 },
      { ...scopeBase, admission: makeAdmission({ actorRoleCap: 'user' }) },
    )
    assert.equal(promotedRes.actor.role, 'user')

    // Admitted as admin, DB now says user -> actor.role immediately drops to 'user'
    const demotedRes = await resolveCurrentSystemHelpActor(
      makeRunner('user'),
      { userId: 765, containerId: 123 },
      { ...scopeBase, admission: makeAdmission({ actorRoleCap: 'admin' }) },
    )
    assert.equal(demotedRes.actor.role, 'user')
  })
})

describe('PR-2b §2.3: requireOrgRole LIMIT 2 & 3-field orthogonal billing separation', () => {
  const jwtSecret = randomBytes(48)

  async function makeAuthReq(userId: string): Promise<IncomingMessage> {
    const { token } = await signAccess({ sub: userId, role: 'user' }, jwtSecret)
    return {
      headers: { authorization: `Bearer ${token}` },
    } as IncomingMessage
  }

  function makeMockPool(
    rows: Array<{
      org_id: string
      org_role: 'member' | 'admin' | 'owner'
      billing_enabled: boolean
      billing_delegate: boolean
    }>,
    onSql?: (sql: string) => void,
  ): Pool {
    return {
      query: async (sql: string) => {
        onSql?.(sql)
        return { rows }
      },
    } as unknown as Pool
  }

  test('0 active orgs -> 403 FORBIDDEN and query enforces LIMIT 2', async () => {
    const req = await makeAuthReq('1001')
    let capturedSql = ''
    const pool = makeMockPool([], (sql) => {
      capturedSql = sql
    })

    await assert.rejects(
      requireOrgRole(req, jwtSecret, pool, 'member'),
      (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === 'FORBIDDEN',
    )
    assert.match(capturedSql, /\bLIMIT\s+2\b/i, 'requireOrgRole must query with LIMIT 2')
    assert.doesNotMatch(capturedSql, /\bLIMIT\s+1\b/i)
  })

  test('1 active org: owner keeps rawBillingDelegate=false while canManageBilling=true; delegated member passes billing but fails admin gate', async () => {
    const reqOwner = await makeAuthReq('1002')
    const ownerPool = makeMockPool([
      { org_id: '55', org_role: 'owner', billing_enabled: true, billing_delegate: false },
    ])
    const ownerCtx = await requireOrgRole(reqOwner, jwtSecret, ownerPool, 'billing')
    assert.equal(ownerCtx.orgRole, 'owner')
    assert.equal(ownerCtx.billingEnabled, true)
    assert.equal(
      ownerCtx.rawBillingDelegate,
      false,
      'owner must NEVER mutate rawBillingDelegate to true',
    )
    assert.equal(ownerCtx.canManageBilling, true)
    assert.equal(ownerCtx.billingDelegate, true)

    // Delegated member with billing_enabled=false & billing_delegate=true
    const reqMember = await makeAuthReq('1003')
    const memberPool = makeMockPool([
      { org_id: '55', org_role: 'member', billing_enabled: false, billing_delegate: true },
    ])
    const billingCtx = await requireOrgRole(reqMember, jwtSecret, memberPool, 'billing')
    assert.equal(billingCtx.orgRole, 'member')
    assert.equal(billingCtx.billingEnabled, false)
    assert.equal(billingCtx.rawBillingDelegate, true)
    assert.equal(billingCtx.canManageBilling, true)
    assert.equal(billingCtx.billingDelegate, true)

    // Delegated member MUST NOT pass 'admin' or 'owner' gate
    await assert.rejects(
      requireOrgRole(reqMember, jwtSecret, memberPool, 'admin'),
      (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === 'FORBIDDEN',
    )
    await assert.rejects(
      requireOrgRole(reqMember, jwtSecret, memberPool, 'owner'),
      (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === 'FORBIDDEN',
    )

    // Non-delegated admin passes 'admin', fails 'billing' and 'owner'
    const reqAdmin = await makeAuthReq('1004')
    const adminPool = makeMockPool([
      { org_id: '55', org_role: 'admin', billing_enabled: true, billing_delegate: false },
    ])
    const adminCtx = await requireOrgRole(reqAdmin, jwtSecret, adminPool, 'admin')
    assert.equal(adminCtx.billingEnabled, true)
    assert.equal(adminCtx.rawBillingDelegate, false)
    assert.equal(adminCtx.canManageBilling, false)
    assert.equal(adminCtx.billingDelegate, false)
    await assert.rejects(
      requireOrgRole(reqAdmin, jwtSecret, adminPool, 'billing'),
      (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === 'FORBIDDEN',
    )
  })

  test('>= 2 active orgs -> fail-closed 403 FORBIDDEN and emits P0 security alert', async () => {
    const req = await makeAuthReq('1005')
    const multiPool = makeMockPool([
      { org_id: '55', org_role: 'owner', billing_enabled: true, billing_delegate: false },
      { org_id: '77', org_role: 'member', billing_enabled: true, billing_delegate: false },
    ])
    const alerts: MultiActiveOrgAlertEvent[] = []
    const logErrors: Array<{ msg: string; fields?: Record<string, unknown> }> = []

    await assert.rejects(
      requireOrgRole(req, jwtSecret, multiPool, 'member', {
        logger: {
          error(msg: string, fields?: Record<string, unknown>) {
            logErrors.push({ msg, fields })
          },
        },
        onMultiActiveOrgAlert(event) {
          alerts.push(event)
        },
      }),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 403 &&
        err.code === 'FORBIDDEN' &&
        err.message.includes('multiple active organization memberships'),
    )

    assert.equal(alerts.length, 1)
    assert.deepEqual(alerts[0], {
      severity: 'P0',
      code: 'MULTIPLE_ACTIVE_ORG_MEMBERSHIPS',
      userId: '1005',
      orgIds: ['55', '77'],
      matchedCount: 2,
    })
    assert.equal(logErrors.length, 1)
    assert.equal(logErrors[0]?.fields?.severity, 'P0')
    assert.equal(logErrors[0]?.fields?.code, 'MULTIPLE_ACTIVE_ORG_MEMBERSHIPS')

    // Even if logger/alert hook throws, fail-closed 403 must never be masked
    await assert.rejects(
      requireOrgRole(req, jwtSecret, multiPool, 'member', {
        logger: {
          error() {
            throw new Error('logger boom')
          },
        },
        onMultiActiveOrgAlert() {
          throw new Error('hook boom')
        },
      }),
      (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === 'FORBIDDEN',
    )
  })
})
