import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import type { Pool } from 'pg'
import {
  CatalogConflictError,
  CatalogCutoverRequiredError,
  createStaged,
  disableEntry,
} from '../admin/modelCatalogOps.js'
import type { ModelCatalogCache } from '../billing/modelCatalog.js'
import { peekModelCatalogCache, publishCatalog } from '../configRegistry/catalogPublication.js'
import {
  resetModelCatalogAdminPoolOverride,
  setModelCatalogAdminPoolOverride,
} from '../db/modelCatalogAdmin.js'

const admin = { adminId: 17 }

function installCatalogFixture(
  t: TestContext,
  opts: { cutover?: boolean; failPublish?: boolean } = {},
) {
  const steps: string[] = []
  const previous = peekModelCatalogCache()
  const authority = process.env.OC_MODEL_AUTHORITY
  const client = {
    async query(sql: string, params?: unknown[]) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) steps.push(sql)
      else if (sql.includes('model_authority_deploy_state')) {
        steps.push('cutover')
        return { rowCount: opts.cutover === false ? 0 : 1 }
      } else if (sql.includes('FROM model_catalog WHERE entry_id')) {
        steps.push('read')
        return { rows: [{ state: 'active', lock_version: 2, model_id: 'fixture' }] }
      } else if (sql.includes('fn_model_disable_entry')) {
        assert.deepEqual(params, ['12', 2, '17'])
        steps.push('disable')
      } else if (sql.includes('INSERT INTO admin_audit')) {
        steps.push('audit')
        assert.deepEqual(params?.slice(0, 3), ['17', 'model_catalog.disable', 'model_catalog:12'])
        return { rows: [{ id: '3' }] }
      } else assert.fail('unexpected query')
      return { rows: [] }
    },
    release() {
      steps.push('release')
    },
  }
  setModelCatalogAdminPoolOverride({ connect: async () => client } as unknown as Pool)
  t.after(() => {
    resetModelCatalogAdminPoolOverride()
    publishCatalog(previous)
    if (authority === undefined) Reflect.deleteProperty(process.env, 'OC_MODEL_AUTHORITY')
    else process.env.OC_MODEL_AUTHORITY = authority
  })
  process.env.OC_MODEL_AUTHORITY = '1'
  publishCatalog({
    async rebuildAfterWrite() {
      steps.push('publish')
      if (opts.failPublish) throw new Error('snapshot unavailable')
      return { entries: [] }
    },
  } as unknown as ModelCatalogCache)
  return steps
}

const committed = ['BEGIN', 'cutover', 'read', 'disable', 'audit', 'COMMIT', 'release', 'publish']

test('snapshot is rebuilt only after the guarded write and audit have committed', async (t) => {
  const steps = installCatalogFixture(t)
  await disableEntry('12', 2, admin)
  assert.deepEqual(steps, committed)
})

test('post-commit snapshot failure rejects the operation without retrying the write', async (t) => {
  const steps = installCatalogFixture(t, { failPublish: true })
  await assert.rejects(disableEntry('12', 2, admin), /snapshot unavailable/)
  assert.deepEqual(steps, committed)
})

test('missing cutover marker blocks mutation and cache publication', async (t) => {
  const steps = installCatalogFixture(t, { cutover: false })
  await assert.rejects(disableEntry('12', 2, admin), CatalogCutoverRequiredError)
  assert.deepEqual(steps, ['BEGIN', 'cutover', 'ROLLBACK', 'release'])
})

test('invalid shape fails before opening the transaction; lock conflicts roll back before audit', async (t) => {
  const steps = installCatalogFixture(t)
  await assert.rejects(createStaged({}, admin), /invalid_model_id/)
  assert.deepEqual(steps, [])
  await assert.rejects(disableEntry('12', 1, admin), CatalogConflictError)
  assert.deepEqual(steps, ['BEGIN', 'cutover', 'read', 'ROLLBACK', 'release'])
})
