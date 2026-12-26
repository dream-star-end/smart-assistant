/**
 * V3 Phase 3F — agent-sandbox/v3idleSweep.ts 单测。
 *
 * 覆盖:
 *   - runIdleSweepTick:
 *       · 0 行 → 0 swept,errors 空
 *       · 1 stale active → 1 swept(stopAndRemove 被调,行翻 vanished)
 *       · 1 fresh active → 不 sweep
 *       · vanished 行被排除,不参与扫描
 *       · 单行 stopAndRemove 抛 → errors 累计,其他行继续处理
 *       · last_ws_activity IS NULL 行被排除(不 sweep)
 *       · batchLimit:扫到的行被截到 limit
 *   - startIdleSweepScheduler:
 *       · runOnceAlone 跑一次拿到 result
 *       · stop() 幂等且阻塞掉 timer
 *       · runOnStart=true 启动即触发(短间隔 + onTick 等待)
 *   - markV3ContainerActivity 只刷 active 行,vanished 行不动
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type Docker from "dockerode";
import type { Pool, PoolClient } from "pg";
import { holdImagePeers, pinLocalPreview } from "../dispatch/imageHandoffGate.js";

import {
  runIdleSweepTick,
  startIdleSweepScheduler,
  markV3ContainerActivity,
  DEFAULT_IDLE_CUTOFF_MIN,
  DEFAULT_IDLE_SWEEP_INTERVAL_MS,
  DEFAULT_SWEEP_BATCH_LIMIT,
} from "../agent-sandbox/index.js";

// ───────────────────────────────────────────────────────────────────────
const TEST_IMAGE = "openclaude/openclaude-runtime:test";

//  fake docker — 只需要 getContainer().stop() / .remove() 不抛
// ───────────────────────────────────────────────────────────────────────

type DockerCaptured = {
  stopped: string[];
  removed: string[];
};

function makeDocker(opts: {
  stopThrows?: Set<string>;
  removeThrows?: Set<string>;
  /** true → inspect State.Running,走 turn drain;默认 404 missing,跳过 drain 直接放行 */
  inspectRunning?: boolean;
  /** 与 FakePool.eventLog 共用,断言 COMMIT/release 与 docker 的先后 */
  eventLog?: string[];
} = {}): {
  docker: Docker;
  captured: DockerCaptured;
} {
  const captured: DockerCaptured = { stopped: [], removed: [] };
  const getContainer = (id: string) => ({
    inspect: async () => {
      if (opts.inspectRunning) {
        return { State: { Running: true }, Config: { Image: TEST_IMAGE } };
      }
      const e = new Error(`inspect missing for ${id}`) as Error & { statusCode: number };
      e.statusCode = 404;
      throw e;
    },
    stop: async () => {
      opts.eventLog?.push("docker-stop");
      if (opts.stopThrows?.has(id)) {
        const e = new Error(`stop failed for ${id}`) as Error & { statusCode: number };
        e.statusCode = 500;
        throw e;
      }
      captured.stopped.push(id);
    },
    remove: async () => {
      opts.eventLog?.push("docker-remove");
      if (opts.removeThrows?.has(id)) {
        const e = new Error(`remove failed for ${id}`) as Error & { statusCode: number };
        e.statusCode = 500;
        throw e;
      }
      captured.removed.push(id);
    },
  });
  const docker = { getContainer } as unknown as Docker;
  return { docker, captured };
}

// ───────────────────────────────────────────────────────────────────────
//  fake pg.Pool — 内存里塞 agent_containers 行
// ───────────────────────────────────────────────────────────────────────

interface FakeRow {
  id: number;
  user_id: number;
  bound_ip: string;
  state: "active" | "vanished";
  port: number;
  container_internal_id: string | null;
  /** 允许 null,模拟"还没记过任何 ws 帧"的中间窗口 */
  last_ws_activity: Date | null;
  updated_at: Date;
}

/**
 * R6.11 Phase 2.C:idle sweep 现在的 SELECT/UPDATE 都带
 * `NOT EXISTS (... agent_migrations m WHERE phase NOT IN closed)` predicate。
 * FakePool 必须模拟同语义 — 空表(默认)时行为不变,seedMigration() 可注入
 * 开放 ledger 行让 NOT EXISTS 把对应 container 行排出 / 让 UPDATE 守卫拦截。
 */
type OpenPhase =
  | "planned" | "created" | "detached" | "attached_pre"
  | "attached_route" | "started";
interface FakeMigration {
  agent_container_id: number;
  phase: OpenPhase | "committed" | "rolled_back";
}
const OPEN_MIGRATION_PHASES = new Set<OpenPhase | "committed" | "rolled_back">([
  "planned", "created", "detached", "attached_pre", "attached_route", "started",
]);

interface FakeTurn {
  agent_container_id: number;
  status: "admitted" | "accepted" | "rejecting" | "terminal" | "manual_reconcile";
  /** terminal_at(或 last_attempt_at / admitted_at 兜底) */
  at: Date;
}

