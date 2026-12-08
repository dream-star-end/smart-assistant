/**
 * Unit tests for `ConfigSyncBus` (`packages/commercial/src/admin/configSyncBus.ts`).
 *
 * Uses lightweight in-memory mock Pool & LISTEN Client (zero real PG required):
 *  - Initial `start()` full load + `applyDbSnapshot` + `REPEATABLE READ READ ONLY`
 *  - Pre-0367 downgrade read (`42P01`) & empty `config_sync_epoch` table handling
 *  - Concurrent `NOTIFY` single-flight coalescing + stale-epoch skip + `rebuildGeneration` out-of-order guard
 *  - `LISTEN` disconnect exponential backoff reconnect + forced catch-up full reload
 *  - Low-frequency PK epoch poll fallback (`dbEpoch > localEpoch` reloads; `<=` skips full read)
 *  - Fail-closed retention of last verified snapshot on PG failure + single malformed row isolation
 *  - Emergency L0 kill switch (`OC_CONFIG_SYNC_BUS_DISABLED=1`)
 *  - Wave 3 `onEpochAdvanced` hook (strict epoch advance only, async, fault-isolated)
 *  - Singleton `getConfigSyncBus()` / `setConfigSyncBus()`
 */

import { describe, test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { QueryResult, QueryResultRow } from "pg";
import {
  CONFIG_SYNC_APPLICATION_NAME,
  CONFIG_SYNC_NOTIFY_CHANNEL,
  ConfigSyncBus,
  getConfigSyncBus,
  parseNotifyPayload,
  setConfigSyncBus,
  type ConfigSyncEpochAdvancedEvent,
  type ConfigSyncListenClient,
  type ConfigSyncNotificationMessage,
  type ConfigSyncOverrideEntry,
  type ConfigSyncPool,
  type ConfigSyncPoolClient,
  type ConfigSyncTarget,
} from "../configSyncBus.js";

// ─────────────────────────────────────────────────────────────────────────────
// Test Doubles
// ─────────────────────────────────────────────────────────────────────────────

interface MockSettingRow {
  key: unknown;
  value: unknown;
  updated_at: unknown;
  updated_by: unknown;
}

interface MockDbState {
  epoch: bigint | null; // null => 0 rows in config_sync_epoch
  epochTableMissing?: boolean;
  rows: MockSettingRow[];
  failSnapshot?: Error | null;
  failPoll?: Error | null;
}

function makeQueryResult<Row extends QueryResultRow>(rows: Row[]): QueryResult<Row> {
  return {
    rows,
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
  };
}

function createMockPool(
  state: MockDbState,
  hooks: {
    onSnapshotQuery?: (callIndex: number) => Promise<void> | void;
    onCustomSnapshot?: (
      callIndex: number,
    ) => Promise<{ epoch: bigint; rows: MockSettingRow[] }> | undefined;
  } = {},
) {
  const executedSql: string[] = [];
  let snapshotLoadCount = 0;
  let pollQueryCount = 0;
  let activeCheckouts = 0;

  const pool: ConfigSyncPool = {
    async query<Row extends QueryResultRow = QueryResultRow>(
      sql: string,
    ): Promise<QueryResult<Row>> {
      executedSql.push(sql);
      if (sql.includes("config_sync_epoch")) {
        pollQueryCount += 1;
        if (state.failPoll) throw state.failPoll;
        if (state.epochTableMissing) {
          const err = Object.assign(
            new Error('relation "config_sync_epoch" does not exist'),
            { code: "42P01" },
          );
          throw err;
        }
        const rows = state.epoch === null ? [] : [{ epoch: state.epoch.toString() }];
        return makeQueryResult(rows as unknown as Row[]);
      }
      return makeQueryResult([] as unknown as Row[]);
    },

    async connect(): Promise<ConfigSyncPoolClient> {
      activeCheckouts += 1;
      let txAborted = false;
      let currentSnapshotCall = 0;
      let customSnapshot: { epoch: bigint; rows: MockSettingRow[] } | undefined;

      const client: ConfigSyncPoolClient = {
        async query<Row extends QueryResultRow = QueryResultRow>(
          sql: string,
        ): Promise<QueryResult<Row>> {
          executedSql.push(sql);

          if (sql.startsWith("BEGIN")) {
            txAborted = false;
            return makeQueryResult([] as unknown as Row[]);
          }
          if (sql === "ROLLBACK") {
            txAborted = false;
            return makeQueryResult([] as unknown as Row[]);
          }
          if (sql === "COMMIT") {
            if (txAborted) {
              throw new Error("current transaction is aborted");
            }
            return makeQueryResult([] as unknown as Row[]);
          }
          if (txAborted) {
            throw Object.assign(
              new Error("current transaction is aborted, commands ignored until end of transaction block"),
              { code: "25P02" },
            );
          }

          if (sql.includes("config_sync_epoch")) {
            currentSnapshotCall = ++snapshotLoadCount;
            if (hooks.onCustomSnapshot) {
              customSnapshot = await hooks.onCustomSnapshot(currentSnapshotCall);
            } else if (hooks.onSnapshotQuery) {
              await hooks.onSnapshotQuery(currentSnapshotCall);
            }
            if (state.failSnapshot) {
              txAborted = true;
              throw state.failSnapshot;
            }
            if (state.epochTableMissing) {
              txAborted = true;
              throw Object.assign(
                new Error('relation "config_sync_epoch" does not exist'),
                { code: "42P01" },
              );
            }
            const ep = customSnapshot ? customSnapshot.epoch : state.epoch;
            const rows = ep === null ? [] : [{ epoch: ep.toString() }];
            return makeQueryResult(rows as unknown as Row[]);
          }

          if (sql.includes("FROM system_settings")) {
            if (state.failSnapshot) {
              txAborted = true;
              throw state.failSnapshot;
            }
            const rows = customSnapshot ? customSnapshot.rows : state.rows;
            return makeQueryResult(rows.map((r) => ({ ...r })) as unknown as Row[]);
          }

          return makeQueryResult([] as unknown as Row[]);
        },
        release() {
          activeCheckouts -= 1;
        },
      };
      return client;
    },
  };

  return {
    pool,
    executedSql,
    getSnapshotLoadCount: () => snapshotLoadCount,
    getPollQueryCount: () => pollQueryCount,
    getActiveCheckouts: () => activeCheckouts,
  };
}

class MockListenClient extends EventEmitter implements ConfigSyncListenClient {
  readonly queries: string[] = [];
  connected = false;
  ended = false;
  failConnectWith: Error | null = null;

  constructor(
    readonly opts: { connectionString: string; application_name: string },
  ) {
    super();
  }

  async connect(): Promise<void> {
    if (this.failConnectWith) {
      throw this.failConnectWith;
    }
    this.connected = true;
  }

  async query<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
  ): Promise<QueryResult<Row>> {
    this.queries.push(sql);
    return makeQueryResult([] as unknown as Row[]);
  }

  async end(): Promise<void> {
    this.connected = false;
    this.ended = true;
  }

  emitNotification(payload?: string, channel = CONFIG_SYNC_NOTIFY_CHANNEL): void {
    const msg: ConfigSyncNotificationMessage = { channel, payload };
    this.emit("notification", msg);
  }

  simulateDisconnect(err?: Error): void {
    this.connected = false;
    if (err) this.emit("error", err);
    this.emit("end");
  }
}

