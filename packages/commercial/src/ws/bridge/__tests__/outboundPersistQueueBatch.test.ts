import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_OUTBOUND_PERSIST_MAX_BATCH_SIZE,
  _OutboundPersistQueueCoordinator,
  type OutboundPersistBatchEntry,
} from "../outboundPersistQueue.js";

describe("outboundPersistQueue — busy-time safe micro-batching", () => {
  test("idle first frame executes with zero timer delay via single work() without waiting for a batch", async () => {
    const batchCalls: Array<readonly OutboundPersistBatchEntry<string>[]> = [];
    const executed: string[] = [];

    const queues = new _OutboundPersistQueueCoordinator<string>(undefined, {
      persistBatch: async (entries) => {
        batchCalls.push(entries);
      },
    });
    const key = "u1:c1:sess-idle-zero-delay";
    queues.retain(key);

    let firstStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    queues.enqueue(
      key,
      1,
      async () => {
        executed.push("single:1");
        firstStarted();
      },
      (err) => {
        throw err;
      },
      undefined,
      {
        dispatchId: "disp-idle-1",
        batchPayload: "frame-1",
        onBatchCommitted: () => {
          executed.push("batch-commit:1");
        },
      },
    );

    // Must start on immediate microtask (no setTimeout / debounce wait).
    await startedPromise;
    await queues.drain();

    assert.deepEqual(executed, ["single:1"]);
    assert.equal(batchCalls.length, 0);
    assert.deepEqual(queues.batchStatsForTest(), {
      batchesExecuted: 0,
      batchedItems: 0,
      batchFallbacks: 0,
      singleItems: 1,
    });
    queues.release(key);
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 0, consumers: 0 });
  });

  test("coalesces 10 queued busy-time frames into 1 durable batch strictly before forwarding in FIFO order", async () => {
    const timeline: string[] = [];
    const batchSizes: number[] = [];
    const batchSeqs: number[][] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const queues = new _OutboundPersistQueueCoordinator<string>(undefined, {
      persistBatch: async (entries) => {
        batchSizes.push(entries.length);
        batchSeqs.push(entries.map((e) => e.frameSeq));
        timeline.push(`pg-batch-start:${entries.map((e) => e.frameSeq).join(",")}`);
        await Promise.resolve();
        timeline.push(`pg-batch-committed:${entries.map((e) => e.frameSeq).join(",")}`);
      },
    });

    const key = "u1:c1:sess-busy-10";
    const dispatchId = "disp-busy-10";
    queues.retain(key);

    // Frame 1 starts immediately on idle queue and blocks awaiting PG.
    queues.enqueue(
      key,
      1,
      async () => {
        timeline.push("pg-single-start:1");
        firstStarted();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        timeline.push("forward:1");
      },
      (err) => {
        throw err;
      },
      undefined,
      { dispatchId, batchPayload: "p1" },
    );

    await firstStartedP;

    // While Frame 1 is in-flight, 10 batchable frames accumulate in the queue.
    for (let seq = 2; seq <= 11; seq++) {
      queues.enqueue(
        key,
        seq,
        async () => {
          timeline.push(`fallback-single:${seq}`);
        },
        (err) => {
          throw err;
        },
        undefined,
        {
          dispatchId,
          clientMessageId: "cm-10",
          batchPayload: `p${seq}`,
          onBatchCommitted: () => {
            timeline.push(`forward:${seq}`);
          },
        },
      );
    }

    assert.deepEqual(queues.getDispatchBacklogSnapshot(dispatchId), {
      pendingCount: 11,
      blocked: false,
    });

    releaseFirst();
    await queues.drain();

    assert.deepEqual(batchSizes, [10]);
    assert.deepEqual(batchSeqs, [[2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]);
    // Durable PG batch commit MUST precede every single forward in the batch, and forwards keep FIFO.
    assert.deepEqual(timeline, [
      "pg-single-start:1",
      "forward:1",
      "pg-batch-start:2,3,4,5,6,7,8,9,10,11",
      "pg-batch-committed:2,3,4,5,6,7,8,9,10,11",
      "forward:2",
      "forward:3",
      "forward:4",
      "forward:5",
      "forward:6",
      "forward:7",
      "forward:8",
      "forward:9",
      "forward:10",
      "forward:11",
    ]);
    assert.deepEqual(queues.batchStatsForTest(), {
      batchesExecuted: 1,
      batchedItems: 10,
      batchFallbacks: 0,
      singleItems: 1,
    });
    assert.equal(queues.hasPendingOrBlockedForDispatch(dispatchId), false);
    assert.deepEqual(queues.dispatchBacklogStatsForTest(), {
      trackedDispatches: 0,
      blockedStoreKeys: 0,
    });
    queues.release(key);
  });

  test("splits batches immediately on flushImmediately (final/permission) frames and respects default cap 16", async () => {
    const ops: string[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const queues = new _OutboundPersistQueueCoordinator<number>(undefined, {
      persistBatch: async (entries) => {
        ops.push(`batch(${entries.map((e) => e.frameSeq).join(",")})`);
      },
    });
    const key = "u1:c1:sess-flush-barriers";
    queues.retain(key);

    queues.enqueue(
      key,
      1,
      async () => {
        ops.push("single(1)");
        firstStarted();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      },
      (err) => {
        throw err;
      },
      undefined,
      { batchPayload: 1 },
    );
    await firstStartedP;

    const enqueueBatchable = (seq: number, extra?: { flushImmediately?: boolean; batchGroup?: string }) =>
      queues.enqueue(
        key,
        seq,
        async () => {
          ops.push(`single(${seq})`);
        },
        (err) => {
          throw err;
        },
        undefined,
        {
          batchPayload: seq,
          flushImmediately: extra?.flushImmediately,
          batchGroup: extra?.batchGroup,
          onBatchCommitted: () => {
            ops.push(`ack(${seq})`);
          },
        },
      );

    // 3 batchable -> final (flushImmediately) -> 2 batchable -> permission (non-batchable) -> 18 batchable (16 + 2)
    enqueueBatchable(2);
    enqueueBatchable(3);
    enqueueBatchable(4);
    enqueueBatchable(5, { flushImmediately: true }); // final frame barrier
    enqueueBatchable(6);
    enqueueBatchable(7);
    // Permission authority frame (non-batchable, no batchPayload / batchable: false)
    queues.enqueue(
      key,
      8,
      async () => {
        ops.push("permission-single(8)");
      },
      (err) => {
        throw err;
      },
    );
    for (let seq = 9; seq <= 26; seq++) {
      enqueueBatchable(seq);
    }

    releaseFirst();
    await queues.drain();

    assert.equal(DEFAULT_OUTBOUND_PERSIST_MAX_BATCH_SIZE, 16);
    assert.deepEqual(ops, [
      "single(1)",
      "batch(2,3,4)",
      "ack(2)",
      "ack(3)",
      "ack(4)",
      "single(5)",
      "batch(6,7)",
      "ack(6)",
      "ack(7)",
      "permission-single(8)",
      "batch(9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24)",
      "ack(9)",
      "ack(10)",
      "ack(11)",
      "ack(12)",
      "ack(13)",
      "ack(14)",
      "ack(15)",
      "ack(16)",
      "ack(17)",
      "ack(18)",
      "ack(19)",
      "ack(20)",
      "ack(21)",
      "ack(22)",
      "ack(23)",
      "ack(24)",
      "batch(25,26)",
      "ack(25)",
      "ack(26)",
    ]);
    queues.release(key);
  });

  test("splits batches on batchGroup change and duplicate frameSeq to avoid PG self-conflict", async () => {
    const batches: number[][] = [];
    const singles: number[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const queues = new _OutboundPersistQueueCoordinator<number>(undefined, {
      persistBatch: async (entries) => {
        batches.push(entries.map((e) => e.frameSeq));
      },
    });
    const key = "u1:c1:sess-group-and-dup";
    queues.retain(key);

    queues.enqueue(
      key,
      1,
      async () => {
        singles.push(1);
        firstStarted();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      },
      (err) => {
        throw err;
      },
    );
    await firstStartedP;

    const push = (seq: number, group: string) =>
      queues.enqueue(
        key,
        seq,
        async () => {
          singles.push(seq);
        },
        (err) => {
          throw err;
        },
        undefined,
        { batchPayload: seq, batchGroup: group },
      );

    push(2, "gA");
    push(3, "gA");
    push(4, "gB");
    push(5, "gB");
    push(5, "gB"); // duplicate seq must split into separate turn
    push(6, "gB");

    releaseFirst();
    await queues.drain();

    assert.deepEqual(batches, [
      [2, 3],
      [4, 5],
      [5, 6],
    ]);
    assert.deepEqual(singles, [1]);
    queues.release(key);
  });

  test("persistBatch failure falls back losslessly to single-item FIFO and isolates a permanent conflict frame", async () => {
    const forwarded: number[] = [];
    const permanentSkipped: number[] = [];
    const failures: string[] = [];
    let batchAttempts = 0;
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const queues = new _OutboundPersistQueueCoordinator<number>(undefined, {
      persistBatch: async () => {
        batchAttempts += 1;
        throw new Error("batch upsert failed due to bad frame 4");
      },
    });
    const key = "u1:c1:sess-fallback-perm";
    const dispatchId = "disp-fallback-perm";
    queues.retain(key);

    queues.enqueue(
      key,
      1,
      async () => {
        firstStarted();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        forwarded.push(1);
      },
      (err) => failures.push((err as Error).message),
      undefined,
      { dispatchId },
    );
    await firstStartedP;

    for (let seq = 2; seq <= 6; seq++) {
      queues.enqueue(
        key,
        seq,
        async () => {
          if (seq === 4) {
            const err = new Error("immutable live frame conflict") as Error & {
              liveFramePermanentConflict: boolean;
            };
            err.liveFramePermanentConflict = true;
            throw err;
          }
          forwarded.push(seq);
        },
        (err) => failures.push(`${seq}:${(err as Error).message}`),
        () => permanentSkipped.push(seq),
        {
          dispatchId,
          batchPayload: seq,
          onBatchCommitted: () => {
            // Must NEVER be called because persistBatch rejected!
            forwarded.push(seq * 100);
          },
        },
      );
    }

    releaseFirst();
    await queues.drain();

    assert.equal(batchAttempts, 1);
    assert.deepEqual(forwarded, [1, 2, 3, 5, 6]);
    assert.deepEqual(permanentSkipped, [4]);
    assert.deepEqual(failures, []);
    assert.deepEqual(queues.batchStatsForTest(), {
      batchesExecuted: 0,
      batchedItems: 0,
      batchFallbacks: 1,
      singleItems: 6,
    });
    assert.equal(queues.hasPendingOrBlockedForDispatch(dispatchId), false);
    assert.deepEqual(queues.dispatchBacklogStatsForTest(), {
      trackedDispatches: 0,
      blockedStoreKeys: 0,
    });
    queues.release(key);
  });

  test("persistBatch failure fallback preserves monotonic barrier on transient error and heals on exact seq retry", async () => {
    const forwarded: number[] = [];
    const attempted: number[] = [];
    const failures: Array<{ seq: number; msg: string }> = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const queues = new _OutboundPersistQueueCoordinator<number>(undefined, {
      persistBatch: async () => {
        throw new Error("transient batch pg timeout");
      },
    });
    const key = "u1:c1:sess-fallback-transient";
    const dispatchId = "disp-fallback-transient";
    queues.retain(key);

    queues.enqueue(
      key,
      1,
      async () => {
        attempted.push(1);
        firstStarted();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        forwarded.push(1);
      },
      (err) => failures.push({ seq: 1, msg: (err as Error).message }),
      undefined,
      { dispatchId },
    );
    await firstStartedP;

    for (let seq = 2; seq <= 5; seq++) {
      queues.enqueue(
        key,
        seq,
        async () => {
          attempted.push(seq);
          if (seq === 3) throw new Error("pg write error at 3");
          forwarded.push(seq);
        },
        (err) => failures.push({ seq, msg: (err as Error).message }),
        undefined,
        {
          dispatchId,
          batchPayload: seq,
          onBatchCommitted: () => {
            forwarded.push(seq * 100);
          },
        },
      );
    }

    releaseFirst();
    await queues.drain();

    assert.deepEqual(attempted, [1, 2, 3]);
    assert.deepEqual(forwarded, [1, 2]);
    assert.deepEqual(failures, [
      { seq: 3, msg: "pg write error at 3" },
      { seq: 4, msg: "outbound durability blocked at frame 3" },
      { seq: 5, msg: "outbound durability blocked at frame 3" },
    ]);
    assert.deepEqual(queues.getDispatchBacklogSnapshot(dispatchId), {
      pendingCount: 0,
      blocked: true,
    });

    // Exact retry of frame 3 heals the barrier (and never batches while failedSeq !== null).
    queues.enqueue(
      key,
      3,
      async () => {
        attempted.push(3);
        forwarded.push(3);
      },
      (err) => failures.push({ seq: 3, msg: (err as Error).message }),
      undefined,
      { dispatchId, batchPayload: 3 },
    );
    await queues.drain();

    assert.deepEqual(forwarded, [1, 2, 3]);
    assert.equal(queues.hasPendingOrBlockedForDispatch(dispatchId), false);
    assert.deepEqual(queues.dispatchBacklogStatsForTest(), {
      trackedDispatches: 0,
      blockedStoreKeys: 0,
    });
    queues.release(key);
  });

  test("omitting persistBatch executes batchable-tagged items strictly one-by-one in FIFO order", async () => {
    const order: number[] = [];
    const queues = new _OutboundPersistQueueCoordinator<number>();
    const key = "u1:c1:sess-no-batch-cb";
    queues.retain(key);

    for (let seq = 1; seq <= 5; seq++) {
      queues.enqueue(
        key,
        seq,
        async () => {
          order.push(seq);
        },
        (err) => {
          throw err;
        },
        undefined,
        { batchable: true, batchPayload: seq },
      );
    }
    await queues.drain();

    assert.deepEqual(order, [1, 2, 3, 4, 5]);
    assert.deepEqual(queues.batchStatsForTest(), {
      batchesExecuted: 0,
      batchedItems: 0,
      batchFallbacks: 0,
      singleItems: 5,
    });
    queues.release(key);
  });
});
