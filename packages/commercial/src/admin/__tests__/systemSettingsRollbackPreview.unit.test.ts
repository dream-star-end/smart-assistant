/**
 * OCV5-1155 Wave 2 — Unit tests for `systemSettings.ts` atomic set, preview,
 * rollback (previous & default), admin_audit, pg_notify, ConfigSyncBus.syncNow(),
 * 42P01 graceful downgrade, and ConfigWriteGuard T2 interception.
 */

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { installAutoDreamSelection } from "../../billing/autoDreamModels.js";
import type { ModelCatalogCache } from "../../billing/modelCatalog.js";
import { peekModelCatalogCache, publishCatalog } from "../../configRegistry/catalogPublication.js";
import {
  CONFIG_SYNC_NOTIFY_CHANNEL,
  setConfigSyncBus,
  type ConfigSyncBus,
} from "../configSyncBus.js";
import {
  SystemSettingEpochConflictError,
  SystemSettingNotFoundError,
  SystemSettingRollbackNotFoundError,
  SystemSettingValidationError,
  SystemSettingWriteGuardError,
  createCommercialT2WriteGuard,
  previewSystemSetting,
  rollbackSystemSetting,
  setConfigWriteGuard,
  setSystemSetting,
  type SystemSettingsDb,
} from "../systemSettings.js";

interface StoredSetting {
  value: unknown;
  description: string | null;
  updated_at: Date;
  updated_by: string | null;
}

interface StoredHistoryRow {
  id: number;
  key: string;
  version: string;
  value: unknown;
  previous_value: unknown;
  action: string;
  description: string | null;
  changed_by: string;
}

