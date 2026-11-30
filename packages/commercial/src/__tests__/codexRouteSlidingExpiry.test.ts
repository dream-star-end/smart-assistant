/**
 * Sliding 2h expiry contract for Codex `api_relay` route contexts (`groups.ts`).
 *
 * Verifies that `resolveCodexRouteContext` atomically slides `expires_at` via
 * `GREATEST(expires_at, NOW() + INTERVAL '2 hours')` on active traffic so >2h
 * Codex turns never lose relay auth mid-turn, while preserving longer explicit
 * TTLs and failing closed once idle >2h or explicitly expired.
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/codexRouteSlidingExpiry.test.ts
 */
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'

import {
  createCodexRouteContextForModel,
  expireCodexRouteContext,
  resolveCodexRouteContext,
} from '../account-pool/groups.js'
import { renewCodexRouteContext } from '../account-pool/codexRouteRenewal.js'
import { encrypt } from '../crypto/aead.js'
import { resetPool, setPoolOverride } from '../db/index.js'

const TWO_HOURS_MS = 2 * 60 * 60 * 1000
const TEST_KMS_KEY = Buffer.alloc(32, 0x5a)
const PLAINTEXT_API_KEY = 'sk-codex-relay-infinite-turn-secret'

interface StoredRouteRow {
  token_hash: string
  container_id: string
  user_id: string
  model_id: string
  group_id: string
  credential_id: string
  status: 'active' | 'expired'
  expires_at: Date
  last_used_at: Date | null
}

function createMockCodexRouteDb(initialNowMs: number) {
  let nowMs = initialNowMs
  const encrypted = encrypt(PLAINTEXT_API_KEY, TEST_KMS_KEY)
  const routes = new Map<string, StoredRouteRow>()
  const executedSql: string[] = []

  const groupRow = {
    id: '101',
    label: 'codex-relay-primary',
    kind: 'api_relay' as const,
    provider: 'codex' as const,
    enabled: true,
    priority: 10,
    models: ['gpt-6.1-sol'],
    created_at: new Date(initialNowMs),
    updated_at: new Date(initialNowMs),
  }

  const credentialRow = {
    id: '202',
    group_id: '101',
    label: 'relay-key-1',
    base_url: 'https://relay.example.test/v1',
    model_provider: 'openai',
    provider_name: 'OpenAI Relay',
    wire_api: 'responses' as const,
    preferred_auth_method: 'apikey' as const,
    disable_response_storage: true,
    status: 'active' as const,
    health_score: 100,
    cooldown_until: null,
    last_used_at: null,
    last_error: null,
    success_count: '0',
    fail_count: '0',
    created_at: new Date(initialNowMs),
    updated_at: new Date(initialNowMs),
  }

  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      executedSql.push(normalized)

      if (normalized.includes('FROM account_groups g JOIN account_group_models gm')) {
        const [modelId] = params as [string]
        return { rows: modelId === 'gpt-6.1-sol' ? [groupRow] : [], rowCount: modelId === 'gpt-6.1-sol' ? 1 : 0 }
      }
      if (normalized.includes('FROM account_groups g LEFT JOIN account_group_models gm ON gm.group_id = g.id WHERE g.id = $1')) {
        return { rows: String(params[0]) === groupRow.id ? [groupRow] : [], rowCount: 1 }
      }
      if (normalized.includes('FROM api_relay_credentials WHERE group_id = $1')) {
        return { rows: String(params[0]) === groupRow.id ? [credentialRow] : [], rowCount: 1 }
      }
      if (normalized.startsWith('SELECT api_key_enc, api_key_nonce FROM api_relay_credentials WHERE id = $1')) {
        return {
          rows: String(params[0]) === credentialRow.id
            ? [{ api_key_enc: Buffer.from(encrypted.ciphertext), api_key_nonce: Buffer.from(encrypted.nonce) }]
            : [],
          rowCount: 1,
        }
      }
      if (normalized.includes('FROM api_relay_credentials WHERE id = $1')) {
        return { rows: String(params[0]) === credentialRow.id ? [credentialRow] : [], rowCount: 1 }
      }
      if (normalized.startsWith('INSERT INTO codex_route_contexts(')) {
        const [tokenHash, containerId, userId, modelId, groupId, credentialId, expiresAt] = params as [
          string, string, string, string, string, string, Date,
        ]
        routes.set(tokenHash, {
          token_hash: tokenHash,
          container_id: containerId,
          user_id: userId,
          model_id: modelId,
          group_id: groupId,
          credential_id: credentialId,
          status: 'active',
          expires_at: new Date(expiresAt.getTime()),
          last_used_at: null,
        })
        return { rows: [], rowCount: 1 }
      }
      if (normalized.includes('FROM codex_route_contexts WHERE token_hash = $1')) {
        const [tokenHash, containerId, userId] = params as [string, string, string]
        const row = routes.get(tokenHash)
        if (
          !row ||
          row.container_id !== containerId ||
          row.user_id !== userId ||
          row.status !== 'active' ||
          row.expires_at.getTime() <= nowMs
        ) {
          return { rows: [], rowCount: 0 }
        }
        return {
          rows: [{ model_id: row.model_id, group_id: row.group_id, credential_id: row.credential_id }],
          rowCount: 1,
        }
      }
      if (
        normalized ===
        "UPDATE codex_route_contexts SET last_used_at = NOW(), expires_at = GREATEST(expires_at, NOW() + INTERVAL '2 hours') WHERE token_hash = $1"
      ) {
        const [tokenHash] = params as [string]
        const row = routes.get(tokenHash)
        if (!row) return { rows: [], rowCount: 0 }
        row.last_used_at = new Date(nowMs)
        row.expires_at = new Date(Math.max(row.expires_at.getTime(), nowMs + TWO_HOURS_MS))
        return { rows: [], rowCount: 1 }
      }
      if (
        normalized ===
        "UPDATE codex_route_contexts SET expires_at = GREATEST(expires_at, NOW() + INTERVAL '2 hours') WHERE token_hash = $1 AND status = 'active' AND expires_at > NOW()"
      ) {
        const [tokenHash] = params as [string]
        const row = routes.get(tokenHash)
        if (!row || row.status !== 'active' || row.expires_at.getTime() <= nowMs) {
          return { rows: [], rowCount: 0 }
        }
        row.expires_at = new Date(Math.max(row.expires_at.getTime(), nowMs + TWO_HOURS_MS))
        return { rows: [], rowCount: 1 }
      }
      if (normalized.startsWith("UPDATE codex_route_contexts SET status = 'expired'")) {
        const [tokenHash] = params as [string]
        const row = routes.get(tokenHash)
        if (!row || row.status !== 'active') return { rows: [], rowCount: 0 }
        row.status = 'expired'
        row.expires_at = new Date(nowMs)
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`Unexpected SQL in codexRouteSlidingExpiry test: ${normalized}`)
    },
    end: async () => {},
  }

  return {
    pool,
    routes,
    executedSql,
    advanceMs(deltaMs: number) {
      nowMs += deltaMs
    },
    nowMs: () => nowMs,
  }
}