class FakePool {
  rows: FakeRow[] = [];
  migrations: FakeMigration[] = [];
  /** 2026-09-06:turn_dispatches 投影,给 recentTurnPredicate 用 */
  turns: FakeTurn[] = [];
  selectCalls = 0;
  updateActivityCalls: number[] = []; // ids 被 mark 过
  /** FOR UPDATE 重读前把这些 id 的 last_ws_activity 刷成 NOW(),模拟 SELECT 后用户重连 */
  touchActivityOnReread = new Set<number>();
  /** vanish UPDATE 前刷 last_ws_activity=NOW(),模拟 COMMIT→UPDATE 窗口重连 */
  touchActivityOnVanishedUpdate = new Set<number>();
  /** pg_try_advisory_xact_lock 对这些 uid key 返回 false */
  denyLockUidKeys = new Set<number>();
  /** getV3ContainerStatus 返回的 containerId 覆盖(模拟 generation changed) */
  statusContainerIdByUser = new Map<number, number>();
  txLog: Array<"BEGIN" | "COMMIT" | "ROLLBACK"> = [];
  eventLog: string[] = [];
  inTx = false;

  seed(row: Omit<FakeRow, "updated_at"> & { updated_at?: Date }): void {
    this.rows.push({
      ...row,
      updated_at: row.updated_at ?? new Date(),
    });
  }

  seedMigration(m: FakeMigration): void {
    this.migrations.push(m);
  }

  seedTurn(t: FakeTurn): void {
    this.turns.push(t);
  }

  /** recentTurnPredicate 的语义:在飞 turn 或 cutoff 内 terminal 的 turn → 不 idle */
  private hasRecentTurn(containerId: number, cutoffMin: number): boolean {
    const cutoff = Date.now() - cutoffMin * 60_000;
    return this.turns.some(
      (t) =>
        t.agent_container_id === containerId &&
        (t.status === "admitted" || t.status === "accepted" || t.status === "rejecting"
          || t.at.getTime() >= cutoff),
    );
  }

  /** 是否存在该 container 的 open(non-terminal)migration ledger 行 */
  private hasOpenMigration(containerId: number): boolean {
    return this.migrations.some(
      (m) => m.agent_container_id === containerId && OPEN_MIGRATION_PHASES.has(m.phase),
    );
  }

  private isIdle(row: FakeRow, cutoffMin: number): boolean {
    const cutoff = new Date(Date.now() - cutoffMin * 60_000);
    return (
      row.state === "active" &&
      row.last_ws_activity !== null &&
      row.last_ws_activity < cutoff
    );
  }

