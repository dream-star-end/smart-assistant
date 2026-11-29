/**
 * OCV5-944 — 存量旧版本用户容器在无在飞回合时的空闲自动滚动升级(v3staleRuntimeRoll)单测。
 *
 * 覆盖真实业务入口及 T2 全部并发/代次/隔离护栏:
 *   1. oc-v5-u4 完整复现闭环:WS 保活在线(last_ws_activity 仅 1min 前)下在飞/刚结束不打断,满 5min 自动无感滚动;
 *   2. 双语句快照与 desktop 隔离:FOR UPDATE 获锁后发出独立 turn_dispatches 查询消除旧快照盲区;
 *      admitDispatch 对 vanished docker 解绑旧 ID、对 desktop 保持绑定不跨 kind 回落;
 *   3. drain 期限双重守卫:COMMIT 前超 8s 直接 ROLLBACK;极端 COMMIT 返回晚于 8s 时 stop 前重发 drain,若 busy 则跳过 docker stop;
 *   4. 必需 CCB 基线损坏(ccbBaselineReady=false)阻断滚动;
 *   5. deploy_state FOR SHARE 互斥 + 蓝绿 canary 暂停 + 稳态下纯 ccb-baseline/skills 漂移自动收敛(豁免 syntheticEval);
 *   6. vanished 清理失败仍严格扣减 batchLimit 预算 + 跨 tick 游标翻页并自动回绕。
 */

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import type { Pool, PoolClient } from "pg";

import {
  DEFAULT_STALE_RUNTIME_QUIET_MIN,
  DRAIN_COMMIT_BUDGET_MS,
  RUNTIME_BOOT_HASH_LABEL_KEY,
  RUNTIME_RELEASE_LABEL_KEY,
  runIdleSweepTick,
  type StaleRollCursorState,
  type V3RuntimeTuple,
  type V3SupervisorDeps,
} from "../agent-sandbox/index.js";
import { SYNTHETIC_EVAL_MANIFEST_LABEL } from "../agent-sandbox/syntheticEvalOverlay.js";
import { admitDispatch, type Queryable } from "../dispatch/turnDispatchStore.js";

const TEST_IMAGE = "openclaude/openclaude-runtime:test";
const DESIRED_IMAGE_ID = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const DESIRED_RELEASE_NAME = "rel-f4486478849b";
const DESIRED_RELEASE_PATH = `/var/lib/openclaude-v5/runtime-releases/${DESIRED_RELEASE_NAME}`;
const OLD_RELEASE_NAME = "rel-4bf605512ba5";
const DESIRED_BOOT_HASH = "e3b0c44298fc";

function minutesAgo(min: number): Date {
  return new Date(Date.now() - min * 60_000);
}

function makeDockerId(seed: number): string {
  return seed.toString(16).padStart(64, "0");
}

interface FakeContainerRow {
  id: number;
  user_id: number;
  bound_ip: string;
  state: "active" | "vanished";
  port: number;
  container_internal_id: string | null;
  created_at: Date;
  last_ws_activity: Date | null;
  updated_at: Date;
}

interface FakeTurnRow {
  agent_container_id: number;
  status: "admitted" | "accepted" | "rejecting" | "terminal";
  at: Date;
}

class StaleRollFakePool {
  rows: FakeContainerRow[] = [];
  turns: FakeTurnRow[] = [];
  deployState: { phase: string; candidate_slot: string | null; lock_version: string } | null = {
    phase: "stable",
    candidate_slot: null,
    lock_version: "2876",
  };
  onAfterForUpdateAcquired?: (containerId: number) => void;
  onBeforeVanishUpdate?: () => void;
  onAfterCommit?: () => void;
  sawDeployStateForShare = false;
  eventLog: string[] = [];
  inTx = false;

  seedContainer(input: {
    id: number;
    userId: number;
    dockerId: string;
    createdMinAgo?: number;
    lastWsMinAgo?: number;
  }): void {
    const createdAt = minutesAgo(input.createdMinAgo ?? 120);
    const lastWs = minutesAgo(input.lastWsMinAgo ?? 1);
    this.rows.push({
      id: input.id,
      user_id: input.userId,
      bound_ip: `172.31.10.${(input.id % 200) + 10}`,
      state: "active",
      port: 18789,
      container_internal_id: input.dockerId,
      created_at: createdAt,
      last_ws_activity: lastWs,
      updated_at: lastWs,
    });
  }

