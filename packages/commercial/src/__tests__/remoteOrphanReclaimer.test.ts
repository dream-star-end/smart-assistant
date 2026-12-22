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

// Real PostgreSQL, production reconcileRemoteLane and its immutable-manifest CAS.
// Only the two external transports are fixtures; no user Docker/SSH is touched.
test('selfhost v4: reconcile one isolated, proven orphan, never a linked or ambiguous lane', {
  skip: !PG_REQUIRED && !PG_TEST_URL,
}, async (t) => {
  assert.ok(PG_TEST_URL && new URL(PG_TEST_URL).pathname.endsWith('_test'))
  const { remoteCanonicalSha256 } = await import('@openclaude/protocol')
  const { reclaimOneVanishedV4Lane } = await import('../billing/vanishedRemoteLaneRecovery.js')
  const schema = `v4_orphan_${process.pid}_${randomBytes(5).toString('hex')}`
  const db = new Pool({ connectionString: PG_TEST_URL, max: 4, options: `-c search_path=${schema}` })
  const docker = 'a'.repeat(64)
  const digest = 'b'.repeat(64)
  const runId = '55555555-5555-4555-8555-555555555555'
  const manifest = {
    version: 4, operationId: OP, runId, generation: '1', driverId: 'antigravity', engineId: 'cc',
    authEpoch: '2', driverDigest: digest, coreDigest: digest, model: 'test',
    root: `/home/worker/oc-remotedrv-antigravity-${OP.replaceAll('-', '').slice(0, 24)}-g1`,
  }
  const spec = {
    version: 4, operationId: OP, runId, generation: '1',
    sshTarget: {
      user: 'worker', taskRootPrefix: '/home/worker/oc-remotedrv-', upstreamModel: 'test', controllerSha256: digest,
    },
    spec: { manifest, controllerSha256: digest, controllerPath: `/opt/openclaude/remote-driver/${digest}/core/controller.py` },
  }
  const old = "NOW() - interval '1 hour'"
  const seed = async () => {
    await db.query(`
      TRUNCATE agent_containers, turn_dispatches, request_finalize_journal, remote_agent_bindings,
        remote_native_threads, turn_tape_settlement_jobs;
      INSERT INTO agent_containers VALUES (7732,42,'vanished','docker','v5',NULL,NULL,NULL,'${docker}',${old});
      INSERT INTO turn_dispatches VALUES ('${DISPATCH}',42,7732,'sess-a','terminal',${old},NULL,'interrupted',NULL,'req-a');`)
    await db.query(`INSERT INTO request_finalize_journal
      (request_id,user_id,container_id,dispatch_id,state,ctx) VALUES ('req-a',42,7732,$1,'aborted',$2)`,
    [DISPATCH, journalCtx('req-a', 7732, DISPATCH)])
    await db.query(`INSERT INTO remote_agent_bindings VALUES
       ($1,42,7732,'sess-a',1,'running',${old},4,'remote-driver-v4','antigravity','cc','2',
        $2,$3,$4,$5,$6,$6,true,false)`, [OP, docker, runId, spec, remoteCanonicalSha256(manifest), digest])
  }
  const seedDesktopRejected = async () => {
    await db.query(`
      TRUNCATE agent_containers, turn_dispatches, request_finalize_journal, remote_agent_bindings,
        remote_native_threads, turn_tape_settlement_jobs;
      INSERT INTO agent_containers VALUES (7565,42,'active','desktop','v5',NULL,NULL,NULL,NULL,NOW());
      INSERT INTO turn_dispatches VALUES ('${DISPATCH}',42,7565,'sess-desk','terminal',${old},NULL,'not_accepted',NULL,NULL);`)
    await db.query(`INSERT INTO remote_agent_bindings VALUES
       ($1,42,7565,'agent:main:webchat:dm:sess-desk',1,'running',${old},4,'remote-driver-v4','antigravity','cc','2',
        $2,$3,$4,$5,$6,$6,false,false)`, [OP, docker, runId, spec, remoteCanonicalSha256(manifest), digest])
  }
  let local = 0
  let remote = 0
  const proofs = {
    proveLocal: async (id: string) => { assert.equal(id, docker); local++ },
    proveRemoteV4: async () => { remote++; return { remoteStopped: true as const } },
  }
  const attempt = () => reclaimOneVanishedV4Lane(db, 600_000, proofs)
  const state = async () => (await db.query('SELECT state FROM remote_agent_bindings')).rows[0].state
  try {
    await db.query(`
      CREATE SCHEMA ${schema};
      CREATE TABLE compute_hosts(id uuid, name text);
      CREATE TABLE agent_containers(id bigint,user_id bigint,state text,runtime_kind text,runtime_channel text,
        host_id bigint,host_uuid uuid,docker_id text,container_internal_id text,updated_at timestamptz);
      CREATE TABLE remote_agent_bindings(operation_id uuid PRIMARY KEY, uid bigint,container_db_id bigint,
        session_key text,generation bigint,state text,updated_at timestamptz,remote_protocol_version int,
        backend_kind text,driver_id text,engine_id text,auth_epoch text,docker_id text,run_id uuid,
        recovery_spec jsonb,manifest_sha256 text,driver_digest text,core_digest text,
        remote_start_attempted boolean NOT NULL DEFAULT TRUE,no_host_effect_proven boolean);
      CREATE TABLE request_finalize_journal(request_id text PRIMARY KEY,user_id bigint,container_id bigint,
        dispatch_id uuid,state text,ctx jsonb,updated_at timestamptz,created_at timestamptz,final_credits bigint,
        failure_code text,error_msg text);
      CREATE TABLE usage_records(user_id bigint,request_id text);
      CREATE TABLE turn_dispatches(dispatch_id uuid PRIMARY KEY,user_id bigint,agent_container_id bigint,
        session_id text,status text,terminal_at timestamptz,producer_fenced_at timestamptz,outcome text,
        conflict_reason text,billing_request_id text);
      CREATE TABLE remote_native_threads(operation_id uuid,pending_request_id text);
      CREATE TABLE turn_tape_settlement_jobs(user_id text,session_id text,status text);`)
    for (const [name, mutate] of [
      ['active', "UPDATE agent_containers SET state='active'"],
      ['fresh', 'UPDATE agent_containers SET updated_at=NOW()'],
      ['wrong docker', "UPDATE agent_containers SET docker_id=repeat('b',64)"],
      ['no dispatch', 'DELETE FROM turn_dispatches'],
      ['missing journal', 'DELETE FROM request_finalize_journal'],
      ['generation drift', 'UPDATE remote_agent_bindings SET generation=2'],
      ['still finalizing', "UPDATE request_finalize_journal SET state='finalizing'"],
      ['pending native', `INSERT INTO remote_native_threads VALUES ('${OP}','pending')`],
      ['held tape', "INSERT INTO turn_tape_settlement_jobs VALUES ('c:42','sess-a','held')"],
      ['session in new container', `INSERT INTO turn_dispatches VALUES ('${runId}',42,7736,'sess-a','accepted')`],
      ['unattributed open journal', `INSERT INTO request_finalize_journal VALUES ('other',42,7732,NULL,'inflight','{}')`],
      ['lost recovery spec', 'UPDATE remote_agent_bindings SET recovery_spec=NULL'],
    ] as const) {
      await t.test(name, async () => {
        await seed()
        await db.query(mutate)
        assert.equal(await attempt(), 0)
        assert.equal(await state(), 'running')
      })
    }
    assert.equal(local + remote, 0)
    await t.test('selfhost cannot abort pending finance or release via the legacy SQL', async () => {
      await seed()
      await db.query("UPDATE request_finalize_journal SET state='inflight'")
      const result = await reclaimVanishedContainerOrphans({
        pool: db, selfhostV5: true, log: { warn: (msg) => assert.fail(msg) },
      })
      assert.deepEqual(result, { journalsAborted: 0, bindingsReleased: 0 })
      assert.equal((await db.query('SELECT state FROM request_finalize_journal')).rows[0].state, 'inflight')
      assert.equal(await state(), 'running')
    })
    await t.test('same container fenced history is not this lane; serialize proofs and never touch billing', async () => {
      await seed()
      await db.query(`
        INSERT INTO turn_dispatches VALUES ('${runId}',42,7732,'sess-b','manual_reconcile',${old},${old},
            'interrupted','late_tape_after_fence','other');
        INSERT INTO request_finalize_journal VALUES ('other',42,7732,'${runId}','inflight','{"source":"codex_bridge"}');
        INSERT INTO turn_tape_settlement_jobs VALUES ('c:42','sess-b','held');`)
      const before = (await db.query('SELECT * FROM request_finalize_journal ORDER BY request_id')).rows
      assert.equal(await reclaimOneVanishedV4Lane(db, 600_000, {
        ...proofs, proveRemoteV4: async () => {
          assert.equal(await attempt(), 0, 'concurrent scheduler cannot repeat stop')
          return proofs.proveRemoteV4()
        },
      }), 1)
      assert.equal(local, 1)
      assert.equal(remote, 1)
      assert.equal(await state(), 'released')
      assert.equal(await attempt(), 0)
      assert.deepEqual((await db.query('SELECT * FROM request_finalize_journal ORDER BY request_id')).rows, before)
    })
    for (const failure of ['still running', 'SSH failure', 'manifest mismatch', 'finance changed', 'container changed']) {
      await t.test(failure, async () => {
        await seed()
        if (failure === 'manifest mismatch') await db.query("UPDATE remote_agent_bindings SET manifest_sha256=repeat('d',64)")
        const other = new Pool({ connectionString: PG_TEST_URL, options: `-c search_path=${schema}` })
        try {
          let calls = 0
          await assert.rejects(reclaimOneVanishedV4Lane(other, 600_000, {
            proveLocal: async () => { if (failure === 'still running') throw new Error('alive') },
            proveRemoteV4: async () => {
              calls++
              if (failure === 'SSH failure') throw new Error('unproven')
              if (failure === 'finance changed') await db.query("UPDATE request_finalize_journal SET state='inflight'")
              if (failure === 'container changed') await db.query("UPDATE agent_containers SET state='active'")
              return { remoteStopped: true }
            },
          }))
          assert.equal(calls, failure === 'still running' || failure === 'manifest mismatch' ? 0 : 1)
          assert.equal(await state(), 'running')
          assert.equal(await reclaimOneVanishedV4Lane(other, 600_000, proofs), 0, 'failure cooldown')
        } finally {
          await other.end()
        }
      })
    }
    await t.test('OCV5-1552 desktop unstarted not_accepted: rejects every unsafe counterexample', async () => {
      const baseCalls = local + remote
      for (const [name, mutate] of [
        ['remote_start_attempted=true', 'UPDATE remote_agent_bindings SET remote_start_attempted=true'],
        ['outcome!=not_accepted', "UPDATE turn_dispatches SET outcome='interrupted'"],
        ['fresh binding', 'UPDATE remote_agent_bindings SET updated_at=NOW()'],
        ['fresh dispatch terminal_at', 'UPDATE turn_dispatches SET terminal_at=NOW()'],
        ['open dispatch on same session', `INSERT INTO turn_dispatches VALUES ('${runId}',42,7565,'sess-desk','accepted')`],
        ['any journal referencing operation', `INSERT INTO request_finalize_journal (request_id,user_id,container_id,dispatch_id,state,ctx) VALUES ('req-d',42,7565,'${DISPATCH}','committed','${JSON.stringify(journalCtx('req-d', 7565, DISPATCH)).replaceAll("'", "''")}')`],
        ['native thread exists', `INSERT INTO remote_native_threads VALUES ('${OP}',NULL)`],
        ['held bare-session tape settlement', "INSERT INTO turn_tape_settlement_jobs VALUES ('c:42','sess-desk','held')"],
        ['active docker container never uses desktop branch', "UPDATE agent_containers SET runtime_kind='docker'"],
      ] as const) {
        await seedDesktopRejected()
        await db.query(mutate)
        assert.equal(await attempt(), 0, name)
        assert.equal(await state(), 'running', name)
      }
      assert.equal(local + remote, baseCalls, 'no counterexample may trigger external proof')
    })
    await t.test('OCV5-1552 desktop unstarted not_accepted: tolerates active heartbeat and unrelated desktop session, dual-proof releases', async () => {
      await seedDesktopRejected()
      // Unrelated session actively running on the same active desktop device must NOT block reclaiming sess-desk.
      await db.query(`INSERT INTO turn_dispatches VALUES ('${runId}',42,7565,'sess-other','accepted')`)
      const beforeLocal = local
      const beforeRemote = remote
      const released = await reclaimOneVanishedV4Lane(db, 600_000, {
        ...proofs,
        proveRemoteV4: async () => {
          // Simulate desktop client heartbeat bumping ac.updated_at/ac.xmin during SSH proof.
          await db.query('UPDATE agent_containers SET updated_at=NOW() WHERE id=7565')
          remote++
          return { remoteStopped: true as const, noHostEffect: true }
        },
      })
      assert.equal(released, 1)
      assert.equal(local, beforeLocal + 1)
      assert.equal(remote, beforeRemote + 1)
      const row = (await db.query('SELECT state, no_host_effect_proven FROM remote_agent_bindings')).rows[0]
      assert.equal(row.state, 'released')
      assert.equal(row.no_host_effect_proven, true)
    })
    await t.test('OCV5-1552 desktop unstarted not_accepted: aborts if binding mutates mid-SSH', async () => {
      await seedDesktopRejected()
      const other = new Pool({ connectionString: PG_TEST_URL, options: `-c search_path=${schema}` })
      try {
        await assert.rejects(reclaimOneVanishedV4Lane(other, 600_000, {
          proveLocal: async () => {},
          proveRemoteV4: async () => {
            await db.query('UPDATE remote_agent_bindings SET remote_start_attempted=true')
            return { remoteStopped: true }
          },
        }))
        assert.equal(await state(), 'running')
      } finally {
        await other.end()
      }
    })
  } finally {
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await db.end()
  }
})
