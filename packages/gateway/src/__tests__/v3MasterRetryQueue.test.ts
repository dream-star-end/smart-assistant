/**
 * V3 commercial container-side durable retry queue unit tests.
 *
 * Covers:
 *   - enqueueDurable writes to dir as a single .json file (atomic rename)
 *   - drainOnce: success unlinks; transient bumps attempts and rewrites;
 *     only fatal 410 unlinks; every other remote response remains retryable;
 *     malformed local bytes quarantine;
 *     age never deletes valid paid output; session_missing rewrites.
 *   - kick is single-flight (concurrent kicks coalesce to one drain pass)
 *   - pendingCount reflects on-disk state including after rewrites
 *   - skips .tmp-* and non-.json files
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/v3MasterRetryQueue.test.ts
 */

import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  COLD_BACKOFF_AGE_MIN_ATTEMPTS,
  COLD_BACKOFF_TIER1_AGE_MS,
  COLD_BACKOFF_TIER1_ATTEMPTS,
  COLD_BACKOFF_TIER1_MS,
  COLD_BACKOFF_TIER2_AGE_MS,
  COLD_BACKOFF_TIER2_ATTEMPTS,
  COLD_BACKOFF_TIER2_MS,
  entryRetryBackoffMs,
  FINALIZE_RETRY_CAP_AFTER_HANDOFF,
  makeV3MasterRetryQueue,
  syncRetryDirectoryHandle,
  RETRY_BACKOFF_MAX_MS,
  STALE_TMP_TTL_MS,
  type V3MasterRetryEntry,
} from "../v3MasterRetryQueue.js";
import {
  V3SinkError,
  type V3MasterSinkWirePayload,
} from "../v3MasterSink.js";

let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "v3-retry-test-"));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  // Empty the dir between tests so they're independent.
  try {
    const names = await readdir(dir);
    await Promise.all(names.map((n) => rm(join(dir, n), { force: true })));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await mkdir(dir, { recursive: true });
});

function basePayload(overrides: Partial<V3MasterSinkWirePayload> = {}): V3MasterSinkWirePayload & { createdAt: number } {
  // Default to wire-shape with agentId set — matches what a post-Fix-A
  // (2026-05-13) gateway enqueues. Tests that want to exercise the
  // pre-Fix-A legacy on-disk shape can override `agentId: undefined`.
  return {
    sessionId: "sess12345",
    turnIndex: 1,
    status: "completed",
    text: "hello",
    agentId: "main",
    createdAt: Date.now(),
    ...overrides,
  };
}

function entry(payload = basePayload()): V3MasterRetryEntry {
  return {
    schemaVersion: 1,
    payload,
    // Default firstSeenAt = now so auto-kick + TTL check won't drop the
    // entry before the test has a chance to inspect or drain it.
    firstSeenAt: Date.now(),
    attempts: 1,
  };
}

/** Hangs forever — use when the test wants the auto-kick from
 *  `enqueueDurable` to NOT consume the entry it just wrote. */
function neverResolves(): () => Promise<void> {
  return () => new Promise<void>(() => { /* never */ });
}

async function listJsonFiles(): Promise<string[]> {
  const names = await readdir(dir);
  return names.filter((n) => n.endsWith(".json") && !n.includes(".tmp-"));
}

describe("Windows retry queue durability", () => {
  test("only EPERM from fsync on a verified Windows directory is unsupported", async t => {
    const directory = await open(dir, "r");
    const file = await open(join(dir, "regular"), "w");
    t.after(async () => { await Promise.all([directory.close(), file.close()]); });
    const denied = Object.assign(new Error("operation not permitted"), { code: "EPERM", syscall: "fsync" });
    const fail = async () => { throw denied; };
    const sync = t.mock.method(directory, "sync", fail);
    t.mock.method(file, "sync", fail);
    await syncRetryDirectoryHandle(directory, "win32");
    assert.equal(sync.mock.callCount(), 1);
    await assert.rejects(syncRetryDirectoryHandle(file, "win32"), denied);
    for (const platform of ["linux", "darwin"] as const) {
      await assert.rejects(syncRetryDirectoryHandle(directory, platform), denied);
    }
    for (const [code, syscall] of [["EIO", "fsync"], ["ENOSPC", "fsync"], ["EPERM", "open"]]) {
      const error = Object.assign(new Error(code), { code, syscall });
      sync.mock.mockImplementation(async () => { throw error; });
      await assert.rejects(syncRetryDirectoryHandle(directory, "win32"), error);
    }
    sync.mock.mockImplementation(fail);
    const statError = Object.assign(new Error("stat failed"), { code: "EIO" });
    t.mock.method(directory, "stat", async () => { throw statError; });
    await assert.rejects(syncRetryDirectoryHandle(directory, "win32"), statError);
  });
});

