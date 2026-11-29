/**
 * OCV5-944 — 存量旧版本用户容器在无在飞回合时的空闲自动滚动升级(v3staleRuntimeRoll)单测。
 *
 * 覆盖真实业务入口及 T2 全部并发/代次/隔离护栏:
 *   1. oc-v5-u4 完整复现闭环:WS 保活在线(last_ws_activity 仅 1min 前)下在飞/刚结束不打断,满 5min 自动无感滚动;
 *   2. 双语句快照与 desktop 隔离:FOR UPDATE 获锁后发出独立 turn_dispatches 查询消除旧快照盲区;
 *      admitDispatch 对 vanished docker 解绑旧 ID、对 desktop 保持绑定不跨 kind 回落;
 *   3. 两阶段代际围栏交接 + 真实 RuntimeRecycleDrainCoordinator 联动 runOrphanReconcileTick:
 *      - COMMIT 前超 8s 直接 ROLLBACK;
 *      - 8–10s COMMIT 尾延迟下自动等首轮 10s 双闸到期再重发 drain(避免协调器返 drain_in_progress),空闲时安全收敛,有新回合时保持 active;
 *      - >10s TTL 过期且容器已接新回合时保持 state='active',后续 runOrphanReconcileTick 绝不误杀在途容器,makeV3EnsureRunning 不并行重建;
 *   4. 必需 CCB 基线损坏(ccbBaselineReady=false)阻断滚动;
 *   5. deploy_state FOR SHARE 互斥 + 蓝绿 canary 暂停 + 稳态下纯 ccb-baseline/skills 漂移自动收敛(豁免 syntheticEval);
 *   6. Docker stop 失败保持 state='active' 防孤儿误杀,stop 成功仅 remove 失败收敛 vanished,均严格扣减 batchLimit 预算 + 跨 tick 游标回绕。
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
  DRAIN_FENCE_TTL_MS,
  makeV3EnsureRunning,
  RUNTIME_BOOT_HASH_LABEL_KEY,
  RUNTIME_RELEASE_LABEL_KEY,
  runIdleSweepTick,
  runOrphanReconcileTick,
  type StaleRollCursorState,
  type V3RuntimeTuple,
  type V3SupervisorDeps,
} from "../agent-sandbox/index.js";
import { RUNTIME_CHANNEL_LABEL_KEY } from "../compute-pool/containerService.js";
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
  host_uuid: string | null;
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
  onBeforeCommit?: () => void;
  onAfterCommit?: () => void;
  sawDeployStateForShare = false;
  eventLog: string[] = [];
  inTx = false;

  seedContainer(input: {
    id: number;
    userId: number;
    dockerId: string;
    hostUuid?: string | null;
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
      host_uuid: input.hostUuid ?? null,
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
      if (/FOR SHARE/i.test(trimmed)) {
        this.sawDeployStateForShare = true;
        this.onBeforeCommit?.();
      }
      if (!this.deployState) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...this.deployState }] };
    }
    if (
      /^SELECT id, container_internal_id, host_uuid\s+FROM agent_containers/i.test(trimmed)
    ) {
      const limit = Number(params?.[0] ?? 200);
      const matched = this.rows
        .filter((r) => r.state === "active")
        .sort((a, b) => a.id - b.id)
        .slice(0, limit);
      return {
        rowCount: matched.length,
        rows: matched.map((r) => ({
          id: String(r.id),
          container_internal_id: r.container_internal_id,
          host_uuid: r.host_uuid,
        })),
      };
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
      /^SELECT id(?:,\s*host_uuid)?\s+FROM agent_containers/i.test(trimmed)
      && /created_at < NOW\(\)/i.test(trimmed)
      && /FOR UPDATE/i.test(trimmed)
    ) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const quietMin = Number(params?.[2]);
      const expectedCid = String(params?.[3]);
      const r = this.rows.find((x) => x.id === id);
      if (r && r.state === "active" && r.container_internal_id === expectedCid && this.isCreatedOldEnough(r, quietMin)) {
        this.onAfterForUpdateAcquired?.(id);
        return { rowCount: 1, rows: [{ id: String(r.id), host_uuid: r.host_uuid }] };
      }
      return { rowCount: 0, rows: [] };
    }
    // 语句 2:获锁后独立语句查询 turn_dispatches
    if (/SELECT EXISTS/i.test(trimmed) && /FROM turn_dispatches td/i.test(trimmed) && /AS busy/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const quietMin = Number(params?.[1]);
      return { rowCount: 1, rows: [{ busy: this.hasBlockingTurn(id, quietMin) }] };
    }
    if (/SELECT c\.state,\s*c\.last_ws_activity,\s*c\.container_internal_id/i.test(trimmed) && /AS open_migration/i.test(trimmed)) {
      const id = Number.parseInt(String(params?.[0]), 10);
      const r = this.rows.find((x) => x.id === id);
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          state: r.state,
          last_ws_activity: r.last_ws_activity,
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
          host_uuid: r.host_uuid,
          created_at: r.created_at,
          last_ws_activity: r.last_ws_activity,
        }],
      };
    }
    if (/^UPDATE agent_containers/i.test(trimmed) && /SET state='vanished'/i.test(trimmed)) {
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
      return { rowCount: 1, rows: [{ host_uuid: r.host_uuid }] };
    }
    if (/^UPDATE agent_containers/i.test(trimmed) && /last_ws_activity\s*=\s*NOW\(\)/i.test(trimmed)) {
      return { rowCount: 1, rows: [] };
    }
    if (/\b(?:FROM|JOIN)\s+agent_migrations\b/i.test(trimmed)) {
      return { rowCount: 0, rows: [] };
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
  onStop?: () => Promise<void> | void;
  removeThrows?: boolean;
  createdSecAgo?: number;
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
  const runningState = new Map<string, boolean>();
  const removedSet = new Set<string>();
  for (const id of Object.keys(specs)) {
    runningState.set(id, true);
  }
  const docker = {
    listContainers: async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      return Object.entries(specs)
        .filter(([id]) => !removedSet.has(id))
        .map(([id, spec]) => ({
          Id: id,
          Created: nowSec - (spec.createdSecAgo ?? 7_200),
          Labels: {
            "com.openclaude.v3.managed": "1",
            [RUNTIME_CHANNEL_LABEL_KEY]: "v5",
            ...(spec.labels ?? {}),
          },
        }));
    },
    getContainer: (id: string) => ({
      inspect: async () => {
        const spec = specs[id];
        if (!spec || removedSet.has(id)) {
          const e = new Error(`not found: ${id}`) as Error & { statusCode: number };
          e.statusCode = 404;
          throw e;
        }
        const isRunning = runningState.get(id) ?? true;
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
          State: { Running: isRunning, Status: isRunning ? "running" : "exited" },
          Config: {
            User: "1000:1000",
            Image: TEST_IMAGE,
            Labels: {
              "com.openclaude.v3.managed": "1",
              [RUNTIME_CHANNEL_LABEL_KEY]: "v5",
              ...(spec.labels ?? {}),
            },
          },
          HostConfig: { Tmpfs: {} },
          Mounts: mounts,
        };
      },
      logs: async () => Buffer.alloc(0),
      stop: async () => {
        eventLog?.push(`docker-stop:${id}`);
        await specs[id]?.onStop?.();
        if (specs[id]?.stopThrows) {
          const e = new Error(`stop failed: ${id}`) as Error & { statusCode: number };
          e.statusCode = 500;
          throw e;
        }
        runningState.set(id, false);
        stopped.push(id);
      },
      remove: async (opts?: { force?: boolean }) => {
        eventLog?.push(`docker-remove:${id}`);
        if ((runningState.get(id) ?? true) && opts?.force === false) {
          const e = new Error(`cannot remove running container: ${id}`) as Error & { statusCode: number };
          e.statusCode = 409;
          throw e;
        }
        if (specs[id]?.removeThrows) {
          const e = new Error(`remove failed: ${id}`) as Error & { statusCode: number };
          e.statusCode = 500;
          throw e;
        }
        removedSet.add(id);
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

interface RealDrainHarness {
  drainAdapter: () => Promise<"accepted" | "busy" | "failed">;
  setActiveTurns: (count: number) => void;
  getClock: () => number;
  advanceClock: (ms: number) => void;
  sleep: (ms: number) => Promise<void>;
  getAttemptCount: () => number;
}

async function createRealDrainCoordinatorHarness(initialClock = 1_000_000): Promise<RealDrainHarness> {
  const gatewayDrainUrl = new URL("../../../gateway/src/runtimeRecycleDrain.ts", import.meta.url).href;
  const mod = (await import(gatewayDrainUrl)) as {
    RuntimeRecycleDrainCoordinator: new (deps: {
      ttlMs: number;
      now: () => number;
      armGatewayDrain: (until: number) => void;
      isGatewayDrainActive: (now: number) => boolean;
      releaseGatewayDrain: () => void;
      armSessionDrain: (ttlMs: number) => { accepted: boolean; activeTurns: number };
      isSessionDrainActive: (now: number) => boolean;
      releaseSessionDrain: () => void;
      activeIngress: () => number;
      countDurableRunning: () => Promise<number>;
    }) => {
      attempt: () => Promise<
        | { ok: true; status: 200; drainTtlMs: number }
        | { ok: false; status: 409 | 503; reason: string }
      >;
    };
  };

  let clock = initialClock;
  let gatewayUntil = 0;
  let sessionUntil = 0;
  let activeTurns = 0;
  let attempts = 0;

  const coordinator = new mod.RuntimeRecycleDrainCoordinator({
    ttlMs: DRAIN_FENCE_TTL_MS,
    now: () => clock,
    armGatewayDrain: (until) => { gatewayUntil = until; },
    isGatewayDrainActive: (now) => gatewayUntil > now,
    releaseGatewayDrain: () => { gatewayUntil = 0; },
    armSessionDrain: (ttlMs) => {
      if (activeTurns > 0) return { accepted: false, activeTurns };
      sessionUntil = clock + ttlMs;
      return { accepted: true, activeTurns: 0 };
    },
    isSessionDrainActive: (now) => sessionUntil > now,
    releaseSessionDrain: () => { sessionUntil = 0; },
    activeIngress: () => 0,
    countDurableRunning: async () => activeTurns,
  });

  return {
    drainAdapter: async () => {
      attempts++;
      const d = await coordinator.attempt();
      if (d.ok) return "accepted";
      if (d.status === 409) return "busy";
      return "failed";
    },
    setActiveTurns: (n) => { activeTurns = n; },
    getClock: () => clock,
    advanceClock: (ms) => { clock += ms; },
    sleep: async (ms) => { clock += ms; },
    getAttemptCount: () => attempts,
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
    assert.equal(DRAIN_FENCE_TTL_MS, 10_000);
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
    const stopIdx = pool.eventLog.indexOf(`docker-stop:${cidU4}`);
    const vanishIdx = pool.eventLog.indexOf("vanished-outside-tx");
    assert.ok(stopIdx >= 0 && vanishIdx > stopIdx, "必须先安全停止容器再收敛 vanished 终态");
  });

  test("双语句快照与 desktop 隔离:FOR UPDATE 获锁后新快照检出刚提交 dispatch;desktop 失效绑定绝不清空回落 Docker", async () => {
    const cidRace = makeDockerId(21);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 21, userId: 210, dockerId: cidRace, createdMinAgo: 300, lastWsMinAgo: 1 });
    const { docker, stopped } = makeMultiDocker({
      [cidRace]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });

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

  test("真实 RuntimeRecycleDrainCoordinator 联动 runOrphanReconcileTick:覆盖 COMMIT 前超限、8–10s 双闸窗口与 >10s 新回合保护", async () => {
    // 1) COMMIT 前超 8s → ROLLBACK 放弃,state 保持 active
    const cidPreCommitSlow = makeDockerId(31);
    const pool1 = new StaleRollFakePool();
    pool1.seedContainer({ id: 31, userId: 310, dockerId: cidPreCommitSlow, createdMinAgo: 300, lastWsMinAgo: 1 });
    const docker1 = makeMultiDocker({
      [cidPreCommitSlow]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });
    const h1 = await createRealDrainCoordinatorHarness(1_000_000);
    pool1.onBeforeCommit = () => { h1.advanceClock(DRAIN_COMMIT_BUDGET_MS + 200); };
    const r1 = await runIdleSweepTick(
      {
        docker: docker1.docker,
        pool: pool1 as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: h1.drainAdapter,
      },
      { now: h1.getClock, sleep: h1.sleep, staleRollCursor: { afterId: 0 } },
    );
    assert.equal(r1.swept, 0);
    assert.equal(pool1.rows[0]!.state, "active");

    // 2) 第 9 秒(8–10s 双闸仍在窗口)且容器保持空闲 → 自动等满 10s TTL 后真实协调器二次受理并安全回收
    const cidNineSecIdle = makeDockerId(32);
    const pool2 = new StaleRollFakePool();
    pool2.seedContainer({ id: 32, userId: 320, dockerId: cidNineSecIdle, createdMinAgo: 300, lastWsMinAgo: 1 });
    const docker2 = makeMultiDocker({
      [cidNineSecIdle]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });
    const h2 = await createRealDrainCoordinatorHarness(2_000_000);
    let injectedFirstDelay = false;
    pool2.onAfterCommit = () => {
      if (!injectedFirstDelay) {
        injectedFirstDelay = true;
        h2.advanceClock(9_000); // 9s:处于 [8s, 10s) 协调器双闸重叠区间
      }
    };
    const r2 = await runIdleSweepTick(
      {
        docker: docker2.docker,
        pool: pool2 as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: h2.drainAdapter,
      },
      { now: h2.getClock, sleep: h2.sleep, staleRollCursor: { afterId: 0 } },
    );
    assert.equal(h2.getAttemptCount(), 2, "第 9 秒必须等待首轮 10s 双闸到期后重发第二次真实 drain");
    assert.equal(r2.swept, 1, "等待首轮双闸到期后真实协调器不再返 drain_in_progress,空闲容器正常收敛");
    assert.equal(pool2.rows[0]!.state, "vanished");

    // 3) 第 9 秒(8–10s)等待期间新回合进入 + 4) >10s TTL 过期后容器已接新回合 →
    //    两场景均必须保持 state='active',随后真实 runOrphanReconcileTick 绝不误杀在途容器,ensureRunning 绝不并行重建
    for (const commitDelayMs of [9_000, 12_500]) {
      const cidBusy = makeDockerId(commitDelayMs === 9_000 ? 33 : 34);
      const poolBusy = new StaleRollFakePool();
      poolBusy.seedContainer({ id: 33, userId: 330, dockerId: cidBusy, createdMinAgo: 300, lastWsMinAgo: 1 });
      const dockerBusy = makeMultiDocker({
        [cidBusy]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
      });
      const hBusy = await createRealDrainCoordinatorHarness(5_000_000);
      poolBusy.onAfterCommit = () => {
        hBusy.advanceClock(commitDelayMs);
        hBusy.setActiveTurns(1); // 新回合已在容器内运行
      };
      const depsBusy: V3SupervisorDeps = {
        docker: dockerBusy.docker,
        pool: poolBusy as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: hBusy.drainAdapter,
      };

      const rBusy = await runIdleSweepTick(depsBusy, {
        now: hBusy.getClock,
        sleep: hBusy.sleep,
        staleRollCursor: { afterId: 0 },
      });
      assert.equal(rBusy.swept, 0);
      assert.equal(rBusy.skippedBusy, 1);
      assert.equal(rBusy.errors.length, 0);
      assert.equal(poolBusy.rows[0]!.state, "active", `delay=${commitDelayMs}ms 下必须保持受保护态 active`);
      assert.equal(dockerBusy.stopped.length, 0);

      // 联动真实 v3orphanReconcile:Direction A 必须识别该容器属于 dbActiveCids,0 误杀
      const orphanRes = await runOrphanReconcileTick(depsBusy, { safetyRaceWindowSec: 60 });
      assert.equal(orphanRes.dockerOrphansRemoved, 0, `delay=${commitDelayMs}ms 下 orphanReconcile 严禁误删在途容器`);
      assert.equal(orphanRes.dbOrphansVanished, 0);
      assert.equal(dockerBusy.stopped.length, 0);
      assert.equal(dockerBusy.removed.length, 0);

      // 联动真实 makeV3EnsureRunning:看到 active + drain busy 时复用原运行容器,绝不并行 provision
      const ensureRunning = makeV3EnsureRunning(depsBusy, {
        requestRuntimeRecycleDrain: async () => hBusy.drainAdapter(),
        probeHealthz: async () => true,
        probeWsUpgrade: async () => true,
      });
      const ep = await ensureRunning(330n);
      assert.equal(ep.containerId, 33);
      assert.equal(ep.coldStart, false);
    }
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

  test("stop 失败且容器仍运行保持 active,stop 成功仅 remove 失败收敛 vanished,均扣预算 + 跨 tick 游标与切换停批", async () => {
    const cidHealthy1 = makeDockerId(61);
    const cidHealthy2 = makeDockerId(62);
    const cidStopFail = makeDockerId(63);
    const cidRmFail = makeDockerId(64);
    const cidTailStale = makeDockerId(65);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 61, userId: 610, dockerId: cidHealthy1, createdMinAgo: 500, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 62, userId: 620, dockerId: cidHealthy2, createdMinAgo: 450, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 63, userId: 630, dockerId: cidStopFail, createdMinAgo: 400, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 64, userId: 640, dockerId: cidRmFail, createdMinAgo: 380, lastWsMinAgo: 1 });
    pool.seedContainer({ id: 65, userId: 650, dockerId: cidTailStale, createdMinAgo: 350, lastWsMinAgo: 1 });

    const { docker, stopped } = makeMultiDocker({
      [cidHealthy1]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
      [cidHealthy2]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: DESIRED_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
      [cidStopFail]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: true,
        removeThrows: true,
      },
      [cidRmFail]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: false,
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

      // 63:stop 与 remove 均失败且容器仍在运行 → 保持 active(防 orphanReconcile 误杀)且消耗 1 个预算
      const t2 = await runIdleSweepTick(deps, { batchLimit: 1, staleScanPageSize: 2, staleRollCursor: cursor });
      assert.equal(t2.swept, 0);
      assert.equal(t2.errors.length, 1);
      assert.equal(pool.rows.find((x) => x.id === 63)!.state, "active");
      assert.equal(cursor.afterId, 63);

      // 64:stop 成功(容器已停止)仅 remove 失败 → 收敛 vanished 终态且消耗 1 个预算
      const t2b = await runIdleSweepTick(deps, { batchLimit: 1, staleScanPageSize: 2, staleRollCursor: cursor });
      assert.equal(t2b.swept, 0);
      assert.equal(t2b.errors.length, 1);
      assert.equal(pool.rows.find((x) => x.id === 64)!.state, "vanished");
      assert.equal(cursor.afterId, 64);

      // 测试切换停批:先让 current 翻到 bundleB → 65 在校验前发现切换立即停批保持 active
      unlinkSync(curLink);
      symlinkSync("bundles/bbbbbbbbbbbb", curLink);
      const tFlip = await runIdleSweepTick(deps, { batchLimit: 1, staleScanPageSize: 2, staleRollCursor: cursor });
      assert.equal(tFlip.swept, 0);
      assert.equal(pool.rows.find((x) => x.id === 65)!.state, "active");

      // 恢复 current 对齐 → 65 成功回收并回绕归 0
      unlinkSync(curLink);
      symlinkSync("bundles/aaaaaaaaaaaa", curLink);
      cursor.afterId = 64;
      const t3 = await runIdleSweepTick(deps, { batchLimit: 1, staleScanPageSize: 2, staleRollCursor: cursor });
      assert.equal(t3.swept, 1);
      assert.deepEqual(stopped, [cidRmFail, cidTailStale]);
      assert.equal(cursor.afterId, 0);
    } finally {
      rmSync(tempPlatform, { recursive: true, force: true });
    }
  });

  test("多宿主 legacy host_uuid=null 及跨宿主缺 containerService 时拒绝跳过清理后误标 vanished,保持 active", async () => {
    const cidNullHost = makeDockerId(71);
    const pool = new StaleRollFakePool();
    pool.seedContainer({ id: 71, userId: 710, dockerId: cidNullHost, hostUuid: null, createdMinAgo: 300, lastWsMinAgo: 1 });
    const { docker, stopped, removed } = makeMultiDocker({
      [cidNullHost]: { labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH } },
    });

    const multiHostDeps: V3SupervisorDeps = {
      docker,
      pool: pool as unknown as Pool,
      image: TEST_IMAGE,
      selfHostId: "00000000-0000-0000-0000-000000000001",
      containerService: {
        inspect: async () => { throw new Error("unexpected remote inspect"); },
        stop: async () => { throw new Error("unexpected remote stop"); },
        remove: async () => { throw new Error("unexpected remote remove"); },
      } as unknown as V3SupervisorDeps["containerService"],
      runtimeTuple: desiredTuple(),
      adminRuntimeRecycleDrain: async () => "accepted",
    };

    const rNullHost = await runIdleSweepTick(multiHostDeps, { staleRollCursor: { afterId: 0 } });
    assert.equal(rNullHost.swept, 0, "cleanupV3ContainerDocker 跳过清理时严禁计入 swept");
    assert.equal(rNullHost.skippedGeneration, 1);
    assert.equal(stopped.length, 0);
    assert.equal(removed.length, 0);
    assert.equal(pool.rows[0]!.state, "active", "未实际停止容器时必须保持 state='active'");

    const orphanRes = await runOrphanReconcileTick(multiHostDeps, { safetyRaceWindowSec: 60 });
    assert.equal(orphanRes.dockerOrphansRemoved, 0, "保持 active 后 orphanReconcile 不得误删本地存活容器");
    assert.equal(stopped.length, 0);
    assert.equal(removed.length, 0);
  });

  test("慢提交(7.9s)及慢 stop 失败跨过 10s 围栏后新回合进入:严禁强删仍运行容器,保持 active 且 swept=0", async () => {
    // 场景 A:t=0 drain 成功 → t=7.9s COMMIT 返回(剩余围栏 <7s) → 必须先等 10s 到期重排空;若 t=9.5s 新回合进入则根本不发 stop/remove
    const cidSlowCommit = makeDockerId(81);
    const poolA = new StaleRollFakePool();
    poolA.seedContainer({ id: 81, userId: 810, dockerId: cidSlowCommit, createdMinAgo: 300, lastWsMinAgo: 1 });
    const hA = await createRealDrainCoordinatorHarness(8_000_000);
    let stopCalledA = 0;
    const dockerA = makeMultiDocker({
      [cidSlowCommit]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: true,
        onStop: () => { stopCalledA++; },
      },
    });
    poolA.onAfterCommit = () => {
      hA.advanceClock(7_900);
      hA.setActiveTurns(1); // 10s 围栏到期瞬间新回合进入
    };
    const rA = await runIdleSweepTick(
      {
        docker: dockerA.docker,
        pool: poolA as unknown as Pool,
        image: TEST_IMAGE,
        runtimeTuple: desiredTuple(),
        adminRuntimeRecycleDrain: hA.drainAdapter,
      },
      { now: hA.getClock, sleep: hA.sleep, staleRollCursor: { afterId: 0 } },
    );
    assert.equal(stopCalledA, 0, "剩余双闸不足 7s 时不得直接发 docker stop");
    assert.equal(dockerA.removed.length, 0, "严禁对在途新回合容器执行 remove");
    assert.equal(rA.swept, 0);
    assert.equal(rA.skippedBusy, 1);
    assert.equal(poolA.rows[0]!.state, "active");

    // 场景 B:stop 在 t=100ms 发起,但 daemon 卡顿 10.4s 后 stop 失败且期间新回合进入 → 严禁继续 force-remove,识别 busy 保持 active
    const cidSlowStop = makeDockerId(82);
    const poolB = new StaleRollFakePool();
    poolB.seedContainer({ id: 82, userId: 820, dockerId: cidSlowStop, createdMinAgo: 300, lastWsMinAgo: 1 });
    const hB = await createRealDrainCoordinatorHarness(9_000_000);
    const dockerB = makeMultiDocker({
      [cidSlowStop]: {
        labels: { [RUNTIME_RELEASE_LABEL_KEY]: OLD_RELEASE_NAME, [RUNTIME_BOOT_HASH_LABEL_KEY]: DESIRED_BOOT_HASH },
        stopThrows: true,
        onStop: async () => {
          hB.setActiveTurns(1);
          await hB.sleep(10_400); // 跨过 10s 双闸窗口且新回合已进入
        },
      },
    });
    const depsB: V3SupervisorDeps = {
      docker: dockerB.docker,
      pool: poolB as unknown as Pool,
      image: TEST_IMAGE,
      runtimeTuple: desiredTuple(),
      adminRuntimeRecycleDrain: hB.drainAdapter,
    };
    const rB = await runIdleSweepTick(depsB, {
      now: hB.getClock,
      sleep: hB.sleep,
      staleRollCursor: { afterId: 0 },
    });
    assert.equal(dockerB.removed.length, 0, "stop 失败且容器仍运行时严禁执行 force-remove");
    assert.equal(rB.swept, 0);
    assert.equal(rB.skippedBusy, 1);
    assert.equal(rB.errors.length, 0);
    assert.equal(poolB.rows[0]!.state, "active");

    const orphanB = await runOrphanReconcileTick(depsB, { safetyRaceWindowSec: 60 });
    assert.equal(orphanB.dockerOrphansRemoved, 0);
    assert.equal(dockerB.removed.length, 0);
  });
});
