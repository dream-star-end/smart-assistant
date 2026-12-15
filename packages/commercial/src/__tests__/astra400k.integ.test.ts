import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { query, tx } from '../db/queries.js'
import { useDedicatedTestDatabase } from './helpers/db.js'

const name = 'astra_400k_catalog_test'
const db = useDedicatedTestDatabase(name)
const version = '20261215053000_selfhost_astra_400k'
const base = 'gpt-6.3-astra'
const tier = base + '-400k'

test('400K is opt-in, selfhost-only, OAuth-gated, standard-priced and reversible', async (t) => {
  if (db.skipIfUnavailable(t)) return
  const read = async (dir: string) => {
    const raw = await readFile(new URL('../db/' + dir + '/' + version + '.sql', import.meta.url), 'utf8')
    // Exercise the selfhost branch only inside our dedicated *_test DB.
    return raw.replace("'openclaude_v5_selfhost'", "'" + name + "'")
  }
  const sql = await read('migrations')
  const apply = () => tx(async (client) => { await client.query(sql) })
  const rows = async (id: string) => (await query(
    `SELECT state, enabled, visibility, context_window, upstream_model_id, capability_profile,
            input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok,
            multiplier, default_effort, min_plan_code
       FROM model_catalog JOIN model_pricing USING (model_id) WHERE model_id = $1`, [id],
  )).rows
  // The ordinary migration run in a non-selfhost database must not enroll the offer.
  assert.deepEqual(await rows(tier), [])
  const [standard] = await rows(base)
  const premium = await rows(base + '-1m')
  assert.equal(standard.state, 'active')
  await query("UPDATE account_groups SET enabled = FALSE WHERE provider='codex' AND kind='official_oauth'")
  await assert.rejects(apply(), /requires an enabled ChatGPT OAuth route/)
  assert.deepEqual(await rows(tier), [])
  await query(`WITH g AS (
      INSERT INTO account_groups(label, kind, provider, enabled, priority)
      VALUES ('400K test', 'official_oauth', 'codex', TRUE, 99) RETURNING id
    ) INSERT INTO account_group_models(group_id, model_id) SELECT id, $1 FROM g`, [base])
  await apply()
  await apply()
  const expected = [{ ...standard, context_window: 400000, upstream_model_id: base }]
  assert.deepEqual(await rows(tier), expected)
  await query(await read('rollbacks'))
  assert.equal((await rows(tier))[0].state, 'disabled')
  await apply()
  assert.deepEqual(await rows(tier), expected)
  assert.deepEqual(await rows(base), [standard])
  assert.deepEqual(await rows(base + '-1m'), premium)
})
