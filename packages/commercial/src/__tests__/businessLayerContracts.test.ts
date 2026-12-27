import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'pg'

import { getResearchConfigPublic as adminRead } from '../admin/researchConfig.js'
import { getResearchConfigPublic } from '../db/researchConfigRead.js'
import type { QueryRunner } from '../db/queries.js'
import { createFlowBilling } from '../flow/billing.js'
import { resolveFlowPricingConfig } from '../flow/protocol.js'
import * as legacyDefaults from '../connectors/defaults/index.js'
import * as legacyOfficial from '../connectors/official/index.js'
import { ConnectorSpec, ConnectorSpecError } from '../connectors/spec/types.js'
import { ConnectorSpec as catalogSpec } from '../plugins/contracts/connectorSchema.js'
import { ConnectorSpecError as catalogError } from '../plugins/contracts/verification.js'
import * as catalogDefaults from '../plugins/contracts/defaults/index.js'
import * as catalogOfficial from '../plugins/contracts/official/index.js'
import { canonicalSha256Hex } from '../plugins/contracts/artifactDigest.js'
import { PreviewTicketPending as wsPending } from '../ws/containerPreviewTickets.js'
import { PreviewTicketPending } from '../types/containerErrors.js'
import { codexBindingAffinityKey as legacyAffinity } from '../runtimeChannel.js'
import { codexBindingAffinityKey } from '../configRegistry/runtimeChannel.js'

test('legacy public imports and the new readers share the same objects', () => {
  assert.equal(adminRead, getResearchConfigPublic)
  assert.equal(legacyAffinity, codexBindingAffinityKey)
  assert.equal(wsPending, PreviewTicketPending)
  assert.equal(ConnectorSpec, catalogSpec)
  assert.equal(ConnectorSpecError, catalogError)
  assert.equal(legacyDefaults.DEFAULT_CONNECTORS, catalogDefaults.DEFAULT_CONNECTORS)
  assert.equal(legacyOfficial.OFFICIAL_MARKET_CONNECTORS, catalogOfficial.OFFICIAL_MARKET_CONNECTORS)
})

test('catalog identity requires the exact registered slug and canonical bytes', () => {
  for (const { spec } of catalogDefaults.DEFAULT_CONNECTORS) {
    const hash = canonicalSha256Hex(spec)
    assert.equal(legacyDefaults.isDefaultConnectorArtifact(spec.id, hash), true)
    assert.equal(catalogDefaults.isDefaultConnectorArtifact(spec.id, canonicalSha256Hex({ ...spec, extra: 1 })), false)
    assert.equal(catalogDefaults.isDefaultConnectorArtifact('other', hash), false)
  }
  for (const { slug, spec } of catalogOfficial.OFFICIAL_MARKET_CONNECTORS) {
    const hash = canonicalSha256Hex(spec)
    assert.equal(legacyOfficial.isOfficialConnectorArtifact(slug, hash), true)
    assert.equal(catalogOfficial.isOfficialConnectorArtifact(slug, canonicalSha256Hex({ ...spec, extra: 1 })), false)
    assert.equal(catalogOfficial.isOfficialConnectorArtifact('other', hash), false)
  }
})

test('public research read exposes only enabled and normalized JSON, and only tolerates the absent table', async () => {
  const runner = (value: unknown) => ({
    async query() {
      if (value instanceof Error) throw value
      return { rows: [value] }
    },
  }) as unknown as QueryRunner
  const row = await adminRead(runner({ enabled: true, config_json: { minicheck: { strict: true } }, private: 'hidden' }))
  assert.deepEqual(Object.keys(row).sort(), ['config', 'enabled'])
  assert.equal(row.config.minicheck.strict, true)
  assert.equal(row.config.minicheck.backend, 'off')
  const failure = (code: string) => runner(Object.assign(new Error('query failed'), { code }))
  assert.equal((await getResearchConfigPublic(failure('42P01'))).enabled, false)
  await assert.rejects(getResearchConfigPublic(failure('08006')), /query failed/)
})

test('Flow binds injected dependencies to the original transaction; failed spend rolls back', async () => {
  const events: string[] = []
  const client = {
    async query(sql: string) {
      events.push(sql.trim().split(' ')[0]!)
      return { rowCount: 1, rows: [] }
    },
    release() { events.push('release') },
  }
  const pool = { async connect() { return client } } as unknown as Pool
  const billing = createFlowBilling(pool, resolveFlowPricingConfig(), {
    spendable: async (userId) => { events.push('balance:' + userId); return 10n },
    resolveOrgBillingContext: async (runner, uid) => {
      assert.equal(runner, client)
      assert.equal(uid, 4n)
      events.push('org')
      return null
    },
    spendTwoBucket: async (runner, input) => {
      assert.equal(runner, client)
      assert.equal(input.amount, 10n)
      events.push('spend')
      throw new Error('spend unavailable')
    },
  })
  await billing.ensureBalance('4', 10n)
  await assert.rejects(billing.settle({
    jobId: 'j', userId: '4', kind: 'image', model: 'm', durationSec: null,
    reportedFlowCredits: null, estimatedFlowCredits: 1, files: [], flowMediaIds: [], flowProjectId: null,
  }), /spend unavailable/)
  assert.deepEqual(events, ['balance:4', 'BEGIN', 'SET', 'UPDATE', 'org', 'spend', 'ROLLBACK', 'release'])
})
