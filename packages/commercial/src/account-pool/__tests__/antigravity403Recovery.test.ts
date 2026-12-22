/**
 * OCV5-1354 — Antigravity 403 recovery probe, sanitized last_error, and
 * cross-probe_ok 24h sliding-window escalation tests.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ANTIGRAVITY_403_QUARANTINE_MAX_MS,
  computeAntigravity403Backoff,
  countRecentAntigravity403Strikes,
  formatAntigravity403ErrorSummary,
  isAntigravity403Detail,
} from '../antigravityPool.js'
import {
  ANTIGRAVITY_ELIGIBILITY_PROBE_ID,
  checkAntigravityEligibility,
  extractSanitizedAntigravityReason,
} from '../antigravityQuota.js'
import { createGeminiPoolAdapter } from '../geminiPoolAdapter.js'
import { DEFAULT_POLICY, decide, decideProbe } from '../policy/decide.js'

const MIN = 60_000
const HOUR = 60 * MIN

describe('OCV5-1354: sanitized Antigravity 403 reason & last_error formatting', () => {
  it('extracts allowlisted reasons and never leaks private body, tokens, emails, or URLs', () => {
    assert.equal(
      extractSanitizedAntigravityReason(
        JSON.stringify({
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'Please verify your account at https://accounts.google.com/secret?token=ya29.abc',
            details: [{ reason: 'VALIDATION_REQUIRED', metadata: { email: 'user@example.com' } }],
          },
        }),
        403,
      ),
      'VALIDATION_REQUIRED',
    )
    assert.equal(
      extractSanitizedAntigravityReason({ error: { status: 'PERMISSION_DENIED', message: 'private secret' } }, 403),
      'PERMISSION_DENIED',
    )
    assert.equal(
      extractSanitizedAntigravityReason({ ineligibleTiers: [{ reasonCode: 'INELIGIBLE_ACCOUNT' }] }, 403),
      'INELIGIBLE_TIER',
    )
    assert.equal(
      extractSanitizedAntigravityReason('Your location is not supported for this service', 403),
      'UNSUPPORTED_REGION',
    )

    const summary = formatAntigravity403ErrorSummary({
      rpc: 'streamGenerateContent',
      reason: 'VALIDATION_REQUIRED',
      strikes: 2,
    })
    assert.equal(
      summary,
      `antigravity_http_403:reason=VALIDATION_REQUIRED,rpc=streamGenerateContent,probe=${ANTIGRAVITY_ELIGIBILITY_PROBE_ID},strikes=2/24h`,
    )
    assert.equal(isAntigravity403Detail(summary), true)
    assert.equal(isAntigravity403Detail('antigravity_http_401'), false)
    assert.equal(isAntigravity403Detail('invalid_grant'), false)

    // Unsafe raw text passed as rpc/reason falls back to safe tokens.
    const sanitized = formatAntigravity403ErrorSummary({
      rpc: 'bad rpc https://evil.test Bearer ya29.secret',
      reason: 'user@example.com private error',
      probe: 'bad probe with spaces',
    })
    assert.doesNotMatch(sanitized, /evil|ya29|secret|example\.com/)
    assert.equal(
      sanitized,
      `antigravity_http_403:reason=PERMISSION_DENIED,rpc=unknown,probe=${ANTIGRAVITY_ELIGIBILITY_PROBE_ID}`,
    )
  })
})

describe('OCV5-1354: real Antigravity eligibility probe (loadCodeAssist + fetchAvailableModels)', () => {
  it('refuses revival when loadCodeAssist succeeds with project but fetchAvailableModels returns 403 or zero models', async () => {
    const token = Buffer.from('ya29.test-token')
    const calls: string[] = []
    const denied403 = await checkAntigravityEligibility('2', token, async (_id, path) => {
      calls.push(path)
      if (path === '/v1internal:loadCodeAssist') {
        return { status: 200, json: { cloudaicompanionProject: 'proj-2', paidTier: { id: 'g1-pro-tier' } } }
      }
      return {
        status: 403,
        json: { error: { status: 'PERMISSION_DENIED', message: 'verify your account private-token' } },
      }
    })
    assert.deepEqual(calls, ['/v1internal:loadCodeAssist', '/v1internal:fetchAvailableModels'])
    assert.deepEqual(denied403, {
      status: 403,
      probe: 'fetchAvailableModels',
      reason: 'VALIDATION_REQUIRED',
    })

    const noModels = await checkAntigravityEligibility('2', token, async (_id, path) => {
      if (path === '/v1internal:loadCodeAssist') {
        return { status: 200, json: { cloudaicompanionProject: 'proj-2' } }
      }
      return { status: 200, json: { models: { 'gemini-3.8-flash': { disabled: true } } } }
    })
    assert.deepEqual(noModels, {
      status: 'denied',
      probe: 'fetchAvailableModels',
      reason: 'NO_USABLE_MODELS',
    })
  })

  it('refuses revival when loadCodeAssist 200 reports ineligibleTiers with no active tier or validationUrl', async () => {
    const token = Buffer.from('ya29.test-token')
    const ineligible = await checkAntigravityEligibility('2', token, async (_id, path) => {
      assert.equal(path, '/v1internal:loadCodeAssist')
      return {
        status: 200,
        json: {
          cloudaicompanionProject: 'proj-2',
          ineligibleTiers: [{ reasonCode: 'VALIDATION_REQUIRED', validationUrl: 'https://accounts.google.com/v' }],
        },
      }
    })
    assert.deepEqual(ineligible, {
      status: 'denied',
      probe: 'loadCodeAssist',
      reason: 'VALIDATION_REQUIRED',
    })
  })

  it('allows healthy Pro account even if ineligibleTiers lists higher tiers when paidTier + usable models exist', async () => {
    const token = Buffer.from('ya29.test-token')
    const ok = await checkAntigravityEligibility('2', token, async (_id, path) => {
      if (path === '/v1internal:loadCodeAssist') {
        return {
          status: 200,
          json: {
            cloudaicompanionProject: 'proj-2',
            paidTier: { id: 'g1-pro-tier' },
            ineligibleTiers: [{ id: 'g1-ultra-tier', reasonCode: 'NOT_SUBSCRIBED' }],
          },
        }
      }
      return {
        status: 200,
        json: { models: { 'gemini-3.8-flash': { disabled: false } } },
      }
    })
    assert.deepEqual(ok, {
      status: 'eligible',
      probe: ANTIGRAVITY_ELIGIBILITY_PROBE_ID,
      project: 'proj-2',
      modelCount: 1,
    })
  })

  it('never reactivates purely on OAuth token refresh even when cooldown reason is credential', async () => {
    const token = Buffer.from('ya29.fresh-oauth-token')
    const adapter = createGeminiPoolAdapter({
      clientSecret: () => 'fixture-secret',
      freshToken: async () => {
        token.fill(65)
        return token
      },
      probePost: async (_id, path) => {
        if (path === '/v1internal:loadCodeAssist') {
          return { status: 200, json: { cloudaicompanionProject: 'proj-2' } }
        }
        return { status: 403, json: { error: { status: 'PERMISSION_DENIED' } } }
      },
    })
    const res = await adapter.probe({ id: '2', service: 'gemini', reason: 'credential' })
    assert.deepEqual(res, {
      ok: false,
      detail: 'antigravity_eligibility_http_403:probe=fetchAvailableModels,reason=PERMISSION_DENIED',
    })
    assert.ok(token.every((b) => b === 0), 'token buffer is zeroed after probe')
  })

  it('treats upstream 503 on fetchAvailableModels as transient without escalating', async () => {
    const adapter = createGeminiPoolAdapter({
      clientSecret: () => 'fixture-secret',
      freshToken: async () => Buffer.from('ya29.fresh'),
      probePost: async (_id, path) => {
        if (path === '/v1internal:loadCodeAssist') {
          return { status: 200, json: { cloudaicompanionProject: 'proj-2' } }
        }
        return { status: 503, json: {} }
      },
    })
    const res = await adapter.probe({ id: '2', service: 'gemini', reason: 'auth' })
    assert.deepEqual(res, {
      ok: false,
      transient: true,
      detail: 'antigravity_eligibility_unknown:probe=fetchAvailableModels,reason=HTTP_503',
    })
  })
})

describe('OCV5-1354: cross-probe_ok 24h sliding-window escalation for repeated 403s', () => {
  it('keeps single occasional 403 at 5min and escalates 403 -> probe_ok -> 200 -> 1h later 403 into long cooldown', () => {
    const t0 = new Date('2026-12-21T15:04:55.000Z')
    let state = { status: 'active' as const, healthScore: 100, backoffLevel: 0 }

    // 1st 403 (single occasional blip): priorStrikes = 0 -> 5 min cooldown.
    const esc0 = computeAntigravity403Backoff(0)
    const tr1 = decide(
      { ...state, backoffLevel: Math.max(state.backoffLevel, esc0.minBackoffLevel) },
      { kind: 'auth_invalid', detail: 'antigravity_http_403' },
      t0,
      esc0.policy,
    )
    assert.equal(tr1.status, 'cooldown')
    assert.equal(tr1.cooldownReason, 'auth')
    assert.equal(tr1.cooldownUntil!.getTime() - t0.getTime(), 5 * MIN)
    assert.equal(tr1.backoffLevel, 1)

    // 5 minutes later: probe_ok revives account -> active; normal 200 turn resets row.backoffLevel = 0.
    const tProbeOk = new Date(t0.getTime() + 5 * MIN)
    const revived = decideProbe(
      { status: 'cooldown', healthScore: tr1.healthScore, backoffLevel: tr1.backoffLevel, cooldownReason: 'auth' },
      true,
      tProbeOk,
    )
    assert.equal(revived.status, 'active')
    const afterSuccess = decide(
      { status: 'active', healthScore: revived.healthScore, backoffLevel: revived.backoffLevel },
      { kind: 'success' },
      new Date(tProbeOk.getTime() + 10 * MIN),
    )
    assert.equal(afterSuccess.backoffLevel, 0, 'normal 200 still clears row backoffLevel')

    // 1 hour later (16:01:41): 2nd 403 within 24h window -> must NOT return to 5 min!
    const t2 = new Date(t0.getTime() + 57 * MIN)
    const esc1 = computeAntigravity403Backoff(1)
    const tr2 = decide(
      { status: 'active', healthScore: afterSuccess.healthScore, backoffLevel: Math.max(afterSuccess.backoffLevel, esc1.minBackoffLevel) },
      { kind: 'auth_invalid', detail: 'antigravity_http_403' },
      t2,
      esc1.policy,
    )
    assert.equal(tr2.status, 'cooldown')
    assert.equal(tr2.cooldownUntil!.getTime() - t2.getTime(), 40 * MIN)
    assert.equal(tr2.backoffLevel, 4)

    // 3rd, 4th, 5th 403 within 24h window -> 160m -> 640m -> 24h quarantine (finite, never disabled).
    const expectedMs = [
      [2, 160 * MIN],
      [3, 640 * MIN],
      [4, ANTIGRAVITY_403_QUARANTINE_MAX_MS],
      [8, ANTIGRAVITY_403_QUARANTINE_MAX_MS],
    ] as const
    for (const [prior, ms] of expectedMs) {
      const esc = computeAntigravity403Backoff(prior)
      const tr = decide(
        { status: 'active', healthScore: 100, backoffLevel: esc.minBackoffLevel },
        { kind: 'auth_invalid', detail: 'antigravity_http_403' },
        t2,
        esc.policy,
      )
      assert.equal(tr.status, 'cooldown')
      assert.equal(tr.cooldownUntil!.getTime() - t2.getTime(), ms, `prior=${prior}`)
      assert.ok(tr.cooldownUntil!.getTime() - t2.getTime() <= 24 * HOUR)
    }

    // Normal 200 account without 403 uses DEFAULT_POLICY untouched.
    assert.equal(esc0.policy, DEFAULT_POLICY)
    state = { status: 'active', healthScore: 100, backoffLevel: 0 }
    const healthy = decide(state, { kind: 'success' }, t0)
    assert.equal(healthy.status, 'active')
    assert.equal(healthy.healthScore, 100)
    assert.equal(healthy.backoffLevel, 0)
  })

  it('countRecentAntigravity403Strikes queries 24h sliding window respecting admin_reauth/admin_enable resets', async () => {
    const now = new Date('2026-12-21T16:01:41.000Z')
    let capturedSql = ''
    let capturedParams: unknown[] = []
    const count = await countRecentAntigravity403Strikes('2', now, (async (sql: string, params?: unknown[]) => {
      capturedSql = sql
      capturedParams = params ?? []
      return { rows: [{ cnt: 2 }], rowCount: 1 } as never
    }) as never)
    assert.equal(count, 2)
    assert.match(capturedSql, /pool_events/)
    assert.match(capturedSql, /admin_reauth/)
    assert.match(capturedSql, /admin_enable/)
    assert.match(capturedSql, /auth_invalid:antigravity_http_403%/)
    assert.match(capturedSql, /probe_failed:antigravity_eligibility_http_403%/)
    assert.equal(capturedParams[0], '2')
    assert.equal((capturedParams[1] as Date).getTime(), now.getTime() - 24 * HOUR)
  })
})