  async query(sql: string, params?: unknown[]): Promise<unknown> {
    const trimmed = String(sql).trim();
    if (/^BEGIN/i.test(trimmed)) {
      this.txLog.push("BEGIN");
      this.inTx = true;
      this.eventLog.push("BEGIN");
      return { rowCount: 0, rows: [] };
    }
    if (/^COMMIT/i.test(trimmed)) {
      this.txLog.push("COMMIT");
      this.inTx = false;
      this.eventLog.push("COMMIT");
      return { rowCount: 0, rows: [] };
    }
    if (/^ROLLBACK/i.test(trimmed)) {
      this.txLog.push("ROLLBACK");
      this.inTx = false;
      this.eventLog.push("ROLLBACK");
      return { rowCount: 0, rows: [] };
    }
    if (/pg_try_advisory_xact_lock/i.test(trimmed)) {
      const uidKey = Number(params?.[1]);
      const locked = !this.denyLockUidKeys.has(uidKey);
      return { rowCount: 1, rows: [{ locked }] };
    }
    if (/^SELECT pg_advisory_xact_lock/i.test(trimmed)) {
      return { rowCount: 0, rows: [] };
    }
    // SELECT id, container_internal_id, user_id FROM agent_containers WHERE state='active' ...
    //   R6.11 Phase 2.C 起新带 NOT EXISTS agent_migrations predicate。
    if (
      /^SELECT id, container_internal_id, user_id\s+FROM agent_containers/i.test(trimmed) &&
      /WHERE state = 'active'/i.test(trimmed)
    ) {
      this.selectCalls++;
      const cutoffMin = Number(params?.[0]);
      const limit = Number(params?.[1]);
      const matching = this.rows
        .filter(
          (r) =>
            this.isIdle(r, cutoffMin) &&
            // R6.11 Phase 2.C — NOT EXISTS predicate
            !this.hasOpenMigration(r.id) &&
            // 2026-09-06 — recentTurnPredicate
            !this.hasRecentTurn(r.id, cutoffMin),
        )
        .sort(
          (a, b) =>
            (a.last_ws_activity?.getTime() ?? 0) -
            (b.last_ws_activity?.getTime() ?? 0),
        )
        .slice(0, limit);
      return {
        rowCount: matching.length,
        rows: matching.map((r) => ({
          id: String(r.id),
          container_internal_id: r.container_internal_id,
          user_id: String(r.user_id),
        })),
      };
    }
    // FOR UPDATE 重读 idle 谓词
    if (
      /^SELECT id\s+FROM agent_containers/i.test(trimmed) &&
      /FOR UPDATE/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const cutoffMin = Number(params?.[2]);
      const r = this.rows.find((x) => x.id === id);
      if (r && this.touchActivityOnReread.has(id)) {
        r.last_ws_activity = new Date();
      }
      if (r && this.isIdle(r, cutoffMin) && !this.hasOpenMigration(id) && !this.hasRecentTurn(id, cutoffMin)) {
        return { rowCount: 1, rows: [{ id: String(r.id) }] };
      }
      return { rowCount: 0, rows: [] };
    }
    // classifyStopMiss: SELECT c.state, c.last_ws_activity, ... EXISTS open_migration
    if (
      /c\.last_ws_activity/i.test(trimmed) &&
      /AS open_migration/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.id === id);
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          state: r.state,
          last_ws_activity: r.last_ws_activity,
          container_internal_id: r.container_internal_id,
          open_migration: this.hasOpenMigration(id),
        }],
      };
    }
    // getV3ContainerStatus
    if (
      /SELECT id, user_id,\s*host\(bound_ip\)/i.test(trimmed) &&
      /WHERE user_id/i.test(trimmed)
    ) {
      const userId = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.user_id === userId && x.state === "active");
      if (!r) return { rowCount: 0, rows: [] };
      const id = this.statusContainerIdByUser.get(userId) ?? r.id;
      return {
        rowCount: 1,
        rows: [{
          id: String(id),
          user_id: String(r.user_id),
          bound_ip: r.bound_ip,
          port: r.port,
          container_internal_id: r.container_internal_id,
          host_uuid: null,
          created_at: r.updated_at,
          last_ws_activity: r.last_ws_activity,
        }],
      };
    }
    // UPDATE agent_containers SET state='vanished' WHERE id = $1
    //   R6.11 Phase 2.C 起可能带 NOT EXISTS guard(requireNoOpenMigration=true 时);
    //   SQL 文本里能识别。v5-safe 另带 last_ws_activity idle cutoff。
    if (
      /^UPDATE agent_containers/i.test(trimmed) &&
      /SET state='vanished'/i.test(trimmed)
    ) {
      this.eventLog.push(this.inTx ? "vanished-update-in-tx" : "vanished-update-after-commit");
      const id = Number.parseInt(String(params?.[0]), 10);
      const hasGuard = /NOT EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+agent_migrations/i.test(trimmed);
      const hasIdle = /last_ws_activity IS NOT NULL/i.test(trimmed)
        && /last_ws_activity < NOW\(\)/i.test(trimmed);
      const r = this.rows.find((x) => x.id === id);
      if (r && this.touchActivityOnVanishedUpdate.has(id)) {
        r.last_ws_activity = new Date();
      }
      // 守卫拦截:行存在但 open migration ledger 也在 → UPDATE 命中 0
      if (hasGuard && r && this.hasOpenMigration(id)) {
        return { rowCount: 0, rows: [] };
      }
      if (hasIdle && r) {
        const slot = /NOW\(\) - \(\$(\d+)::int \* interval/i.exec(trimmed);
        const cutoffMin = slot
          ? Number(params?.[Number(slot[1]) - 1])
          : Number(params?.[3]);
        if (!this.isIdle(r, cutoffMin)) {
          return { rowCount: 0, rows: [] };
        }
      }
      if (r) {
        r.state = "vanished";
        r.updated_at = new Date();
      }
      // RETURNING host_uuid — fake 行没存 host_uuid,默认 null
      return { rowCount: r ? 1 : 0, rows: r ? [{ host_uuid: null }] : [] };
    }
    // markV3ContainerActivity: UPDATE agent_containers SET last_ws_activity = NOW(), updated_at = NOW() WHERE id = $1::bigint AND state = 'active'
    if (
      /^UPDATE agent_containers/i.test(trimmed) &&
      /SET last_ws_activity = NOW\(\)/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      this.updateActivityCalls.push(id);
      const r = this.rows.find((x) => x.id === id && x.state === "active");
      if (r) {
        r.last_ws_activity = new Date();
        r.updated_at = new Date();
      }
      return { rowCount: r ? 1 : 0, rows: [] };
    }
    throw new Error(`FakePool: unhandled SQL: ${trimmed.slice(0, 200)}`);
  }

  async connect(): Promise<PoolClient> {
    const self = this;
    return {
      query: (sql: string, params?: unknown[]) => self.query(sql, params),
      release: () => { self.eventLog.push("release"); },
    } as unknown as PoolClient;
  }

  end(): Promise<void> {
    return Promise.resolve();
  }
}


function makeStaleDate(minutesAgo: number): Date {
  return new Date(Date.now() - minutesAgo * 60_000);
}