describe("OCV5-1409 recovery lookup", () => {
  test("cold drain and recovery share a single decode; warm misses retain no send authority", async () => {
    let reads = 0;
    let sends = 0;
    let clock = Date.now();
    let reading!: () => void;
    const started = new Promise<void>(resolve => { reading = resolve; });
    const q = makeV3MasterRetryQueue({
      dir, now: () => clock, attemptSend: async () => { sends++; },
      readEntryFile: async path => {
        reads++;
        reading();
        return readFile(path, "utf8");
      },
    });
    await q.stageDurable({ ...entry(basePayload({ dispatchId: "right", attemptNo: 2 })),
      lastErrorAt: clock, attempts: 1 });
    const drain = q.drainOnce();
    await started;
    const [pass, right, wrong] = await Promise.all([
      drain, q.hasEntryForDispatch("right", 2), q.hasEntryForDispatch("right", 1),
    ]);
    assert.equal(pass.pending, 1);
    assert.equal(right, true);
    assert.equal(wrong, false);
    assert.equal(await q.hasEntryForDispatch("absent", 1), false);
    assert.equal(reads, 1);
    assert.equal(sends, 0);
    clock += RETRY_BACKOFF_MAX_MS;
    assert.equal((await q.drainOnce()).drained, 1);
    assert.equal(sends, 1);
    assert.equal(reads, 2, "send must read the actual file");
    assert.equal(await q.hasEntryForDispatch("right", 2), false);
  });

  test("changes at the same path, restored mtime, additions and ACKs cannot reuse old identities", async () => {
    const q = makeV3MasterRetryQueue({ dir, attemptSend: neverResolves() });
    const item = (dispatchId: string) => entry(basePayload({ dispatchId, attemptNo: 1 }));
    const name = await q.stageDurable(item("aaa"));
    const path = join(dir, name);
    const time = new Date(1_700_000_000_000);
    await utimes(path, time, time);
    assert.equal(await q.hasEntryForDispatch("aaa", 1), true);
    await writeFile(path, JSON.stringify(item("bbb")));
    await utimes(path, time, time);
    assert.equal(await q.hasEntryForDispatch("aaa", 1), false);
    assert.equal(await q.hasEntryForDispatch("bbb", 1), true);
    await writeFile(path + ".tmp-replace", JSON.stringify(item("ccc")));
    await rename(path + ".tmp-replace", path);
    assert.equal(await q.hasEntryForDispatch("ccc", 1), true);
    const fresh = await q.stageDurable(item("ddd"));
    assert.equal(await q.hasEntryForDispatch("ddd", 1), true);
    await q.ackDurable(fresh);
    assert.equal(await q.hasEntryForDispatch("ddd", 1), false);
    assert.equal(await q.pendingCount(), 1);
  });

  test("unreadable or replaced entries defer lookup instead of proving absence; no stale send", async () => {
    let mode = "error";
    let sends = 0;
    const q = makeV3MasterRetryQueue({
      dir, attemptSend: async () => { sends++; },
      readEntryFile: async path => {
        if (mode === "error") throw new Error("unreadable");
        const raw = await readFile(path, "utf8");
        if (mode === "replace") {
          const fresh = entry(basePayload({ dispatchId: "new", attemptNo: 3 }));
          await writeFile(path + ".tmp-replace", JSON.stringify(fresh));
          await rename(path + ".tmp-replace", path);
        }
        return raw;
      },
    });
    await q.stageDurable(entry(basePayload({ dispatchId: "old", attemptNo: 1 })));
    await assert.rejects(q.hasEntryForDispatch("old", 1), /unreadable/);
    mode = "replace";
    await assert.rejects(q.hasEntryForDispatch("old", 1), /changed during dispatch lookup/);
    assert.equal((await q.drainOnce()).pending, 1);
    assert.equal(sends, 0);
    mode = "stable";
    assert.equal(await q.hasEntryForDispatch("old", 1), false);
    assert.equal(await q.hasEntryForDispatch("new", 3), true);
  });
});

// ─── enqueue ────────────────────────────────────────────────────────────

describe("enqueueDurable", () => {
  test("writes one .json file and parses back to schema", async () => {
    // Hanging attemptSend so the auto-kick doesn't drain the entry
    // before we read it back.
    const q = makeV3MasterRetryQueue({ dir, attemptSend: neverResolves() });
    await q.enqueueDurable(entry());
    const files = await listJsonFiles();
    assert.equal(files.length, 1);
    const raw = await readFile(join(dir, files[0]), "utf8");
    const parsed = JSON.parse(raw) as V3MasterRetryEntry;
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.payload.sessionId, "sess12345");
  });

  test("multiple concurrent enqueues all land", async () => {
    const q = makeV3MasterRetryQueue({ dir, attemptSend: neverResolves() });
    await Promise.all(
      Array.from({ length: 5 }, (_, i) => q.enqueueDurable(entry(basePayload({ turnIndex: i })))),
    );
    const files = await listJsonFiles();
    assert.equal(files.length, 5);
  });

  // ── Phase 0.4: thinkingText durability through retry queue ──
  test("thinkingText round-trips through enqueue + transient rewrite + successful drain", async () => {
    // Three-step lifecycle to lock in the durability invariant:
    //   1. enqueue → on-disk JSON includes thinkingText
    //   2. drain with transient throw → rewrite still contains thinkingText
    //   3. drain with success → attemptSend receives thinkingText from disk
    let stage: "transient" | "success" = "transient";
    let lastSeen: string | undefined;
    // per-entry 退避后,同一时刻连续 drain 第二次会被跳过 → 注入可控时钟,stage 3 前推进
    // 过退避窗(> RETRY_BACKOFF_MAX_MS)再 drain,反映"退避到期后重试"的新语义。
    let clock = Date.now();
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => clock,
      attemptSend: async (p) => {
        lastSeen = p.thinkingText;
        if (stage === "transient")
          throw new V3SinkError("master 502", "transient", 502);
        // success path
      },
    });

    const payload = basePayload({
      thinkingText: "step 1. think. step 2. answer.",
    });
    await writeEntryDirect(entry(payload));

    // Stage 1: assert raw file carries thinkingText
    const filesBefore = await listJsonFiles();
    const beforeRaw = JSON.parse(
      await readFile(join(dir, filesBefore[0]), "utf8"),
    ) as V3MasterRetryEntry;
    assert.equal(beforeRaw.payload.thinkingText, "step 1. think. step 2. answer.");

    // Stage 2: transient retry preserves thinkingText after rewrite
    await q.drainOnce();
    const filesAfter = await listJsonFiles();
    assert.equal(filesAfter.length, 1, "transient leaves entry on disk");
    const afterRaw = JSON.parse(
      await readFile(join(dir, filesAfter[0]), "utf8"),
    ) as V3MasterRetryEntry;
    assert.equal(afterRaw.attempts, 2, "attempts bumped");
    assert.equal(
      afterRaw.payload.thinkingText,
      "step 1. think. step 2. answer.",
      "thinkingText preserved through rewrite",
    );

    // Stage 3: success drain — attemptSend sees thinkingText.
    // 推进时钟过退避窗(attempts=2 退避 10s,这里 +6min > 上限,确保到期可重试)。
    stage = "success";
    clock += 6 * 60_000;
    await q.drainOnce();
    assert.equal(lastSeen, "step 1. think. step 2. answer.");
    const filesEnd = await listJsonFiles();
    assert.equal(filesEnd.length, 0, "successful drain unlinked");
  });

  test("thinking-only payload (text='') round-trips through retry queue", async () => {
    // Edge case: Sonnet 4.6 turn that produced thinking but ran out of
    // tokens before assistant text. The retry queue must not drop this
    // entry just because text is empty.
    let received: { text: string; thinkingText?: string } | undefined;
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async (p) => {
        received = { text: p.text, thinkingText: p.thinkingText };
      },
    });
    await writeEntryDirect(
      entry(basePayload({ text: "", thinkingText: "thinking-only reasoning" })),
    );
    const stats = await q.drainOnce();
    assert.equal(stats.drained, 1);
    assert.deepEqual(received, {
      text: "",
      thinkingText: "thinking-only reasoning",
    });
  });
});

