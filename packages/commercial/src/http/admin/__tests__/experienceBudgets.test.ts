import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { test } from 'node:test'
import {
  EXPERIENCE_DEFAULTS,
  EXPERIENCE_POLICY,
  EXPERIENCE_RUNTIME_KEYS,
  MAX_UPLOAD_FILE_BYTES,
  type ExperienceBudgetSnapshot,
} from '@openclaude/protocol'
import { signAccess } from '../../../auth/jwt.js'
import { createDefaultConfigRegistry } from '../../../configRegistry/index.js'
import { recordExperienceBudgetObservation } from '../../../middleware/experienceBudgetObservation.js'
import { recordLimitHit } from '../../../observability/systemEvalRegistry.js'
import { handleAdminListConfigRegistry } from '../configRegistry.js'
import { buildExperienceBudgetSnapshot } from '../experienceBudgets.js'

test('unified directory links only real policies and keeps unobserved and release-bound rows distinct', () => {
  const registry = createDefaultConfigRegistry({ envProvider: () => ({
    OC_WS_MAX_PER_USER: '32',
    OPENCLAUDE_DELEGATE_MAX_PER_PARENT: '5',
    JWT_SECRET: 'never-export-this-test-value',
  }) })
  const snapshot = buildExperienceBudgetSnapshot(registry, null)
  const rows = new Map(snapshot.rows.map(row => [row.id, row]))
  assert.equal(snapshot.observation, null)
  assert.equal(rows.size, snapshot.rows.length)
  assert.equal(rows.get('ws_max_per_user')?.target, 32)
  assert.equal(rows.get('ws_max_per_user')?.config?.provenance, 'env_fallback')
  assert.equal(rows.get('ws_max_per_user')?.editable, false)
  assert.equal(rows.get('upload.file_bytes')?.target, MAX_UPLOAD_FILE_BYTES)
  assert.equal(rows.get('delegate_max_per_parent')?.target, 5)
  assert.deepEqual(snapshot.rows.filter(r => r.editable).map(r => r.id).sort(),
    [...Object.keys(EXPERIENCE_RUNTIME_KEYS), ...Object.values(EXPERIENCE_POLICY).map(p => p.id)].sort())
  for (const row of snapshot.rows) {
    assert.ok(Number.isSafeInteger(row.defaultValue) && Number.isSafeInteger(row.target))
    assert.ok(row.label && row.description && row.activation && row.unit)
    assert.equal(row.observed, null)
    assert.equal(row.status, row.scope === 'gateway' ? 'unknown' : 'declared')
    if (row.editable) {
      assert.equal(row.config?.tier, 'L2')
      assert.equal(row.config.settingKey, row.id)
      assert.ok(row.min !== undefined && row.max !== undefined && row.min <= row.target && row.target <= row.max)
    }
  }
  for (const item of Object.values(EXPERIENCE_DEFAULTS)) {
    assert.equal(rows.get(item.id)?.target, item.value)
    assert.equal(rows.get(item.id)?.editable, false)
  }
  assert.doesNotMatch(JSON.stringify(snapshot), /JWT_SECRET|never-export-this-test-value/)
})

test('new override and old gateway stay distinguishable; partial observations do not guess defaults', () => {
  const policy = EXPERIENCE_POLICY.toolWarn
  const registry = createDefaultConfigRegistry({ envProvider: () => ({}) })
  registry.applyDbSnapshot(new Map([[policy.id, {
    value: policy.recommended, updatedAt: new Date().toISOString(), updatedBy: '3',
  }]]), 82n)
  const snapshot = buildExperienceBudgetSnapshot(registry, {
    epoch: '81', revision: '0123456789abcdef', observedAt: new Date().toISOString(),
    values: { [policy.id]: policy.value, 'prompt.project_memory_bytes': 8192,
      delegate_review_reserved_slots: 0, delegate_max_concurrent: 6, 'unknown-key': 333 },
  })
  const rows = new Map(snapshot.rows.map(row => [row.id, row]))
  assert.equal(snapshot.epoch, '82')
  assert.equal(snapshot.observation?.epoch, '81')
  assert.equal(rows.get(policy.id)?.target, policy.recommended)
  assert.equal(rows.get(policy.id)?.observed, policy.value)
  assert.equal(rows.get(policy.id)?.config?.provenance, 'db_override')
  assert.equal(rows.get(policy.id)?.status, 'drift')
  assert.equal(rows.get('prompt.project_memory_bytes')?.status, 'drift')
  assert.equal(rows.get('delegate_max_concurrent')?.status, 'match')
  assert.equal(rows.get('delegate_review_reserved_slots')?.observed, 0)
  assert.equal(rows.get('delegate_max_per_parent')?.status, 'unknown')
  assert.ok(!JSON.stringify(snapshot).includes('unknown-key'))
})

async function request(sub: string, role: 'admin' | 'user', query: string) {
  const jwtSecret = 'budget-directory-fixture-only-'.repeat(2)
  const { token } = await signAccess({ sub, role }, jwtSecret)
  const req = {
    url: `/api/admin/config-registry?${query}`,
    method: 'GET', headers: { authorization: `Bearer ${token}` },
  } as IncomingMessage
  const headers = new Map<string, string>()
  let output = ''
  const res = {
    statusCode: 0,
    setHeader(name: string, value: string) { headers.set(name, value) },
    end(body: string) { output = body },
  } as unknown as ServerResponse
  await handleAdminListConfigRegistry(req, res, {} as never, { jwtSecret } as never)
  assert.equal(res.statusCode, 200)
  assert.match(headers.get('Cache-Control') ?? '', /no-store/)
  return JSON.parse(output)
}

test('existing admin endpoint scopes samples by verified subject and preserves the generic catalog', async () => {
  recordExperienceBudgetObservation({ userId: 88, containerId: 7 },
    'v1;17;1234567890abcdef;prompt.project_memory_bytes=8192', Date.now())
  recordLimitHit({ limitId: 'test.known', category: 'test', actionTaken: 'paginate' })
  await assert.rejects(request('88', 'user', 'view=budgets'), /admin role required/)
  const own: ExperienceBudgetSnapshot = await request('88', 'admin', 'view=budgets')
  assert.equal(own.observation?.epoch, '17')
  assert.ok(own.limitHitsTop.some(row => row.limitId === 'test.known'))
  const other = await request('89', 'admin', 'view=budgets&uid=88&role=admin')
  assert.equal(other.observation, null)
  const catalog = await request('88', 'admin', 'tier=L2&q=delegate_max_per_parent')
  assert.equal(catalog.items.length, 1)
  assert.equal(catalog.observation, undefined)
})