// ───────────────────────────────────────────────────────────────────────
//  runIdleSweepTick
// ───────────────────────────────────────────────────────────────────────

describe("runIdleSweepTick", () => {
  test("two pinned previews block idle GC and handoff; a held generation rejects late attaches", async () => {
    const pool = new FakePool();
    pool.seed({ id: 81, user_id: 810, bound_ip: "172.30.81.1", state: "active", port: 18789,
      container_internal_id: "d-81", last_ws_activity: makeStaleDate(45) });
    const { docker, captured } = makeDocker({ inspectRunning: true });
    const releaseA = pinLocalPreview(81);
    const releaseB = pinLocalPreview(81);
    try {
      releaseA();
      releaseA();
      assert.equal(holdImagePeers(81), null);
      const tick = await runIdleSweepTick({
        docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
        imageHandoff: { retire: async () => "defer", discover: async () => 0 },
        adminRuntimeRecycleDrain: async () => "accepted",
      });
      assert.equal(tick.skippedBusy, 1);
      assert.deepEqual(captured.stopped, []);
      assert.equal(pool.rows[0]!.state, "active");
    } finally {
      releaseA();
      releaseB();
    }
    const gate = holdImagePeers(81);
    assert.ok(gate);
    try { assert.throws(() => pinLocalPreview(81), /generation changing/); }
    finally { gate.finish(false); }
  });

  test("image handoff discovery works without enabling idle, stale or desktop GC", async () => {
    const { docker, captured } = makeDocker();
    const calls: number[] = [];
    let queries = 0;
    const tick = await runIdleSweepTick({
      docker, image: TEST_IMAGE,
      pool: { query: () => { queries++; throw new Error("GC must stay off"); } } as unknown as Pool,
      imageHandoff: {
        retire: async () => "defer",
        discover: async limit => { calls.push(limit); return 1; },
      },
    }, { imageHandoffOnly: true, batchLimit: 3 });
    assert.deepEqual(calls, [3]);
    assert.equal(queries, 0);
    assert.equal(tick.swept, 0);
    assert.deepEqual(captured.stopped, []);
  });

  test("空表 → 0 scanned 0 swept", async () => {
    const pool = new FakePool();
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 0);
    assert.equal(r.swept, 0);
    assert.deepEqual(r.errors, []);
    assert.equal(captured.stopped.length, 0);
    assert.equal(captured.removed.length, 0);
    assert.equal(pool.selectCalls, 1);
  });

  test("1 stale active → swept,行翻 vanished,docker stop+remove 被调", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 1, user_id: 100, bound_ip: "172.30.1.10",
      state: "active", port: 18789,
      container_internal_id: "docker-aaaa",
      last_ws_activity: makeStaleDate(45), // > 30min cutoff
    });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 1);
    assert.equal(r.errors.length, 0);
    assert.deepEqual(captured.stopped, ["docker-aaaa"]);
    assert.deepEqual(captured.removed, ["docker-aaaa"]);
    assert.equal(pool.rows[0]!.state, "vanished");
  });

  test("用户 WS 静默 45min 但 agent 长轮 2min 前刚 terminal → 不 sweep(2026-09-06 uid4 事故)", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 7, user_id: 700, bound_ip: "172.30.1.70",
      state: "active", port: 18789,
      container_internal_id: "docker-7777",
      last_ws_activity: makeStaleDate(45),
    });
    pool.seedTurn({ agent_container_id: 7, status: "terminal", at: makeStaleDate(2) });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 0);
    assert.equal(r.swept, 0);
    assert.equal(captured.stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("在飞 turn(accepted,admitted 很久以前)→ SQL 层直接排除,不进 drain", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 8, user_id: 800, bound_ip: "172.30.1.80",
      state: "active", port: 18789,
      container_internal_id: "docker-8888",
      last_ws_activity: makeStaleDate(200),
    });
    pool.seedTurn({ agent_container_id: 8, status: "accepted", at: makeStaleDate(190) });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 0);
    assert.equal(r.swept, 0);
    assert.equal(captured.stopped.length, 0);
  });

  test("turn 早于 cutoff 且已 terminal → 仍照常 sweep", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 9, user_id: 900, bound_ip: "172.30.1.90",
      state: "active", port: 18789,
      container_internal_id: "docker-9999",
      last_ws_activity: makeStaleDate(45),
    });
    pool.seedTurn({ agent_container_id: 9, status: "terminal", at: makeStaleDate(40) });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.swept, 1);
    assert.deepEqual(captured.stopped, ["docker-9999"]);
  });

  test("fresh active(15min)不被 sweep — 默认 cutoff=30min", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 2, user_id: 200, bound_ip: "172.30.1.20",
      state: "active", port: 18789,
      container_internal_id: "docker-bbbb",
      last_ws_activity: makeStaleDate(15),
    });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 0);
    assert.equal(r.swept, 0);
    assert.equal(captured.stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("vanished 行被 SQL filter 排除", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 3, user_id: 300, bound_ip: "172.30.1.30",
      state: "vanished", port: 18789,
      container_internal_id: "docker-cccc",
      last_ws_activity: makeStaleDate(120),
    });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 0);
    assert.equal(captured.stopped.length, 0);
  });

  test("last_ws_activity IS NULL 行被排除(provision 后未更新过)", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 4, user_id: 400, bound_ip: "172.30.1.40",
      state: "active", port: 18789,
      container_internal_id: "docker-dddd",
      last_ws_activity: null,
    });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 0);
    assert.equal(captured.stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("多行混合:stale active sweep,fresh active 留,vanished 不动", async () => {
    const pool = new FakePool();
    pool.seed({ id: 10, user_id: 1, bound_ip: "172.30.10.1", state: "active", port: 18789, container_internal_id: "d-10", last_ws_activity: makeStaleDate(100) });
    pool.seed({ id: 11, user_id: 2, bound_ip: "172.30.10.2", state: "active", port: 18789, container_internal_id: "d-11", last_ws_activity: makeStaleDate(5)   });
    pool.seed({ id: 12, user_id: 3, bound_ip: "172.30.10.3", state: "vanished", port: 18789, container_internal_id: "d-12", last_ws_activity: makeStaleDate(200) });
    pool.seed({ id: 13, user_id: 4, bound_ip: "172.30.10.4", state: "active", port: 18789, container_internal_id: "d-13", last_ws_activity: makeStaleDate(50)  });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 2);
    assert.equal(r.swept, 2);
    assert.equal(r.errors.length, 0);
    // 老的(100min)排在前(ORDER BY last_ws_activity ASC)
    assert.deepEqual(captured.stopped.sort(), ["d-10", "d-13"].sort());
    assert.deepEqual(captured.removed.sort(), ["d-10", "d-13"].sort());
    // 状态:10 / 13 vanished, 11 / 12 不变
    const byId = (id: number) => pool.rows.find((x) => x.id === id)!;
    assert.equal(byId(10).state, "vanished");
    assert.equal(byId(11).state, "active");
    assert.equal(byId(12).state, "vanished"); // 本来就 vanished
    assert.equal(byId(13).state, "vanished");
  });

  test("单行 stop 抛 + force-remove 成功 → 视作完整清理(R3/R4 兜底语义)", async () => {
    // v3supervisor.stopAndRemoveV3Container(:2308-2349)的设计:
    //   - stop 失败仍尝试 force remove
    //   - force remove 成功(或 404)→ containerCleared=true
    //   - failures 仅含 stage=stop 时返 true(clean)
    // 用户视角:残骸已不在 docker daemon,只是 stop 路径有 daemon 抖动 — 不应计 error。
    const pool = new FakePool();
    pool.seed({ id: 20, user_id: 1, bound_ip: "172.30.20.1", state: "active", port: 18789, container_internal_id: "d-20", last_ws_activity: makeStaleDate(60) });
    pool.seed({ id: 21, user_id: 2, bound_ip: "172.30.20.2", state: "active", port: 18789, container_internal_id: "d-21", last_ws_activity: makeStaleDate(90) });
    const { docker, captured } = makeDocker({ stopThrows: new Set(["d-20"]) });
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 2);
    assert.equal(r.swept, 2);
    assert.equal(r.errors.length, 0);
    // d-20 stop 抛 → 没进 captured.stopped;但 force remove 仍执行
    assert.deepEqual(captured.stopped.sort(), ["d-21"]);
    assert.deepEqual(captured.removed.sort(), ["d-20", "d-21"]);
    // UPDATE 在 docker 步骤之前已经把 state 翻 vanished,两行都 vanished
    assert.equal(pool.rows.find((r) => r.id === 20)!.state, "vanished");
    assert.equal(pool.rows.find((r) => r.id === 21)!.state, "vanished");
  });

  test("单行 stop + remove 都抛 → PartialV3Cleanup,errors 累计,其他行继续 sweep", async () => {
    // 配对前一测试:stop 失败 + force remove 也失败 → containerCleared=false
    // → 走 aggregatePartialV3Cleanup,throw PartialV3Cleanup,idle sweep catch 后计 error。
    // 关键不变量:`stopAndRemoveV3Container` DB UPDATE 在 docker 之前,无论 docker
    // 是否清成功,行都已翻 vanished(R2 finding,v3supervisor.ts:2255 注释)。
    const pool = new FakePool();
    pool.seed({ id: 20, user_id: 1, bound_ip: "172.30.20.1", state: "active", port: 18789, container_internal_id: "d-20", last_ws_activity: makeStaleDate(60) });
    pool.seed({ id: 21, user_id: 2, bound_ip: "172.30.20.2", state: "active", port: 18789, container_internal_id: "d-21", last_ws_activity: makeStaleDate(90) });
    const { docker, captured } = makeDocker({
      stopThrows: new Set(["d-20"]),
      removeThrows: new Set(["d-20"]),
    });
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 2);
    assert.equal(r.swept, 1);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0]!.containerId, 20);
    // 锁住 PartialV3Cleanup 聚合 message 形态(stages "stop+remove" + "after DB marked vanished")
    assert.match(r.errors[0]!.error, /stop\+remove failed after DB marked vanished/);
    // d-21 仍被 stop+remove
    assert.deepEqual(captured.stopped, ["d-21"]);
    assert.deepEqual(captured.removed, ["d-21"]);
    // 不变量:DB 翻 vanished 在 docker 之前 — d-20 即使 docker 全失败也 vanished
    assert.equal(pool.rows.find((r) => r.id === 20)!.state, "vanished");
    assert.equal(pool.rows.find((r) => r.id === 21)!.state, "vanished");
  });

  test("batchLimit=1 在多行 stale 时只处理 1 行", async () => {
    const pool = new FakePool();
    pool.seed({ id: 30, user_id: 1, bound_ip: "172.30.30.1", state: "active", port: 18789, container_internal_id: "d-30", last_ws_activity: makeStaleDate(60) });
    pool.seed({ id: 31, user_id: 2, bound_ip: "172.30.30.2", state: "active", port: 18789, container_internal_id: "d-31", last_ws_activity: makeStaleDate(90) });
    pool.seed({ id: 32, user_id: 3, bound_ip: "172.30.30.3", state: "active", port: 18789, container_internal_id: "d-32", last_ws_activity: makeStaleDate(120) });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick(
      { docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      { batchLimit: 1 },
    );
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 1);
    // 最 stale 的(120min)排前
    assert.deepEqual(captured.stopped, ["d-32"]);
  });

  test("idleCutoffMin 自定义为 5 分钟时,15min 行也被 sweep", async () => {
    const pool = new FakePool();
    pool.seed({ id: 40, user_id: 1, bound_ip: "172.30.40.1", state: "active", port: 18789, container_internal_id: "d-40", last_ws_activity: makeStaleDate(15) });
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick(
      { docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      { idleCutoffMin: 5 },
    );
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 1);
    assert.deepEqual(captured.stopped, ["d-40"]);
  });

  test("SELECT 之后、删除之前 last_ws_activity 被刷新 → 不 vanish,racedWithActivity=1", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 80, user_id: 800, bound_ip: "172.30.80.1",
      state: "active", port: 18789,
      container_internal_id: "d-80",
      last_ws_activity: makeStaleDate(45),
    });
    pool.touchActivityOnReread.add(80);
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 0);
    assert.equal(r.racedWithActivity, 1);
    assert.equal(r.errors.length, 0);
    assert.equal(captured.stopped.length, 0);
    assert.equal(captured.removed.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("drain 返回 busy → 不 vanish、不调 docker,skippedBusy=1", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 81, user_id: 810, bound_ip: "172.30.81.1",
      state: "active", port: 18789,
      container_internal_id: "d-81",
      last_ws_activity: makeStaleDate(45),
    });
    const { docker, captured } = makeDocker({ inspectRunning: true });
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
      adminRuntimeRecycleDrain: async () => "busy",
    });
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 0);
    assert.equal(r.skippedBusy, 1);
    assert.equal(r.errors.length, 0);
    assert.equal(captured.stopped.length, 0);
    assert.equal(captured.removed.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("drain 返回 failed → 不 vanish(fail-closed),skippedDrainFailed=1", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 82, user_id: 820, bound_ip: "172.30.82.1",
      state: "active", port: 18789,
      container_internal_id: "d-82",
      last_ws_activity: makeStaleDate(45),
    });
    const { docker, captured } = makeDocker({ inspectRunning: true });
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
      adminRuntimeRecycleDrain: async () => "failed",
    });
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 0);
    assert.equal(r.skippedDrainFailed, 1);
    assert.equal(r.errors.length, 0);
    assert.equal(captured.stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("drain 返回 accepted → vanish + docker stop/remove,swept=1", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 83, user_id: 830, bound_ip: "172.30.83.1",
      state: "active", port: 18789,
      container_internal_id: "d-83",
      last_ws_activity: makeStaleDate(45),
    });
    const { docker, captured } = makeDocker({ inspectRunning: true });
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
      adminRuntimeRecycleDrain: async () => "accepted",
    });
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 1);
    assert.equal(r.skippedBusy, 0);
    assert.equal(r.skippedDrainFailed, 0);
    assert.deepEqual(captured.stopped, ["d-83"]);
    assert.deepEqual(captured.removed, ["d-83"]);
    assert.equal(pool.rows[0]!.state, "vanished");
  });

  test("拿不到 per-uid 锁 → skip 且不 vanish", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 84, user_id: 840, bound_ip: "172.30.84.1",
      state: "active", port: 18789,
      container_internal_id: "d-84",
      last_ws_activity: makeStaleDate(45),
    });
    pool.denyLockUidKeys.add(840 | 0);
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 0);
    assert.equal(r.skippedLocked, 1);
    assert.equal(captured.stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("status.containerId 与行 id 不一致(generation changed) → skip", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 85, user_id: 850, bound_ip: "172.30.85.1",
      state: "active", port: 18789,
      container_internal_id: "d-85",
      last_ws_activity: makeStaleDate(45),
    });
    pool.statusContainerIdByUser.set(850, 999);
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 0);
    assert.equal(r.skippedGeneration, 1);
    assert.equal(captured.stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("守卫 UPDATE 因闲置谓词 miss → racedWithActivity 而非 racedWithMigration", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 86, user_id: 860, bound_ip: "172.30.86.1",
      state: "active", port: 18789,
      container_internal_id: "d-86",
      last_ws_activity: makeStaleDate(45),
    });
    pool.touchActivityOnVanishedUpdate.add(86);
    const { docker, captured } = makeDocker();
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
    });
    assert.equal(r.scanned, 1);
    assert.equal(r.swept, 0);
    assert.equal(r.racedWithActivity, 1);
    assert.equal(r.racedWithMigration, 0);
    assert.equal(captured.stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");
  });

  test("drain accepted 后翻 vanished 的 UPDATE 在持锁事务 COMMIT 之前,docker 在 COMMIT+release 之后", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 87, user_id: 870, bound_ip: "172.30.87.1",
      state: "active", port: 18789,
      container_internal_id: "d-87",
      last_ws_activity: makeStaleDate(45),
    });
    const { docker, captured } = makeDocker({
      inspectRunning: true,
      eventLog: pool.eventLog,
    });
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
      adminRuntimeRecycleDrain: async () => "accepted",
    });
    assert.equal(r.swept, 1);
    assert.equal(pool.rows[0]!.state, "vanished");
    assert.deepEqual(captured.stopped, ["d-87"]);
    const log = pool.eventLog;
    const upd = log.indexOf("vanished-update-in-tx");
    const commit = log.indexOf("COMMIT");
    const rel = log.indexOf("release");
    const dstop = log.indexOf("docker-stop");
    assert.ok(upd >= 0, `missing in-tx vanished UPDATE: ${log.join(",")}`);
    assert.equal(log.includes("vanished-update-after-commit"), false,
      "破坏性 UPDATE 不得在 COMMIT 之后另开连接发出");
    assert.ok(upd < commit, `UPDATE must precede COMMIT: ${log.join(",")}`);
    assert.ok(commit < rel, `release must follow COMMIT: ${log.join(",")}`);
    assert.ok(rel < dstop, `docker must follow release: ${log.join(",")}`);
    assert.ok(commit < dstop, `docker must follow COMMIT: ${log.join(",")}`);
  });

  test("docker 抛错时 DB 仍保持 vanished 并记 errors", async () => {
    const pool = new FakePool();
    pool.seed({
      id: 88, user_id: 880, bound_ip: "172.30.88.1",
      state: "active", port: 18789,
      container_internal_id: "d-88",
      last_ws_activity: makeStaleDate(45),
    });
    const { docker } = makeDocker({
      inspectRunning: true,
      eventLog: pool.eventLog,
      stopThrows: new Set(["d-88"]),
      removeThrows: new Set(["d-88"]),
    });
    const r = await runIdleSweepTick({
      docker, pool: pool as unknown as Pool, image: TEST_IMAGE,
      adminRuntimeRecycleDrain: async () => "accepted",
    });
    assert.equal(r.swept, 0);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0]!.containerId, 88);
    assert.match(r.errors[0]!.error, /after DB marked vanished/);
    assert.equal(pool.rows[0]!.state, "vanished");
    const log = pool.eventLog;
    assert.ok(log.indexOf("vanished-update-in-tx") < log.indexOf("COMMIT"));
    assert.ok(log.indexOf("COMMIT") < log.indexOf("docker-stop"));
    assert.ok(log.indexOf("release") < log.indexOf("docker-stop"));
  });
});

