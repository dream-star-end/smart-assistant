import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { loadCatalogSnapshot, readSecurityEpoch } from '../billing/modelCatalog.js'
import { query, tx } from '../db/queries.js'
import { useDedicatedTestDatabase } from './helpers/db.js'

const name = 'helium_catalog_test'
const db = useDedicatedTestDatabase(name)
const version = '20261218172705_selfhost_antigravity_helium'
const fenceVersion = '20261218185127_selfhost_inert_catalog_price'
const local = 'antigravity-gemini-helium'
const neon = 'antigravity-gemini-4-neon'

test('OCV5-1385: Helium is inert before activation and does not invent a verified remote offer', async (t) => {
  if (db.skipIfUnavailable(t)) return
  const fixture = async (dir: string, migration = version) =>
    (await readFile(new URL('../db/' + dir + '/' + migration + '.sql', import.meta.url), 'utf8'))
      .replace("'openclaude_v5_selfhost'", "'" + name + "'")
  const sql = await fixture('migrations')
  const apply = () => tx(async (client) => { await client.query(sql) })
  const rows = async (modelId: string) => (await query(
    `SELECT c.entry_id, c.lock_version, state, placement, engine, provider_id, upstream_model_id,
            capability_profile, enabled, visibility, default_effort, input_per_mtok, output_per_mtok
       FROM model_catalog c JOIN model_pricing USING(model_id) WHERE model_id = $1`,
    [modelId],
  )).rows
  // The regular migration run is not on selfhost.
  assert.deepEqual(await rows(local), [])
  const before = await rows(neon)
  const install = await fixture('migrations', fenceVersion)
  const installFence = () => tx(async (client) => { await client.query(install) })
  const seedOther = (slug: string) => tx(async (client) => {
    await client.query(sql.replaceAll(local, slug))
  })

  // Negative control: the old pricing INSERT was the independent second source
  // of 409s, even for an admin-only, disabled and never-routable descriptor.
  const previous = await readSecurityEpoch()
  await seedOther('antigravity-inert-before')
  assert.ok(await readSecurityEpoch() > previous)

  await installFence()
  await installFence()
  const original = await loadCatalogSnapshot()
  await apply()
  await apply()
  const stagedSnapshot = await loadCatalogSnapshot()
  assert.equal(stagedSnapshot.securityEpoch, original.securityEpoch)
  assert.equal(stagedSnapshot.executionRevision, original.executionRevision)
  assert.equal(stagedSnapshot.resolve(local), null)
  const staged = await rows(local)
  assert.equal(staged.length, 1)
  const [c] = staged
  assert.equal(c.state, 'staged')
  assert.equal(c.placement, 'local')
  assert.equal(c.enabled, false)
  assert.equal(c.visibility, 'admin')
  assert.equal(c.engine, 'antigravity')
  assert.equal(c.provider_id, c.engine)
  assert.equal(c.upstream_model_id, 'gemini-helium-high')
  assert.equal(c.default_effort, 'high')
  assert.equal(c.input_per_mtok, before[0].input_per_mtok)
  assert.equal(c.output_per_mtok, before[0].output_per_mtok)
  assert.deepEqual(c.capability_profile.reasoning.supported, ['low', 'medium', 'high', 'xhigh'])
  await query('SELECT fn_model_activate_entry($1, $2, NULL)', [c.entry_id, c.lock_version])
  assert.equal((await rows(local))[0].enabled, true)
  const active = await readSecurityEpoch()
  assert.ok(active > original.securityEpoch, 'activation still fences')
  await query("UPDATE model_pricing SET input_per_mtok = input_per_mtok + 1 WHERE model_id = $1", [local])
  const repriced = await readSecurityEpoch()
  assert.ok(repriced > active, 'price changes still fence')
  await query("UPDATE model_pricing SET visibility = 'hidden' WHERE model_id = $1", [local])
  const restricted = await readSecurityEpoch()
  assert.ok(restricted > repriced, 'visibility changes still fence')
  await query(await fixture('rollbacks'))
  assert.ok(await readSecurityEpoch() > restricted, 'disable still fences')
  await apply()
  assert.equal((await rows(local))[0].state, 'disabled')
  assert.equal((await rows(local))[0].enabled, false)
  assert.deepEqual(await rows(local + '-remote'), [])
  assert.deepEqual(await rows(neon), before)
  await query(await fixture('rollbacks', fenceVersion))
  const rolledBack = await readSecurityEpoch()
  await seedOther('antigravity-inert-after')
  assert.ok(await readSecurityEpoch() > rolledBack, 'rollback restores the legacy trigger')
})