function createRecordingTarget() {
  const calls: Array<{
    epoch: bigint;
    overrides: ReadonlyMap<string, ConfigSyncOverrideEntry>;
  }> = [];
  const target: ConfigSyncTarget = {
    applyDbSnapshot(overrides, epoch) {
      calls.push({ epoch, overrides: new Map(overrides) });
    },
  };
  return { target, calls };
}

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
  stepMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(stepMs);
  }
  throw new Error(`waitForCondition timed out after ${timeoutMs}ms`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

describe("ConfigSyncBus", () => {
  const activeBuses: ConfigSyncBus[] = [];

  afterEach(async () => {
    while (activeBuses.length > 0) {
      const b = activeBuses.pop()!;
      await b.stop();
    }
    setConfigSyncBus(null);
  });

  test("1. start() connects dedicated LISTEN client, runs REPEATABLE READ snapshot, and feeds applyDbSnapshot", async () => {
    const state: MockDbState = {
      epoch: 3n,
      rows: [
        {
          key: "maintenance_mode",
          value: true,
          updated_at: new Date("2026-12-08T10:00:00.000Z"),
          updated_by: "42",
        },
        {
          key: "rate_limit_chat_per_min",
          value: 120,
          updated_at: "2026-12-08T10:05:00.000Z",
          updated_by: null,
        },
      ],
    };
    const mockPool = createMockPool(state);
    const listenClients: MockListenClient[] = [];
    const { target, calls } = createRecordingTarget();

    const bus = new ConfigSyncBus({
      target,
      pool: mockPool.pool,
      connectionString: "postgres://unit-test/db",
      pollIntervalMs: 0,
      createListenClient: (opts) => {
        const c = new MockListenClient(opts);
        listenClients.push(c);
        return c;
      },
      onError: () => {},
      onWarn: () => {},
    });
    activeBuses.push(bus);

    await bus.start();

    assert.equal(listenClients.length, 1);
    assert.equal(listenClients[0]!.opts.application_name, CONFIG_SYNC_APPLICATION_NAME);
    assert.deepEqual(listenClients[0]!.queries, [`LISTEN ${CONFIG_SYNC_NOTIFY_CHANNEL}`]);

    // Verify REPEATABLE READ READ ONLY transaction semantics and clean release
    assert.ok(
      mockPool.executedSql.includes("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"),
    );
    assert.ok(mockPool.executedSql.includes("COMMIT"));
    assert.equal(mockPool.getActiveCheckouts(), 0);

    // Verify target received snapshot
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.epoch, 3n);
    assert.deepEqual(calls[0]!.overrides.get("maintenance_mode"), {
      value: true,
      updatedAt: "2026-12-08T10:00:00.000Z",
      updatedBy: "42",
    });
    assert.deepEqual(calls[0]!.overrides.get("rate_limit_chat_per_min"), {
      value: 120,
      updatedAt: "2026-12-08T10:05:00.000Z",
      updatedBy: null,
    });

    const status = bus.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.connected, true);
    assert.equal(status.epoch, 3n);
    assert.equal(status.reloadCount, 1);
    assert.equal(status.reloadFailureCount, 0);
    assert.equal(status.disabled, false);
    assert.ok(status.lastReloadAt instanceof Date);

    await bus.stop();
    assert.equal(listenClients[0]!.ended, true);
    assert.equal(bus.getStatus().running, false);
    assert.equal(bus.getStatus().connected, false);
  });

  test("2. Gracefully downgrades when 0367 config_sync_epoch table is absent (42P01) or empty", async () => {
    const warnings: string[] = [];
    const state: MockDbState = {
      epoch: null,
      epochTableMissing: true,
      rows: [
        {
          key: "allow_registration",
          value: false,
          updated_at: "2026-12-08T11:00:00.000Z",
          updated_by: "1",
        },
      ],
    };
    const mockPool = createMockPool(state);
    const { target, calls } = createRecordingTarget();

    const bus = new ConfigSyncBus({
      target,
      pool: mockPool.pool,
      connectionString: "postgres://unit-test/db",
      pollIntervalMs: 0,
      createListenClient: (opts) => new MockListenClient(opts),
      onError: (err) => {
        throw new Error(`unexpected error: ${String(err)}`);
      },
      onWarn: (msg) => warnings.push(msg),
    });
    activeBuses.push(bus);

    await bus.start();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.epoch, 0n);
    assert.equal(calls[0]!.overrides.get("allow_registration")?.value, false);
    assert.equal(bus.getStatus().reloadFailureCount, 0);
    assert.ok(warnings.some((w) => w.includes("config_sync_epoch")));

    // Poll when table missing should silently return false (no throw, no error)
    const polled = await bus.pollEpochOnce();
    assert.equal(polled, false);

    // Table exists with 0 rows (fresh 0367 migration) -> epoch 0n without error
    state.epochTableMissing = false;
    state.epoch = null;
    await bus.reload();
    assert.equal(bus.getEpoch(), 0n);
    assert.equal(bus.getStatus().reloadFailureCount, 0);
  });

  test("3a. Concurrent NOTIFY bursts coalesce via single-flight (inFlight + pendingReload) and skip stale epochs", async () => {
    const state: MockDbState = {
      epoch: 1n,
      rows: [{ key: "k", value: "v1", updated_at: "2026-12-08T12:00:00.000Z", updated_by: null }],
    };

    let releaseSecondLoad!: () => void;
    let secondLoadStarted!: () => void;
    const secondLoadGate = new Promise<void>((r) => {
      releaseSecondLoad = r;
    });
    const secondLoadEntered = new Promise<void>((r) => {
      secondLoadStarted = r;
    });

    const mockPool = createMockPool(state, {
      async onSnapshotQuery(callIndex) {
        if (callIndex === 2) {
          secondLoadStarted();
          await secondLoadGate;
        }
      },
    });
    let listenClient!: MockListenClient;
    const { target, calls } = createRecordingTarget();

    const bus = new ConfigSyncBus({
      target,
      pool: mockPool.pool,
      connectionString: "postgres://unit-test/db",
      pollIntervalMs: 0,
      createListenClient: (opts) => {
        listenClient = new MockListenClient(opts);
        return listenClient;
      },
      onError: () => {},
      onWarn: () => {},
    });
    activeBuses.push(bus);

    await bus.start();
    assert.equal(mockPool.getSnapshotLoadCount(), 1);

    // Stale/equal epoch NOTIFYs are ignored when snapshot already loaded
    listenClient.emitNotification(JSON.stringify({ epoch: "1", key: "k" }));
    listenClient.emitNotification(JSON.stringify({ epoch: "0", key: "k" }));
    await flushMicrotasks();
    assert.equal(mockPool.getSnapshotLoadCount(), 1);

    // Trigger reload #2 (blocks on secondLoadGate)
    state.epoch = 2n;
    state.rows = [{ key: "k", value: "v2", updated_at: "2026-12-08T12:01:00.000Z", updated_by: null }];
    listenClient.emitNotification(JSON.stringify({ epoch: "2", key: "k" }));
    await secondLoadEntered;

    // While #2 is in-flight, blast 5 more NOTIFYs and advance DB to epoch 7
    state.epoch = 7n;
    state.rows = [{ key: "k", value: "v7", updated_at: "2026-12-08T12:02:00.000Z", updated_by: null }];
    for (let ep = 3; ep <= 7; ep++) {
      listenClient.emitNotification(JSON.stringify({ epoch: String(ep), key: "k" }));
    }

    // Release #2; single-flight should run exactly ONE trailing load (#3), NOT 5!
    releaseSecondLoad();
    await waitForCondition(() => bus.getEpoch() === 7n);
    await sleep(20);

    assert.equal(mockPool.getSnapshotLoadCount(), 3); // 1 initial + 1 active + 1 coalesced trailing
    assert.equal(calls.at(-1)!.epoch, 7n);
    assert.equal(calls.at(-1)!.overrides.get("k")?.value, "v7");
  });

  test("3b. rebuildGeneration prevents slower older reload from overwriting newer syncNow() snapshot", async () => {
    const state: MockDbState = { epoch: 1n, rows: [] };

    let releaseSlowLoad!: () => void;
    let slowLoadEnteredResolve!: () => void;
    const slowLoadGate = new Promise<void>((r) => {
      releaseSlowLoad = r;
    });
    const slowLoadEntered = new Promise<void>((r) => {
      slowLoadEnteredResolve = r;
    });

    const mockPool = createMockPool(state, {
      async onCustomSnapshot(callIndex) {
        if (callIndex === 1) {
          // Slow older load (generation 1) -> returns stale epoch 5
          slowLoadEnteredResolve();
          await slowLoadGate;
          return {
            epoch: 5n,
            rows: [
              {
                key: "maintenance_mode",
                value: false,
                updated_at: "2026-12-08T12:00:00.000Z",
                updated_by: "1",
              },
            ],
          };
        }
        // Fast newer syncNow() load (generation 2) -> returns fresh epoch 6
        return {
          epoch: 6n,
          rows: [
            {
              key: "maintenance_mode",
              value: true,
              updated_at: "2026-12-08T12:01:00.000Z",
              updated_by: "2",
            },
          ],
        };
      },
    });
    const { target, calls } = createRecordingTarget();
    const epochEvents: ConfigSyncEpochAdvancedEvent[] = [];

    const bus = new ConfigSyncBus({
      target,
      pool: mockPool.pool,
      pollIntervalMs: 0,
      onError: () => {},
      onWarn: () => {},
    });
    activeBuses.push(bus);
    bus.onEpochAdvanced((ev) => {
      epochEvents.push(ev);
    });

    // Start slow reload (generation 1)
    const slowPromise = bus.reload();
    await slowLoadEntered;

    // Launch fast syncNow() (generation 2) which finishes FIRST
    const fastSnap = await bus.syncNow();
    assert.equal(fastSnap?.epoch, 6n);
    assert.equal(bus.getEpoch(), 6n);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.overrides.get("maintenance_mode")?.value, true);

    // Now release the stale generation 1 load
    releaseSlowLoad();
    await slowPromise;
    await flushMicrotasks();

    // Generation 1 must be discarded: target not called again, epoch & value remain at 6
    assert.equal(calls.length, 1);
    assert.equal(bus.getEpoch(), 6n);
    assert.equal(bus.getSnapshot()?.overrides.get("maintenance_mode")?.value, true);
    assert.equal(epochEvents.length, 1);
    assert.equal(epochEvents[0]!.epoch, 6n);
  });

  test("4. LISTEN disconnect triggers exponential backoff reconnect and forced catch-up reload", async () => {
    const state: MockDbState = {
      epoch: 1n,
      rows: [{ key: "k", value: "initial", updated_at: "2026-12-08T13:00:00.000Z", updated_by: null }],
    };
    const mockPool = createMockPool(state);
    const { target, calls } = createRecordingTarget();

    const clients: MockListenClient[] = [];
    const connectAttemptTimestamps: number[] = [];
    let remainingConnectFailures = 2; // fail 2 reconnects before succeeding on 3rd

    const bus = new ConfigSyncBus({
      target,
      pool: mockPool.pool,
      connectionString: "postgres://unit-test/db",
      pollIntervalMs: 0,
      reconnectBaseMs: 15,
      reconnectMaxMs: 50,
      createListenClient: (opts) => {
        const c = new MockListenClient(opts);
        if (clients.length > 0) {
          connectAttemptTimestamps.push(Date.now());
          if (remainingConnectFailures > 0) {
            remainingConnectFailures -= 1;
            c.failConnectWith = new Error("pg temporarily unavailable");
          }
        }
        clients.push(c);
        return c;
      },
      onError: () => {},
      onWarn: () => {},
    });
    activeBuses.push(bus);

    await bus.start();
    assert.equal(bus.getStatus().connected, true);
    assert.equal(calls.length, 1);

    // Mutate DB while disconnected (NOTIFY will be missed!)
    state.epoch = 4n;
    state.rows = [{ key: "k", value: "after-reconnect", updated_at: "2026-12-08T13:05:00.000Z", updated_by: null }];

    // Emit BOTH error and end on the same client (must only schedule ONE reconnect chain)
    const disconnectAt = Date.now();
    clients[0]!.simulateDisconnect(new Error("connection terminated unexpectedly"));
    assert.equal(bus.getStatus().connected, false);

    // Wait for reconnect to succeed and catch-up reload to commit epoch 4
    await waitForCondition(() => bus.getStatus().connected && bus.getEpoch() === 4n, 2000);

    // 1 initial client + 2 failed reconnects + 1 successful reconnect = 4 total
    assert.equal(clients.length, 4);
    assert.equal(connectAttemptTimestamps.length, 3);

    // Verify exponential backoff delays (attempt 0: >=15ms, attempt 1: >=30ms, attempt 2: >=50ms cap)
    const gap0 = connectAttemptTimestamps[0]! - disconnectAt;
    const gap1 = connectAttemptTimestamps[1]! - connectAttemptTimestamps[0]!;
    const gap2 = connectAttemptTimestamps[2]! - connectAttemptTimestamps[1]!;
    assert.ok(gap0 >= 10, `expected first backoff >=10ms, got ${gap0}ms`);
    assert.ok(gap1 >= 20, `expected second backoff >=20ms, got ${gap1}ms`);
    assert.ok(gap2 >= 35, `expected third backoff (capped ~50ms) >=35ms, got ${gap2}ms`);

    // Forced full reload after reconnect caught up epoch 4 without any NOTIFY
    assert.equal(calls.at(-1)!.epoch, 4n);
    assert.equal(calls.at(-1)!.overrides.get("k")?.value, "after-reconnect");
  });

  test("5. Low-frequency PK epoch poll skips full read when dbEpoch <= localEpoch and reloads when dbEpoch > localEpoch", async () => {
    const state: MockDbState = {
      epoch: 10n,
      rows: [{ key: "flag_a", value: false, updated_at: "2026-12-08T14:00:00.000Z", updated_by: null }],
    };
    const mockPool = createMockPool(state);
    const { target, calls } = createRecordingTarget();

    const bus = new ConfigSyncBus({
      target,
      pool: mockPool.pool,
      connectionString: "postgres://unit-test/db",
      pollIntervalMs: 25,
      createListenClient: (opts) => new MockListenClient(opts),
      onError: () => {},
      onWarn: () => {},
    });
    activeBuses.push(bus);

    await bus.start();
    assert.equal(mockPool.getSnapshotLoadCount(), 1);

    // Wait a couple of poll ticks with unchanged epoch -> poll runs, NO extra full snapshot loads
    await waitForCondition(() => mockPool.getPollQueryCount() >= 2, 1000);
    assert.equal(mockPool.getSnapshotLoadCount(), 1);
    assert.equal(calls.length, 1);

    // Advance DB epoch without sending NOTIFY -> poll must detect dbEpoch > localEpoch and reload
    state.epoch = 11n;
    state.rows = [{ key: "flag_a", value: true, updated_at: "2026-12-08T14:01:00.000Z", updated_by: "9" }];

    await waitForCondition(() => bus.getEpoch() === 11n, 1000);
    assert.equal(mockPool.getSnapshotLoadCount(), 2);
    assert.equal(calls.at(-1)!.overrides.get("flag_a")?.value, true);
  });

  test("6. Fail-Closed retains previous verified snapshot on PG error and isolates single corrupted rows", async () => {
    const errors: Array<{ err: unknown; ctx?: string }> = [];
    const warnings: Array<{ msg: string; details?: Record<string, unknown> }> = [];
    const state: MockDbState = {
      epoch: 5n,
      rows: [
        {
          key: "maintenance_mode",
          value: true,
          updated_at: "2026-12-08T15:00:00.000Z",
          updated_by: "7",
        },
        {
          key: "corrupted_key",
          value: { bad: true },
          updated_at: "2026-12-08T15:00:00.000Z",
          updated_by: "7",
        },
        {
          key: "",
          value: "empty-key-row",
          updated_at: "2026-12-08T15:00:00.000Z",
          updated_by: null,
        },
      ],
    };
    const mockPool = createMockPool(state);
    const { target, calls } = createRecordingTarget();

    const bus = new ConfigSyncBus({
      target,
      pool: mockPool.pool,
      connectionString: "postgres://unit-test/db",
      pollIntervalMs: 0,
      createListenClient: (opts) => new MockListenClient(opts),
      validateRow: (key) => {
        if (key === "corrupted_key") throw new Error("zod validation failed");
        return true;
      },
      onError: (err, ctx) => errors.push({ err, ctx }),
      onWarn: (msg, details) => warnings.push({ msg, details }),
    });
    activeBuses.push(bus);

    await bus.start();

    // Healthy key loaded; corrupted & empty-key rows isolated and skipped with warnings
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.overrides.size, 1);
    assert.equal(calls[0]!.overrides.get("maintenance_mode")?.value, true);
    assert.equal(calls[0]!.overrides.has("corrupted_key"), false);
    assert.equal(
      warnings.filter((w) => w.msg === "config_setting_invalid_row").length,
      2,
    );

    // Now break PG on subsequent reload -> fail-closed: keep verified snapshot & increment failure count
    state.failSnapshot = new Error("ECONNRESET");
    await assert.rejects(() => bus.reload(), /ECONNRESET/);

    const status = bus.getStatus();
    assert.equal(status.reloadFailureCount, 1);
    assert.equal(status.epoch, 5n);
    assert.equal(errors.length, 1);
    // Snapshot untouched; target NOT called again with empty/default data
    assert.equal(calls.length, 1);
    assert.equal(bus.getSnapshot()?.overrides.get("maintenance_mode")?.value, true);
  });

  test("7. Emergency L0 switch OC_CONFIG_SYNC_BUS_DISABLED=1 safely disables start/LISTEN/polling", async () => {
    const state: MockDbState = { epoch: 1n, rows: [] };
    const mockPool = createMockPool(state);
    let listenClientCreated = 0;
    const warnings: string[] = [];

    const bus = new ConfigSyncBus({
      pool: mockPool.pool,
      connectionString: "postgres://unit-test/db",
      pollIntervalMs: 10,
      env: { OC_CONFIG_SYNC_BUS_DISABLED: "1" },
      createListenClient: (opts) => {
        listenClientCreated += 1;
        return new MockListenClient(opts);
      },
      onWarn: (msg) => warnings.push(msg),
      onError: () => {},
    });
    activeBuses.push(bus);

    await bus.start();
    await sleep(30);

    assert.equal(listenClientCreated, 0);
    assert.equal(mockPool.getSnapshotLoadCount(), 0);
    assert.equal(mockPool.getPollQueryCount(), 0);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]!.includes("OC_CONFIG_SYNC_BUS_DISABLED"));

    const status = bus.getStatus();
    assert.equal(status.disabled, true);
    assert.equal(status.running, false);
    assert.equal(status.connected, false);

    // Direct syncNow/pollEpochOnce also safely no-op while disabled
    assert.equal(await bus.syncNow(), null);
    assert.equal(await bus.pollEpochOnce(), false);
    assert.equal(mockPool.getSnapshotLoadCount(), 0);
  });

  test("8. onEpochAdvanced fires asynchronously only when epoch strictly increases and isolates listener errors", async () => {
    const state: MockDbState = {
      epoch: 0n,
      rows: [
        { key: "a", value: 1, updated_at: "2026-12-08T16:00:00.000Z", updated_by: null },
      ],
    };
    const mockPool = createMockPool(state);
    const errors: unknown[] = [];

    const received: ConfigSyncEpochAdvancedEvent[] = [];
    let observedDuringApplySnapshot = -1;
    const bus = new ConfigSyncBus({
      target: {
        applyDbSnapshot() {
          observedDuringApplySnapshot = received.length;
        },
      },
      pool: mockPool.pool,
      connectionString: "postgres://unit-test/db",
      pollIntervalMs: 0,
      createListenClient: (opts) => new MockListenClient(opts),
      onError: (err) => errors.push(err),
      onWarn: () => {},
    });
    activeBuses.push(bus);

    const unsubscribeBroken = bus.onEpochAdvanced(() => {
      throw new Error("listener boom");
    });
    const unsubscribeGood = bus.onEpochAdvanced((ev) => {
      received.push(ev);
    });

    // Initial load at epoch 0 -> must NOT fire (0n is not > 0n)
    await bus.start();
    await flushMicrotasks();
    assert.equal(received.length, 0);

    // Reload with same epoch 0 -> must NOT fire
    await bus.reload();
    await flushMicrotasks();
    assert.equal(received.length, 0);

    // Advance epoch to 2: modify 'a', add 'b'
    state.epoch = 2n;
    state.rows = [
      { key: "a", value: 2, updated_at: "2026-12-08T16:01:00.000Z", updated_by: "1" },
      { key: "b", value: true, updated_at: "2026-12-08T16:01:00.000Z", updated_by: "1" },
    ];
    await bus.reload();
    // Callback was NOT called synchronously during applyDbSnapshot
    assert.equal(observedDuringApplySnapshot, 0);
    await flushMicrotasks();

    assert.equal(received.length, 1);
    assert.deepEqual(received[0], { epoch: 2n, changedKeys: ["a", "b"] });
    assert.equal(errors.length, 1); // broken listener isolated and logged

    // Same epoch reload again -> must NOT fire
    await bus.reload();
    await flushMicrotasks();
    assert.equal(received.length, 1);

    // Unsubscribe broken listener, advance epoch to 3 by deleting 'b' (rollback to default)
    unsubscribeBroken();
    state.epoch = 3n;
    state.rows = [
      { key: "a", value: 2, updated_at: "2026-12-08T16:01:00.000Z", updated_by: "1" },
    ];
    await bus.syncNow();
    await flushMicrotasks();

    assert.equal(received.length, 2);
    assert.deepEqual(received[1], { epoch: 3n, changedKeys: ["b"] });

    // Unsubscribe good listener -> no more events
    unsubscribeGood();
    state.epoch = 4n;
    await bus.syncNow();
    await flushMicrotasks();
    assert.equal(received.length, 2);
  });

  test("9. parseNotifyPayload and module singleton getConfigSyncBus/setConfigSyncBus", () => {
    assert.deepEqual(parseNotifyPayload(undefined), { epoch: null, key: null });
    assert.deepEqual(parseNotifyPayload(""), { epoch: null, key: null });
    assert.deepEqual(parseNotifyPayload("42"), { epoch: 42n, key: null });
    assert.deepEqual(
      parseNotifyPayload('{"epoch":"108","key":"maintenance_mode"}'),
      { epoch: 108n, key: "maintenance_mode" },
    );
    assert.deepEqual(parseNotifyPayload('{"epoch":7,"key":"log_level"}'), {
      epoch: 7n,
      key: "log_level",
    });
    assert.deepEqual(parseNotifyPayload("{not-json"), { epoch: null, key: null });
    assert.deepEqual(parseNotifyPayload('{"epoch":"-5"}'), { epoch: null, key: null });

    assert.equal(getConfigSyncBus(), null);
    const bus = new ConfigSyncBus({ pollIntervalMs: 0 });
    setConfigSyncBus(bus);
    assert.equal(getConfigSyncBus(), bus);
    setConfigSyncBus(null);
    assert.equal(getConfigSyncBus(), null);
  });
});