// ───────────────────────────────────────────────────────────────────────
//  常量 sanity
// ───────────────────────────────────────────────────────────────────────

describe("idleSweep defaults", () => {
  test("默认值与 §13.3 一致", () => {
    assert.equal(DEFAULT_IDLE_CUTOFF_MIN, 30);
    assert.equal(DEFAULT_IDLE_SWEEP_INTERVAL_MS, 60_000);
    assert.equal(DEFAULT_SWEEP_BATCH_LIMIT, 100);
  });
});

// ───────────────────────────────────────────────────────────────────────
//  startIdleSweepScheduler
// ───────────────────────────────────────────────────────────────────────

describe("startIdleSweepScheduler", () => {
  test("runOnce 串行触发返 result", async () => {
    const pool = new FakePool();
    pool.seed({ id: 50, user_id: 1, bound_ip: "172.30.50.1", state: "active", port: 18789, container_internal_id: "d-50", last_ws_activity: makeStaleDate(60) });
    const { docker, captured } = makeDocker();
    const sched = startIdleSweepScheduler(
      { docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      { intervalMs: 9999, runOnStart: false },
    );
    try {
      const r = await sched.runOnce();
      assert.equal(r.scanned, 1);
      assert.equal(r.swept, 1);
      assert.deepEqual(captured.stopped, ["d-50"]);
    } finally {
      await sched.stop();
    }
  });

  test("stop() 幂等 — 多次调用不抛", { timeout: 5_000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pool = new FakePool();
    const { docker } = makeDocker();
    let ticks = 0;
    let tickComplete!: () => void;
    const firstTick = new Promise<void>((resolve) => { tickComplete = resolve; });
    const sched = startIdleSweepScheduler(
      { docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      { intervalMs: 1000, runOnStart: false, onTick: () => { ticks++; tickComplete(); } },
    );
    t.mock.timers.tick(1000);
    // The scan includes asynchronous I/O: a single event-loop turn is not a completion signal.
    await firstTick;
    assert.equal(ticks, 1);
    await sched.stop();
    await sched.stop(); // 第二次也不抛
    t.mock.timers.tick(2000);
    // stop also drains any work already in flight.
    await sched.stop();
    assert.equal(ticks, 1, "no sweeps after repeated stop");
  });

  test("runOnStart=true → tick 立刻跑一次,onTick 拿到 result", async () => {
    const pool = new FakePool();
    pool.seed({ id: 60, user_id: 1, bound_ip: "172.30.60.1", state: "active", port: 18789, container_internal_id: "d-60", last_ws_activity: makeStaleDate(45) });
    const { docker, captured } = makeDocker();
    let observed: { scanned: number; swept: number } | null = null;
    const ticked = new Promise<void>((resolve) => {
      const sched = startIdleSweepScheduler(
        { docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
        {
          intervalMs: 9999,
          runOnStart: true,
          onTick: (r) => {
            observed = { scanned: r.scanned, swept: r.swept };
            resolve();
            void sched.stop();
          },
        },
      );
    });
    await ticked;
    assert.deepEqual(observed, { scanned: 1, swept: 1 });
    assert.deepEqual(captured.stopped, ["d-60"]);
  });
});

// ───────────────────────────────────────────────────────────────────────
//  markV3ContainerActivity
// ───────────────────────────────────────────────────────────────────────

describe("markV3ContainerActivity", () => {
  test("active 行 → last_ws_activity 刷新到接近 NOW()", async () => {
    const pool = new FakePool();
    const oldDate = makeStaleDate(60);
    pool.seed({
      id: 70, user_id: 1, bound_ip: "172.30.70.1",
      state: "active", port: 18789, container_internal_id: "d-70",
      last_ws_activity: oldDate,
    });
    const before = Date.now();
    await markV3ContainerActivity(
      { docker: {} as Docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      70,
    );
    const after = Date.now();
    const r = pool.rows.find((x) => x.id === 70)!;
    assert.ok(r.last_ws_activity!.getTime() >= before);
    assert.ok(r.last_ws_activity!.getTime() <= after + 5);
    assert.deepEqual(pool.updateActivityCalls, [70]);
  });

  test("vanished 行 → 不刷新(WHERE state='active' 兜住)", async () => {
    const pool = new FakePool();
    const oldDate = makeStaleDate(120);
    pool.seed({
      id: 71, user_id: 1, bound_ip: "172.30.71.1",
      state: "vanished", port: 18789, container_internal_id: "d-71",
      last_ws_activity: oldDate,
    });
    await markV3ContainerActivity(
      { docker: {} as Docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      71,
    );
    const r = pool.rows.find((x) => x.id === 71)!;
    assert.equal(r.last_ws_activity!.getTime(), oldDate.getTime());
    // SQL 仍然被 issue,但 WHERE 命不中 → rowCount 0
    assert.deepEqual(pool.updateActivityCalls, [71]);
  });

  test("无效 id → 早返,不 issue SQL", async () => {
    const pool = new FakePool();
    await markV3ContainerActivity(
      { docker: {} as Docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      0,
    );
    await markV3ContainerActivity(
      { docker: {} as Docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      -1,
    );
    await markV3ContainerActivity(
      { docker: {} as Docker, pool: pool as unknown as Pool, image: TEST_IMAGE },
      1.5,
    );
    assert.deepEqual(pool.updateActivityCalls, []);
  });

  test("pool.query 抛 → 不冒泡(自吞)", async () => {
    const attempts: unknown[][] = [];
    const pool = {
      query: async (_sql: string, args: unknown[]) => {
        attempts.push(args);
        throw new Error("connection lost");
      },
    } as unknown as Pool;
    // 不应该抛
    await markV3ContainerActivity(
      { docker: {} as Docker, pool, image: TEST_IMAGE },
      100,
    );
    assert.deepEqual(attempts, [["100"]], "activity write must be attempted before error recovery");
  });
});
