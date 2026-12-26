/**
 * liveFrameMaintenanceScheduler 调度行为(不依赖 PG)。
 *
 * 维护 SQL 本身由 liveTurnFrames 既有测试覆盖;这里只测接线层:
 * 会调用 prune/retire、重叠 tick 跳过、单次失败不停摆、disabled 开关。
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Pool } from "pg";
import {
  DEFAULT_INTERVAL_MS,
  DEFAULT_LEGACY_RETIRED_RETENTION_DAYS,
  DEFAULT_PRUNE_MAX_BATCHES,
  DEFAULT_RETIRE_MIN_AGE_MS,
  DEFAULT_RETIRED_RETENTION_DAYS,
  MAX_LEGACY_RETIRED_RETENTION_DAYS,
  MAX_PRUNE_MAX_BATCHES,
  MAX_RETIRED_RETENTION_DAYS,
  MIN_INTERVAL_MS,
  resolveLegacyRetiredRetentionDays,
  resolveLiveFrameMaintenanceDisabled,
  resolveLiveFrameMaintenanceIntervalMs,
  resolvePruneMaxBatches,
  resolveRetireMinAgeMs,
  resolveRetiredRetentionDays,
  startLiveFrameMaintenanceScheduler,
} from "../db/liveFrameMaintenanceScheduler.js";

const fakePool = {} as Pool;

// "缺省" 用例不能继承运行机器的维护开关和保留策略。
const maintenanceEnv = new Map([
  "COMMERCIAL_LIVE_FRAME_MAINTENANCE_DISABLED",
  "COMMERCIAL_LIVE_FRAME_RETIRED_RETENTION_DAYS",
  "COMMERCIAL_LIVE_FRAME_LEGACY_RETENTION_DAYS",
  "COMMERCIAL_LIVE_FRAME_VACUUM_WATERMARK_ROWS",
].map((key) => [key, process.env[key]] as const));
beforeEach(() => {
  for (const key of maintenanceEnv.keys()) delete process.env[key];
});
afterEach(() => {
  for (const [key, value] of maintenanceEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("resolveLiveFrameMaintenanceDisabled", () => {
  test("仅 '1' 关闭,缺省/其它值保持开启", () => {
    assert.equal(resolveLiveFrameMaintenanceDisabled("1"), true);
    assert.equal(resolveLiveFrameMaintenanceDisabled("0"), false);
    assert.equal(resolveLiveFrameMaintenanceDisabled(undefined), false);
    assert.equal(resolveLiveFrameMaintenanceDisabled("true"), false);
  });
});

describe("resolveLiveFrameMaintenanceIntervalMs", () => {
  test("缺省/过小/非法 → 1h 默认", () => {
    assert.equal(resolveLiveFrameMaintenanceIntervalMs(undefined), DEFAULT_INTERVAL_MS);
    assert.equal(resolveLiveFrameMaintenanceIntervalMs(1_000), DEFAULT_INTERVAL_MS);
    assert.equal(resolveLiveFrameMaintenanceIntervalMs("abc"), DEFAULT_INTERVAL_MS);
    assert.equal(resolveLiveFrameMaintenanceIntervalMs(1e100), DEFAULT_INTERVAL_MS);
  });
  test("合法 env 采用,且不低于 1min", () => {
    assert.equal(resolveLiveFrameMaintenanceIntervalMs(MIN_INTERVAL_MS), MIN_INTERVAL_MS);
    assert.equal(resolveLiveFrameMaintenanceIntervalMs(2 * 3_600_000), 2 * 3_600_000);
  });
});

describe("resolvePruneMaxBatches / resolveRetireMinAgeMs", () => {
  test("maxBatches 缺省/非法 → 20,封到 200", () => {
    assert.equal(resolvePruneMaxBatches(undefined), DEFAULT_PRUNE_MAX_BATCHES);
    assert.equal(resolvePruneMaxBatches(0), DEFAULT_PRUNE_MAX_BATCHES);
    assert.equal(resolvePruneMaxBatches("abc"), DEFAULT_PRUNE_MAX_BATCHES);
    assert.equal(resolvePruneMaxBatches(1e100), DEFAULT_PRUNE_MAX_BATCHES);
    assert.equal(resolvePruneMaxBatches(7), 7);
    assert.equal(resolvePruneMaxBatches(MAX_PRUNE_MAX_BATCHES * 10), MAX_PRUNE_MAX_BATCHES);
  });
  test("retire minAge 只允许 ≥2h,非法回落 2h", () => {
    assert.equal(resolveRetireMinAgeMs(undefined), DEFAULT_RETIRE_MIN_AGE_MS);
    assert.equal(resolveRetireMinAgeMs(1_000), DEFAULT_RETIRE_MIN_AGE_MS);
    assert.equal(resolveRetireMinAgeMs("abc"), DEFAULT_RETIRE_MIN_AGE_MS);
    assert.equal(resolveRetireMinAgeMs(3 * 60 * 60 * 1000), 3 * 60 * 60 * 1000);
  });
  test("retiredRetentionDays 缺省/非法 → 7d,封到 365d", () => {
    assert.equal(resolveRetiredRetentionDays(undefined), DEFAULT_RETIRED_RETENTION_DAYS);
    assert.equal(resolveRetiredRetentionDays(0), DEFAULT_RETIRED_RETENTION_DAYS);
    assert.equal(resolveRetiredRetentionDays(-3), DEFAULT_RETIRED_RETENTION_DAYS);
    assert.equal(resolveRetiredRetentionDays("abc"), DEFAULT_RETIRED_RETENTION_DAYS);
    assert.equal(resolveRetiredRetentionDays(14), 14);
    assert.equal(resolveRetiredRetentionDays(9999), MAX_RETIRED_RETENTION_DAYS);
  });
  test("legacyRetiredRetentionDays 缺省/非法 → 14d,封到 365d", () => {
    assert.equal(resolveLegacyRetiredRetentionDays(undefined), DEFAULT_LEGACY_RETIRED_RETENTION_DAYS);
    assert.equal(resolveLegacyRetiredRetentionDays(0), DEFAULT_LEGACY_RETIRED_RETENTION_DAYS);
    assert.equal(resolveLegacyRetiredRetentionDays(-1), DEFAULT_LEGACY_RETIRED_RETENTION_DAYS);
    assert.equal(resolveLegacyRetiredRetentionDays("abc"), DEFAULT_LEGACY_RETIRED_RETENTION_DAYS);
    assert.equal(resolveLegacyRetiredRetentionDays(21), 21);
    assert.equal(resolveLegacyRetiredRetentionDays(9999), MAX_LEGACY_RETIRED_RETENTION_DAYS);
  });
});

describe("startLiveFrameMaintenanceScheduler", () => {
  test("runOnStart 默认 true,boot 立即调用 prune、retire、pruneRetired 与 pruneLegacyRetired", async () => {
    const calls: string[] = [];
    let pruneOpts: { batchSize?: number; maxBatches?: number } | undefined;
    let retireOpts: { minAgeMs?: number } | undefined;
    let retiredOpts: { olderThanDays?: number; batchSize?: number; maxBatches?: number } | undefined;
    let legacyOpts: { olderThanDays?: number; batchSize?: number; maxBatches?: number } | undefined;
    const h = startLiveFrameMaintenanceScheduler({
      pool: fakePool,
      intervalMs: 60_000,
      pruneFn: async (_pool, options) => {
        calls.push("prune");
        pruneOpts = options;
        return { deletedFrames: 4, prunedStreams: 2 };
      },
      retireFn: async (_pool, options) => {
        calls.push("retire");
        retireOpts = options;
        return { retired: 1 };
      },
      pruneRetiredFn: async (_pool, options) => {
        calls.push("pruneRetired");
        retiredOpts = options;
        return { deletedFrames: 10, prunedStreams: 3, deletedStreams: 3 };
      },
      pruneLegacyRetiredFn: async (_pool, options) => {
        calls.push("pruneLegacyRetired");
        legacyOpts = options;
        return { deletedFrames: 50, prunedStreams: 4, deletedStreams: 4 };
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, ["prune", "retire", "pruneRetired", "pruneLegacyRetired"]);
    assert.equal(pruneOpts?.maxBatches, DEFAULT_PRUNE_MAX_BATCHES);
    assert.equal(pruneOpts?.batchSize, 5000);
    assert.equal(retireOpts?.minAgeMs, DEFAULT_RETIRE_MIN_AGE_MS);
    assert.equal(retiredOpts?.olderThanDays, DEFAULT_RETIRED_RETENTION_DAYS);
    assert.equal(retiredOpts?.maxBatches, DEFAULT_PRUNE_MAX_BATCHES);
    assert.equal(retiredOpts?.batchSize, 5000);
    assert.equal(legacyOpts?.olderThanDays, DEFAULT_LEGACY_RETIRED_RETENTION_DAYS);
    assert.equal(legacyOpts?.maxBatches, DEFAULT_PRUNE_MAX_BATCHES);
    assert.equal(legacyOpts?.batchSize, 5000);
    h.stop();
  });

  test("runNow 调用这四个函数并返回计数", async () => {
    const calls: string[] = [];
    const h = startLiveFrameMaintenanceScheduler({
      pool: fakePool,
      runOnStart: false,
      pruneMaxBatches: 11,
      retiredRetentionDays: 14,
      legacyRetiredRetentionDays: 21,
      pruneFn: async (_pool, options) => {
        calls.push("prune");
        assert.equal(options?.maxBatches, 11);
        return { deletedFrames: 3, prunedStreams: 1 };
      },
      retireFn: async () => {
        calls.push("retire");
        return { retired: 2 };
      },
      pruneRetiredFn: async (_pool, options) => {
        calls.push("pruneRetired");
        assert.equal(options?.olderThanDays, 14);
        assert.equal(options?.maxBatches, 11);
        return { deletedFrames: 9, prunedStreams: 2, deletedStreams: 2 };
      },
      pruneLegacyRetiredFn: async (_pool, options) => {
        calls.push("pruneLegacyRetired");
        assert.equal(options?.olderThanDays, 21);
        assert.equal(options?.maxBatches, 11);
        return { deletedFrames: 120, prunedStreams: 5, deletedStreams: 4 };
      },
    });
    const out = await h.runNow();
    assert.deepEqual(calls, ["prune", "retire", "pruneRetired", "pruneLegacyRetired"]);
    assert.deepEqual(out, {
      deletedFrames: 3,
      prunedStreams: 1,
      retired: 2,
      deletedRetiredFrames: 9,
      prunedRetiredStreams: 2,
      deletedRetiredStreams: 2,
      deletedLegacyRetiredFrames: 120,
      prunedLegacyRetiredStreams: 5,
      deletedLegacyRetiredStreams: 4,
    });
    h.stop();
  });

  test("running 守卫:上一轮未结束时跳过重叠 tick", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = startLiveFrameMaintenanceScheduler({
      pool: fakePool,
      intervalMs: 60_000,
      runOnStart: false,
      pruneFn: async () => {
        calls += 1;
        if (calls === 1) await gate;
        return { deletedFrames: 0, prunedStreams: 0 };
      },
      retireFn: async () => ({ retired: 0 }),
      pruneRetiredFn: async () => ({ deletedFrames: 0, prunedStreams: 0, deletedStreams: 0 }),
      pruneLegacyRetiredFn: async () => ({ deletedFrames: 0, prunedStreams: 0, deletedStreams: 0 }),
    });
    const p1 = h.runNow();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1, "第一轮已进入阻塞点");
    const r2 = await h.runNow();
    assert.deepEqual(r2, {
      deletedFrames: 0,
      prunedStreams: 0,
      retired: 0,
      deletedRetiredFrames: 0,
      prunedRetiredStreams: 0,
      deletedRetiredStreams: 0,
      deletedLegacyRetiredFrames: 0,
      prunedLegacyRetiredStreams: 0,
      deletedLegacyRetiredStreams: 0,
    });
    assert.equal(calls, 1, "重叠 tick 不应二次调用 prune");
    release();
    await p1;
    await h.runNow();
    assert.equal(calls, 2, "阻塞结束后恢复执行");
    h.stop();
  });

  test("prune 抛错走 onError,retire、pruneRetired 与 pruneLegacyRetired 仍跑,下一轮不停摆", async () => {
    const errs: unknown[] = [];
    let pruneCalls = 0;
    let retireCalls = 0;
    let retiredPruneCalls = 0;
    let legacyPruneCalls = 0;
    const h = startLiveFrameMaintenanceScheduler({
      pool: fakePool,
      runOnStart: false,
      pruneFn: async () => {
        pruneCalls += 1;
        if (pruneCalls === 1) throw new Error("prune-boom");
        return { deletedFrames: 0, prunedStreams: 0 };
      },
      retireFn: async () => {
        retireCalls += 1;
        return { retired: 0 };
      },
      pruneRetiredFn: async () => {
        retiredPruneCalls += 1;
        return { deletedFrames: 0, prunedStreams: 0, deletedStreams: 0 };
      },
      pruneLegacyRetiredFn: async () => {
        legacyPruneCalls += 1;
        return { deletedFrames: 0, prunedStreams: 0, deletedStreams: 0 };
      },
      onError: (e) => errs.push(e),
    });
    await h.runNow();
    assert.equal(errs.length, 1);
    assert.equal((errs[0] as Error).message, "prune-boom");
    assert.equal(retireCalls, 1, "prune 失败不应阻断 retire");
    assert.equal(retiredPruneCalls, 1, "prune 失败不应阻断 pruneRetired");
    assert.equal(legacyPruneCalls, 1, "prune 失败不应阻断 pruneLegacyRetired");
    await h.runNow();
    assert.equal(pruneCalls, 2);
    assert.equal(retireCalls, 2, "失败后循环必须继续");
    assert.equal(retiredPruneCalls, 2);
    assert.equal(legacyPruneCalls, 2);
    h.stop();
  });

  test("retire / pruneRetired / pruneLegacyRetired 抛错走 onError,循环不挂", async () => {
    const errs: unknown[] = [];
    let pruneCalls = 0;
    const h = startLiveFrameMaintenanceScheduler({
      pool: fakePool,
      runOnStart: false,
      pruneFn: async () => {
        pruneCalls += 1;
        return { deletedFrames: 1, prunedStreams: 1 };
      },
      retireFn: async () => {
        throw new Error("retire-boom");
      },
      pruneRetiredFn: async () => {
        throw new Error("prune-retired-boom");
      },
      pruneLegacyRetiredFn: async () => {
        throw new Error("prune-legacy-boom");
      },
      onError: (e) => errs.push(e),
    });
    const out = await h.runNow();
    assert.equal(out.deletedFrames, 1);
    assert.equal(out.retired, 0);
    assert.equal(out.deletedRetiredFrames, 0);
    assert.equal(out.deletedLegacyRetiredFrames, 0);
    assert.equal(errs.length, 3);
    assert.equal((errs[0] as Error).message, "retire-boom");
    assert.equal((errs[1] as Error).message, "prune-retired-boom");
    assert.equal((errs[2] as Error).message, "prune-legacy-boom");
    await h.runNow();
    assert.equal(pruneCalls, 2);
    h.stop();
  });

  test("disabled:true → 不建 timer、不跑 prune/retire/pruneRetired/pruneLegacyRetired", async (t) => {
    const intervals = t.mock.method(globalThis, "setInterval");
    let n = 0;
    const h = startLiveFrameMaintenanceScheduler({
      pool: fakePool,
      disabled: true,
      intervalMs: 60_000,
      pruneFn: async () => {
        n += 1;
        return { deletedFrames: 0, prunedStreams: 0 };
      },
      retireFn: async () => {
        n += 1;
        return { retired: 0 };
      },
      pruneRetiredFn: async () => {
        n += 1;
        return { deletedFrames: 0, prunedStreams: 0, deletedStreams: 0 };
      },
      pruneLegacyRetiredFn: async () => {
        n += 1;
        return { deletedFrames: 0, prunedStreams: 0, deletedStreams: 0 };
      },
    });
    t.after(() => h.stop());
    assert.equal(intervals.mock.callCount(), 0);
    const out = await h.runNow();
    assert.equal(n, 0);
    assert.deepEqual(out, {
      deletedFrames: 0,
      prunedStreams: 0,
      retired: 0,
      deletedRetiredFrames: 0,
      prunedRetiredStreams: 0,
      deletedRetiredStreams: 0,
      deletedLegacyRetiredFrames: 0,
      prunedLegacyRetiredStreams: 0,
      deletedLegacyRetiredStreams: 0,
    });
  });

  test("COMMERCIAL_LIVE_FRAME_MAINTENANCE_DISABLED=1 时开关生效", async (t) => {
    process.env.COMMERCIAL_LIVE_FRAME_MAINTENANCE_DISABLED = "1";
    const intervals = t.mock.method(globalThis, "setInterval");
    let n = 0;
    const h = startLiveFrameMaintenanceScheduler({
      pool: fakePool,
      pruneFn: async () => {
        n += 1;
        return { deletedFrames: 0, prunedStreams: 0 };
      },
      retireFn: async () => {
        n += 1;
        return { retired: 0 };
      },
    });
    t.after(() => h.stop());
    assert.equal(intervals.mock.callCount(), 0);
    await h.runNow();
    assert.equal(n, 0);
  });
});
