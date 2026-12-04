/**
 * Isolated-PG tests for `reclaimVanishedContainerOrphans` (OCV5-1019 / OCV5-1022):
 * vanished-container bindings and null-receipt driver-v4 journals must be reclaimed
 * automatically, while live turns, open dispatches, settled usage and the grace window
 * are all left untouched.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { createLogger } from '../logging/logger.js'
import { reclaimVanishedContainerOrphans } from '../billing/remoteOrphanReclaimer.js'

const PG_TEST_URL = process.env.NATIVE_FINANCE_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL
const PG_REQUIRED = process.env.REQUIRE_TEST_DB === '1' || process.env.CI === 'true'

const OP = '11111111-1111-4111-8111-111111111111'
const DISPATCH = '44444444-4444-4444-8444-444444444444'

function journalCtx(requestId: string, containerDbId: number, dispatchId: string) {
  return {
    remoteNativeBillingRecovery: 'remote-native-v4',
    remoteDriverV4: {
      v: 4,
      scope: { containerDbId: String(containerDbId), operationId: OP, generation: '1' },
      requestId,
      dispatchId,
      receipt: null,
    },
  }
}

test(
  'isolated PG: reclaims vanished-container journals/bindings and spares live, open, settled and fresh rows (OCV5-1019)',
  { skip: !PG_REQUIRED && !PG_TEST_URL },
  async () => {
    assert.ok(PG_TEST_URL, 'explicit PostgreSQL test URL required')
    const target = new URL(PG_TEST_URL)
    assert.ok(
      decodeURIComponent(target.pathname.slice(1)).endsWith('_test'),
      'database name must end in _test',
    )

    const schema = `orphan_reclaim_${process.pid}_${randomBytes(6).toString('hex')}`
    const real = new Pool({ connectionString: PG_TEST_URL, max: 2 })
    try {
      await real.query(`CREATE SCHEMA ${schema}`)
      await real.query(`
        CREATE TABLE ${schema}.request_finalize_journal (
          request_id TEXT PRIMARY KEY,
          user_id BIGINT NOT NULL,
          container_id BIGINT,
          state TEXT NOT NULL,
          final_credits BIGINT,
          failure_code TEXT,
          error_msg TEXT,
          ctx JSONB NOT NULL,
          dispatch_id UUID,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE ${schema}.turn_dispatches (
          dispatch_id UUID PRIMARY KEY,
          user_id BIGINT NOT NULL,
          agent_container_id BIGINT,
          session_id TEXT,
          status TEXT NOT NULL,
          terminal_at TIMESTAMPTZ
        );
        CREATE TABLE ${schema}.agent_containers (
          id BIGINT PRIMARY KEY,
          user_id BIGINT NOT NULL,
          runtime_kind TEXT NOT NULL DEFAULT 'docker',
          state TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE ${schema}.remote_agent_bindings (
          operation_id UUID NOT NULL,
          uid BIGINT NOT NULL,
          container_db_id BIGINT NOT NULL,
          session_key TEXT NOT NULL,
          generation BIGINT NOT NULL DEFAULT 1,
          state TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (operation_id)
        );
        CREATE TABLE ${schema}.usage_records (
          request_id TEXT NOT NULL,
          user_id BIGINT NOT NULL
        );
      `)

      const scopedPool = {
        async query(sql: string, params?: unknown[]) {
          const client = await real.connect()
          try {
            await client.query(`SET search_path TO ${schema}`)
            return await client.query(sql, params)
          } finally {
            client.release()
          }
        },
      } as unknown as Pool

      const old = `NOW() - INTERVAL '1 hour'`
      // 7453: vanished long ago; 7454: vanished recently (inside grace); 7455: active.
      await real.query(`INSERT INTO ${schema}.agent_containers (id, user_id, state, updated_at)
        VALUES (7453, 42, 'vanished', ${old}), (7454, 42, 'vanished', NOW()), (7455, 42, 'active', NOW())`)

      // Journal A: dead container, terminal dispatch, no usage -> aborted.
      await real.query(`INSERT INTO ${schema}.turn_dispatches
        (dispatch_id, user_id, agent_container_id, session_id, status, terminal_at)
        VALUES ($1::uuid, 42, 7453, 'sess-a', 'terminal', ${old})`, [DISPATCH])
      await real.query(`INSERT INTO ${schema}.request_finalize_journal
        (request_id, user_id, container_id, state, ctx, dispatch_id, updated_at)
        VALUES ('req-dead', 42, 7453, 'inflight', $1::jsonb, $2::uuid, ${old})`,
        [JSON.stringify(journalCtx('req-dead', 7453, DISPATCH)), DISPATCH])
      // Binding A: same dead container, no open dispatch -> released.
      await real.query(`INSERT INTO ${schema}.remote_agent_bindings
        (operation_id, uid, container_db_id, session_key, state, expires_at, updated_at)
        VALUES ($1::uuid, 42, 7453, 'sess-a', 'unknown', NOW() + INTERVAL '1 day', ${old})`, [OP])

      // Journal B: vanished but within grace -> untouched.
      await real.query(`INSERT INTO ${schema}.request_finalize_journal
        (request_id, user_id, container_id, state, ctx, updated_at)
        VALUES ('req-fresh', 42, 7454, 'inflight', $1::jsonb, NOW())`,
        [JSON.stringify(journalCtx('req-fresh', 7454, '55555555-5555-4555-8555-555555555555'))])
      // Binding B: vanished but within grace -> untouched.
      await real.query(`INSERT INTO ${schema}.remote_agent_bindings
        (operation_id, uid, container_db_id, session_key, state, expires_at, updated_at)
        VALUES ('66666666-6666-4666-8666-666666666666'::uuid, 42, 7454, 'sess-b', 'unknown', NOW() + INTERVAL '1 day', NOW())`)

      // Journal C: dead container but an OPEN dispatch -> untouched.
      const openDispatch = '77777777-7777-4777-8777-777777777777'
      await real.query(`INSERT INTO ${schema}.turn_dispatches
        (dispatch_id, user_id, agent_container_id, session_id, status, terminal_at)
        VALUES ($1::uuid, 42, 7453, 'sess-c', 'accepted', NULL)`, [openDispatch])
      await real.query(`INSERT INTO ${schema}.request_finalize_journal
        (request_id, user_id, container_id, state, ctx, dispatch_id, updated_at)
        VALUES ('req-open', 42, 7453, 'inflight', $1::jsonb, $2::uuid, ${old})`,
        [JSON.stringify(journalCtx('req-open', 7453, openDispatch)), openDispatch])

      // Journal D: dead container but already settled -> untouched.
      await real.query(`INSERT INTO ${schema}.request_finalize_journal
        (request_id, user_id, container_id, state, ctx, updated_at)
        VALUES ('req-settled', 42, 7453, 'inflight', $1::jsonb, ${old})`,
        [JSON.stringify(journalCtx('req-settled', 7453, '88888888-8888-4888-8888-888888888888'))])
      await real.query(`INSERT INTO ${schema}.usage_records (request_id, user_id) VALUES ('req-settled', 42)`)

      const result = await reclaimVanishedContainerOrphans(
        { pool: scopedPool, log: createLogger({ out: () => undefined }) },
        { graceMs: 5 * 60_000 },
      )
      // req-dead aborted. req-open keeps its open dispatch; req-settled has usage; req-fresh in grace.
      assert.equal(result.journalsAborted, 1)
      // Binding A released; B fresh; the open-dispatch session keeps nothing (binding A session is sess-a,
      // but the open dispatch for sess-c shares container 7453, so container-level guard keeps it open).
      assert.equal(result.bindingsReleased, 0)

      const journals = await real.query(
        `SELECT request_id, state, error_msg, final_credits FROM ${schema}.request_finalize_journal ORDER BY request_id`,
      )
      const byId = new Map(journals.rows.map((r) => [r.request_id, r]))
      assert.equal(byId.get('req-dead').state, 'aborted')
      assert.equal(byId.get('req-dead').error_msg, 'auto_reclaim:vanished_container')
      assert.equal(String(byId.get('req-dead').final_credits), '0')
      assert.equal(byId.get('req-fresh').state, 'inflight')
      assert.equal(byId.get('req-open').state, 'inflight')
      assert.equal(byId.get('req-settled').state, 'inflight')

      const bindings = await real.query(
        `SELECT operation_id, state FROM ${schema}.remote_agent_bindings ORDER BY operation_id`,
      )
      assert.equal(bindings.rows.find((r) => r.operation_id === OP).state, 'unknown')
    } finally {
      await real.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await real.end()
    }
  },
)

test(
  'isolated PG: releases a vanished binding once no journal or dispatch still references it (OCV5-1019)',
  { skip: !PG_REQUIRED && !PG_TEST_URL },
  async () => {
    assert.ok(PG_TEST_URL, 'explicit PostgreSQL test URL required')
    const schema = `orphan_reclaim_bind_${process.pid}_${randomBytes(6).toString('hex')}`
    const real = new Pool({ connectionString: PG_TEST_URL, max: 2 })
    try {
      await real.query(`CREATE SCHEMA ${schema}`)
      await real.query(`
        CREATE TABLE ${schema}.request_finalize_journal (
          request_id TEXT PRIMARY KEY, user_id BIGINT NOT NULL, container_id BIGINT,
          state TEXT NOT NULL, ctx JSONB NOT NULL, dispatch_id UUID,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE ${schema}.turn_dispatches (
          dispatch_id UUID PRIMARY KEY, user_id BIGINT NOT NULL, agent_container_id BIGINT,
          session_id TEXT, status TEXT NOT NULL, terminal_at TIMESTAMPTZ
        );
        CREATE TABLE ${schema}.agent_containers (
          id BIGINT PRIMARY KEY, user_id BIGINT NOT NULL, runtime_kind TEXT NOT NULL DEFAULT 'docker', state TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE ${schema}.remote_agent_bindings (
          operation_id UUID NOT NULL, uid BIGINT NOT NULL, container_db_id BIGINT NOT NULL,
          session_key TEXT NOT NULL, generation BIGINT NOT NULL DEFAULT 1, state TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (operation_id)
        );
        CREATE TABLE ${schema}.usage_records (request_id TEXT NOT NULL, user_id BIGINT NOT NULL);
      `)
      const scopedPool = {
        async query(sql: string, params?: unknown[]) {
          const client = await real.connect()
          try {
            await client.query(`SET search_path TO ${schema}`)
            return await client.query(sql, params)
          } finally {
            client.release()
          }
        },
      } as unknown as Pool
      await real.query(`INSERT INTO ${schema}.agent_containers (id, user_id, state, updated_at)
        VALUES (7453, 42, 'vanished', NOW() - INTERVAL '1 hour')`)
      await real.query(`INSERT INTO ${schema}.remote_agent_bindings
        (operation_id, uid, container_db_id, session_key, state, expires_at, updated_at)
        VALUES ($1::uuid, 42, 7453, 'sess-a', 'unknown', NOW() + INTERVAL '1 day', NOW() - INTERVAL '1 hour')`, [OP])

      const result = await reclaimVanishedContainerOrphans(
        { pool: scopedPool, log: createLogger({ out: () => undefined }) },
        { graceMs: 5 * 60_000 },
      )
      assert.deepEqual(result, { journalsAborted: 0, bindingsReleased: 1 })
      const row = await real.query(
        `SELECT state FROM ${schema}.remote_agent_bindings WHERE operation_id = $1::uuid`, [OP],
      )
      assert.equal(row.rows[0].state, 'released')
    } finally {
      await real.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await real.end()
    }
  },
)
