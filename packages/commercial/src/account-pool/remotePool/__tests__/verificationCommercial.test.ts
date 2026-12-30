import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import type { Pool } from 'pg'
import { configRegistry } from '../../../configRegistry/index.js'
import { initializeModelAvailability } from '../../../configRegistry/modelAvailability.js'
import { RemoteDriverV4CommissioningService } from '../commissioningService.js'
import { PINNED_V4_RUNTIME_FILES, proveVerificationRuntime } from '../verificationRuntimeProof.js'
import {
  DEFAULT_VERIFICATION_POLICY,
  admitVerificationTurnBudget,
  assertVerificationRunAuthorized,
  loadVerificationPolicy,
  normalizeVerificationPolicy,
  verificationSponsorUid,
} from '../verificationBudget.js'

const runId = '11111111-2222-4333-8444-555555555555'
const profileId = '11111111-2222-4333-8444-222222222222'
const requestId = `rdv-${runId}-g1-1`
const binding = {
  profileId, driverId: 'codex', accountFingerprint: 'fixture', authEpoch: 'epoch',
  policySha256: 'a'.repeat(64), authorizedByUid: 1, authorizedAt: '2026-12-30T00:00:00Z',
}
const policy = {
  ...DEFAULT_VERIFICATION_POLICY, uid: 1 as const,
  allowedCanonicalModels: { codex: 'gpt-6-luna-remote' },
  authorizedProfiles: { [profileId]: binding },
}

function rollout(allowedUids: string[]) {
  configRegistry.applyDbSnapshot(new Map([['remote_pool_v4_enabled', {
    value: { enabled: true, allowedUids }, updatedAt: binding.authorizedAt, updatedBy: '1',
  }]]), configRegistry.getEpoch() + 1n)
}