// ─── agentId wire compatibility (Fix A, 2026-05-13) ─────────────────────
//
// The retry queue must accept BOTH legacy on-disk entries (written by a
// pre-Fix-A gateway image, no agentId on disk) AND new entries (with
// agentId). Drainer compatibility is what makes rolling deploys safe:
// upgrading the container image must not orphan entries that the previous
// image wrote.

describe("agentId wire compatibility", () => {
  test("legacy and new entries coexist in one drain pass; each forwards its own agentId verbatim", async () => {
    // Two entries on disk:
    //   - Legacy: no `agentId` key. Drainer hands payload to attemptSend
    //     with `agentId === undefined`. Master falls back to legacy
    //     `srv-${sessionId}-t${turnIndex}` id format on the receive side.
    //   - New: `agentId: "codex"`. Drainer forwards verbatim.
    // Both must drain successfully and reach attemptSend with the exact
    // shape they were stored with.
    const received: Array<{ sessionId: string; agentId?: string }> = [];
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async (p) => {
        received.push({ sessionId: p.sessionId, agentId: p.agentId });
      },
    });
    // Order matters: filenames are lex-sorted in drainOnce, so write
    // legacy first (older ts in filename via writeEntryDirect's counter).
    await writeEntryDirect(
      entry(basePayload({ sessionId: "sess-legacy", agentId: undefined })),
    );
    await writeEntryDirect(
      entry(basePayload({ sessionId: "sess-new", agentId: "codex" })),
    );
    const stats = await q.drainOnce();
    assert.equal(stats.considered, 2);
    assert.equal(stats.drained, 2);
    // Both reached attemptSend with their stored shape — legacy with no
    // agentId, new with "codex".
    assert.equal(received.length, 2);
    const legacy = received.find((r) => r.sessionId === "sess-legacy");
    const fresh = received.find((r) => r.sessionId === "sess-new");
    assert.ok(legacy, "legacy entry drained");
    assert.ok(fresh, "new entry drained");
    assert.equal(legacy.agentId, undefined, "legacy on-disk entry has no agentId");
    assert.equal(fresh.agentId, "codex", "new entry forwarded its agentId");
    const files = await listJsonFiles();
    assert.equal(files.length, 0, "both unlinked after success");
  });

  test("malformed agentId on disk → entry rejected as schema mismatch + unlinked", async () => {
    // Writing a malformed agentId (e.g. with a `.` which would fail master's
    // regex anyway) onto disk would otherwise round-trip to master and earn
    // a 400 INVALID_BODY → fatal classification → drop. Screening here saves
    // the round trip and produces a clearer "malformed entry" log line
    // instead of a confusing "master rejected 400" one.
    let attemptCalls = 0;
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => { attemptCalls++; },
    });
    // Hand-craft a JSON file with an invalid agentId — bypasses the type
    // system that would otherwise refuse it. This is what an in-the-wild
    // corrupt entry would look like.
    const malformed = {
      schemaVersion: 1,
      payload: {
        sessionId: "sess-bad",
        turnIndex: 0,
        status: "completed",
        text: "x",
        // `.` is not in [A-Za-z0-9_-]; minimax2.7-style ids are valid only
        // on the personal version, which uses the legacy local-SQLite path
        // and never reaches this queue. A v3-commercial container with a
        // `.` in agentId on disk indicates corruption or wire-format drift.
        agentId: "minimax2.7",
        createdAt: Date.now(),
      },
      firstSeenAt: Date.now(),
      attempts: 1,
    };
    await writeFile(
      join(dir, `${Date.now()}-99999999.json`),
      JSON.stringify(malformed),
      "utf8",
    );
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 1, "rejected as schema mismatch");
    assert.equal(attemptCalls, 0, "attemptSend never invoked");
    const files = await listJsonFiles();
    assert.equal(files.length, 0, "malformed entry unlinked");
  });

  test("agentId exceeding 64 chars on disk → rejected as schema mismatch + unlinked", async () => {
    // Boundary check: master's BodySchema caps at 64 chars; our defense-in-
    // depth check here mirrors it so we don't round-trip oversized ids.
    let attemptCalls = 0;
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => { attemptCalls++; },
    });
    const tooLong = "a".repeat(65);
    const malformed = {
      schemaVersion: 1,
      payload: {
        sessionId: "sess-bad",
        turnIndex: 0,
        status: "completed",
        text: "x",
        agentId: tooLong,
        createdAt: Date.now(),
      },
      firstSeenAt: Date.now(),
      attempts: 1,
    };
    await writeFile(
      join(dir, `${Date.now()}-88888888.json`),
      JSON.stringify(malformed),
      "utf8",
    );
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 1);
    assert.equal(attemptCalls, 0);
    const files = await listJsonFiles();
    assert.equal(files.length, 0);
  });
});

// ─── drainOnce: success path ─────────────────────────────────────────────

describe("drainOnce — success path", () => {
  test("attemptSend resolves → file unlinked, drained++", async () => {
    let calls = 0;
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        calls++;
      },
    });
    // Use writeEntryDirect to skip the auto-kick from enqueueDurable so
    // we can assert drainOnce's own stats deterministically.
    await writeEntryDirect(entry());
    const stats = await q.drainOnce();
    assert.equal(stats.considered, 1);
    assert.equal(stats.drained, 1);
    assert.equal(calls, 1);
    const files = await listJsonFiles();
    assert.equal(files.length, 0);
  });
});

// ─── drainOnce: transient retry ──────────────────────────────────────────

