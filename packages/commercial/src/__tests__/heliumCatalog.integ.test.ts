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

test('OCV5-1390: scopes are complete across coalesced bumps, revocation dominates and rollback fences', async t => {
  if (db.skipIfUnavailable(t)) return
  const version = '20261219020800_selfhost_remote_lease_scope'
  const fixture = async (dir: string, migration: string) =>
    (await readFile(new URL('../db/' + dir + '/' + migration + '.sql', import.meta.url), 'utf8'))
      .replace("'openclaude_v5_selfhost'", "'" + name + "'")
  const price = await fixture('migrations', fenceVersion)
  const install = await fixture('migrations', version)
  await tx(async client => {
    await client.query(price)
    await client.query(install)
    await client.query(install)
  })
  const lastScope = () => query(
    'SELECT models FROM remote_lease_epoch_scope WHERE epoch=(SELECT epoch FROM model_security_epoch WHERE id)',
  ).then(r => r.rows[0]?.models)
  const bump = 'SELECT fn_model_security_epoch_bump()'
  const reprice = 'UPDATE model_pricing SET input_per_mtok=input_per_mtok+1 WHERE model_id=$1'
  const other = 'antigravity-inert-before'
  // Local fixtures for isolated --test-name-pattern runs.
  const seed = await fixture('migrations', '20261218172705_selfhost_antigravity_helium')
  const start = await readSecurityEpoch()
  await tx(async client => {
    await client.query(seed.replaceAll(local, other))
    await client.query(seed)
  })
  assert.equal(await readSecurityEpoch(), start)
  await tx(async client => {
    await client.query(reprice, [other])
    await client.query(reprice, [local])
    await client.query(reprice, [other])
  })
  assert.equal(await readSecurityEpoch(), start + 1n)
  assert.deepEqual((await lastScope()).sort(), [local, other].sort())
  for (const first of [false, true]) {
    await tx(async client => {
      if (first) await client.query(bump)
      await client.query(reprice, [other])
      if (!first) await client.query(bump)
    })
    assert.equal(await lastScope(), null)
  }
  const staged = (await query("SELECT entry_id,lock_version FROM model_catalog WHERE model_id=$1 AND state='staged'", [other])).rows[0]
  await query('SELECT fn_model_activate_entry($1,$2,NULL)', [staged.entry_id, staged.lock_version])
  assert.deepEqual(await lastScope(), [other])
  const beforeRollback = await readSecurityEpoch()
  await query(await fixture('rollbacks', version))
  assert.ok(await readSecurityEpoch() > beforeRollback)
  assert.equal(await lastScope(), undefined)
})

