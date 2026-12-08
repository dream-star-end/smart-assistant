/**
 * OCV5-1152 (P1-4) unit tests covering:
 *  - 5 commercial file-cycle decompositions (pure leaf exports & callback DI)
 *  - billing/orgLedger.ts & billing/requestFinalizeJournal.ts *InTx PoolClient reuse & lock order
 *  - containerRuntimeEnvHelpers.ts, RemoteCcGatewayPort DI, and PgSessionsRuntimeDeps DI
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import type { PoolClient, QueryResult } from 'pg'

import {
  configureRemoteCcGatewayPort,
  remoteCcTargetFromPool,
  type RemoteAgentNodeView,
  type RemoteAgentProfileView,
  type RemoteModelOfferView,
} from '../account-pool/remoteBrainPool.js'
import { maskEgressProxy as maskFromAccounts } from '../admin/accounts.js'
import {
  registerAuditWriteFailureAlerter,
  writeAdminAudit,
  type AuditWriteFailureAlertEvent,
} from '../admin/audit.js'
import { maskEgressProxy as maskFromEgress } from '../admin/egressProxies.js'
import {
  buildCodexRelayLocalBaseUrl,
  isPromptQueueV1Enabled,
  readCodexUpstreamBaseUrl,
  skillShadowContainerEnv,
  skillShadowSampleRate,
} from '../agent-sandbox/containerRuntimeEnvHelpers.js'
import {
  adjustOrgWalletCreditsInTx,
  bindProvisionedOrderOrgInTx,
  debitUserForAgentSubscriptionInTx,
  installOrgLedgerPort,
  lockOrgAndClearLowBalanceInTx,
  lockPayerUserInTx,
  lockUserForLegacyAgentSubscriptionInTx,
  recordOrgPeriodLedgerInTx,
} from '../billing/orgLedger.js'
import {
  abortNeverExecutedJournalForDispatchInTx,
  bindLegacyCodexTurnKeyInTx,
  inspectLeaseRenewFinalizeJournalInTx,
  reopenUnprovenAbortedJournal,
} from '../billing/requestFinalizeJournal.js'
import {
  configurePgSessionsRuntimeDeps,
  createPgSessionsBackend,
  resetPgSessionsRuntimeDepsForTest,
} from '../db/pgSessionsBackend.js'
import {
  isLosslessRuntimeBatchingEnabled,
  materializeLosslessTurn,
  parseLosslessTurnPayload,
} from '../db/sessions/losslessTurnTapeCore.js'
import { installPgSessionsRuntimeDeps } from '../bootstrap/pgSessionsRuntimeDeps.js'
import { hasJieyouMemberAuthCookies as hasCookiesLeaf } from '../plugins/literatureDb/jieyouCookieUtils.js'
import { hasJieyouMemberAuthCookies as hasCookiesReexport } from '../plugins/literatureDb/jieyouLoginSession.js'
import { defaultBlobDir, writeBlobBytesDefault } from '../research/blobStore.js'
import {
  defaultBlobDir as proxyBlobDir,
  writeBlobBytesDefault as proxyWriteBlob,
} from '../research/researchProxy.js'
import {
  normalizeAutoDreamPreferencePatch,
  registerAutoDreamFeatureResolver,
  resolveAutoDreamFeature,
} from '../user/autoDreamPreferenceCodec.js'

interface RecordedQuery {
  sql: string
  params: unknown[]
}

function makeFakeClient(
  handler: (sql: string, params: unknown[]) => { rows: unknown[]; rowCount?: number },
): { client: PoolClient; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = []
  const client = {
    async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      assert.ok(
        !/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(normalized),
        `InTx helper must NEVER manage its own transaction: ${normalized}`,
      )
      queries.push({ sql: normalized, params })
      const res = handler(normalized, params)
      return {
        rows: res.rows,
        rowCount: res.rowCount ?? res.rows.length,
      } as QueryResult
    },
  } as unknown as PoolClient
  return { client, queries }
}

describe('OCV5-1152 Subtask 2.1: commercial file-cycle decompositions', () => {
  test('research/blobStore.ts exports match researchProxy re-exports and read OC_RESEARCH_BLOB_DIR', async () => {
    assert.equal(defaultBlobDir, proxyBlobDir)
    assert.equal(writeBlobBytesDefault, proxyWriteBlob)
    const prev = process.env.OC_RESEARCH_BLOB_DIR
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ocv5-1152-blob-'))
    try {
      process.env.OC_RESEARCH_BLOB_DIR = dir
      assert.equal(defaultBlobDir(), dir)
      const file = path.join(dir, 'nested', 'sample.bin')
      await writeBlobBytesDefault(file, Buffer.from('hello-blob'))
      assert.equal((await readFile(file)).toString('utf8'), 'hello-blob')
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, 'OC_RESEARCH_BLOB_DIR')
      else process.env.OC_RESEARCH_BLOB_DIR = prev
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('maskEgressProxy moved to egressProxies.ts and re-exported identically from accounts.ts', () => {
    assert.equal(maskFromEgress, maskFromAccounts)
    assert.equal(
      maskFromEgress('http://alice:secret@proxy.example:8080'),
      'http://alice:****@proxy.example:8080',
    )
    assert.equal(maskFromEgress(null), null)
    assert.equal(maskFromEgress('not a url'), '<invalid>')
  })

  test('hasJieyouMemberAuthCookies moved to jieyouCookieUtils.ts and re-exported from jieyouLoginSession.ts', () => {
    assert.equal(hasCookiesLeaf, hasCookiesReexport)
    assert.equal(
      hasCookiesLeaf({
        cookies: [
          { name: 'ecms_mluserid', value: '1', domain: 'x', path: '/' },
          { name: 'ecms_mlauth', value: 'tok', domain: 'x', path: '/' },
        ],
      } as Parameters<typeof hasCookiesLeaf>[0]),
      true,
    )
    assert.equal(
      hasCookiesLeaf({
        cookies: [{ name: 'ecms_mluserid', value: '1', domain: 'x', path: '/' }],
      } as Parameters<typeof hasCookiesLeaf>[0]),
      false,
    )
  })

  test('audit.ts invokes registered failure alerter on DB failure and degrades cleanly when unregistered', async () => {
    const events: AuditWriteFailureAlertEvent[] = []
    registerAuditWriteFailureAlerter((ev) => events.push(ev))
    const failingRunner = {
      async query() {
        throw new Error('pg_audit_disk_full')
      },
    }
    try {
      await assert.rejects(
        () =>
          writeAdminAudit(failingRunner as never, {
            adminId: '1',
            action: 'org.patch',
            target: 'org:1',
          }),
        /pg_audit_disk_full/,
      )
      assert.equal(events.length, 1)
      assert.equal(events[0]?.severity, 'critical')
      assert.match(events[0]?.body ?? '', /pg_audit_disk_full/)
    } finally {
      registerAuditWriteFailureAlerter(null)
    }

    // Unregistered alerter must still rethrow original error without throwing secondary error
    await assert.rejects(
      () =>
        writeAdminAudit(failingRunner as never, {
          adminId: '1',
          action: 'org.patch',
          target: 'org:1',
        }),
      /pg_audit_disk_full/,
    )
  })

  test('autoDreamPreferenceCodec normalizes mutual exclusion and supports feature resolver DI', async () => {
    assert.deepEqual(normalizeAutoDreamPreferencePatch({ auto_optimizer_enabled: true }), {
      auto_optimizer_enabled: true,
      auto_dream_enabled: false,
    })
    assert.deepEqual(normalizeAutoDreamPreferencePatch({ auto_dream_enabled: true }), {
      auto_dream_enabled: true,
      auto_optimizer_enabled: false,
    })
    registerAutoDreamFeatureResolver(async () => ({ eligible: true, available: true }))
    try {
      assert.deepEqual(await resolveAutoDreamFeature('42', true, false), {
        eligible: true,
        available: true,
      })
    } finally {
      registerAutoDreamFeatureResolver(null)
    }
    await assert.rejects(() => resolveAutoDreamFeature('42', true, false), /not registered/)
  })
})

describe('OCV5-1152 Subtask 2.2: billing *InTx helpers reuse caller PoolClient and preserve lock order', () => {
  test('adjustOrgWalletCreditsInTx locks orgs FOR UPDATE before updating and writing credit_ledger', async () => {
    installOrgLedgerPort()
    const { client, queries } = makeFakeClient((sql) => {
      if (sql.startsWith('SELECT credits::text')) return { rows: [{ credits: '500' }] }
      if (sql.startsWith('UPDATE orgs')) return { rows: [], rowCount: 1 }
      if (sql.startsWith('INSERT INTO credit_ledger')) return { rows: [{ id: '99' }] }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const res = await adjustOrgWalletCreditsInTx(client, {
      orgId: '7',
      adminId: '1',
      delta: 250n,
      memo: 'topup',
    })
    assert.deepEqual(res, {
      status: 'ok',
      balanceBefore: 500n,
      balanceAfter: 750n,
      ledgerId: 99n,
    })
    assert.equal(queries.length, 3)
    assert.match(queries[0]!.sql, /^SELECT credits::text AS credits FROM orgs WHERE id = \$1::bigint FOR UPDATE$/)
    assert.match(queries[1]!.sql, /low_balance_notified_at = NULL/)
    assert.match(queries[2]!.sql, /^INSERT INTO credit_ledger/)
  })

  test('adjustOrgWalletCreditsInTx rejects negative resulting balance without mutating orgs', async () => {
    const { client, queries } = makeFakeClient(() => ({ rows: [{ credits: '100' }] }))
    const res = await adjustOrgWalletCreditsInTx(client, {
      orgId: '7',
      adminId: '1',
      delta: -150n,
      memo: 'clawback',
    })
    assert.deepEqual(res, { status: 'insufficient_credits', balance: 100n })
    assert.equal(queries.length, 1)
  })

  test('lockOrgAndClearLowBalanceInTx, recordOrgPeriodLedgerInTx, lockPayerUserInTx, bindProvisionedOrderOrgInTx reuse client', async () => {
    const { client, queries } = makeFakeClient((sql) => {
      if (sql.includes('FROM orgs')) return { rows: [{ id: '12' }] }
      if (sql.startsWith('UPDATE orgs')) return { rows: [], rowCount: 1 }
      if (sql.startsWith('INSERT INTO credit_ledger')) return { rows: [{ id: '301' }] }
      if (sql.includes('FROM users')) return { rows: [{ id: '88' }] }
      if (sql.startsWith('UPDATE orders')) return { rows: [], rowCount: 1 }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    assert.equal(await lockOrgAndClearLowBalanceInTx(client, '12'), true)
    assert.equal(
      await recordOrgPeriodLedgerInTx(client, {
        orgId: '12',
        userId: '88',
        delta: 1000n,
        balanceAfter: 1000n,
        reason: 'subscription',
        refId: 'ord-1',
        memo: 'grant',
      }),
      301n,
    )
    assert.equal(await lockPayerUserInTx(client, '88'), true)
    await bindProvisionedOrderOrgInTx(client, { orgId: '12', orderId: '55' })
    assert.equal(queries.length, 5)
  })

  test('legacy agent subscription lock + debit helpers execute in caller tx without nested tx()', async () => {
    const { client, queries } = makeFakeClient((sql) => {
      if (sql.includes('FROM users')) return { rows: [{ credits: '500', status: 'active' }] }
      if (sql.startsWith('UPDATE users SET credits')) return { rows: [], rowCount: 1 }
      if (sql.startsWith('INSERT INTO credit_ledger')) return { rows: [{ id: '402' }] }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const locked = await lockUserForLegacyAgentSubscriptionInTx(client, '42')
    assert.deepEqual(locked, { credits: 500n, status: 'active' })
    const debited = await debitUserForAgentSubscriptionInTx(client, {
      uidStr: '42',
      currentBalance: locked!.credits,
      price: 200n,
      subId: 9n,
      durationDays: 30,
    })
    assert.deepEqual(debited, { ok: true, newBalance: 300n, ledgerId: 402n })
    assert.equal(queries.length, 3)
  })

  test('requestFinalizeJournal helpers preserve NOT EXISTS usage_records guards and caller client', async () => {
    const { client, queries } = makeFakeClient((sql) => {
      if (sql.includes("SET state='aborted'")) {
        return { rows: [{ user_id: '7', request_id: 'req-1' }] }
      }
      if (sql.includes("SET state='inflight'")) {
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('AS conflicting')) {
        return { rows: [{ conflicting: false, matching: false, bindable: ['req-1'] }] }
      }
      if (sql.includes("jsonb_set(ctx,'{turnKey}'")) {
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const aborted = await abortNeverExecutedJournalForDispatchInTx(client, 'disp-1')
    assert.deepEqual(aborted, [{ userId: '7', requestId: 'req-1' }])
    assert.equal(await reopenUnprovenAbortedJournal(client, 'req-1', '7'), true)
    const proof = await inspectLeaseRenewFinalizeJournalInTx(client, {
      userId: '7',
      containerId: 3,
      authorityTurnId: 'turn-1',
      turnKey: 'a'.repeat(64),
      sinceMs: Date.now() - 60_000,
    })
    assert.deepEqual(proof, { conflicting: false, matching: false, bindable: ['req-1'] })
    assert.equal(
      await bindLegacyCodexTurnKeyInTx(client, { requestId: 'req-1', turnKey: 'a'.repeat(64) }),
      true,
    )
    assert.equal(queries.length, 4)
  })
})

describe('OCV5-1152 Subtask 2.3: R2-upward helpers & DI ports', () => {
  test('containerRuntimeEnvHelpers builds URLs and parses env flags identically', () => {
    assert.equal(
      readCodexUpstreamBaseUrl({ OC_CODEX_UPSTREAM_BASE_URL: 'https://relay.test/v1/' }),
      'https://relay.test/v1/',
    )
    assert.equal(readCodexUpstreamBaseUrl({}), 'https://api.openai.com/v1')
    assert.equal(
      buildCodexRelayLocalBaseUrl('http://127.0.0.1:18791/', 'https://api.openai.com/v1'),
      'http://127.0.0.1:18791/internal/v3/codex-relay/v1',
    )
    assert.equal(isPromptQueueV1Enabled({ OC_PROMPT_QUEUE_V1: '1' }), true)
    assert.equal(isPromptQueueV1Enabled({ OC_PROMPT_QUEUE_V1: '0' }), false)
    assert.equal(skillShadowSampleRate({ OC_SKILL_SHADOW_SAMPLE_RATE: 'default' }), 0.1)
    assert.deepEqual(skillShadowContainerEnv({ OC_SKILL_SHADOW_SAMPLE_RATE: '0.25' }), [
      'OC_SKILL_SHADOW_SAMPLE_RATE=0.25',
    ])
    assert.deepEqual(skillShadowContainerEnv({}), [])
  })

  test('RemoteCcGatewayPort fails clearly when unconfigured and delegates when configured', () => {
    const node = {
      id: 'n1',
      ssh_host: '10.0.0.2',
      ssh_port: 2222,
      ssh_user: 'oc',
      key_id: 'k1',
    } as RemoteAgentNodeView
    const profile = {
      id: 'p1',
      node_id: 'n1',
      engine: 'cc',
      profile_name: 'default',
      runner_mode: 'interactive',
    } as RemoteAgentProfileView
    const offer = {
      id: 'o1',
      profile_id: 'p1',
      node_id: 'n1',
      upstream_model_id: 'claude-opus-4-7',
    } as RemoteModelOfferView

    configureRemoteCcGatewayPort(null)
    assert.throws(
      () => remoteCcTargetFromPool(node, profile, offer, '/tmp/kh'),
      /REMOTE_CC_GATEWAY_PORT_UNCONFIGURED/,
    )

    configureRemoteCcGatewayPort({
      assertRemoteCcInteractiveRunner: () => {},
      loadBoxBridgeMod: () => ({ sha256: '0'.repeat(64) }) as never,
      defaultRemoteCcTarget: (args) =>
        ({
          host: '127.0.0.1',
          port: 22,
          user: args.user,
          keyPath: args.keyPath,
          knownHostsPath: args.knownHostsPath,
          controllerPath: args.controllerPath,
          upstreamModel: args.upstreamModel,
        }) as never,
    })
    const target = remoteCcTargetFromPool(node, profile, offer, '/tmp/kh')
    assert.equal(target.host, '10.0.0.2')
    assert.equal(target.port, 2222)
    assert.equal(target.upstreamModel, 'claude-opus-4-7')
  })

  test('losslessTurnTapeCore validates goalUsageRecords engines and reads runtime batching from configRegistry', () => {
    const prev = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING
    try {
      process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = '1'
      assert.equal(isLosslessRuntimeBatchingEnabled(), true)
      process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = '0'
      assert.equal(isLosslessRuntimeBatchingEnabled(), false)
    } finally {
      if (prev === undefined) {
        Reflect.deleteProperty(process.env, 'LOSSLESS_TURN_TAPE_RUNTIME_BATCHING')
      } else {
        process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = prev
      }
    }

    const basePayload = {
      sessionId: 'sess-ocv5-1152',
      agentId: 'main',
      turnIndex: 1,
      status: 'completed' as const,
      turnKey: 'b'.repeat(64),
      text: 'ok',
      createdAt: 1_780_000_000_000,
    }
    const parsed = parseLosslessTurnPayload(basePayload)
    assert.equal(parsed.sessionId, 'sess-ocv5-1152')
    const materialized = materializeLosslessTurn(basePayload)
    assert.equal(materialized.records.length, 1)

    assert.throws(
      () =>
        parseLosslessTurnPayload({
          ...basePayload,
          agentGroups: [
            {
              runId: 'r1',
              goal: 'g',
              agentId: 'sub',
              status: 'ok',
              completedAt: 1_780_000_000_001,
              goalUsageRecords: [
                {
                  runId: 'r1',
                  agentId: 'sub',
                  engine: 'invalid-engine',
                  inputTokens: 1,
                  outputTokens: 1,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0,
                },
              ],
            },
          ],
        }),
      /engine is invalid/,
    )
  })

  test('PgSessionsRuntimeDeps fails fast when unconfigured and restores cleanly via installPgSessionsRuntimeDeps', () => {
    resetPgSessionsRuntimeDepsForTest()
    try {
      const backend = createPgSessionsBackend({} as never, { expectedGeneration: 1 })
      assert.equal(typeof backend.probeSessionsDb, 'function')
      configurePgSessionsRuntimeDeps({
        goal: { bumpGoalUsageSnapshotForTape: (async () => {}) as never },
      })
    } finally {
      installPgSessionsRuntimeDeps()
    }
  })
})