describe("drainOnce — transient retry", () => {
  test("transient throw → attempts bumped, file kept", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3SinkError("master 502", "transient", 502);
      },
    });
    // Use drainOnce directly — but we still need an entry on disk first.
    await writeEntryDirect(entry({ ...basePayload(), text: "stay" }));
    const stats = await q.drainOnce();
    assert.equal(stats.retried, 1);
    assert.equal(stats.pending, 1);
    const files = await listJsonFiles();
    assert.equal(files.length, 1);
    const reread = JSON.parse(await readFile(join(dir, files[0]), "utf8")) as V3MasterRetryEntry;
    assert.equal(reread.attempts, 2);
    assert.equal(reread.lastErrorClass, "transient");
    assert.ok(typeof reread.lastErrorAt === "number");
  });

  test("session_missing throw → also kept and bumped", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3SinkError("session_not_found", "session_missing", 404);
      },
    });
    await writeEntryDirect(entry());
    const stats = await q.drainOnce();
    assert.equal(stats.retried, 1);
    const files = await listJsonFiles();
    assert.equal(files.length, 1);
    const reread = JSON.parse(await readFile(join(dir, files[0]), "utf8")) as V3MasterRetryEntry;
    assert.equal(reread.lastErrorClass, "session_missing");
  });

  test("per-entry 指数退避:退避窗内跳过 attemptSend,到期后才重试(防风暴)", async () => {
    let clock = Date.now();
    let calls = 0;
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => clock,
      attemptSend: async () => {
        calls += 1;
        throw new V3SinkError("session_not_found", "session_missing", 404);
      },
    });
    await writeEntryDirect(entry()); // attempts=1, 无 lastErrorAt → 首轮立即尝试
    await q.drainOnce();
    assert.equal(calls, 1, "首轮立即尝试一次(失败 → bump attempts=2 + 记 lastErrorAt)");
    // 同一时刻再 drain:退避未到期 → 跳过,不再打 master(这是消除风暴的关键)。
    await q.drainOnce();
    assert.equal(calls, 1, "退避窗内连续 drain 不重复 attemptSend");
    clock += 9_000; // < attempts=2 的 10s 退避
    await q.drainOnce();
    assert.equal(calls, 1, "退避未满仍跳过");
    clock += 60_000; // 越过退避窗
    await q.drainOnce();
    assert.equal(calls, 2, "退避到期后重试一次");
  });
});

// ─── drainOnce: M-R1-1 ① deferred terminal migration gates unlink ─────────

describe("drainOnce — onDispatchAck gates unlink (M-R1-1 ①)", () => {
  test("onDispatchAck false retains file (+backoff); next drain past backoff converges", async () => {
    let clock = Date.now();
    let sendCalls = 0;
    let ackAttempts = 0;
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => clock,
      attemptSend: async () => { sendCalls++; /* master ACK ok (idempotent) */ },
      // Fail terminal CAS on the first drain, succeed on the second.
      onDispatchAck: async () => {
        ackAttempts++;
        return ackAttempts >= 2;
      },
    });
    await writeEntryDirect({
      schemaVersion: 1,
      payload: basePayload({ dispatchId: "d-drain-1", attemptNo: 1 }),
      firstSeenAt: clock,
      attempts: 0,
    });

    // Round 1: master ACK ok but terminal CAS unconfirmed → file kept, attempts bumped.
    const s1 = await q.drainOnce();
    assert.equal(sendCalls, 1);
    assert.equal(ackAttempts, 1);
    assert.equal(s1.drained, 0, "terminal 未确认 → 不计 drained");
    assert.equal(s1.pending, 1);
    let files = await listJsonFiles();
    assert.equal(files.length, 1, "onDispatchAck false → 文件保留(下轮 drain 重试)");
    const reread = JSON.parse(await readFile(join(dir, files[0]), "utf8")) as V3MasterRetryEntry;
    assert.equal(reread.attempts, 1, "attempts bumped so backoff applies (no hot re-upload spin)");
    assert.equal(reread.lastErrorClass, "transient");
    assert.ok(typeof reread.lastErrorAt === "number");

    // Same clock: backoff window not elapsed → skipped, no re-send.
    const s1b = await q.drainOnce();
    assert.equal(sendCalls, 1, "退避窗内不重发 master");
    assert.equal(s1b.pending, 1);

    // Round 2 (advance clock past backoff): terminal CAS confirmed → file deleted.
    clock += 6 * 60_000;
    const s2 = await q.drainOnce();
    assert.equal(sendCalls, 2, "退避到期幂等重发 master(finalize 幂等)");
    assert.equal(ackAttempts, 2);
    assert.equal(s2.drained, 1);
    files = await listJsonFiles();
    assert.equal(files.length, 0, "二轮 terminal 确认 → 文件删除(收敛)");
  });

  test("onDispatchAck throws → treated as unconfirmed → file retained", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => { /* master ACK ok */ },
      onDispatchAck: async () => { throw new Error("inbox terminal CAS write failed"); },
    });
    await writeEntryDirect({
      schemaVersion: 1,
      payload: basePayload({ dispatchId: "d-drain-2", attemptNo: 1 }),
      firstSeenAt: Date.now(),
      attempts: 0,
    });
    const stats = await q.drainOnce();
    assert.equal(stats.drained, 0, "hook 抛 → 未确认终态,不删文件");
    assert.equal(stats.pending, 1);
    const files = await listJsonFiles();
    assert.equal(files.length, 1, "onDispatchAck 抛 → 文件保留");
  });

  test("non-dispatch entry (no dispatchId) drains normally regardless of onDispatchAck", async () => {
    let ackCalls = 0;
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => { /* ok */ },
      onDispatchAck: async () => { ackCalls++; return false; },
    });
    // Legacy/ordinary entry with no dispatch identity → onDispatchAck must not fire.
    await writeEntryDirect(entry(basePayload({ dispatchId: undefined, attemptNo: undefined })));
    const stats = await q.drainOnce();
    assert.equal(stats.drained, 1, "无 dispatch 身份 → 正常排空");
    assert.equal(ackCalls, 0, "非 dispatch turn 不触发 onDispatchAck");
    const files = await listJsonFiles();
    assert.equal(files.length, 0);
  });
});