  seedTurn(turn: FakeTurnRow): void {
    this.turns.push(turn);
  }

  private hasBlockingTurn(containerId: number, cutoffMin: number): boolean {
    const cutoffMs = Date.now() - cutoffMin * 60_000;
    return this.turns.some(
      (t) =>
        t.agent_container_id === containerId
        && (
          t.status === "admitted"
          || t.status === "accepted"
          || t.status === "rejecting"
          || t.at.getTime() >= cutoffMs
        ),
    );
  }

  private isWsIdle(row: FakeContainerRow, cutoffMin: number): boolean {
    return (
      row.state === "active"
      && row.last_ws_activity !== null
      && row.last_ws_activity.getTime() < Date.now() - cutoffMin * 60_000
    );
  }

  private isCreatedOldEnough(row: FakeContainerRow, quietMin: number): boolean {
    return row.created_at.getTime() < Date.now() - quietMin * 60_000;
  }

  async query(sql: string, params?: unknown[]): Promise<unknown> {
    const trimmed = String(sql).trim();
    if (/^BEGIN/i.test(trimmed)) {
      this.inTx = true;
      this.eventLog.push("BEGIN");
      return { rowCount: 0, rows: [] };
    }
    if (/^COMMIT/i.test(trimmed)) {
      this.inTx = false;
      this.eventLog.push("COMMIT");
      this.onAfterCommit?.();
      return { rowCount: 0, rows: [] };
    }
    if (/^ROLLBACK/i.test(trimmed)) {
      this.inTx = false;
      this.eventLog.push("ROLLBACK");
      return { rowCount: 0, rows: [] };
    }
    if (/pg_try_advisory_xact_lock/i.test(trimmed)) {
      return { rowCount: 1, rows: [{ locked: true }] };
    }
    if (/FROM deploy_state/i.test(trimmed)) {
      if (/FOR SHARE/i.test(trimmed)) this.sawDeployStateForShare = true;
      if (!this.deployState) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...this.deployState }] };
    }
    if (
      /^SELECT id, container_internal_id, user_id\s+FROM agent_containers/i.test(trimmed)
      && /last_ws_activity < NOW\(\)/i.test(trimmed)
    ) {
      const cutoffMin = Number(params?.[0]);
      const limit = Number(params?.[1]);
      const matched = this.rows
        .filter((r) => this.isWsIdle(r, cutoffMin) && !this.hasBlockingTurn(r.id, cutoffMin))
        .sort((a, b) => (a.last_ws_activity?.getTime() ?? 0) - (b.last_ws_activity?.getTime() ?? 0))
        .slice(0, limit);
      return {
        rowCount: matched.length,
        rows: matched.map((r) => ({
          id: String(r.id),
          container_internal_id: r.container_internal_id,
          user_id: String(r.user_id),
        })),
      };
    }
    if (
      /^SELECT c\.id, c\.container_internal_id, c\.user_id\s+FROM agent_containers c/i.test(trimmed)
      && /c\.id > \$4::bigint/i.test(trimmed)
    ) {
      const quietMin = Number(params?.[0]);
      const limit = Number(params?.[1]);
      const afterId = Number(params?.[3]);
      const matched = this.rows
        .filter(
          (r) =>
            r.state === "active"
            && r.container_internal_id !== null
            && r.id > afterId
            && this.isCreatedOldEnough(r, quietMin)
            && !this.hasBlockingTurn(r.id, quietMin),
        )
        .sort((a, b) => a.id - b.id)
        .slice(0, limit);
      return {
        rowCount: matched.length,
        rows: matched.map((r) => ({
          id: String(r.id),
          container_internal_id: r.container_internal_id,
          user_id: String(r.user_id),
        })),
      };
    }
    if (
      /^SELECT id\s+FROM agent_containers/i.test(trimmed)
      && /last_ws_activity < NOW\(\)/i.test(trimmed)
      && /FOR UPDATE/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const cutoffMin = Number(params?.[2]);
      const r = this.rows.find((x) => x.id === id);
      if (r && this.isWsIdle(r, cutoffMin) && !this.hasBlockingTurn(id, cutoffMin)) {
        return { rowCount: 1, rows: [{ id: String(r.id) }] };
      }
      return { rowCount: 0, rows: [] };
    }
    // 语句 1:纯锁容器行 FOR UPDATE(不含 turn_dispatches 子查询)
    if (
      /^SELECT id\s+FROM agent_containers/i.test(trimmed)
      && /created_at < NOW\(\)/i.test(trimmed)
      && /FOR UPDATE/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const quietMin = Number(params?.[2]);
      const expectedCid = String(params?.[3]);
      const r = this.rows.find((x) => x.id === id);
      if (r && r.state === "active" && r.container_internal_id === expectedCid && this.isCreatedOldEnough(r, quietMin)) {
        // 模拟等 FOR KEY SHARE 释放后刚刚可见的新提交 turn_dispatches
        this.onAfterForUpdateAcquired?.(id);
        return { rowCount: 1, rows: [{ id: String(r.id) }] };
      }
      return { rowCount: 0, rows: [] };
    }
    // 语句 2:获锁后独立语句查询 turn_dispatches
    if (/SELECT EXISTS/i.test(trimmed) && /FROM turn_dispatches td/i.test(trimmed) && /AS busy/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const quietMin = Number(params?.[1]);
      return { rowCount: 1, rows: [{ busy: this.hasBlockingTurn(id, quietMin) }] };
    }
    if (/SELECT c\.state,\s*c\.container_internal_id/i.test(trimmed) && /AS open_migration/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.id === id);
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          state: r.state,
          container_internal_id: r.container_internal_id,
          open_migration: false,
        }],
      };
    }
    if (/SELECT id, user_id,\s*host\(bound_ip\)/i.test(trimmed) && /WHERE user_id/i.test(trimmed)) {
      const userId = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.user_id === userId && x.state === "active");
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          id: String(r.id),
          user_id: String(r.user_id),
          bound_ip: r.bound_ip,
          port: r.port,
          container_internal_id: r.container_internal_id,
          host_uuid: null,
          created_at: r.created_at,
          last_ws_activity: r.last_ws_activity,
        }],
      };
    }
    if (/^UPDATE agent_containers/i.test(trimmed) && /SET state='vanished'/i.test(trimmed)) {
      this.onBeforeVanishUpdate?.();
      this.eventLog.push(this.inTx ? "vanished-in-tx" : "vanished-outside-tx");
      const id = Number.parseInt(String(params?.[0]), 10);
      const expectedCid = (params?.[2] as string | null) ?? null;
      const r = this.rows.find((x) => x.id === id);
      if (!r || r.container_internal_id !== expectedCid) {
        return { rowCount: 0, rows: [] };
      }
      const prevState = r.state;
      r.state = "vanished";
      this.rollbackCallbacks.push(() => { r.state = prevState; });
      return { rowCount: 1, rows: [{ host_uuid: null }] };
    }
    if (/runtime_kind = 'desktop'/i.test(trimmed)) {
      return { rowCount: 0, rows: [] };
    }
    throw new Error(`StaleRollFakePool: unhandled SQL: ${trimmed.slice(0, 220)}`);
  }

  private rollbackCallbacks: Array<() => void> = [];

  async connect(): Promise<PoolClient> {
    return {
      query: async (sql: string, params?: unknown[]) => {
        const trimmed = String(sql).trim();
        if (/^BEGIN/i.test(trimmed)) this.rollbackCallbacks = [];
        const res = await this.query(sql, params);
        if (/^ROLLBACK/i.test(trimmed)) {
          for (const fn of this.rollbackCallbacks.reverse()) fn();
          this.rollbackCallbacks = [];
        } else if (/^COMMIT/i.test(trimmed)) {
          this.rollbackCallbacks = [];
        }
        return res;
      },
      release: () => { this.eventLog.push("release"); },
    } as unknown as PoolClient;
  }
}