test('OCV5-1397: Helium public promotion promotes local+remote on selfhost, stays inert on commercial, and rolls back symmetrically', async t => {
  if (db.skipIfUnavailable(t)) return
  const promoVersion = '20261219063000_selfhost_antigravity_helium_public'
  const remote = local + '-remote'
  const rawSql = (dir: string, migration: string) =>
    readFile(new URL('../db/' + dir + '/' + migration + '.sql', import.meta.url), 'utf8')
  const selfhostSql = async (dir: string, migration: string) =>
    (await rawSql(dir, migration)).replace("'openclaude_v5_selfhost'", "'" + name + "'")
  const pricingRow = async (modelId: string) => (await query(
    `SELECT model_id, visibility, lock_version, enabled FROM model_pricing WHERE model_id = $1`,
    [modelId],
  )).rows[0]

  // Self-contained setup for both full-file and --test-name-pattern isolated runs:
  // replay the historical OCV5-1385 migration (untouched) and seed the remote twin as admin.
  await tx(async client => {
    await client.query(await selfhostSql('migrations', version))
  })
  await query(
    `UPDATE model_pricing SET visibility = 'admin' WHERE model_id = $1 AND visibility <> 'admin'`,
    [local],
  )
  await query(
    `INSERT INTO model_pricing(model_id, display_name, input_per_mtok, output_per_mtok,
       cache_read_per_mtok, cache_write_per_mtok, multiplier, enabled, sort_order, visibility,
       default_effort, lock_version, min_plan_code)
     SELECT $2, 'Gemini Helium 远端', input_per_mtok, output_per_mtok,
            cache_read_per_mtok, cache_write_per_mtok, multiplier, TRUE, sort_order, 'admin',
            default_effort, 0, min_plan_code
       FROM model_pricing WHERE model_id = $1
     ON CONFLICT (model_id) DO UPDATE SET visibility = 'admin', enabled = TRUE`,
    [local, remote],
  )

  const neonBefore = await pricingRow(neon)
  const localBefore = await pricingRow(local)
  const remoteBefore = await pricingRow(remote)
  assert.equal(localBefore.visibility, 'admin')
  assert.equal(remoteBefore.visibility, 'admin')

  // Commercial / non-selfhost DB guard: unmodified SQL must be a strict no-op.
  const epochBeforeCommercial = await readSecurityEpoch()
  await tx(async client => {
    await client.query(await rawSql('migrations', promoVersion))
  })
  assert.deepEqual(await pricingRow(local), localBefore)
  assert.deepEqual(await pricingRow(remote), remoteBefore)
  assert.equal(await readSecurityEpoch(), epochBeforeCommercial)

  // Selfhost promotion: old migration + new migration promotes both local and remote to public.
  const promote = await selfhostSql('migrations', promoVersion)
  await tx(async client => {
    await client.query(promote)
    await client.query(
      `INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [promoVersion],
    )
  })
  const localPublic = await pricingRow(local)
  const remotePublic = await pricingRow(remote)
  assert.equal(localPublic.visibility, 'public')
  assert.equal(remotePublic.visibility, 'public')
  assert.equal(localPublic.lock_version, localBefore.lock_version + 1)
  assert.equal(remotePublic.lock_version, remoteBefore.lock_version + 1)
  const epochAfterPromote = await readSecurityEpoch()
  assert.ok(epochAfterPromote > epochBeforeCommercial, 'visibility promotion fences security epoch')
  assert.deepEqual(await pricingRow(neon), neonBefore)

  // Idempotent replay: second run touches 0 rows and keeps lock_version + security_epoch stable.
  await tx(async client => {
    await client.query(promote)
  })
  assert.deepEqual(await pricingRow(local), localPublic)
  assert.deepEqual(await pricingRow(remote), remotePublic)
  assert.equal(await readSecurityEpoch(), epochAfterPromote)

  // Operator override guard: hidden rows are never forced back to public.
  await query(`UPDATE model_pricing SET visibility = 'hidden' WHERE model_id = $1`, [remote])
  await tx(async client => {
    await client.query(promote)
  })
  assert.equal((await pricingRow(remote)).visibility, 'hidden')
  await query(`UPDATE model_pricing SET visibility = 'public' WHERE model_id = $1`, [remote])
  const remotePreRollback = await pricingRow(remote)

  // Commercial rollback guard: unmodified rollback SQL leaves selfhost rows intact.
  const rollbackRaw = await rawSql('rollbacks', promoVersion)
  await query(rollbackRaw)
  assert.equal((await pricingRow(local)).visibility, 'public')
  assert.equal((await pricingRow(remote)).visibility, 'public')

  // Selfhost rollback: reverts both local and remote back to admin and removes schema_migrations row.
  await query(
    `INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [promoVersion],
  )
  const rollbackSelfhost = await selfhostSql('rollbacks', promoVersion)
  await query(rollbackSelfhost)
  const localReverted = await pricingRow(local)
  const remoteReverted = await pricingRow(remote)
  assert.equal(localReverted.visibility, 'admin')
  assert.equal(remoteReverted.visibility, 'admin')
  assert.equal(localReverted.lock_version, localPublic.lock_version + 1)
  assert.equal(remoteReverted.lock_version, remotePreRollback.lock_version + 1)
  assert.equal(
    (await query(`SELECT 1 FROM schema_migrations WHERE version = $1`, [promoVersion])).rows.length,
    0,
  )
  assert.deepEqual(await pricingRow(neon), neonBefore)

  // Rollback replay is idempotent.
  await query(rollbackSelfhost)
  assert.deepEqual(await pricingRow(local), localReverted)
  assert.deepEqual(await pricingRow(remote), remoteReverted)
})