// ─── drainOnce: fatal terminal ───────────────────────────────────────────

describe("drainOnce — fatal terminal", () => {
  test("non-410 fatal V3SinkError → valid paid payload stays actively retryable", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3SinkError("master 400", "fatal", 400);
      },
    });
    await writeEntryDirect(entry());
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 0);
    assert.equal(stats.retried, 1);
    assert.equal(stats.pending, 1);
    const files = await listJsonFiles();
    assert.equal(files.length, 1);
    const reread = JSON.parse(await readFile(join(dir, files[0]), "utf8")) as V3MasterRetryEntry;
    assert.equal(reread.payload.text, "hello");
    assert.equal(reread.lastErrorClass, "fatal");
  });

  test("explicit 410 session deletion ACK is the only fatal unlink", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3SinkError("session deleted", "fatal", 410);
      },
    });
    await writeEntryDirect(entry());
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 1);
    assert.deepEqual(await readdir(dir), []);
  });

  test("deterministic 400 invalid_body quarantines without deleting bytes and exits retry loop", async () => {
    let calls = 0;
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        calls++;
        throw new V3SinkError(
          'invalid_body: {"error":{"code":"INVALID_BODY","message":"body schema rejected"}}',
          "invalid_body",
          400,
        );
      },
    });
    const original = entry(basePayload({
      text: "",
      permissionPatches: [
        { requestId: "ask-user:tb:appr_9172ced3bafa", behavior: "deny", settledReason: "timeout" },
      ],
    }));
    await writeEntryDirect(original);

    const s1 = await q.drainOnce();
    assert.equal(s1.fatalDropped, 1);
    assert.equal(s1.retried, 0);
    assert.equal(s1.pending, 0);
    assert.equal(calls, 1);
    assert.deepEqual(await listJsonFiles(), []);

    const allFiles = await readdir(dir);
    const quarantined = allFiles.find((n) => n.includes(".quarantine-invalid_body-"));
    assert.ok(quarantined, `expected *.quarantine-invalid_body-* file, got ${JSON.stringify(allFiles)}`);
    const preserved = JSON.parse(await readFile(join(dir, quarantined!), "utf8")) as V3MasterRetryEntry;
    assert.equal(preserved.payload.sessionId, original.payload.sessionId);
    assert.equal(preserved.payload.permissionPatches?.[0]?.requestId, "ask-user:tb:appr_9172ced3bafa");

    // Subsequent drain must NOT re-attempt the quarantined entry
    const s2 = await q.drainOnce();
    assert.equal(s2.considered, 0);
    assert.equal(calls, 1);
  });
});

// ─── drainOnce: age retention ────────────────────────────────────────────

describe("drainOnce — no age-based data loss", () => {
  test("very old valid entry is still attempted and never TTL-dropped", async () => {
    let attemptCalls = 0;
    const fixedNow = 10_000_000_000;
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => fixedNow,
      attemptSend: async () => { attemptCalls++; },
    });
    const stale: V3MasterRetryEntry = {
      schemaVersion: 1,
      payload: basePayload(),
      firstSeenAt: 1,
      attempts: 5,
      lastErrorClass: "transient",
    };
    await writeEntryDirect(stale);
    const stats = await q.drainOnce();
    assert.equal(stats.ttlDropped, 0);
    assert.equal(attemptCalls, 1);
    const files = await listJsonFiles();
    assert.equal(files.length, 0);
  });

  test("recent entry also attempts", async () => {
    let attemptCalls = 0;
    const fixedNow = 10_000_000_000;
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => fixedNow,
      attemptSend: async () => { attemptCalls++; },
    });
    const fresh: V3MasterRetryEntry = {
      schemaVersion: 1,
      payload: basePayload(),
      firstSeenAt: fixedNow - 1000,
      attempts: 1,
    };
    await writeEntryDirect(fresh);
    await q.drainOnce();
    assert.equal(attemptCalls, 1);
  });
});

// ─── drainOnce: malformed entry ──────────────────────────────────────────

describe("drainOnce — malformed entry", () => {
  test("invalid JSON → quarantined + fatalDropped++", async () => {
    const q = makeV3MasterRetryQueue({ dir, attemptSend: async () => undefined });
    await writeFile(join(dir, "1234567890123-deadbeef.json"), "{not json", "utf8");
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 1);
    const files = await listJsonFiles();
    assert.equal(files.length, 0);
    const allFiles = await readdir(dir);
    assert.ok(allFiles.some((name) => name.includes(".quarantine-malformed-")));
  });

  test("schema mismatch → quarantined", async () => {
    const q = makeV3MasterRetryQueue({ dir, attemptSend: async () => undefined });
    await writeFile(
      join(dir, "1234567890123-cafebabe.json"),
      JSON.stringify({ schemaVersion: 99, foo: "bar" }),
      "utf8",
    );
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 1);
    const allFiles = await readdir(dir);
    assert.ok(allFiles.some((name) => name.includes(".quarantine-malformed-")));
  });
});

// ─── drainOnce: ENOENT tolerance ─────────────────────────────────────────

describe("drainOnce — ENOENT tolerance", () => {
  test("dir missing → returns zero stats, no throw", async () => {
    const missingDir = join(dir, "does-not-exist");
    const q = makeV3MasterRetryQueue({ dir: missingDir, attemptSend: async () => undefined });
    const stats = await q.drainOnce();
    assert.equal(stats.considered, 0);
    assert.equal(stats.errors, 0);
  });

  test("file vanishes mid-pass → no throw, just skipped", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => { /* success */ },
    });
    // Two real entries; the drain loop should handle if one disappears
    // between readdir and readFile (we simulate by deleting it after
    // listing).
    await writeEntryDirect(entry(basePayload({ turnIndex: 1 })));
    await writeEntryDirect(entry(basePayload({ turnIndex: 2 })));
    // Simply drain — if both are real, both should drain successfully,
    // and a vanishing entry would only show as skipped (no error).
    // The defensive ENOENT branch is exercised by readFile/unlink failing
    // mid-pass, which is hard to set up deterministically; this test
    // just asserts the happy path doesn't error and the dir empties.
    const stats = await q.drainOnce();
    assert.equal(stats.drained, 2);
    const files = await listJsonFiles();
    assert.equal(files.length, 0);
  });
});