test('commissioning rejects unknown identity, rollout mismatches, personal policy and untrusted sponsors', async () => {
  assert.throws(verificationSponsorUid, /SPONSOR_DENIED/)
  initializeModelAvailability({
    status: 'ok', flavor: 'commercial', manifestPath: '/fixture/flavor.manifest.json',
    manifest: {
      schema: 1, flavor: 'commercial', builder: 'deploy-v5.sh', sourceCommit: 'a'.repeat(40),
      expectedHosts: [], expectedRoots: [], expectedDbNames: [], guardGeneration: 1,
    },
  }, () => false)
  rollout(['3'])
  assert.throws(verificationSponsorUid, /SPONSOR_DENIED/)
  rollout(['1'])
  assert.equal(verificationSponsorUid(), 1)
  await verifyCommercialContainer()
  assert.throws(() => normalizeVerificationPolicy(policy), /POLICY_INVALID/)
  for (const raw of [null, {}, DEFAULT_VERIFICATION_POLICY, { ...policy, maxCreditsPerDay: 1 }]) {
    assert.throws(() => normalizeVerificationPolicy(raw, 1), /POLICY_INVALID/)
  }
  assert.throws(() => normalizeVerificationPolicy({
    ...policy, authorizedProfiles: { [profileId]: { ...binding, authorizedByUid: 3 } },
  }, 1), /SPONSOR_DENIED/)
  assert.deepEqual(normalizeVerificationPolicy(policy, 1).allowedCanonicalModels, policy.allowedCanonicalModels)

  let ownerActive = false
  let saved: unknown = policy
  let chargedUid: unknown
  const query = async (sql: string, args: unknown[]) => {
    if (sql.includes('FROM system_settings')) {
      assert.match(sql, /u.id = s.updated_by/)
      assert.match(sql, /u.role = 'admin'/)
      assert.match(sql, /u.status = 'active'/)
      assert.match(sql, /u.deleted_at IS NULL/)
      assert.equal(args[1], 1)
      return { rows: ownerActive ? [{ value: saved }] : [] }
    }
    if (sql.includes('JOIN remote_agent_profiles')) {
      return { rows: [{ profile_id: profileId, driver_id: 'codex',
        account_fingerprint: 'fixture', auth_epoch: 'epoch', manifest_policy_sha256: binding.policySha256 }] }
    }
    if (sql.includes('FROM turn_dispatches td')) chargedUid = args[2]
    if (sql.includes('COUNT(*)')) return { rows: [{ cnt: '0' }] }
    if (sql.includes('SUM(cost_credits)')) return { rows: [{ settled: '0' }] }
    return { rows: [] }
  }
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool
  const service = (sponsorUid: number) => new RemoteDriverV4CommissioningService({
    executorDeps: { pool, containerSource: Object.assign(async () => null, { sponsorUid }) } as never,
  })
  await assert.rejects(loadVerificationPolicy(pool), /POLICY_NOT_AUTHORIZED/)
  await assert.rejects(service(3).startCutover({ profileId }, 1), /SPONSOR_DENIED/)
  await assert.rejects(service(1).startReverify({ profileId }, 3), /SPONSOR_DENIED/)
  await assert.rejects(service(1).startCutover({ profileId, maxCreditsPerRun: 999 }, 1), /OVERRIDE_DENIED/)
  await assert.rejects(service(1).updatePolicy({ authorizedProfiles: policy.authorizedProfiles }, 1), /OVERRIDE_DENIED/)
  await assert.rejects(service(1).startCutover({ profileId }, 1), /POLICY_NOT_AUTHORIZED/)
  ownerActive = true
  saved = { ...policy, authorizedProfiles: {} }
  await assert.rejects(assertVerificationRunAuthorized(pool, runId, { allowManualUnbound: true }),
    /PROFILE_NOT_AUTHORIZED/)
  saved = policy
  const { policy: runPolicy } = await assertVerificationRunAuthorized(pool, runId)
  const turn = { runId, requestId, runPolicy, profileId }
  await admitVerificationTurnBudget(pool, turn)
  assert.equal(chargedUid, '1')
  saved = { ...policy, authorizedProfiles: {} }
  await assert.rejects(admitVerificationTurnBudget(pool, turn), /POLICY_BINDING_CHANGED/)
  saved = policy
  ownerActive = false
  await assert.rejects(admitVerificationTurnBudget(pool, turn), /POLICY_NOT_AUTHORIZED/)
})

async function verifyCommercialContainer() {
  const dockerId = 'd'.repeat(64)
  const root = mkdtempSync(join(tmpdir(), 'commission-runtime-'))
  try {
    const files = PINNED_V4_RUNTIME_FILES.map(path => {
      const dist = join(root, path)
      mkdirSync(dirname(dist), { recursive: true })
      writeFileSync(dist, path)
      if (path.startsWith('packages/')) {
        const src = dist.replace('/dist/', '/src/').replace(/\.js$/, '.ts')
        mkdirSync(dirname(src), { recursive: true })
        writeFileSync(src, path)
      }
      return { path, sha256: createHash('sha256').update(path).digest('hex') }
    })
    writeFileSync(join(root, 'MANIFEST.json'), JSON.stringify({ files }))
    let execCount = 0
    const probe = (uid: string) => proveVerificationRuntime(dockerId, {
      codeRoot: root, requireRootMountOwner: false,
      runDocker: async args => {
        if (args[0] === 'inspect') return JSON.stringify([{
          Id: dockerId, Name: `/oc-v5-u${uid}`, Image: 'sha256:test', State: { Running: true },
          Mounts: [{ Destination: '/opt/openclaude', Source: root, RW: false }],
        }])
        execCount++
        return JSON.stringify(Object.fromEntries(files.map(f => [f.path, f.sha256])))
      },
    })
    for (const uid of ['3', '17', '01']) await assert.rejects(probe(uid), /RUNTIME_IDENTITY/)
    assert.equal(execCount, 0)
    assert.equal((await probe('1')).dockerId, dockerId)
    assert.equal(execCount, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