after(async () => {
  await resetPool()
})

describe('resolveCodexRouteContext sliding 2h expiry', () => {
  it('slides expires_at forward by 2h on each active relay resolution so >2h turns never expire mid-turn', async () => {
    const realDateNow = Date.now
    const t0 = Date.parse('2026-11-28T12:00:00.000Z')
    const db = createMockCodexRouteDb(t0)
    Date.now = () => db.nowMs()
    setPoolOverride(db.pool as never)

    try {
      const created = await createCodexRouteContextForModel({
        containerId: 7,
        userId: 42n,
        modelId: 'gpt-6.1-sol',
      })
      assert.ok(created)
      assert.equal(created.expiresAt.getTime(), t0 + TWO_HOURS_MS)

      // Walk 6 hours of turn execution in 90-minute steps (past the initial 2h TTL).
      for (let step = 1; step <= 4; step++) {
        db.advanceMs(90 * 60 * 1000)
        const resolved = await resolveCodexRouteContext({
          token: created.token,
          containerId: 7,
          userId: 42n,
          keyFn: () => Buffer.from(TEST_KMS_KEY),
        })
        assert.ok(resolved, `route must remain valid at +${step * 90}m`)
        assert.equal(resolved.apiKey.toString('utf8'), PLAINTEXT_API_KEY)
        resolved.apiKey.fill(0)

        const stored = [...db.routes.values()][0]!
        assert.equal(stored.last_used_at?.getTime(), db.nowMs())
        assert.equal(stored.expires_at.getTime(), db.nowMs() + TWO_HOURS_MS)
      }

      assert.ok(
        db.executedSql.includes(
          "UPDATE codex_route_contexts SET last_used_at = NOW(), expires_at = GREATEST(expires_at, NOW() + INTERVAL '2 hours') WHERE token_hash = $1",
        ),
      )

      // Idle >2h after last activity fails closed.
      db.advanceMs(TWO_HOURS_MS + 1)
      const afterIdle = await resolveCodexRouteContext({
        token: created.token,
        containerId: 7,
        userId: 42n,
        keyFn: () => Buffer.from(TEST_KMS_KEY),
      })
      assert.equal(afterIdle, null)
    } finally {
      Date.now = realDateNow
      await resetPool()
    }
  })

  it('preserves a longer existing expires_at via GREATEST and honors explicit expireCodexRouteContext', async () => {
    const realDateNow = Date.now
    const t0 = Date.parse('2026-11-28T12:00:00.000Z')
    const db = createMockCodexRouteDb(t0)
    Date.now = () => db.nowMs()
    setPoolOverride(db.pool as never)

    try {
      const sixHoursMs = 6 * 60 * 60 * 1000
      const created = await createCodexRouteContextForModel({
        containerId: 9,
        userId: 99n,
        modelId: 'gpt-6.1-sol',
        ttlMs: sixHoursMs,
      })
      assert.ok(created)

      db.advanceMs(30 * 60 * 1000)
      const resolved = await resolveCodexRouteContext({
        token: created.token,
        containerId: 9,
        userId: 99n,
        keyFn: () => Buffer.from(TEST_KMS_KEY),
      })
      assert.ok(resolved)
      resolved.apiKey.fill(0)

      const stored = [...db.routes.values()][0]!
      assert.equal(
        stored.expires_at.getTime(),
        t0 + sixHoursMs,
        'GREATEST must never shorten an existing >2h expiry',
      )

      assert.equal(await expireCodexRouteContext(created.token), true)
      const afterExplicitExpire = await resolveCodexRouteContext({
        token: created.token,
        containerId: 9,
        userId: 99n,
        keyFn: () => Buffer.from(TEST_KMS_KEY),
      })
      assert.equal(afterExplicitExpire, null)
    } finally {
      Date.now = realDateNow
      await resetPool()
    }
  })

  it('renewCodexRouteContext keeps silent >2h active turns alive while letting orphaned/expired routes lapse', async () => {
    const realDateNow = Date.now
    const t0 = Date.parse('2026-11-28T16:00:00.000Z')
    const db = createMockCodexRouteDb(t0)
    Date.now = () => db.nowMs()
    setPoolOverride(db.pool as never)

    try {
      assert.equal(await renewCodexRouteContext('not-a-hex-token'), false)

      const created = await createCodexRouteContextForModel({
        containerId: 12,
        userId: 77n,
        modelId: 'gpt-6.1-sol',
      })
      assert.ok(created)

      // 5 hours of zero relay requests (e.g. long tool execution / user input wait),
      // bridged only by 60-minute renewCodexRouteContext heartbeats.
      for (let hour = 1; hour <= 5; hour++) {
        db.advanceMs(60 * 60 * 1000)
        assert.equal(await renewCodexRouteContext(created.token), true, `hour ${hour} renewal must succeed`)
      }

      const resolvedAfterSilentGap = await resolveCodexRouteContext({
        token: created.token,
        containerId: 12,
        userId: 77n,
        keyFn: () => Buffer.from(TEST_KMS_KEY),
      })
      assert.ok(resolvedAfterSilentGap, 'route must remain valid after 5h silent gap with bridge heartbeats')
      resolvedAfterSilentGap.apiKey.fill(0)

      // Orphaned route (heartbeats stop for >2h) lapses and cannot be revived by late renew.
      db.advanceMs(TWO_HOURS_MS + 1)
      assert.equal(await renewCodexRouteContext(created.token), false)

      // Explicitly expired route also refuses renewal.
      const second = await createCodexRouteContextForModel({
        containerId: 12,
        userId: 77n,
        modelId: 'gpt-6.1-sol',
      })
      assert.ok(second)
      assert.equal(await expireCodexRouteContext(second.token), true)
      assert.equal(await renewCodexRouteContext(second.token), false)
    } finally {
      Date.now = realDateNow
      await resetPool()
    }
  })
})