// ─── drainOnce: file filtering ───────────────────────────────────────────

describe("drainOnce — file filtering", () => {
  test("ignores .tmp-* and non-.json files", async () => {
    const q = makeV3MasterRetryQueue({ dir, attemptSend: async () => undefined });
    await writeFile(join(dir, "1.json.tmp-1234-abcd"), "stale tmp", "utf8");
    await writeFile(join(dir, "README.txt"), "not an entry", "utf8");
    await writeEntryDirect(entry());
    const stats = await q.drainOnce();
    assert.equal(stats.considered, 1);
    assert.equal(stats.drained, 1);
    // Stray files left untouched.
    const remaining = await readdir(dir);
    assert.ok(remaining.includes("README.txt"));
    assert.ok(remaining.some((n) => n.includes(".tmp-")));
  });
});

// ─── pendingCount ────────────────────────────────────────────────────────

describe("pendingCount", () => {
  test("counts only matched .json (no .tmp- / non-.json)", async () => {
    const q = makeV3MasterRetryQueue({ dir, attemptSend: async () => undefined });
    await writeEntryDirect(entry(basePayload({ turnIndex: 1 })));
    await writeEntryDirect(entry(basePayload({ turnIndex: 2 })));
    await writeFile(join(dir, "README.txt"), "x", "utf8");
    await writeFile(join(dir, "x.json.tmp-foo", ), "x", "utf8");
    assert.equal(await q.pendingCount(), 2);
  });

  test("returns 0 when dir missing", async () => {
    const q = makeV3MasterRetryQueue({ dir: join(dir, "missing"), attemptSend: async () => undefined });
    assert.equal(await q.pendingCount(), 0);
  });
});

// ─── kick single-flight ──────────────────────────────────────────────────

async function waitForEmpty(q: ReturnType<typeof makeV3MasterRetryQueue>) {
  const deadline = Date.now() + 2_000
  while ((await q.pendingCount()) !== 0) {
    if (Date.now() >= deadline) assert.fail("automatic drain did not unlink the queued entry")
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe("kick — single-flight", () => {
  test("concurrent kicks coalesce while a delivery is in flight", async () => {
    let sending!: () => void
    const started = new Promise<void>((resolve) => { sending = resolve })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let attempts = 0
    let active = 0
    let peak = 0
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        attempts++
        peak = Math.max(peak, ++active)
        sending()
        await held
        active--
      },
    })
    await writeEntryDirect(entry())
    q.kick()
    try {
      await started
      q.kick()
      q.kick()
      q.kick()
      assert.equal(await q.pendingCount(), 1)
    } finally {
      release()
    }
    await waitForEmpty(q)
    assert.equal(peak, 1)
    assert.equal(attempts, 1)
    assert.equal(active, 0)
  })
});

describe("drainOnce — settlement handoff retry cap (rev2 B1)", () => {
  test("quarantines fatal 409 immutable conflict instead of retrying forever", async () => {
    // 2026-08-31 settlement conflict 风暴:409 重试恒失败,必须一次即隔离。
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3SinkError("immutable_conflict: TURN_TAPE_CONFLICT", "fatal", 409);
      },
    });
    await writeEntryDirect(entry());
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 1);
    assert.equal(stats.retried, 0);
    const names = await readdir(dir);
    assert.ok(names.some((n) => n.includes("quarantine-immutable_conflict-")));
  });

  test("does not cap before settlementHandoff even at high attempts", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3SinkError("TURN_TAPE_RETRYABLE", "transient", 503);
      },
    });
    await writeEntryDirect({
      ...entry(),
      attempts: FINALIZE_RETRY_CAP_AFTER_HANDOFF + 5,
    });
    const stats = await q.drainOnce();
    assert.equal(stats.retried, 1);
    assert.equal(stats.fatalDropped, 0);
    const files = await listJsonFiles();
    assert.equal(files.length, 1);
  });

  test("caps non-financial retries after settlementHandoff at 30", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3SinkError("TURN_TAPE_RETRYABLE", "transient", 503);
      },
    });
    await writeEntryDirect({
      ...entry(),
      settlementHandoff: true,
      attempts: FINALIZE_RETRY_CAP_AFTER_HANDOFF - 1,
    });
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 1);
    const names = await readdir(dir);
    assert.ok(names.some((n) => n.includes("quarantine-retry_cap_after_settlement_handoff")));
  });

  test("never caps TURN_TAPE_BILLING_PENDING even after handoff", async () => {
    const q = makeV3MasterRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3SinkError("TURN_TAPE_BILLING_PENDING", "transient", 503);
      },
    });
    await writeEntryDirect({
      ...entry(),
      settlementHandoff: true,
      attempts: FINALIZE_RETRY_CAP_AFTER_HANDOFF + 8,
    });
    const stats = await q.drainOnce();
    assert.equal(stats.fatalDropped, 0);
    assert.equal(stats.retried, 1);
    assert.equal((await listJsonFiles()).length, 1);
  });
});

// ─── drainOnce: backoff cache, cold backoff & stale tmp cleanup (OCV5-810) ──

