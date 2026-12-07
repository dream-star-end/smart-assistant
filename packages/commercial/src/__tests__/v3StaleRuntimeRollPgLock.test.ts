/**
 * Real PostgreSQL dual-connection lock serialization proof for OCV5-944:
 *   1. Pool-based `admitDispatch` / `admitDispatchTx` (used by `verificationLaneHost` and
 *      `internalDelegateRemoteLane`) wraps `lockActiveContainerForDispatch` (`FOR KEY SHARE`)
 *      and `INSERT INTO turn_dispatches` in a single explicit transaction: when admission locks
 *      `agent_containers` first, concurrent `runStaleRuntimeRollPass` blocks on `FOR UPDATE`
 *      (`pg_locks.granted = false`) until `COMMIT`, then sees the new `admitted` row and skips
 *      without setting `update_required = true` or stopping the container.
 *   2. Conversely, when `runStaleRuntimeRollPass` acquires `FOR UPDATE` and sets
 *      `update_required = true` first, concurrent `admitDispatchTx(pool, ...)` blocks on
 *      `FOR KEY SHARE` until `COMMIT`, then observes `update_required = true`, rolls back
 *      with `{ kind: 'retiring_container' }`, inserts zero rows, and never starts a worker.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type Docker from "dockerode";
import type { Pool } from "pg";
import {
  RUNTIME_BOOT_HASH_LABEL_KEY,
  RUNTIME_RELEASE_LABEL_KEY,
  runStaleRuntimeRollPass,
  type V3RuntimeTuple,
  type V3SupervisorDeps,
} from "../agent-sandbox/index.js";
import { getPool } from "../db/index.js";
import { query } from "../db/queries.js";
import { _resetContainerStopFenceForTest } from "../dispatch/containerStopFence.js";
import { admitDispatch, admitDispatchTx } from "../dispatch/turnDispatchStore.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import { useDedicatedTestDatabase } from "./helpers/db.js";

const db = useDedicatedTestDatabase("openclaude_v3srr_test");

const TEST_IMAGE = "openclaude/openclaude-runtime:srr-lock-test";
const DESIRED_IMAGE_ID = `sha256:${"d".repeat(64)}`;
const OLD_RELEASE = "rel-old-0001";
const NEW_RELEASE = "rel-new-0002";
const BOOT_HASH = "e".repeat(64);

function wrapPoolWithAfterQueryHook(
  realPool: Pool,
  onAfterClientQuery: (sql: string) => Promise<void>,
): Pool {
  return new Proxy(realPool, {
    get(target, prop, receiver) {
      if (prop === "connect") {
        return async () => {
          const realClient = await target.connect();
          return new Proxy(realClient, {
            get(cTarget, cProp, cReceiver) {
              if (cProp === "query") {
                return async (sql: unknown, params?: unknown) => {
                  const res = await (
                    cTarget.query as (s: unknown, p?: unknown) => Promise<unknown>
                  )(sql, params);
                  if (typeof sql === "string") {
                    await onAfterClientQuery(sql);
                  }
                  return res;
                };
              }
              const val = Reflect.get(cTarget, cProp, cReceiver);
              return typeof val === "function" ? val.bind(cTarget) : val;
            },
          });
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

async function waitForBlockedAgentContainersLock(pool: Pool, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'`,
    );
    if ((r.rows[0]?.cnt ?? 0) >= 1) return;
    await new Promise((r2) => setTimeout(r2, 15));
  }
  assert.fail("expected a blocked row-level lock waiter in pg_stat_activity (wait_event_type='Lock')");
}

function makeStaleDockerStub(dockerId: string, stoppedIds: string[]): Docker {
  return {
    getContainer: (id: string) => ({
      inspect: async () => ({
        Id: id,
        State: { Running: !stoppedIds.includes(id) },
        Image: DESIRED_IMAGE_ID,
        Config: {
          Image: TEST_IMAGE,
          Labels: {
            [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE,
            [RUNTIME_BOOT_HASH_LABEL_KEY]: BOOT_HASH,
          },
        },
        Mounts: [],
      }),
      stop: async () => {
        stoppedIds.push(id);
      },
      remove: async () => {},
    }),
  } as unknown as Docker;
}

const DESIRED_TUPLE: V3RuntimeTuple = {
  imageId: DESIRED_IMAGE_ID,
  releasePath: `/var/lib/openclaude-v5/runtime-releases/${NEW_RELEASE}`,
  releaseResolvedPath: `/var/lib/openclaude-v5/runtime-releases/${NEW_RELEASE}`,
  bootHash: BOOT_HASH,
  ccbBaselineReady: true,
};

let selfHostUuid = "";
let savedChannel: string | undefined;
let savedBaselineOptional: string | undefined;
let savedBundleOptional: string | undefined;

before(() => {
  savedChannel = process.env.OC_RUNTIME_CHANNEL;
  savedBaselineOptional = process.env.OC_V3_CCB_BASELINE_OPTIONAL;
  savedBundleOptional = process.env.OC_V3_PLATFORM_BUNDLE_OPTIONAL;
  process.env.OC_RUNTIME_CHANNEL = "v5";
  process.env.OC_V3_CCB_BASELINE_OPTIONAL = "1";
  process.env.OC_V3_PLATFORM_BUNDLE_OPTIONAL = "1";
});

after(() => {
  _resetContainerStopFenceForTest();
  if (savedChannel === undefined) Reflect.deleteProperty(process.env, "OC_RUNTIME_CHANNEL");
  else process.env.OC_RUNTIME_CHANNEL = savedChannel;
  if (savedBaselineOptional === undefined) Reflect.deleteProperty(process.env, "OC_V3_CCB_BASELINE_OPTIONAL");
  else process.env.OC_V3_CCB_BASELINE_OPTIONAL = savedBaselineOptional;
  if (savedBundleOptional === undefined) Reflect.deleteProperty(process.env, "OC_V3_PLATFORM_BUNDLE_OPTIONAL");
  else process.env.OC_V3_PLATFORM_BUNDLE_OPTIONAL = savedBundleOptional;
});

beforeEach(async () => {
  _resetContainerStopFenceForTest();
  if (!db.available) return;
  await query("TRUNCATE TABLE turn_dispatches, agent_migrations RESTART IDENTITY CASCADE");
  await query("DELETE FROM agent_containers");
  await query(
    `INSERT INTO users (id, email, password_hash)
     VALUES (3, 'srr-pg-lock@example.com', '$argon2id$placeholder')
     ON CONFLICT (id) DO NOTHING`,
  );
  const selfRow = await query<{ id: string }>(
    "SELECT id FROM compute_hosts WHERE name = 'self' LIMIT 1",
  );
  selfHostUuid = selfRow.rows[0]!.id;
  await query(
    "UPDATE deploy_state SET phase = 'stable', candidate_slot = NULL WHERE singleton = true",
  );
});

async function seedStaleActiveDockerRow(dockerId: string): Promise<number> {
  const r = await query<{ id: string }>(
    `INSERT INTO agent_containers (
       user_id, host_uuid, host_id, bound_ip, port,
       container_internal_id, secret_hash, state, runtime_channel, runtime_kind,
       update_required, created_at, last_ws_activity
     ) VALUES (
       3, $1, NULL, '172.30.0.21'::inet, 18789,
       $2, decode(repeat('cc', 32), 'hex'),
       'active', $3, 'docker',
       false, now() - interval '30 minutes', now() - interval '1 minute'
     )
     RETURNING id::text AS id`,
    [selfHostUuid, dockerId, getRuntimeChannel()],
  );
  return Number.parseInt(r.rows[0]!.id, 10);
}

describe("OCV5-944 real PostgreSQL Pool admission vs stale-roll row lock serialization", () => {
  test("1) admitDispatch(pool) holds FOR KEY SHARE across INSERT: concurrent stale-roll blocks on FOR UPDATE then skips racedWithActivity", async (t) => {
    if (!db.available) return t.skip("PostgreSQL unavailable");
    const realPool = getPool();
    const dockerId = `cid-pg-lock-1-${"a".repeat(50)}`;
    const containerId = await seedStaleActiveDockerRow(dockerId);
    const stoppedIds: string[] = [];

    let notifyKeyShareHeld!: () => void;
    const keyShareHeld = new Promise<void>((r) => { notifyKeyShareHeld = r; });
    let releaseAdmitInsert!: () => void;
    const admitInsertGate = new Promise<void>((r) => { releaseAdmitInsert = r; });
    let hookedOnce = false;

    const admitPool = wrapPoolWithAfterQueryHook(realPool, async (sql) => {
      if (!hookedOnce && sql.includes("FOR KEY SHARE")) {
        hookedOnce = true;
        notifyKeyShareHeld();
        await admitInsertGate;
      }
    });

    const admitPromise = admitDispatch(admitPool, {
      dispatchId: "11111111-2222-4333-8444-555555555555",
      userId: 3n,
      sessionId: "verify:lane:pg-lock-1",
      clientMessageId: "req-pg-lock-1",
      agentId: "main",
      model: "gpt-6-astra",
      requestHash: "f".repeat(64),
      billingRequestId: "bill-pg-lock-1",
      ownerId: "verify-op-1",
      anchorSeq: null,
      agentContainerId: containerId,
      runtimeKind: "docker",
    });

    await keyShareHeld;

    const deps: V3SupervisorDeps = {
      docker: makeStaleDockerStub(dockerId, stoppedIds),
      pool: realPool,
      image: TEST_IMAGE,
      selfHostId: selfHostUuid,
      runtimeTuple: DESIRED_TUPLE,
      adminRuntimeRecycleDrain: async (_st, opts) => {
        if (opts?.mode === "retire") {
          opts.onResponseMeta?.({ httpStatus: 200, retired: true });
          return "accepted";
        }
        opts?.onResponseMeta?.({ httpStatus: 200, supportsRetire: true });
        return "accepted";
      },
    };

    const sweepPromise = runStaleRuntimeRollPass(deps, {
      quietMin: 5,
      remainingBudget: 5,
      cursor: { afterId: 0 },
    });

    try {
      await waitForBlockedAgentContainersLock(realPool);
    } finally {
      releaseAdmitInsert();
    }

    const [admitRes, sweepRes] = await Promise.all([admitPromise, sweepPromise]);
    assert.equal(admitRes.kind, "admitted");
    assert.equal(sweepRes.swept, 0);
    assert.equal(sweepRes.racedWithActivity, 1);
    assert.equal(stoppedIds.length, 0, "must never stop container after Pool admission commits");

    const rowAfter = await realPool.query<{ state: string; update_required: boolean }>(
      "SELECT state, update_required FROM agent_containers WHERE id = $1",
      [containerId],
    );
    assert.equal(rowAfter.rows[0]?.state, "active");
    assert.equal(rowAfter.rows[0]?.update_required, false);
  });

  test("2) stale-roll FOR UPDATE commits update_required=true first: concurrent admitDispatchTx(pool) blocks on FOR KEY SHARE, rolls back with retiring_container, and never starts worker", async (t) => {
    if (!db.available) return t.skip("PostgreSQL unavailable");
    const realPool = getPool();
    const dockerId = `cid-pg-lock-2-${"b".repeat(50)}`;
    const containerId = await seedStaleActiveDockerRow(dockerId);
    const stoppedIds: string[] = [];

    let notifySweepUpdated!: () => void;
    const sweepUpdated = new Promise<void>((r) => { notifySweepUpdated = r; });
    let releaseSweepCommit!: () => void;
    const sweepCommitGate = new Promise<void>((r) => { releaseSweepCommit = r; });
    let hookedOnce = false;

    const sweepPool = wrapPoolWithAfterQueryHook(realPool, async (sql) => {
      if (!hookedOnce && sql.includes("SET update_required = true")) {
        hookedOnce = true;
        notifySweepUpdated();
        await sweepCommitGate;
      }
    });

    const deps: V3SupervisorDeps = {
      docker: makeStaleDockerStub(dockerId, stoppedIds),
      pool: sweepPool,
      image: TEST_IMAGE,
      selfHostId: selfHostUuid,
      runtimeTuple: DESIRED_TUPLE,
      adminRuntimeRecycleDrain: async (_st, opts) => {
        if (opts?.mode === "retire") {
          // Simulate transient transport failure so container remains state='active', update_required=true
          return "failed";
        }
        opts?.onResponseMeta?.({ httpStatus: 200, supportsRetire: true });
        return "accepted";
      },
    };

    const sweepPromise = runStaleRuntimeRollPass(deps, {
      quietMin: 5,
      remainingBudget: 5,
      cursor: { afterId: 0 },
    });

    await sweepUpdated;

    let workerStarted = false;
    const admitPromise = admitDispatchTx(realPool, {
      dispatchId: "22222222-3333-4444-8555-666666666666",
      userId: 3n,
      sessionId: "delegate:remote:pg-lock-2",
      clientMessageId: "req-pg-lock-2",
      agentId: "main",
      model: "gpt-6-astra",
      requestHash: "a".repeat(64),
      billingRequestId: "bill-pg-lock-2",
      ownerId: "delegate-remote-2",
      anchorSeq: null,
      agentContainerId: containerId,
      runtimeKind: "docker",
    }).then((res) => {
      if (res.kind === "admitted") workerStarted = true;
      return res;
    });

    try {
      await waitForBlockedAgentContainersLock(realPool);
    } finally {
      releaseSweepCommit();
    }

    const [sweepRes, admitRes] = await Promise.all([sweepPromise, admitPromise]);
    assert.equal(sweepRes.skippedDrainFailed, 1);
    assert.deepEqual(admitRes, { kind: "retiring_container", containerId });
    assert.equal(workerStarted, false, "worker must never launch when container retired first");

    const tdCount = await realPool.query<{ cnt: number }>(
      "SELECT count(*)::int AS cnt FROM turn_dispatches WHERE agent_container_id = $1",
      [containerId],
    );
    assert.equal(tdCount.rows[0]?.cnt, 0, "retiring_container rollback must insert zero dispatches");
  });
});
