import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { query, tx } from '../db/queries.js'
import { useDedicatedTestDatabase } from './helpers/db.js'

const name = 'helium_catalog_test'
const db = useDedicatedTestDatabase(name)
const version = '20261218172705_selfhost_antigravity_helium'
const local = 'antigravity-gemini-helium'
const neon = 'antigravity-gemini-4-neon'

test('OCV5-1385: Helium is inert before activation and does not invent a verified remote offer', async (t) => {
  if (db.skipIfUnavailable(t)) return
  const fixture = async (dir: string) =>
    (await readFile(new URL('../db/' + dir + '/' + version + '.sql', import.meta.url), 'utf8'))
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
  await apply()
  await apply()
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
  await query(await fixture('rollbacks'))
  await apply()
  assert.equal((await rows(local))[0].state, 'disabled')
  assert.equal((await rows(local))[0].enabled, false)
  assert.deepEqual(await rows(local + '-remote'), [])
  assert.deepEqual(await rows(neon), before)
})