describe("drainOnce — backoff cache, cold backoff & stale tmp cleanup", () => {
  test("backoff window skips readFile/JSON.parse via in-memory stat cache and resumes when expired", async () => {
    let clock = 1_795_000_000_000;
    let sendCalls = 0;
    let readCalls = 0;
    let shouldSucceed = false;
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => clock,
      readEntryFile: async (filepath) => {
        readCalls++;
        return readFile(filepath, "utf8");
      },
      attemptSend: async () => {
        sendCalls++;
        if (!shouldSucceed) {
          throw new V3SinkError("TURN_TAPE_RETRYABLE", "transient", 503);
        }
      },
    });
    await writeEntryDirect({ ...entry(), attempts: 0 });

    // Pass 1: initial read + failed attempt → rewrites with attempts=1 (5s backoff) and caches stat
    const s1 = await q.drainOnce();
    assert.equal(s1.retried, 1);
    assert.equal(s1.backoffCacheHits, 0);
    assert.equal(readCalls, 1);
    assert.equal(sendCalls, 1);

    // Passes 2 & 3 within 5s backoff window: zero readFile calls
    clock += 1_000;
    const s2 = await q.drainOnce();
    clock += 3_000;
    const s3 = await q.drainOnce();
    assert.equal(s2.pending, 1);
    assert.equal(s2.backoffCacheHits, 1);
    assert.equal(s3.pending, 1);
    assert.equal(s3.backoffCacheHits, 1);
    assert.equal(readCalls, 1, "backoff window must not re-read file from disk");
    assert.equal(sendCalls, 1);

    // Past 5s backoff window: cache expires, file re-read, send succeeds & unlinks
    shouldSucceed = true;
    clock += 2_000;
    const s4 = await q.drainOnce();
    assert.equal(s4.drained, 1);
    assert.equal(s4.backoffCacheHits, 0);
    assert.equal(readCalls, 2);
    assert.equal(sendCalls, 2);
    assert.equal((await listJsonFiles()).length, 0);
  });

  test("external atomic replacement invalidates backoff stat cache immediately", async () => {
    let clock = 1_795_000_000_000;
    let readCalls = 0;
    let sendCalls = 0;
    let failFirst = true;
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => clock,
      readEntryFile: async (filepath) => {
        readCalls++;
        return readFile(filepath, "utf8");
      },
      attemptSend: async () => {
        sendCalls++;
        if (failFirst) {
          failFirst = false;
          throw new V3SinkError("transient", "transient", 503);
        }
      },
    });
    const name = await writeEntryDirect({ ...entry(), attempts: 0 });
    await q.drainOnce();
    assert.equal(readCalls, 1);
    assert.equal(sendCalls, 1);

    // Externally replace the file atomically (new inode, attempts=0) while still inside backoff window
    const replacement = join(dir, "external-replacement.tmp");
    await writeFile(replacement, JSON.stringify({ ...entry(), attempts: 0 }), "utf8");
    await rename(replacement, join(dir, name));

    clock += 500;
    const s2 = await q.drainOnce();
    assert.equal(s2.backoffCacheHits, 0, "inode change must invalidate backoff cache");
    assert.equal(s2.drained, 1);
    assert.equal(readCalls, 2);
    assert.equal(sendCalls, 2);
  });

  test("atomic replacement during cache establishment never binds a 6h cold backoff to a billing-pending entry", async () => {
    const base = 1_795_000_000_000;
    let clock = base + COLD_BACKOFF_TIER2_AGE_MS + 60_000;
    let sendCalls = 0;
    let replaced = false;
    let targetName = "";

    const coldEntry: V3MasterRetryEntry = {
      ...entry(),
      firstSeenAt: base,
      attempts: COLD_BACKOFF_TIER2_ATTEMPTS + 10,
      lastErrorClass: "transient",
      lastErrorAt: clock - 1_000,
      lastErrorMessage: "master 503: TURN_TAPE_RETRYABLE",
    };
    const billingEntry: V3MasterRetryEntry = {
      ...entry(),
      firstSeenAt: base,
      attempts: COLD_BACKOFF_TIER2_ATTEMPTS + 10,
      lastErrorClass: "transient",
      lastErrorAt: clock - 1_000,
      lastErrorMessage: "TURN_TAPE_BILLING_PENDING",
    };

    const q = makeV3MasterRetryQueue({
      dir,
      now: () => clock,
      readEntryFile: async (filepath) => {
        const raw = await readFile(filepath, "utf8");
        if (!replaced && filepath.endsWith(targetName)) {
          // Simulate concurrent atomic replacement after reading version A (6h cold)
          // and before backoff cache establishment finishes.
          replaced = true;
          const tmp = join(dir, "concurrent-billing-swap.tmp");
          await writeFile(tmp, JSON.stringify(billingEntry), "utf8");
          await rename(tmp, filepath);
        }
        return raw;
      },
      attemptSend: async () => {
        sendCalls++;
      },
    });

    targetName = await writeEntryDirect(coldEntry);
    const s1 = await q.drainOnce();
    assert.equal(s1.pending, 1);
    assert.equal(sendCalls, 0);

    // Advance 6 minutes (past billing 5min backoff, well inside 6h cold backoff):
    // must NOT hit a poisoned cache entry; billing entry must send and drain immediately.
    clock += 6 * 60_000;
    const s2 = await q.drainOnce();
    assert.equal(s2.backoffCacheHits, 0, "mid-read replacement must not populate poisoned backoff cache");
    assert.equal(s2.drained, 1, "billing-pending entry must drain at 6 min instead of waiting 6h");
    assert.equal(sendCalls, 1);
    assert.equal((await listJsonFiles()).length, 0);
  });

  test("cold backoff tiers apply to long-lived failures without deleting data, while billing/waiver pending stays fast", async () => {
    const base = 1_795_000_000_000;
    // Short/mid-term (<20 attempts and <24h) stays capped at RETRY_BACKOFF_MAX_MS (5 min)
    assert.equal(
      entryRetryBackoffMs({ attempts: COLD_BACKOFF_TIER1_ATTEMPTS - 1, firstSeenAt: base }, base + 60_000),
      RETRY_BACKOFF_MAX_MS,
    );
    // Tier 1 triggers on >=20 attempts even before 24h (prevents ~288x Day-1 large-file rewrite storm)
    assert.equal(
      entryRetryBackoffMs(
        { attempts: COLD_BACKOFF_TIER1_ATTEMPTS, firstSeenAt: base, lastErrorMessage: "master 503: TURN_TAPE_RETRYABLE" },
        base + 2 * 60 * 60_000,
      ),
      COLD_BACKOFF_TIER1_MS,
    );
    // Tier 1 also triggers on >=6 attempts & >=24h → 1h
    assert.equal(
      entryRetryBackoffMs(
        { attempts: COLD_BACKOFF_AGE_MIN_ATTEMPTS, firstSeenAt: base, lastErrorMessage: "master 503: TURN_TAPE_RETRYABLE" },
        base + COLD_BACKOFF_TIER1_AGE_MS,
      ),
      COLD_BACKOFF_TIER1_MS,
    );
    // Tier 2 triggers on >=48 attempts or (>=20 attempts & >=72h) → 6h
    assert.equal(
      entryRetryBackoffMs(
        { attempts: COLD_BACKOFF_TIER2_ATTEMPTS, firstSeenAt: base, lastErrorMessage: "master 503: TURN_TAPE_RETRYABLE" },
        base + 30 * 60 * 60_000,
      ),
      COLD_BACKOFF_TIER2_MS,
    );
    assert.equal(
      entryRetryBackoffMs(
        { attempts: COLD_BACKOFF_TIER1_ATTEMPTS, firstSeenAt: base, lastErrorMessage: "session_not_found" },
        base + COLD_BACKOFF_TIER2_AGE_MS,
      ),
      COLD_BACKOFF_TIER2_MS,
    );
    // Billing / waiver pending exempt from cold backoff
    assert.equal(
      entryRetryBackoffMs(
        { attempts: COLD_BACKOFF_TIER2_ATTEMPTS + 50, firstSeenAt: base, lastErrorMessage: "TURN_TAPE_BILLING_PENDING" },
        base + COLD_BACKOFF_TIER2_AGE_MS * 2,
      ),
      RETRY_BACKOFF_MAX_MS,
    );
    assert.equal(
      entryRetryBackoffMs(
        { attempts: COLD_BACKOFF_TIER2_ATTEMPTS + 50, firstSeenAt: base, lastErrorMessage: "TURN_WAIVER_PENDING" },
        base + COLD_BACKOFF_TIER2_AGE_MS * 2,
      ),
      RETRY_BACKOFF_MAX_MS,
    );

    // End-to-end drainOnce with a large (>1MB) 503 entry in cold backoff:
    // stays lossless, skips with zero disk reads and zero disk rewrites during backoff,
    // and delivers cleanly once backoff elapses.
    let clock = base + 2 * 60 * 60_000;
    let calls = 0;
    let readCalls = 0;
    let allowSuccess = false;
    const largeText = "x".repeat(1_200_000);
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => clock,
      readEntryFile: async (filepath) => {
        readCalls++;
        return readFile(filepath, "utf8");
      },
      attemptSend: async () => {
        calls++;
        if (!allowSuccess) {
          throw new V3SinkError("master 503: TURN_TAPE_RETRYABLE", "transient", 503);
        }
      },
    });
    const fname = await writeEntryDirect({
      ...entry(basePayload({ text: largeText })),
      firstSeenAt: base,
      attempts: COLD_BACKOFF_TIER1_ATTEMPTS - 1,
    });
    const s1 = await q.drainOnce();
    assert.equal(s1.retried, 1);
    assert.equal(calls, 1);
    assert.equal(readCalls, 1);
    const stAfterFail = await stat(join(dir, fname));

    // +10 min and +30 min (past 5min normal max, still within 1h Tier-1 cold backoff):
    // zero attemptSend, zero readFile, and zero disk rewrite (ino/mtime/size unchanged)
    clock += 10 * 60_000;
    const s2 = await q.drainOnce();
    assert.equal(s2.pending, 1);
    assert.equal(s2.backoffCacheHits, 1);
    clock += 20 * 60_000;
    const s2b = await q.drainOnce();
    assert.equal(s2b.pending, 1);
    assert.equal(s2b.backoffCacheHits, 1);
    assert.equal(calls, 1, "Tier-1 cold entry must not retry within 1h");
    assert.equal(readCalls, 1, "backoff window must not re-read large file");
    const stDuringBackoff = await stat(join(dir, fname));
    assert.equal(stDuringBackoff.ino, stAfterFail.ino);
    assert.equal(stDuringBackoff.mtimeMs, stAfterFail.mtimeMs);
    assert.equal(stDuringBackoff.size, stAfterFail.size);

    // +61 min total (past 1h Tier-1 cold backoff): still lossless, retries and drains cleanly
    allowSuccess = true;
    clock += 31 * 60_000;
    const s3 = await q.drainOnce();
    assert.equal(s3.drained, 1);
    assert.equal(calls, 2);
    assert.equal((await listJsonFiles()).length, 0);
  });

  test("reclaims stale orphan *.json.tmp-* files older than 1h while leaving fresh tmp files intact even under skewed logical clock", async () => {
    const staleTmp = join(dir, "1790414218434-d35ce7537f69d1e6.json.tmp-91-ba9c141f");
    const freshTmp = join(dir, "1790414218435-d35ce7537f69d1e7.json.tmp-92-deadbeef");
    const unrelated = join(dir, "README.txt");
    await writeFile(staleTmp, "crashed partial write", "utf8");
    await writeFile(freshTmp, "active write in progress", "utf8");
    await writeFile(unrelated, "keep me", "utf8");
    const twoHoursAgo = new Date(Date.now() - STALE_TMP_TTL_MS - 60 * 60_000);
    await utimes(staleTmp, twoHoursAgo, twoHoursAgo);

    // Logical clock skewed 10 days ahead must NOT cause freshTmp to be mistakenly unlinked.
    const q = makeV3MasterRetryQueue({
      dir,
      now: () => Date.now() + 10 * 24 * 60 * 60_000,
      attemptSend: async () => undefined,
    });
    const stats = await q.drainOnce();
    assert.equal(stats.staleTmpCleaned, 1);
    const remaining = await readdir(dir);
    assert.ok(!remaining.includes("1790414218434-d35ce7537f69d1e6.json.tmp-91-ba9c141f"));
    assert.ok(remaining.includes("1790414218435-d35ce7537f69d1e7.json.tmp-92-deadbeef"));
    assert.ok(remaining.includes("README.txt"));
  });
});

// ─── helpers ─────────────────────────────────────────────────────────────

let entryCounter = 0;
async function writeEntryDirect(e: V3MasterRetryEntry): Promise<string> {
  // Plain write — bypasses enqueueDurable's auto-kick so the test can
  // call drainOnce explicitly. Filename mimics the real format.
  const name = `${Date.now()}-${(entryCounter++).toString().padStart(8, "0")}.json`;
  await writeFile(join(dir, name), JSON.stringify(e), "utf8");
  return name;
}
