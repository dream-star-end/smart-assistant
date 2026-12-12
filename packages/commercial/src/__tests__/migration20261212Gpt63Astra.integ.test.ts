/**
 * 20261212003000 GPT-6.3 Astra (+1m) onboard and GPT-6.2 Astra (+1m, +remote) retirement
 * while preserving GPT-6.2 Sol (+1m, +remote) and GPT-6 Luna (+1m, +remote).
 *
 * Run through the commercial test mutex, never invoke this file directly:
 * REQUIRE_TEST_DB=1 TEST_DATABASE_URL=postgres://test:test@127.0.0.1:55432/openclaude_test \
 *   bash scripts/test-mutex.sh commercial 'npx tsx --test packages/commercial/src/__tests__/migration20261212Gpt63Astra.integ.test.ts'
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { runMigrations } from '../db/migrate.js'
import { query } from '../db/queries.js'
import { resetTestSchemaForTest, useDedicatedTestDatabase } from './helpers/db.js'

const db = useDedicatedTestDatabase('models_20261212_gpt63_astra_test')
const here = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(here, '../db/migrations')
const targetVersion = '20261212003000_gpt63_astra_onboard_retire_62_astra'
const migrationPath = path.resolve(migrationsDir, `${targetVersion}.sql`)
const rollbackPath = path.resolve(here, `../db/rollbacks/${targetVersion}.sql`)
const metadataPath = path.resolve(here, '../../../../deploy/v5/release-metadata.json')

let preMigrationDirPromise: Promise<string> | null = null
async function migrationsDirBeforeTarget(): Promise<string> {
  if (!preMigrationDirPromise) {
    preMigrationDirPromise = (async () => {
      const out = await mkdtemp(path.join(tmpdir(), 'oc-migrations-before-20261212003000-'))
      const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()
      const kept = files.filter((f) => f < `${targetVersion}.sql`)
      for (const f of kept) {
        await symlink(path.join(migrationsDir, f), path.join(out, f))
      }
      return out
    })()
  }
  return preMigrationDirPromise
}

async function resetAndMigrateBeforeTarget(): Promise<void> {
  await resetTestSchemaForTest()
  const dir = await migrationsDirBeforeTarget()
  await runMigrations({ dir, allowUnmanagedForTest: true, testCatalogMode: 'legacy-subset' })
}

interface ModelRow {
  model_id: string
  engine: string
  provider_id: string
  upstream_model_id: string | null
  context_window: number | null
  capability_profile: {
    ccb?: { capability_zero?: boolean; supports_thinking?: boolean }
    supports_vision?: boolean
    reasoning?: { supported?: string[]; codex_model_default?: string }
  }
  state: string
  placement: string
  pool_auto_disabled: boolean
  entry_id: string
  lock_version: number
  display_name: string
  input_per_mtok: string
  output_per_mtok: string
  cache_read_per_mtok: string
  cache_write_per_mtok: string
  multiplier: string
  enabled: boolean
  visibility: string
  sort_order: number
  default_effort: string | null
  extra_system_prompt: string | null
  min_plan_code: string | null
}

async function fetchModels(ids: string[]): Promise<Map<string, ModelRow>> {
  const res = await query<ModelRow>(
    `SELECT c.model_id, c.engine, c.provider_id, c.upstream_model_id, c.context_window,
            c.capability_profile, c.state, c.placement, c.pool_auto_disabled,
            c.entry_id::text AS entry_id, c.lock_version,
            p.display_name, p.input_per_mtok::text, p.output_per_mtok::text,
            p.cache_read_per_mtok::text, p.cache_write_per_mtok::text,
            p.multiplier::text, p.enabled, p.visibility, p.sort_order,
            p.default_effort, p.extra_system_prompt, p.min_plan_code
       FROM model_catalog c
       JOIN model_pricing p USING (model_id)
      WHERE c.model_id = ANY($1::text[])
        AND c.state <> 'retired'`,
    [ids],
  )
  return new Map(res.rows.map((r) => [r.model_id, r]))
}

async function createUser(email: string): Promise<string> {
  const res = await query<{ id: string }>(
    `INSERT INTO users(email, password_hash, role) VALUES ($1, 'x', 'user') RETURNING id::text AS id`,
    [email],
  )
  return res.rows[0]!.id
}

async function insertSession(id: string, userId: string, model: string, deletedAt: number | null = null): Promise<void> {
  await query(
    `INSERT INTO client_sessions(
       id, user_id, agent_id, title, pinned, created_at, last_at, messages, message_count,
       updated_at, deleted_at, next_seq, archived_through_seq, archived_count, model_id
     ) VALUES ($1, $2, 'main', 'test', 0, 1000, 1000, '[]', 0, 1000, $3, 1, 0, 0, $4)`,
    [id, userId, deletedAt, model],
  )
}

async function seedRemoteModelWithRetiredHistory(
  profileId: string,
  canonical: string,
  upstream: string,
  active: boolean,
): Promise<void> {
  await query(
    `INSERT INTO remote_model_offers(profile_id, upstream_model_id, canonical_model_id, base_display_name, enabled)
     VALUES ($1, $2, $3, $4, TRUE)`,
    [profileId, upstream, canonical, canonical],
  )
  const cap = JSON.stringify({
    ccb: { capability_zero: false, supports_thinking: false },
    supports_vision: true,
    reasoning: { supported: ['low', 'medium', 'high', 'xhigh', 'max'], codex_model_default: 'xhigh' },
  })
  const hist = await query<{ entry_id: string; lock_version: number }>(
    `INSERT INTO model_catalog(model_id, engine, provider_id, placement, upstream_model_id, context_window, capability_profile, capability_schema_version, state)
     VALUES ($1, 'codex', 'codex', 'remote_pool', $2, NULL, $3::jsonb, 1, 'staged')
     RETURNING entry_id::text AS entry_id, lock_version`,
    [canonical, upstream, cap],
  )
  await query(
    `INSERT INTO model_pricing(model_id, display_name, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, multiplier, enabled, sort_order, visibility, default_effort, lock_version)
     VALUES ($1, $2, 598, 3598, 60, 0, 1, FALSE, 110, 'hidden', 'xhigh', 0)`,
    [canonical, `${canonical} 远端`],
  )
  await query('SELECT fn_model_activate_entry($1::bigint, $2::int, NULL)', [hist.rows[0]!.entry_id, hist.rows[0]!.lock_version])
  const histActive = await query<{ lock_version: number }>('SELECT lock_version FROM model_catalog WHERE entry_id = $1::bigint', [hist.rows[0]!.entry_id])
  await query('SELECT fn_model_disable_entry($1::bigint, $2::int, NULL)', [hist.rows[0]!.entry_id, histActive.rows[0]!.lock_version])
  await query('UPDATE model_catalog SET pool_auto_disabled = TRUE WHERE entry_id = $1::bigint', [hist.rows[0]!.entry_id])
  await query(`UPDATE model_catalog SET state = 'retired' WHERE entry_id = $1::bigint`, [hist.rows[0]!.entry_id])

  const ins = await query<{ entry_id: string; lock_version: number }>(
    `INSERT INTO model_catalog(model_id, engine, provider_id, placement, upstream_model_id, context_window, capability_profile, capability_schema_version, state)
     VALUES ($1, 'codex', 'codex', 'remote_pool', $2, NULL, $3::jsonb, 1, 'staged')
     RETURNING entry_id::text AS entry_id, lock_version`,
    [canonical, upstream, cap],
  )
  await query('SELECT fn_model_activate_entry($1::bigint, $2::int, NULL)', [ins.rows[0]!.entry_id, ins.rows[0]!.lock_version])
  if (active) {
    await query(`UPDATE model_pricing SET enabled = TRUE, visibility = 'public', lock_version = lock_version + 1 WHERE model_id = $1`, [canonical])
  } else {
    const cur = await query<{ entry_id: string; lock_version: number }>('SELECT entry_id::text AS entry_id, lock_version FROM model_catalog WHERE entry_id = $1::bigint', [ins.rows[0]!.entry_id])
    await query('SELECT fn_model_disable_entry($1::bigint, $2::int, NULL)', [cur.rows[0]!.entry_id, cur.rows[0]!.lock_version])
    await query('UPDATE model_catalog SET pool_auto_disabled = TRUE WHERE entry_id = $1::bigint', [ins.rows[0]!.entry_id])
  }
}

describe('20261212003000_gpt63_astra_onboard_retire_62_astra', () => {
  test('onboards 6.3 Astra (+1m) at exact parity, remaps pointers, retires 6.2 Astra (+1m, +remote), keeps 6.2 Sol & 6 Luna active, handles retired history, replays cleanly, and rolls back reversibly', async (t) => {
    if (db.skipIfUnavailable(t)) return
    await resetAndMigrateBeforeTarget()

    // Ensure at least one codex account group exists
    const existingCodexGroups = await query<{ id: string }>(
      `SELECT id::text AS id FROM account_groups WHERE provider = 'codex' ORDER BY id LIMIT 1`,
    )
    let codexGroupId: string
    if (existingCodexGroups.rows.length === 0) {
      const grp = await query<{ id: string }>(
        `INSERT INTO account_groups(label, kind, provider) VALUES ('g63', 'official_oauth', 'codex') RETURNING id::text AS id`,
      )
      codexGroupId = grp.rows[0]!.id
      await query(
        `INSERT INTO account_group_models(group_id, model_id) VALUES ($1, 'gpt-6.2-astra'), ($1, 'gpt-6.2-sol') ON CONFLICT DO NOTHING`,
        [codexGroupId],
      )
    } else {
      codexGroupId = existingCodexGroups.rows[0]!.id
      await query(
        `INSERT INTO account_group_models(group_id, model_id) VALUES ($1, 'gpt-6.2-astra'), ($1, 'gpt-6.2-sol') ON CONFLICT DO NOTHING`,
        [codexGroupId],
      )
    }

    // Simulate selfhost public visibility for gpt-6.2-astra + gpt-6.2-sol
    await query(
      `UPDATE model_pricing SET visibility = 'public', lock_version = lock_version + 1
        WHERE model_id IN ('gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-sol', 'gpt-6.2-sol-1m')`,
    )

    const before = await fetchModels(['gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-sol', 'gpt-6.2-sol-1m', 'gpt-6-luna', 'gpt-6-luna-1m'])
    const donor = before.get('gpt-6.2-astra')!
    assert.equal(donor.visibility, 'public')

    const u1 = await createUser('u63-1@test.invalid')
    const u2 = await createUser('u63-2@test.invalid')
    const u3 = await createUser('u63-3@test.invalid')
    await query(
      `INSERT INTO user_preferences(user_id, prefs)
       VALUES ($1, '{"theme":"dark","default_model":"gpt-6.2-astra"}'),
              ($2, '{"default_model":"gpt-6.2-astra-remote"}'),
              ($3, '{"default_model":"gpt-6.2-sol"}')`,
      [u1, u2, u3],
    )

    const container = await query<{ id: string }>('INSERT INTO agent_containers(user_id, secret_hash) VALUES ($1, $2) RETURNING id::text AS id', [u1, Buffer.alloc(32, 1)])
    const cred = await query<{ id: string }>(
      `INSERT INTO api_relay_credentials(group_id, label, base_url, model_provider, api_key_enc, api_key_nonce)
       VALUES ($1, 'relay63', 'https://relay.invalid/v1', 'openai', $2, $3) RETURNING id::text AS id`,
      [codexGroupId, Buffer.alloc(16, 2), Buffer.alloc(12, 3)],
    )
    const node = await query<{ id: string }>(
      `INSERT INTO remote_agent_nodes(label, ssh_host, ssh_user, host_key_fp, key_id, controller_sha256, status)
       VALUES ('node63', 'fixture.invalid', 'box', 'SHA256:f63', 'k63', 'c63', 'active') RETURNING id`,
    )
    const prof = await query<{ id: string }>(
      `INSERT INTO remote_agent_profiles(node_id, engine, profile_name, account_fingerprint, runner_mode)
       VALUES ($1, 'codex', 'p63', 'fp63', 'app-server') RETURNING id`,
      [node.rows[0]!.id],
    )
    await seedRemoteModelWithRetiredHistory(prof.rows[0]!.id, 'gpt-6.2-astra-remote', 'gpt-6.2-astra', true)
    await seedRemoteModelWithRetiredHistory(prof.rows[0]!.id, 'gpt-6.2-sol-remote', 'gpt-6.2-sol', true)

    await insertSession('s-astra', u1, 'gpt-6.2-astra')
    await insertSession('s-astra-1m', u1, 'gpt-6.2-astra-1m')
    await insertSession('s-astra-rem', u2, 'gpt-6.2-astra-remote')
    await insertSession('s-sol', u3, 'gpt-6.2-sol')
    await insertSession('s-sol-1m', u3, 'gpt-6.2-sol-1m')
    await insertSession('s-sol-rem', u3, 'gpt-6.2-sol-remote')
    await insertSession('s-deleted', u1, 'gpt-6.2-astra', 2000)

    for (const [idx, modelId] of ['gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote', 'gpt-6.2-sol'].entries()) {
      await query(
        `INSERT INTO codex_route_contexts(token_hash, container_id, user_id, model_id, group_id, credential_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW() + interval '1 hour')`,
        [String(idx + 1).repeat(64), container.rows[0]!.id, u1, modelId, codexGroupId, cred.rows[0]!.id],
      )
    }

    const epochBefore = BigInt((await query<{ epoch: string }>('SELECT epoch::text AS epoch FROM model_security_epoch')).rows[0]!.epoch)
    const applied = await runMigrations()
    assert.deepEqual(applied.applied, [targetVersion])

    const after = await fetchModels([
      'gpt-6.3-astra', 'gpt-6.3-astra-1m',
      'gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote',
      'gpt-6.2-sol', 'gpt-6.2-sol-1m', 'gpt-6.2-sol-remote',
      'gpt-6-luna', 'gpt-6-luna-1m',
    ])

    // Verify 6.3 Astra & 6.3 Astra 1M exact parity
    for (const [id, exp] of [
      ['gpt-6.3-astra', { upstream: null, ctx: null, inP: '598', outP: '3598', crP: '60', cwP: '0' }],
      ['gpt-6.3-astra-1m', { upstream: 'gpt-6.3-astra', ctx: 1_000_000, inP: '897', outP: '5397', crP: '90', cwP: '0' }],
    ] as const) {
      const row = after.get(id)!
      assert.equal(row.state, 'active', id)
      assert.equal(row.enabled, true, id)
      assert.equal(row.visibility, 'public', id)
      assert.equal(row.multiplier, '1.000', id)
      assert.equal(row.sort_order, 109, id)
      assert.equal(row.display_name, 'GPT-6.3-Astra', id)
      assert.equal(row.upstream_model_id, exp.upstream, id)
      assert.equal(row.context_window, exp.ctx, id)
      assert.equal(row.input_per_mtok, exp.inP, id)
      assert.equal(row.output_per_mtok, exp.outP, id)
      assert.equal(row.cache_read_per_mtok, exp.crP, id)
      assert.equal(row.cache_write_per_mtok, exp.cwP, id)
      assert.equal(row.default_effort, 'xhigh', id)
      assert.equal(row.extra_system_prompt, donor.extra_system_prompt, id)
      assert.equal(row.min_plan_code, donor.min_plan_code, id)
      assert.equal(row.capability_profile.supports_vision, true, id)
      assert.deepEqual(row.capability_profile.reasoning, {
        supported: ['low', 'medium', 'high', 'xhigh', 'max'],
        codex_model_default: 'xhigh',
      })
    }

    // Verify 6.2 Astra (+1m, +remote) are disabled & hidden
    for (const retired of ['gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6.2-astra-remote']) {
      const row = after.get(retired)!
      assert.equal(row.state, 'disabled', retired)
      assert.equal(row.enabled, false, retired)
      assert.equal(row.visibility, 'hidden', retired)
      assert.equal(row.pool_auto_disabled, false, retired)
    }

    // Verify 6.2 Sol (+1m, +remote) & 6 Luna remain active
    assert.equal(after.get('gpt-6.2-sol')!.state, 'active')
    assert.equal(after.get('gpt-6.2-sol')!.visibility, 'public')
    assert.equal(after.get('gpt-6.2-sol-1m')!.state, 'active')
    assert.equal(after.get('gpt-6.2-sol-remote')!.state, 'active')
    assert.equal(after.get('gpt-6-luna')!.state, before.get('gpt-6-luna')!.state)

    // Verify remote_model_offers
    const offers = await query<{ canonical_model_id: string; enabled: boolean }>(
      'SELECT canonical_model_id, enabled FROM remote_model_offers ORDER BY canonical_model_id',
    )
    assert.deepEqual(offers.rows, [
      { canonical_model_id: 'gpt-6.2-astra-remote', enabled: false },
      { canonical_model_id: 'gpt-6.2-sol-remote', enabled: true },
    ])

    // Verify pointer remaps
    const sessions = await query<{ id: string; model_id: string }>('SELECT id, model_id FROM client_sessions ORDER BY id')
    assert.deepEqual(sessions.rows, [
      { id: 's-astra', model_id: 'gpt-6.3-astra' },
      { id: 's-astra-1m', model_id: 'gpt-6.3-astra-1m' },
      { id: 's-astra-rem', model_id: 'gpt-6.3-astra' },
      { id: 's-deleted', model_id: 'gpt-6.2-astra' },
      { id: 's-sol', model_id: 'gpt-6.2-sol' },
      { id: 's-sol-1m', model_id: 'gpt-6.2-sol-1m' },
      { id: 's-sol-rem', model_id: 'gpt-6.2-sol-remote' },
    ])

    const routes = await query<{ token_hash: string; model_id: string }>('SELECT token_hash, model_id FROM codex_route_contexts ORDER BY token_hash')
    assert.deepEqual(routes.rows.map((r) => r.model_id), ['gpt-6.3-astra', 'gpt-6.3-astra-1m', 'gpt-6.3-astra', 'gpt-6.2-sol'])

    const prefs = await query<{ default_model: string }>(`SELECT prefs->>'default_model' AS default_model FROM user_preferences ORDER BY user_id`)
    assert.deepEqual(prefs.rows.map((r) => r.default_model), ['gpt-6.3-astra', 'gpt-6.3-astra', 'gpt-6.2-sol'])

    // Verify group bindings (6.3-astra bound, 6.2-sol preserved, 6.3-astra-1m & 6.2-astra* absent)
    const groups = await query<{ model_id: string; count: string }>(
      `SELECT model_id, count(*)::text AS count FROM account_group_models
        WHERE model_id LIKE 'gpt-6%' GROUP BY model_id ORDER BY model_id`,
    )
    const groupCounts = new Map(groups.rows.map((r) => [r.model_id, Number(r.count)]))
    assert.ok((groupCounts.get('gpt-6.3-astra') ?? 0) >= 1)
    assert.ok((groupCounts.get('gpt-6.2-sol') ?? 0) >= 1)
    for (const absent of ['gpt-6.3-astra-1m', 'gpt-6.2-astra', 'gpt-6.2-astra-1m']) {
      assert.equal(groupCounts.get(absent) ?? 0, 0, absent)
    }

    // Verify runtime requirement & disable guard
    const reqs = await query<{ model_id: string }>(`SELECT model_id FROM model_runtime_requirements WHERE requirement = 'default_codex_engine'`)
    assert.deepEqual(reqs.rows, [{ model_id: 'gpt-6.3-astra' }])

    const astra63 = after.get('gpt-6.3-astra')!
    await assert.rejects(async () => query('SELECT fn_model_disable_entry($1::bigint, $2::int, NULL)', [astra63.entry_id, astra63.lock_version]))

    const epochAfter = BigInt((await query<{ epoch: string }>('SELECT epoch::text AS epoch FROM model_security_epoch')).rows[0]!.epoch)
    assert.ok(epochAfter > epochBefore)

    // Verify immutable retired history row was preserved untouched
    const retiredHistory = await query<{ model_id: string; state: string; pool_auto_disabled: boolean }>(
      `SELECT model_id, state, pool_auto_disabled FROM model_catalog
        WHERE model_id = 'gpt-6.2-astra-remote' AND state = 'retired'`,
    )
    assert.deepEqual(retiredHistory.rows, [
      { model_id: 'gpt-6.2-astra-remote', state: 'retired', pool_auto_disabled: true },
    ])

    // Verify idempotent replay
    await query(await readFile(migrationPath, 'utf8'))
    const replayAfter = await fetchModels(['gpt-6.3-astra', 'gpt-6.3-astra-1m', 'gpt-6.2-astra', 'gpt-6.2-sol'])
    assert.equal(replayAfter.get('gpt-6.3-astra')!.state, 'active')
    assert.equal(replayAfter.get('gpt-6.3-astra')!.visibility, 'public')
    assert.equal(replayAfter.get('gpt-6.2-astra')!.state, 'disabled')
    assert.equal(replayAfter.get('gpt-6.2-sol')!.state, 'active')

    // Verify rollback restores 6.2-astra, disables 6.3-astra, and allows clean re-apply
    await query(await readFile(rollbackPath, 'utf8'))
    const afterRollback = await fetchModels(['gpt-6.3-astra', 'gpt-6.3-astra-1m', 'gpt-6.2-astra', 'gpt-6.2-astra-1m'])
    assert.equal(afterRollback.get('gpt-6.2-astra')!.state, 'active')
    assert.equal(afterRollback.get('gpt-6.2-astra')!.visibility, 'public')
    assert.equal(afterRollback.get('gpt-6.2-astra-1m')!.state, 'active')
    assert.equal(afterRollback.get('gpt-6.3-astra')!.state, 'disabled')
    assert.equal(afterRollback.get('gpt-6.3-astra')!.visibility, 'hidden')
    assert.equal(afterRollback.get('gpt-6.3-astra-1m')!.state, 'disabled')

    const reqsRollback = await query<{ model_id: string }>(`SELECT model_id FROM model_runtime_requirements WHERE requirement = 'default_codex_engine'`)
    assert.deepEqual(reqsRollback.rows, [{ model_id: 'gpt-6.2-astra' }])

    // Re-apply after rollback must succeed cleanly
    const reapplied = await runMigrations()
    assert.deepEqual(reapplied.applied, [targetVersion])
    const afterReapply = await fetchModels(['gpt-6.3-astra', 'gpt-6.3-astra-1m', 'gpt-6.2-astra'])
    assert.equal(afterReapply.get('gpt-6.3-astra')!.state, 'active')
    assert.equal(afterReapply.get('gpt-6.3-astra')!.visibility, 'public')
    assert.equal(afterReapply.get('gpt-6.3-astra-1m')!.state, 'active')
    assert.equal(afterReapply.get('gpt-6.2-astra')!.state, 'disabled')
  })

  test('commercial single-trunk mode: inherits admin visibility from donor gpt-6.2-astra and replays idempotently', async (t) => {
    if (db.skipIfUnavailable(t)) return
    await resetAndMigrateBeforeTarget()

    // Commercial DB has gpt-6.2-astra with visibility='admin' from 0343
    const before = await fetchModels(['gpt-6.2-astra'])
    assert.equal(before.get('gpt-6.2-astra')!.visibility, 'admin')

    const applied = await runMigrations()
    assert.deepEqual(applied.applied, [targetVersion])

    const after = await fetchModels(['gpt-6.3-astra', 'gpt-6.3-astra-1m', 'gpt-6.2-astra'])
    assert.equal(after.get('gpt-6.3-astra')!.state, 'active')
    assert.equal(after.get('gpt-6.3-astra')!.visibility, 'admin')
    assert.equal(after.get('gpt-6.3-astra-1m')!.state, 'active')
    assert.equal(after.get('gpt-6.3-astra-1m')!.visibility, 'admin')
    assert.equal(after.get('gpt-6.2-astra')!.state, 'disabled')
    assert.equal(after.get('gpt-6.2-astra')!.visibility, 'hidden')

    // Replay must preserve admin visibility
    await query(await readFile(migrationPath, 'utf8'))
    const replay = await fetchModels(['gpt-6.3-astra', 'gpt-6.3-astra-1m'])
    assert.equal(replay.get('gpt-6.3-astra')!.visibility, 'admin')
    assert.equal(replay.get('gpt-6.3-astra-1m')!.visibility, 'admin')
  })

  test('refuses drifted pre-existing GPT-6.3 Astra row and rolls back atomically', async (t) => {
    if (db.skipIfUnavailable(t)) return
    await resetAndMigrateBeforeTarget()
    const cap = JSON.stringify({
      ccb: { capability_zero: false, supports_thinking: false },
      supports_vision: true,
      reasoning: { supported: ['low', 'medium', 'high', 'xhigh', 'max'], codex_model_default: 'xhigh' },
    })
    const ins = await query<{ entry_id: string; lock_version: number }>(
      `INSERT INTO model_catalog(model_id, engine, provider_id, upstream_model_id, context_window, capability_profile, capability_schema_version, state)
       VALUES ('gpt-6.3-astra', 'codex', 'codex', NULL, NULL, $1::jsonb, 1, 'staged')
       RETURNING entry_id::text AS entry_id, lock_version`,
      [cap],
    )
    await query(
      `INSERT INTO model_pricing(model_id, display_name, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, multiplier, enabled, sort_order, visibility, default_effort, lock_version)
       VALUES ('gpt-6.3-astra', 'GPT-6.3-Astra', 999, 3598, 60, 0, 1, FALSE, 109, 'public', 'xhigh', 0)`,
    )
    await query('SELECT fn_model_activate_entry($1::bigint, $2::int, NULL)', [ins.rows[0]!.entry_id, ins.rows[0]!.lock_version])

    await assert.rejects(async () => runMigrations(), /20261212003000 refuses drifted gpt-6\.3-astra row/)
    const legacy = await fetchModels(['gpt-6.2-astra'])
    assert.equal(legacy.get('gpt-6.2-astra')!.state, 'active')
  })

  test('is registered in release metadata after 20261211160000_site_db_pool', async () => {
    const meta = JSON.parse(await readFile(metadataPath, 'utf8')) as { requiredMigrations: string[] }
    const idx = meta.requiredMigrations.indexOf(targetVersion)
    assert.ok(idx > 0)
    assert.equal(meta.requiredMigrations[idx - 1], '20261211160000_site_db_pool')
  })
})