interface ContainerDockerSpec {
  imageId?: string;
  labels?: Record<string, string>;
  skillsMountSource?: string;
  stopThrows?: boolean;
  removeThrows?: boolean;
}

function makeMultiDocker(
  specs: Record<string, ContainerDockerSpec>,
  eventLog?: string[],
): {
  docker: Docker;
  stopped: string[];
  removed: string[];
} {
  const stopped: string[] = [];
  const removed: string[] = [];
  const docker = {
    getContainer: (id: string) => ({
      inspect: async () => {
        const spec = specs[id];
        if (!spec) {
          const e = new Error(`not found: ${id}`) as Error & { statusCode: number };
          e.statusCode = 404;
          throw e;
        }
        const mounts = spec.skillsMountSource
          ? [{
              Type: "bind",
              Source: spec.skillsMountSource,
              Destination: "/run/oc/claude-config/skills",
              RW: false,
              Propagation: "rprivate",
            }]
          : [];
        return {
          Id: id,
          Image: spec.imageId ?? DESIRED_IMAGE_ID,
          State: { Running: true, Status: "running" },
          Config: {
            User: "1000:1000",
            Image: TEST_IMAGE,
            Labels: spec.labels ?? {},
          },
          HostConfig: { Tmpfs: {} },
          Mounts: mounts,
        };
      },
      stop: async () => {
        eventLog?.push(`docker-stop:${id}`);
        if (specs[id]?.stopThrows) {
          const e = new Error(`stop failed: ${id}`) as Error & { statusCode: number };
          e.statusCode = 500;
          throw e;
        }
        stopped.push(id);
      },
      remove: async () => {
        eventLog?.push(`docker-remove:${id}`);
        if (specs[id]?.removeThrows) {
          const e = new Error(`remove failed: ${id}`) as Error & { statusCode: number };
          e.statusCode = 500;
          throw e;
        }
        removed.push(id);
      },
    }),
  } as unknown as Docker;
  return { docker, stopped, removed };
}

