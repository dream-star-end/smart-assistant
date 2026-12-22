import { randomUUID } from "node:crypto";
import type { Job, Engine } from "./contract.js";
import { deliverNotice } from "./notice.js";
import type { ScienceRunner, RunnerStatus } from "./runner.js";
import { SCIENCE_MAX_SECONDS } from "./sandboxPrograms.js";
import * as store from "./store.js";
import { checkCsv, InvalidInput } from "./validate.js";

type Queue = Pick<typeof store, "markLaunching" | "claim" | "release" | "pendingRemoval" |
  "confirmRemoved" | "purge" | "claimNotice" | "ackNotice">;
export type EngineAdapters = Record<Engine, ScienceRunner> & { matlab?: never };
type Opts = {
  runner: ScienceRunner;
  queue?: Queue;
  notice: (job: Job) => Promise<boolean>;
  now?: () => number;
  error: (stage: string) => void;
};

// PG leases fence brief observations. The computation runs independently of
// ticks, WebSockets, agent turns, message activity and slot changes.
export function createComputePump(opts: Opts) {
  const db = opts.queue ?? store;
  const now = opts.now ?? Date.now;
  const runner = opts.runner;
  const adapters: EngineAdapters = { python: runner, octave: runner };
  let busy = false;
  let nextGc = 0;
  let nextSweep = 0;

  async function cleanup(id: string) {
    await runner.remove(id);
    await db.confirmRemoved(id);
  }

  async function observe(job: store.Claimed, token: string): Promise<store.ReleasePatch> {
    const id = job.id;
    if (job.cancelRequested) {
      await runner.remove(id);
      return { status: "cancelled" };
    }
    let info: RunnerStatus;
    if (!job.launchRequestedAt && !job.startedAt) {
      if (!(await db.markLaunching(id, token))) return {};
      try {
        await adapters[job.spec.engine].start(id, job.spec);
      } catch {
        // The daemon might have accepted the request. Inspect its stable
        // identity instead of replaying a program with unknown side effects.
        opts.error("launch");
      }
    }
    info = await runner.inspect(id);
    const patch = { startedAt: info.startedAt, progress: info.progress };
    switch (info.state) {
      case "starting":
        // A process killed between create and start leaves a *created*
        // container. No user program is running in that state.
        if (job.launchRequestedAt && now() - Date.parse(job.launchRequestedAt) > 120_000) {
          await runner.remove(id);
          return { status: "failed", error: "未能启动隔离环境，请重新提交" };
        }
        return {};
      case "missing":
        return { status: "failed", error: "未找到计算容器，未自动重跑程序" };
      case "running": {
        const start = job.startedAt || info.startedAt;
        if (start && now() - Date.parse(start) >= SCIENCE_MAX_SECONDS * 1000) {
          await runner.remove(id);
          return { ...patch, status: "timed_out", error: "已达到 3 小时计算上限" };
        }
        return patch;
      }
      case "completed":
        // The worker clock governs actual execution. A late poll of an
        // already completed job must not turn its successful result into a timeout.
        try {
          checkCsv(info.resultCsv ?? "");
          return { ...patch, status: "completed", resultCsv: info.resultCsv };
        } catch (err) {
          return { ...patch, status: "failed", error: err instanceof InvalidInput ?
            "result.csv：" + err.message : "无法读取 result.csv" };
        }
      case "timed_out":
      case "failed":
        return { ...patch, status: info.state, error: info.error ?? "计算未完成" };
    }
  }

  async function work() {
    const token = randomUUID();
    const job = await db.claim(token);
    if (!job) return;
    // Leave the lease to expire on transport/DB failure. A subsequent tick
    // reattaches; only an acknowledged terminal commit permits collection.
    const patch = await observe(job, token);
    const saved = await db.release(job.id, token, patch);
    if (saved?.finishedAt) await cleanup(job.id);
  }

  async function notify() {
    const token = randomUUID();
    const job = await db.claimNotice(token);
    if (!job) return;
    let delivered = false;
    try {
      delivered = await opts.notice(job);
    } finally {
      await db.ackNotice(job.id, token, delivered);
    }
  }

  async function protect(stage: string, run: () => Promise<void>) {
    try { await run(); } catch { opts.error(stage); }
  }

  return async function tick() {
    if (busy) return;
    busy = true;
    try {
      await protect("observe", work);
      await protect("notice", notify);
      if (nextSweep <= now()) {
        nextSweep = now() + 60_000;
        await protect("cleanup", async () => {
          for (const id of await db.pendingRemoval()) await protect("remove", () => cleanup(id));
        });
      }
      if (nextGc <= now()) {
        nextGc = now() + 86_400_000;
        await protect("retention", db.purge);
      }
    } finally { busy = false; }
  };
}

export function computeTick(runner: ScienceRunner, broadcast: Parameters<typeof deliverNotice>[1],
  error: Opts["error"]) {
  return createComputePump({ runner, notice: job => deliverNotice(job, broadcast), error });
}
