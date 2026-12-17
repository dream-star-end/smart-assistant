import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { KNOWN_ENV_KEYS, createDefaultConfigRegistry } from '../configRegistry/index.js'
import {
  LEGACY_DISPATCH_SUNSET_CONTRACT,
  _resetOcpProcessHooksForTest,
  getLegacyDispatchSunsetStatus,
  recordOcpDispatchAdmitted,
} from '../dispatch/ocpProcessLifecycleHook.js'
import { buildSystemEvalOverview } from '../observability/systemEvalRegistry.js'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

describe('OCP-02 Legacy Dispatch Sunset Contract & ConfigRegistry flags', () => {
  beforeEach(() => {
    _resetOcpProcessHooksForTest()
  })

  test('exports frozen LEGACY_DISPATCH_SUNSET_CONTRACT with authoritative fields', () => {
    assert.equal(Object.isFrozen(LEGACY_DISPATCH_SUNSET_CONTRACT), true)
    assert.deepEqual(LEGACY_DISPATCH_SUNSET_CONTRACT, {
      schemaVersion: 1,
      legacySurface: 'turn_dispatches',
      replacementAuthority: 'ocp_agent_processes + ocp_step_journal',
      expiresAfter: '2027-01-17',
      dualWriteMode: 'shadow_authoritative',
      owner: 'commercial-dispatch',
    })
  })

  test('getLegacyDispatchSunsetStatus computes expiry, daysRemaining, and parityOk accurately', async () => {
    const before = getLegacyDispatchSunsetStatus('2026-12-17T08:00:00.000Z')
    assert.equal(before.expired, false)
    assert.equal(before.daysRemaining, 31)
    assert.equal(before.parityOk, true)
    assert.deepEqual(before.hookStats, { attempted: 0, succeeded: 0, failed: 0 })

    const onBoundary = getLegacyDispatchSunsetStatus('2027-01-17T23:59:59.999Z')
    assert.equal(onBoundary.expired, false)
    assert.equal(onBoundary.daysRemaining, 0)

    const after = getLegacyDispatchSunsetStatus('2027-01-18T00:00:00.000Z')
    assert.equal(after.expired, true)
    assert.equal(after.daysRemaining, 0)

    assert.throws(() => getLegacyDispatchSunsetStatus('not-a-date'), RangeError)

    const failingQueryable = {
      async query() {
        throw new Error('relation "ocp_agent_processes" does not exist')
      },
    }
    const ok = await recordOcpDispatchAdmitted(failingQueryable as never, {
      dispatchId: '11111111-1111-4111-8111-111111111111',
      userId: 3n,
      sessionId: 'sess-sunset',
      agentId: 'main',
      leaseEpoch: 1,
    })
    assert.equal(ok, false)
    const afterFail = getLegacyDispatchSunsetStatus('2026-12-17T08:00:00.000Z')
    assert.equal(afterFail.hookStats.failed, 1)
    assert.equal(afterFail.parityOk, false)
  })

  test('systemEvalRegistry surfaces legacyDispatchSunset and ocpStepJournalCount with graceful missing-table fallback', async () => {
    const liveOverview = await buildSystemEvalOverview(
      {
        async query(sql: string) {
          if (sql.includes('ocp_agent_processes')) return { rows: [{ n: '12' }] }
          if (sql.includes('ocp_step_journal')) return { rows: [{ n: '55' }] }
          return { rows: [{ n: 0, errors: 0, unknown_errors: 0, linked: 0, positive: 0 }] }
        },
      },
      { repoRoot, commitSha: 'testsha', windowDays: 7 },
    )
    assert.equal(liveOverview.hotPathCutover.ocpAgentProcessesCount, 12)
    assert.equal(liveOverview.hotPathCutover.ocpStepJournalCount, 55)
    assert.deepEqual(
      liveOverview.hotPathCutover.legacyDispatchSunset.contract,
      LEGACY_DISPATCH_SUNSET_CONTRACT,
    )
    assert.equal(liveOverview.hotPathCutover.legacyDispatchSunset.parityOk, true)

    const fallbackOverview = await buildSystemEvalOverview(
      {
        async query(sql: string) {
          if (sql.includes('ocp_step_journal') || sql.includes('ocp_agent_processes')) {
            throw new Error('42P01 missing table')
          }
          return { rows: [{ n: 0, errors: 0, unknown_errors: 0, linked: 0, positive: 0 }] }
        },
      },
      { repoRoot, commitSha: 'testsha', windowDays: 7 },
    )
    assert.equal(fallbackOverview.hotPathCutover.ocpStepJournalCount, null)
    assert.equal(fallbackOverview.hotPathCutover.ocpAgentProcessesCount, null)
    assert.deepEqual(
      fallbackOverview.hotPathCutover.legacyDispatchSunset.contract,
      LEGACY_DISPATCH_SUNSET_CONTRACT,
    )
  })

  test('ConfigRegistry registers OC_OCP_COW_SANDBOX_MODE, OC_RSI_HARBOR_ARTIFACT_DIR, OC_GOV_NO_CACHE, OC_GOV_RUNNER', () => {
    for (const key of [
      'OC_OCP_COW_SANDBOX_MODE',
      'OC_RSI_HARBOR_ARTIFACT_DIR',
      'OC_GOV_NO_CACHE',
      'OC_GOV_RUNNER',
    ]) {
      assert.ok(KNOWN_ENV_KEYS.has(key), `KNOWN_ENV_KEYS missing ${key}`)
    }

    const defaultsReg = createDefaultConfigRegistry({ envProvider: () => ({}) })
    assert.equal(defaultsReg.get('ocp_cow_sandbox_mode'), 'off')
    assert.equal(defaultsReg.get('rsi_harbor_artifact_dir'), '/opt/openclaude/var/rsi-harbor')
    assert.equal(defaultsReg.get('gov_no_cache'), '0')
    assert.equal(defaultsReg.get('gov_runner'), 'auto')

    const customReg = createDefaultConfigRegistry({
      envProvider: () => ({
        OC_OCP_COW_SANDBOX_MODE: 'enforce',
        OC_RSI_HARBOR_ARTIFACT_DIR: '/var/lib/rsi-harbor',
        OC_GOV_NO_CACHE: '1',
        OC_GOV_RUNNER: 'bun',
      }),
    })
    assert.equal(customReg.get('ocp_cow_sandbox_mode'), 'enforce')
    assert.equal(customReg.get('rsi_harbor_artifact_dir'), '/var/lib/rsi-harbor')
    assert.equal(customReg.get('gov_no_cache'), '1')
    assert.equal(customReg.get('gov_runner'), 'bun')

    const projected = customReg.projectL2ForContainer({ uid: '3', role: 'admin' })
    assert.equal(projected.runtime.OC_OCP_COW_SANDBOX_MODE, 'enforce')
  })
})
