/**
 * P0-1 regression test: Developer API billing idempotency key decoupling.
 *
 * Client-supplied `x-request-id` is kept strictly for HTTP/log trace correlation;
 * admission, upstream driver execution, audit, and ledger settlement all use a
 * server-generated per-execution ID so repeating the same client correlation ID
 * across two independent executions produces two independent ledger bills.
 *
 * Run: npx tsx --test packages/commercial/src/http/proxy/externalGateway/__tests__/billingIdempotency.unit.test.ts
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'

import { makeApiKeyIdentityStrategy } from '../../../../auth/apiKeyIdentity.js'
import type { ApiKeyRepo, ApiKeyRow } from '../../../../auth/apiKeyRepo.js'
import {
  _resetRuntimeDeveloperApiFlavorForTests,
  setRuntimeDeveloperApiFlavor,
} from '../../../../auth/developerApiPolicy.js'
import type { ApiKeyMessageAuditRow } from '../../../../billing/apiKeyMessageAudit.js'
import type { ModelPricing, PricingCache } from '../../../../billing/pricing.js'
import type { DriverExecutionContext, DriverResult } from '../drivers/types.js'
import { makeExternalDeveloperApiHandler } from '../handler.js'

function makePricingRow(model_id: string, display_name: string): ModelPricing {
  return {
    model_id,
    display_name,
    input_per_mtok: 1_000_000n,
    output_per_mtok: 2_000_000n,
    cache_read_per_mtok: 100_000n,
    cache_write_per_mtok: 1_250_000n,
    multiplier: '1.000',
    enabled: true,
    sort_order: 10,
    visibility: 'public',
    extra_system_prompt: null,
    default_effort: null,
    updated_at: new Date('2026-12-07T00:00:00Z'),
  }
}

describe('External Developer API billing idempotency decoupling (P0-1)', () => {
  test('two independent requests with identical client x-request-id produce two independent bills with unified server executionId', async () => {
    const secretHex = 'c'.repeat(48)
    const testApiKey = `sk-oc.idem0001.${secretHex}`
    const keyRow: ApiKeyRow = {
      id: 951n,
      userId: 5001n,
      label: 'idem-key',
      keyPrefix: 'idem0001',
      keyHash: createHash('sha256').update(Buffer.from(secretHex, 'hex')).digest(),
      createdAt: new Date('2026-12-07T00:00:00Z'),
      lastUsedAt: null,
      disabledAt: null,
      creditLimit: null,
      spentCredits: 0n,
      expiresAt: null,
      allowedModels: null,
      rpmLimit: 120,
    }

    const fakeRepo = {
      findByPrefix: async (prefix: string) => (prefix === 'idem0001' ? keyRow : null),
      touchLastUsed: async () => {},
    } as unknown as ApiKeyRepo

    const pricingRow = makePricingRow('gpt-6.2-astra', 'GPT 6.2 Astra')
    const pricing = {
      get: (id: string) => (id === pricingRow.model_id ? pricingRow : null),
      listAll: () => [pricingRow],
    } as unknown as PricingCache

    const loadUserModelAuthz = async () => ({
      role: 'user' as const,
      grantedModelIds: new Set<string>(),
    })

    _resetRuntimeDeveloperApiFlavorForTests()
    setRuntimeDeveloperApiFlavor(true)

    const identityStrategy = makeApiKeyIdentityStrategy({
      repo: fakeRepo,
      loadUserModelAuthz,
      pricing,
    })

    // Simulated ledger enforcing (user_id, request_id) UNIQUE constraint just like ledgerWriter.ts
    const ledgerByKey = new Map<string, { usageId: bigint; costCredits: bigint; snapshotJson: string }>()
    let nextUsageId = 1n
    let balance = 100_000n

    const driverRequestIds: string[] = []
    const settledRequestIds: string[] = []
    const settledSnapshots: Record<string, unknown>[] = []
    const auditRequestIds: string[] = []
    const logMetas: Array<Record<string, unknown>> = []

    const fakeLogger = {
      child: (meta: Record<string, unknown>) => {
        logMetas.push(meta)
        return fakeLogger
      },
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    }

    const handler = makeExternalDeveloperApiHandler({
      pgPool: {} as Pool,
      pricing,
      loadUserModelAuthz,
      resolveIdentity: (req) =>
        identityStrategy.resolve(req, { hostUuid: 'idem-host', boundIp: '127.0.0.1' }),
      staticProviderKeys: {},
      antigravityClientSecret: () => 'unused',
      isAnthropicApiKeyConfigured: () => false,
      readBalance: async () => balance,
      executeCodex: async (ctx: DriverExecutionContext): Promise<DriverResult> => {
        driverRequestIds.push(ctx.requestId)
        return {
          ok: true,
          mode: 'canonical_response',
          accountId: 42n,
          upstreamProtocol: 'openai_responses',
          response: {
            id: `resp_${ctx.requestId}`,
            model: ctx.publicModel,
            content: [{ type: 'text', text: 'ok' }],
            stopReason: 'stop',
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              thoughtsTokens: 0,
            },
          },
        }
      },
      settleUsage: (async (_pool, args) => {
        settledRequestIds.push(args.requestId)
        settledSnapshots.push(JSON.parse(args.snapshotJson) as Record<string, unknown>)
        const uniqueKey = `${args.userId.toString()}:${args.requestId}`
        const existing = ledgerByKey.get(uniqueKey)
        if (existing) {
          // Mirrors ledgerWriter 23505 idempotent return (no second debit)
          return {
            usageId: existing.usageId,
            ledgerId: existing.usageId,
            clamped: false,
            debitedCredits: null,
            attributionCredits: null,
            balanceAfter: null,
            commitDisposition: 'existing' as const,
            settledCostCredits: existing.costCredits,
          }
        }
        const usageId = nextUsageId++
        balance -= args.costCredits
        ledgerByKey.set(uniqueKey, {
          usageId,
          costCredits: args.costCredits,
          snapshotJson: args.snapshotJson,
        })
        return {
          usageId,
          ledgerId: usageId,
          clamped: false,
          debitedCredits: args.costCredits,
          attributionCredits: null,
          balanceAfter: balance,
          commitDisposition: 'inserted' as const,
          settledCostCredits: args.costCredits,
        }
      }) as NonNullable<Parameters<typeof makeExternalDeveloperApiHandler>[0]['settleUsage']>,
      recordAudit: (async (_pool: Pool, row: ApiKeyMessageAuditRow) => {
        auditRequestIds.push(row.requestId)
      }) as NonNullable<Parameters<typeof makeExternalDeveloperApiHandler>[0]['recordAudit']>,
      logger: fakeLogger as unknown as Parameters<typeof makeExternalDeveloperApiHandler>[0]['logger'],
    })

    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    const clientCorrelationId = 'dup-client-trace-42'

    try {
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${baseUrl}/api/v1/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${testApiKey}`,
            'content-type': 'application/json',
            'x-request-id': clientCorrelationId,
          },
          body: JSON.stringify({
            model: 'gpt-6.2-astra',
            stream: false,
            messages: [{ role: 'user', content: `Turn ${i + 1}` }],
          }),
        })
        assert.equal(res.status, 200)
        assert.equal(
          res.headers.get('x-request-id'),
          clientCorrelationId,
          'HTTP response should preserve client correlation header',
        )
        await res.json()
      }

      // Two independent executions must create two independent ledger rows & debits
      assert.equal(driverRequestIds.length, 2)
      assert.equal(settledRequestIds.length, 2)
      assert.equal(auditRequestIds.length, 2)
      assert.equal(
        ledgerByKey.size,
        2,
        'repeating client x-request-id must NOT collapse two paid executions into one ledger entry',
      )
      assert.notEqual(settledRequestIds[0], settledRequestIds[1])

      const requestLogMetas = logMetas.filter((m) => m.route === '__external_devapi__')
      assert.equal(requestLogMetas.length, 2)

      // Neither execution may use the client-supplied correlation ID as its billing/execution key
      for (let i = 0; i < 2; i++) {
        assert.notEqual(settledRequestIds[i], clientCorrelationId)
        assert.equal(
          driverRequestIds[i],
          settledRequestIds[i],
          'upstream driver and ledger settlement must share the same server executionId',
        )
        assert.equal(
          auditRequestIds[i],
          settledRequestIds[i],
          'audit record and ledger settlement must share the same server executionId',
        )
        assert.equal(
          settledSnapshots[i]?.client_request_id,
          clientCorrelationId,
          'snapshot should preserve client correlation ID for trace lookup',
        )
        assert.equal(requestLogMetas[i]?.requestId, clientCorrelationId)
        assert.equal(requestLogMetas[i]?.executionId, settledRequestIds[i])
      }

      // Balance must reflect two full debits (100 input @ 1M/MTok + 50 output @ 2M/MTok = 100 + 100 = 200 each -> 400 total)
      assert.equal(balance, 100_000n - 400n)
    } finally {
      _resetRuntimeDeveloperApiFlavorForTests()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