function desiredTuple(extra: Partial<V3RuntimeTuple> = {}): V3RuntimeTuple {
  return {
    imageId: DESIRED_IMAGE_ID,
    releasePath: DESIRED_RELEASE_PATH,
    releaseResolvedPath: DESIRED_RELEASE_PATH,
    bootHash: DESIRED_BOOT_HASH,
    ccbBaselineReady: true,
    ...extra,
  };
}

describe("OCV5-944 stale-runtime idle rolling upgrade", () => {
  let savedChannel: string | undefined;

  before(() => {
    savedChannel = process.env.OC_RUNTIME_CHANNEL;
    process.env.OC_RUNTIME_CHANNEL = "v5";
  });

  after(() => {
    if (savedChannel === undefined) Reflect.deleteProperty(process.env, "OC_RUNTIME_CHANNEL");
    else process.env.OC_RUNTIME_CHANNEL = savedChannel;
  });

  test("常量契约:静默窗口 5min,drain 提交预算 8s(<10s 网关 TTL)", () => {
    assert.equal(DEFAULT_STALE_RUNTIME_QUIET_MIN, 5);
    assert.equal(DRAIN_COMMIT_BUDGET_MS, 8_000);
  });

  test("u4 完整闭环:WS 保活在线时,在飞或刚结束 <5min 不动;满 5min 经无锁 drain + FOR SHARE 稳态锁安全回收", async () => {
    const cidU4 = makeDockerId(4);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 8482, userId: 4, dockerId: cidU4, createdMinAgo: 2880, lastWsMinAgo: 1 });
    pool.seedTurn({ agent_container_id: 8482, status: "accepted", at: minutesAgo(30) });

    let drainCalls = 0;
    const { docker, stopped, removed } = makeMultiDocker(
      {
        [cidU4]: {
          labels: {
            [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME,
            [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH,
          },
        },
      },
      pool.eventLog,
    );
    const cursor: StaleRollCursorState = { afterId: 0 };
    const deps: V3SupervisorDeps = {
      docker,
      pool: pool as unknown as Pool,
      image: TEST_IMAGE,
      runtimeTuple: desiredTuple(),
      adminRuntimeRecycleDrain: async () => {
        assert.equal(pool.inTx, false, "HTTP drain must run outside PG transaction");
        drainCalls++;
        return "accepted";
      },
    };

    const r1 = await runIdleSweepTick(deps, { staleRollCursor: cursor });
    assert.equal(r1.swept, 0);

    pool.turns[0] = { agent_container_id: 8482, status: "terminal", at: minutesAgo(2) };
    const r2 = await runIdleSweepTick(deps, { staleRollCursor: cursor });
    assert.equal(r2.swept, 0);

    pool.turns[0] = { agent_container_id: 8482, status: "terminal", at: minutesAgo(6) };
    const r3 = await runIdleSweepTick(deps, { staleRollCursor: cursor });
    assert.equal(r3.swept, 1);
    assert.equal(r3.staleRuntimeSwept, 1);
    assert.equal(drainCalls, 1);
    assert.equal(pool.sawDeployStateForShare, true, "提交前必须以 FOR SHARE 锁住 deploy_state 单行防并发切换");
    assert.equal(pool.rows[0]!.state, "vanished");
    assert.deepEqual(stopped, [cidU4]);
    assert.deepEqual(removed, [cidU4]);
  });

  test("双语句快照与 desktop 隔离:FOR UPDATE 获锁后新快照检出刚提交 dispatch;desktop 失效绑定绝不清空回落 Docker", async () => {
    const cidRace = makeDockerId(21);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 21, userId: 210, dockerId: cidRace, createdMinAgo: 300, lastWsMinAgo: 1 });
    const { docker, stopped } = makeMultiDocker({
      [cidRace]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });

    // 模拟 FOR UPDATE 等完 FOR KEY SHARE 刚拿到锁的那一刻,新 turn_dispatches 才变为已提交可见
    pool.onAfterForUpdateAcquired = (cid) => {
      pool.seedTurn({ agent_container_id: cid, status: "admitted", at: new Date() });
    };

    const r = await runIdleSweepTick(
      {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: async () => "accepted",
      },
      { staleRollCursor: { afterId: 0 } },
    );
    assert.equal(r.swept, 0, "第二条独立 turn_dispatches 查询必须观察到获锁后刚提交的 dispatch");
    assert.equal(r.racedWithActivity, 1);
    assert.equal(stopped.length, 0);
    assert.equal(pool.rows[0]!.state, "active");

    // 验证 admitDispatch:docker vanished 清为 null,而 desktop 即使非 active 也保留原绑定 ID(不误回落 Docker)
    const insertedContainerIds: Array<unknown> = [];
    const makeAdmitClient = (rowState: string, rowKind: string): Queryable =>
      ({
        async query(sql: string, params: unknown[] = []) {
          const s = sql.replace(/\s+/g, " ");
          if (s.includes("SELECT state, runtime_kind FROM agent_containers") && s.includes("FOR KEY SHARE")) {
            return { rowCount: 1, rows: [{ state: rowState, runtime_kind: rowKind }] };
          }
          if (s.includes("FROM turn_dispatches") && s.includes("FOR UPDATE")) {
            return { rowCount: 0, rows: [] };
          }
          if (s.startsWith("INSERT INTO turn_dispatches")) {
            insertedContainerIds.push(params[12]);
            return {
              rowCount: 1,
              rows: [{
                trace_id: null,
                dispatch_id: String(params[0]),
                user_id: "4",
                session_id: "s-1",
                client_message_id: String(params[3]),
                agent_id: "main",
                model: null,
                request_hash: "h1",
                billing_request_id: "b1",
                attempt_no: 1,
                status: "admitted",
                outcome: null,
                failure_code: null,
                conflict_reason: null,
                resolution: null,
                resolved_at: null,
                client_notified: false,
                owner_id: "owner-1",
                lease_epoch: "1",
                lease_until: new Date(Date.now() + 60_000),
                anchor_seq: "1",
                admitted_at: new Date(),
                accepted_at: null,
                terminal_at: null,
                last_attempt_at: new Date(),
                agent_container_id: params[12],
                runtime_kind: params[13],
              }],
            };
          }
          return { rowCount: 0, rows: [] };
        },
      }) as unknown as Queryable;

    await admitDispatch(makeAdmitClient("vanished", "docker"), {
      dispatchId: "d-docker",
      userId: 4n,
      sessionId: "s-1",
      clientMessageId: "cm-docker",
      agentId: "main",
      model: null,
      requestHash: "h1",
      billingRequestId: "b1",
      ownerId: "owner-1",
      anchorSeq: 1n,
      agentContainerId: 8482,
      runtimeKind: "docker",
    });
    await admitDispatch(makeAdmitClient("vanished", "desktop"), {
      dispatchId: "d-desktop",
      userId: 4n,
      sessionId: "s-1",
      clientMessageId: "cm-desktop",
      agentId: "main",
      model: null,
      requestHash: "h1",
      billingRequestId: "b1",
      ownerId: "owner-1",
      anchorSeq: 2n,
      agentContainerId: 9001,
      runtimeKind: "desktop",
    });
    assert.deepEqual(insertedContainerIds, [null, 9001]);
  });

  test("drain 期限双重守卫:COMMIT 前超 8s 直接 ROLLBACK;极端 COMMIT 返回超 8s 且重发 drain busy 时跳过 docker stop", async () => {
    const cidPreCommitSlow = makeDockerId(31);
    const cidPostCommitSlow = makeDockerId(32);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 31, userId: 310, dockerId: cidPreCommitSlow, createdMinAgo: 300, lastWsMinAgo: 1 });

    const { docker, stopped } = makeMultiDocker({
      [cidPreCommitSlow]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
      [cidPostCommitSlow]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });

    // 1) COMMIT 前超 8s → ROLLBACK 撤销 vanished
    let clock1 = 1_000_000;
    pool.onBeforeVanishUpdate = () => { clock1 += DRAIN_COMMIT_BUDGET_MS + 200; };
    const r1 = await runIdleSweepTick(
      {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: async () => "accepted",
      },
      { now: () => clock1, staleRollCursor: { afterId: 0 } },
    );
    assert.equal(r1.swept, 0);
    assert.equal(pool.rows[0]!.state, "active");

    // 2) COMMIT 尾延迟跨过 8s 窗口,stop 前自动重发 drain 发现容器已接新活(busy)→ 跳过 docker stop 保活在途任务
    pool.onBeforeVanishUpdate = undefined;
    pool.rows = [];
    pool.seedContainer({ id: 32, userId: 320, dockerId: cidPostCommitSlow, createdMinAgo: 300, lastWsMinAgo: 1 });
    let clock2 = 2_000_000;
    pool.onAfterCommit = () => { clock2 += DRAIN_COMMIT_BUDGET_MS + 1_500; };
    let drainCallNo = 0;
    const r2 = await runIdleSweepTick(
      {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: async () => {
          drainCallNo++;
          return drainCallNo === 1 ? "accepted" : "busy";
        },
      },
      { now: () => clock2, staleRollCursor: { afterId: 0 } },
    );
    assert.equal(drainCallNo, 2, "COMMIT 超时后必须在 docker stop 前重发 drain 复核");
    assert.equal(r2.swept, 0);
    assert.equal(r2.errors.length, 1);
    assert.equal(stopped.length, 0, "重发 drain 返回 busy 时严禁强杀容器");
  });

  test("稳态下纯 ccb-baseline/skills 漂移自动收敛(豁免 syntheticEval),蓝绿 canary 暂停,CCB 基线损坏阻断", async () => {
    const cidOldSkills = makeDockerId(51);
    const cidSynth = makeDockerId(52);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 51, userId: 510, dockerId: cidOldSkills, createdMinAgo: 300, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 52, userId: 247, dockerId: cidSynth, createdMinAgo: 280, lastWsMinAgo: 1 });

    const newSkills = "/opt/openclaude/openclaude-v5-releases/rel-new/packages/commercial/agent-sandbox/ccb-baseline/skills";
    const oldSkills = "/opt/openclaude/openclaude-v5-releases/rel-old/packages/commercial/agent-sandbox/ccb-baseline/skills";
    const { docker, stopped } = makeMultiDocker({
      [cidOldSkills]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        skillsMountSource: oldSkills,
      },
      [cidSynth]: {
        labels: {
          [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME,
          [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH,
          [SYNTHETIC_EVAL_MANIFEST_LABEL]: "f".repeat(64),
        },
        skillsMountSource: "/var/lib/openclaude-v5/synthetic-eval-overlay/custom/skills",
      },
    });

    // 1) 基线损坏阻断
    const rBroken = await runIdleSweepTick(
      {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple({ ccbBaselineReady: false, skillsDirResolvedPath: newSkills }),
        adminRuntimeRecycleDrain: async () => "accepted",
      },
      { staleRollCursor: { afterId: 0 } },
    );
    assert.equal(rBroken.swept, 0);

    // 2) 蓝绿 canary 暂停(防双槽 skills 路径乒乓)
    pool.deployState = { phase: "canary", candidate_slot: "A", lock_version: "2877" };
    const rCanary = await runIdleSweepTick(
      {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple({ skillsDirResolvedPath: newSkills }),
        adminRuntimeRecycleDrain: async () => "accepted",
      },
      { staleRollCursor: { afterId: 0 } },
    );
    assert.equal(rCanary.swept, 0);

    // 3) 全量切流进入 stable 稳态 → 纯 skills 漂移容器自动收敛,syntheticEval 容器豁免
    pool.deployState = { phase: "stable", candidate_slot: null, lock_version: "2878" };
    const rStable = await runIdleSweepTick(
      {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple({ skillsDirResolvedPath: newSkills }),
        adminRuntimeRecycleDrain: async () => "accepted",
      },
      { staleRollCursor: { afterId: 0 } },
    );
    assert.equal(rStable.staleRuntimeSwept, 1);
    assert.deepEqual(stopped, [cidOldSkills]);
    assert.equal(pool.rows.find((x) => x.id === 51)!.state, "vanished");
    assert.equal(pool.rows.find((x) => x.id === 52)!.state, "active");
  });

  test("批次中途 current 软链翻转立即停批,且 vanished 失败扣预算 + 跨 tick 游标翻页回绕", async () => {
    const cidHealthy1 = makeDockerId(61);
    const cidHealthy2 = makeDockerId(62);
    const cidFailClean = makeDockerId(63);
    const cidTailStale = makeDockerId(64);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 61, userId: 610, dockerId: cidHealthy1, createdMinAgo: 500, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 62, userId: 620, dockerId: cidHealthy2, createdMinAgo: 450, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 63, userId: 630, dockerId: cidFailClean, createdMinAgo: 400, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 64, userId: 640, dockerId: cidTailStale, createdMinAgo: 350, lastWsMinAgo: 1 });

    const { docker, stopped } = makeMultiDocker({
      [cidHealthy1]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
      [cidHealthy2]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
      [cidFailClean]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: true,
        removeThrows: true,
      },
      [cidTailStale]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });

    const tempPlatform = mkdtempSync(join(tmpdir(), "ocv5-944-plat-"));
    try {
      const bundleA = join(tempPlatform, "bundles", "aaaaaaaaaaaa");
      const bundleB = join(tempPlatform, "bundles", "bbbbbbbbbbbb");
      mkdirSync(bundleA, { recursive: true });
      mkdirSync(bundleB, { recursive: true });
      const curLink = join(tempPlatform, "current");
      symlinkSync("bundles/aaaaaaaaaaaa", curLink);

      const cursor: StaleRollCursorState = { afterId: 0 };
      const deps: V3SupervisorDeps = {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple({
          platformRoot: tempPlatform,
          bundlePath: bundleA,
          bundleResolvedPath: bundleA,
        }),
        adminRuntimeRecycleDrain: async () => "accepted",
      };

      const t1 = await runIdleSweepTick(deps, { batchLimit: 1, staleScanPageSize: 2, staleRollCursor: cursor });
      assert.equal(t1.swept, 0);
      assert.equal(cursor.afterId, 62);

      const t2 = await runIdleSweepTick(deps, { batchLimit: 1, staleScanPageSize: 2, staleRollCursor: cursor });
      assert.equal(t2.swept, 0);
      assert.equal(t2.errors.length, 1);
      assert.equal(pool.rows.find((x) => x.id === 63)!.state, "vanished");
      assert.equal(pool.rows.find((x) => x.id === 64)!.state, "active");
      assert.equal(cursor.afterId, 63);

      // 测试切换停批:先让 current 翻到 bundleB → 64 在提交前核验发现切换立即 ROLLBACK
      unlinkSync(curLink);
      symlinkSync("bundles/bbbbbbbbbbbb", curLink);
      const tFlip = await runIdleSweepTick(deps, { batchLimit: 1, staleScanPageSize: 2, staleRollCursor: cursor });
      assert.equal(tFlip.swept, 0);
      assert.equal(pool.rows.find((x) => x.id === 64)!.state, "active");

      // 恢复 current 对齐 → 64 成功回收并回绕归 0
      unlinkSync(curLink);
      symlinkSync("bundles/aaaaaaaaaaaa", curLink);
      cursor.afterId = 63;
      const t3 = await runIdleSweepTick(deps, { batchLimit: 1, staleScanPageSize: 2, staleRollCursor: cursor });
      assert.equal(t3.swept, 1);
      assert.deepEqual(stopped, [cidTailStale]);
      assert.equal(cursor.afterId, 0);
    } finally {
      rmSync(tempPlatform, { recursive: true, force: true });
    }
  });
});