interface StoredAuditRow {
  admin_id: string;
  action: string;
  target: string;
  before: unknown;
  after: unknown;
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

function createInMemorySettingsDb(opts: {
  missing0367Tables?: boolean;
  initialEpoch?: bigint;
  priorEpochOnRead?: bigint;
} = {}) {
  const settings = new Map<string, StoredSetting>();
  const history: StoredHistoryRow[] = [];
  const audits: StoredAuditRow[] = [];
  const notifies: Array<{ channel: string; payload: string }> = [];
  const executedSql: string[] = [];
  let epoch = opts.initialEpoch ?? 0n;
  let saved: { settings: Map<string, StoredSetting>; epoch: bigint } | undefined;
  let nextHistoryId = 1;

  const execSql = async <Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<Row>> => {
    const norm = sql.trim().replace(/\s+/g, " ");
    executedSql.push(norm);

    if (norm === "BEGIN") saved = { settings: new Map(settings), epoch };
    if (norm === "ROLLBACK" && saved) {
      settings.clear();
      for (const [key, row] of saved.settings) settings.set(key, row);
      epoch = saved.epoch;
    }
    if (norm.startsWith("SELECT epoch::text AS epoch FROM config_sync_epoch")) {
      if (opts.missing0367Tables) {
        throw Object.assign(new Error("missing epoch table"), { code: "42P01" });
      }
      // An absent singleton is normal before the first write. A prior read can
      // race a different key's commit between validation and the atomic bump.
      const read = opts.priorEpochOnRead ?? epoch;
      return makeQueryResult((read ? [{ epoch: String(read) }] : []) as unknown as Row[]);
    }

    if (
      norm === "BEGIN" ||
      norm === "COMMIT" ||
      norm === "ROLLBACK" ||
      norm.startsWith("SAVEPOINT ") ||
      norm.startsWith("RELEASE SAVEPOINT ") ||
      norm.startsWith("ROLLBACK TO SAVEPOINT ")
    ) {
      return makeQueryResult([] as unknown as Row[]);
    }

    if (norm.startsWith("SELECT value, description, updated_at, updated_by::text AS updated_by FROM system_settings")) {
      const key = String(params[0]);
      const row = settings.get(key);
      return makeQueryResult((row ? [{ ...row }] : []) as unknown as Row[]);
    }

    if (norm.startsWith("SELECT value FROM system_settings")) {
      const key = String(params[0]);
      const row = settings.get(key);
      return makeQueryResult((row ? [{ value: row.value }] : []) as unknown as Row[]);
    }

    if (norm.startsWith("INSERT INTO system_settings (")) {
      const key = String(params[0]);
      const value = JSON.parse(String(params[1]));
      const description = (params[2] as string | null) ?? null;
      const updatedBy = params[3] !== undefined && params[3] !== null ? String(params[3]) : null;
      const row: StoredSetting = {
        value,
        description,
        updated_at: new Date("2026-12-08T21:00:00.000Z"),
        updated_by: updatedBy,
      };
      settings.set(key, row);
      return makeQueryResult([{ ...row }] as unknown as Row[]);
    }

    if (norm.startsWith("DELETE FROM system_settings")) {
      const key = String(params[0]);
      settings.delete(key);
      return makeQueryResult([] as unknown as Row[]);
    }

    if (norm.includes("INTO config_sync_epoch")) {
      if (opts.missing0367Tables) {
        throw Object.assign(new Error('relation "config_sync_epoch" does not exist'), {
          code: "42P01",
        });
      }
      epoch += 1n;
      return makeQueryResult([{ epoch: epoch.toString() }] as unknown as Row[]);
    }

    if (norm.includes("INTO system_settings_history")) {
      if (opts.missing0367Tables) {
        throw Object.assign(new Error('relation "system_settings_history" does not exist'), {
          code: "42P01",
        });
      }
      history.push({
        id: nextHistoryId++,
        key: String(params[0]),
        version: String(params[1]),
        value: params[2] === null ? null : JSON.parse(String(params[2])),
        previous_value: params[3] === null ? null : JSON.parse(String(params[3])),
        action: String(params[4]),
        description: (params[5] as string | null) ?? null,
        changed_by: String(params[6]),
      });
      return makeQueryResult([] as unknown as Row[]);
    }

    if (norm.includes("FROM system_settings_history")) {
      if (opts.missing0367Tables) {
        throw Object.assign(new Error('relation "system_settings_history" does not exist'), {
          code: "42P01",
        });
      }
      const key = String(params[0]);
      let matches = history.filter((h) => h.key === key);
      if (norm.includes("AND version = $2::bigint")) {
        const ver = String(params[1]);
        matches = matches.filter((h) => h.version === ver);
      }
      const latest = matches.at(-1);
      return makeQueryResult(
        (latest
          ? [
              {
                version: latest.version,
                value: latest.value,
                previous_value: latest.previous_value,
              },
            ]
          : []) as unknown as Row[],
      );
    }

    if (norm.includes("INSERT INTO admin_audit")) {
      audits.push({
        admin_id: String(params[0]),
        action: String(params[1]),
        target: String(params[2]),
        before: params[3] ? JSON.parse(String(params[3])) : null,
        after: params[4] ? JSON.parse(String(params[4])) : null,
      });
      return makeQueryResult([{ id: String(audits.length) }] as unknown as Row[]);
    }

    if (norm.startsWith("SELECT pg_notify(")) {
      notifies.push({
        channel: String(params[0]),
        payload: String(params[1]),
      });
      return makeQueryResult([] as unknown as Row[]);
    }

    return makeQueryResult([] as unknown as Row[]);
  };

  const db: SystemSettingsDb = {
    query: execSql,
    async connect(): Promise<PoolClient> {
      return {
        query: execSql,
        release() {},
      } as unknown as PoolClient;
    },
  };

  return {
    db,
    settings,
    history,
    audits,
    notifies,
    executedSql,
    getEpoch: () => epoch,
  };
}

describe("systemSettings — atomic set, preview, rollback & ConfigWriteGuard", () => {
  afterEach(() => {
    setConfigWriteGuard(null);
    setConfigSyncBus(null);
  });

  test("optional epoch fences previews, idempotent writes and both rollback modes", async () => {
    const store = createInMemorySettingsDb();
    const actor = { adminId: 3, db: store.db, expectedEpoch: "0" };
    const key = "experience_guard_bash_count";
    const preview = await previewSystemSetting(store.db, key, 120, "0");
    assert.equal(preview.tier, "L2");
    assert.ok(preview.affectedScopes.includes("container"));
    assert.equal(store.getEpoch(), 0n);
    await setSystemSetting(key, 120, actor);
    await assert.rejects(previewSystemSetting(store.db, key, 121, "0"), SystemSettingEpochConflictError);
    for (const value of [120, 121]) {
      await assert.rejects(setSystemSetting(key, value, actor), SystemSettingEpochConflictError);
    }
    for (const mode of ["default", "previous"] as const) {
      await assert.rejects(
        rollbackSystemSetting(store.db, key, { mode }, actor),
        SystemSettingEpochConflictError,
      );
    }
    assert.equal(store.settings.get(key)?.value, 120);
    assert.equal(store.getEpoch(), 1n);
    assert.equal(store.history.length, 1);
    assert.equal(store.audits.length, 1);
    assert.equal(store.notifies.length, 1);
    await rollbackSystemSetting(store.db, key, { mode: "previous" }, { ...actor, expectedEpoch: "1" });
    assert.equal(store.settings.has(key), false);
    assert.equal(store.getEpoch(), 2n);
    assert.equal(store.audits.length, 2);
  });

  test("a racing commit between read and bump aborts the whole change before side effects", async () => {
    for (const mode of ["put", "rollback"]) {
      const store = createInMemorySettingsDb({ initialEpoch: 1n, priorEpochOnRead: 0n });
      const key = "experience_guard_bash_count";
      store.settings.set(key, { value: 120, description: null, updated_at: new Date(), updated_by: "3" });
      const actor = { adminId: 3, db: store.db, expectedEpoch: "0" };
      await assert.rejects(
        mode === "put"
          ? setSystemSetting(key, 200, actor)
          : rollbackSystemSetting(store.db, key, { mode: "default" }, actor),
        SystemSettingEpochConflictError,
      );
      assert.equal(store.executedSql.at(-1), "ROLLBACK");
      assert.equal(store.settings.get(key)?.value, 120);
      assert.equal(store.getEpoch(), 1n);
      assert.equal(store.history.length + store.audits.length + store.notifies.length, 0);
    }
  });

  test("epoch arithmetic is lossless above 2^53; versioned writes never downgrade to epoch zero", async () => {
    const epoch = 9007199254740993n;
    const store = createInMemorySettingsDb({ initialEpoch: epoch });
    await setSystemSetting("feature_chips", true, { db: store.db, adminId: 3, expectedEpoch: String(epoch) });
    assert.equal(store.history[0]?.version, String(epoch + 1n));
    const legacy = createInMemorySettingsDb({ missing0367Tables: true });
    await assert.rejects(
      setSystemSetting("feature_chips", true, { db: legacy.db, adminId: 3, expectedEpoch: "0" }),
      SystemSettingEpochConflictError,
    );
    assert.equal(legacy.executedSql.at(-1), "ROLLBACK");
    assert.equal(legacy.settings.size, 0);
  });

  test("setSystemSetting performs atomic upsert + epoch bump + history + audit + pg_notify + syncNow()", async () => {
    const mockDb = createInMemorySettingsDb();
    let syncNowCalls = 0;
    setConfigSyncBus({
      syncNow: async () => {
        syncNowCalls += 1;
        return null;
      },
    } as unknown as ConfigSyncBus);

    // Supports Wave 1/2/3 ConfigRegistry L1/L2 keys in addition to legacy 26 keys
    const row = await setSystemSetting("provider_health_enforce", true, {
      adminId: 3,
      ip: "127.0.0.1",
      description: "enable health enforcement",
      db: mockDb.db,
    });

    assert.equal(row.key, "provider_health_enforce");
    assert.equal(row.value, true);
    assert.equal(row.is_default, false);
    assert.equal(mockDb.getEpoch(), 1n);
    assert.equal(syncNowCalls, 1);

    // History row recorded
    assert.equal(mockDb.history.length, 1);
    assert.equal(mockDb.history[0]!.action, "set");
    assert.equal(mockDb.history[0]!.version, "1");
    assert.equal(mockDb.history[0]!.value, true);
    assert.equal(mockDb.history[0]!.previous_value, null);

    // Admin audit recorded
    assert.equal(mockDb.audits.length, 1);
    assert.equal(mockDb.audits[0]!.action, "system_settings.set");
    assert.equal(mockDb.audits[0]!.target, "setting:provider_health_enforce");

    // pg_notify emitted with epoch & key
    assert.equal(mockDb.notifies.length, 1);
    assert.equal(mockDb.notifies[0]!.channel, CONFIG_SYNC_NOTIFY_CHANNEL);
    assert.deepEqual(JSON.parse(mockDb.notifies[0]!.payload), {
      epoch: "1",
      key: "provider_health_enforce",
    });

    // Idempotent second write with identical value & description short-circuits cleanly
    await setSystemSetting("provider_health_enforce", true, {
      adminId: 3,
      description: "enable health enforcement",
      db: mockDb.db,
    });
    assert.equal(mockDb.getEpoch(), 1n);
    assert.equal(mockDb.history.length, 1);
    assert.equal(mockDb.audits.length, 1);
    assert.equal(mockDb.notifies.length, 1);
    assert.equal(syncNowCalls, 1);
  });

  test("optimizer preview, write and rollback all recheck the current public catalog", async (t) => {
    const previous = peekModelCatalogCache();
    t.after(() => publishCatalog(previous));
    const mockDb = createInMemorySettingsDb();
    const { db } = mockDb;
    const key = "auto_dream_model";
    const selected = "gpt-5.6-terra";
    const next = "deepseek-v4-flash";
    let hidden = false;
    publishCatalog({
      async assertFresh() {
        return {
          activeModelIds: () => [selected, next],
          resolve: (id: string) => ({ canonicalModel: id, engine: id === selected ? "codex" : "ccb" }),
          billingPricingFor: (id: string) => ({
            display_name: id,
            visibility: hidden && id === selected ? "hidden" : "public",
          }),
        };
      },
    } as unknown as ModelCatalogCache);
    installAutoDreamSelection();
    installAutoDreamSelection();
    assert.equal((await previewSystemSetting(db, key, selected)).after, selected);
    await setSystemSetting(key, selected, { adminId: 3, db });
    await setSystemSetting(key, next, { adminId: 3, db });
    hidden = true;
    const rejected = (err: unknown) =>
      err instanceof SystemSettingValidationError && err.message.includes("not an active public optimizer");
    await assert.rejects(previewSystemSetting(db, key, selected), rejected);
    await assert.rejects(setSystemSetting(key, selected, { adminId: 3, db }), rejected);
    await assert.rejects(rollbackSystemSetting(db, key, { mode: "previous" }, { adminId: 3 }), rejected);
    assert.equal(mockDb.settings.get(key)?.value, next);
    assert.equal(mockDb.getEpoch(), 2n);
    assert.equal(mockDb.history.length, 2);
    assert.equal(mockDb.audits.length, 2);
  });

  test("rejects L0/secret keys and invalid schemas fail-closed", async () => {
    const mockDb = createInMemorySettingsDb();

    for (const forbidden of ["DATABASE_URL", "COMMERCIAL_JWT_SECRET", "OC_INSTANCE_ADDR", "unknown_key"]) {
      await assert.rejects(
        () => setSystemSetting(forbidden, "x", { adminId: 3, db: mockDb.db }),
        SystemSettingNotFoundError,
      );
    }

    await assert.rejects(
      () => setSystemSetting("idle_sweep_min", 99999, { adminId: 3, db: mockDb.db }),
      SystemSettingValidationError,
    );
    assert.equal(mockDb.settings.size, 0);
  });

  test("gracefully degrades via SAVEPOINT when 0367 tables are absent (42P01)", async () => {
    const mockDb = createInMemorySettingsDb({ missing0367Tables: true });
    const row = await setSystemSetting("rate_limit_chat_per_min", 120, {
      adminId: 3,
      db: mockDb.db,
    });
    assert.equal(row.value, 120);
    assert.equal(mockDb.settings.get("rate_limit_chat_per_min")?.value, 120);
    assert.equal(mockDb.audits.length, 1);
    assert.equal(mockDb.notifies.length, 1);
    assert.ok(mockDb.executedSql.some((s) => s.includes("ROLLBACK TO SAVEPOINT sp_config_sync_epoch")));
  });

  test("previewSystemSetting validates and computes diff without writing to DB", async () => {
    const mockDb = createInMemorySettingsDb();
    mockDb.settings.set("feature_chips", {
      value: false,
      description: null,
      updated_at: new Date(),
      updated_by: "3",
    });

    const preview = await previewSystemSetting(mockDb.db, "feature_chips", true);
    assert.equal(preview.key, "feature_chips");
    assert.equal(preview.tier, "L2");
    assert.equal(preview.before, false);
    assert.equal(preview.after, true);
    assert.equal(preview.provenanceBefore, "db_override");
    assert.equal(preview.provenanceAfter, "db_override");
    assert.deepEqual([...preview.affectedScopes], ["master", "egress", "container", "browser"]);

    // Verify ZERO write queries were issued
    assert.equal(
      mockDb.executedSql.some((s) => /^(INSERT|UPDATE|DELETE)\b/i.test(s)),
      false,
    );

    // High-risk T2 key produces risk warning
    const t2Preview = await previewSystemSetting(mockDb.db, "maintenance_mode", true);
    assert.equal(t2Preview.riskTier, "T2");
    assert.ok(t2Preview.warnings.some((w) => w.includes("T2")));
    assert.ok(t2Preview.warnings.some((w) => w.includes("503")));

    // Invalid value fails validation
    await assert.rejects(
      () => previewSystemSetting(mockDb.db, "feature_chips", "not-a-bool"),
      SystemSettingValidationError,
    );
  });

  test("rollbackSystemSetting supports mode=previous and mode=default with audit, history, pg_notify, and syncNow()", async () => {
    const mockDb = createInMemorySettingsDb();
    let syncNowCalls = 0;
    setConfigSyncBus({
      syncNow: async () => {
        syncNowCalls += 1;
        return null;
      },
    } as unknown as ConfigSyncBus);

    // Rollback with no history throws SystemSettingRollbackNotFoundError
    await assert.rejects(
      () =>
        rollbackSystemSetting(
          mockDb.db,
          "rate_limit_chat_per_min",
          { mode: "previous" },
          { adminId: 3 },
        ),
      SystemSettingRollbackNotFoundError,
    );

    // Set 100 -> then set 250
    await setSystemSetting("rate_limit_chat_per_min", 100, { adminId: 3, db: mockDb.db });
    await setSystemSetting("rate_limit_chat_per_min", 250, { adminId: 3, db: mockDb.db });
    assert.equal(mockDb.settings.get("rate_limit_chat_per_min")?.value, 250);
    assert.equal(syncNowCalls, 2);

    // Rollback mode='previous' restores 100
    const rolledPrev = await rollbackSystemSetting(
      mockDb.db,
      "rate_limit_chat_per_min",
      { mode: "previous", reason: "revert spike" },
      { adminId: 3, ip: "10.0.0.1" },
    );
    assert.equal(rolledPrev.value, 100);
    assert.equal(rolledPrev.is_default, false);
    assert.equal(mockDb.settings.get("rate_limit_chat_per_min")?.value, 100);
    assert.equal(mockDb.history.at(-1)!.action, "rollback_previous");
    assert.equal(mockDb.audits.at(-1)!.action, "system_settings.rollback");
    assert.equal(mockDb.notifies.at(-1)!.channel, CONFIG_SYNC_NOTIFY_CHANNEL);
    assert.equal(syncNowCalls, 3);

    // Rollback mode='default' deletes DB row and returns default (60)
    const rolledDef = await rollbackSystemSetting(
      mockDb.db,
      "rate_limit_chat_per_min",
      { mode: "default", reason: "back to default" },
      { adminId: 3 },
    );
    assert.equal(rolledDef.value, 60);
    assert.equal(rolledDef.is_default, true);
    assert.equal(mockDb.settings.has("rate_limit_chat_per_min"), false);
    assert.equal(mockDb.history.at(-1)!.action, "rollback_default");
    assert.equal(mockDb.history.at(-1)!.value, null);
    assert.equal(mockDb.audits.at(-1)!.action, "system_settings.rollback");
    assert.equal(syncNowCalls, 4);
  });

  test("ConfigWriteGuard intercepts T2 writes when commercial guard is installed while allowing T0/T1 and ticketed T2", async () => {
    const mockDb = createInMemorySettingsDb();

    // Default (selfhost): T2 key allowed without ticket
    const selfhostRow = await setSystemSetting("allow_registration", true, {
      adminId: 3,
      db: mockDb.db,
    });
    assert.equal(selfhostRow.value, true);

    // Install commercial T2 write guard
    setConfigWriteGuard(createCommercialT2WriteGuard());

    // T2 without changeTicket -> blocked before any DB mutation!
    await assert.rejects(
      () => setSystemSetting("allow_registration", false, { adminId: 3, db: mockDb.db }),
      (err: unknown) =>
        err instanceof SystemSettingWriteGuardError && err.code === "T2_CHANGE_TICKET_REQUIRED",
    );
    assert.equal(mockDb.settings.get("allow_registration")?.value, true);

    // T2 rollback without changeTicket -> also blocked!
    await assert.rejects(
      () =>
        rollbackSystemSetting(
          mockDb.db,
          "allow_registration",
          { mode: "default" },
          { adminId: 3 },
        ),
      (err: unknown) =>
        err instanceof SystemSettingWriteGuardError && err.code === "T2_CHANGE_TICKET_REQUIRED",
    );

    // T2 WITH changeTicket -> permitted!
    const ticketed = await setSystemSetting("allow_registration", false, {
      adminId: 3,
      changeTicket: "CHG-2026-1208",
      db: mockDb.db,
    });
    assert.equal(ticketed.value, false);

    // T0/T1 without changeTicket -> still permitted!
    const t0Row = await setSystemSetting("feature_chips", true, {
      adminId: 3,
      db: mockDb.db,
    });
    assert.equal(t0Row.value, true);
  });
});
