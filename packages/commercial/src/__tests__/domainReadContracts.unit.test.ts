import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import test from "node:test";
import type { Pool } from "pg";

import { getSystemSetting } from "../admin/systemSettings.js";
import { liveUnitCheckpointEvents as exportedCounter } from "../admin/metrics.js";
import { checkCommercialAccountActiveDb } from "../auth/activeCommercialUser.js";
import { getBearerToken, getSessionCookieToken } from "../auth/requestCredentials.js";
import { readDispatchSettledCredits } from "../billing/dispatchSettledCredits.js";
import { readFeatureSetting } from "../db/featureSettingRead.js";
import { setPoolOverride, resetPool } from "../db/index.js";
import { lockRecoveryRoot } from "../db/recoveryRootLock.js";
import { readDispatchSettledCredits as sharedCredits } from "../db/settledCredits.js";
import { lockRecoveryRoot as legacyLock } from "../dispatch/turnRecoveryStore.js";
import { checkCommercialAccountActiveDb as handlerCheck } from "../http/activeUserAuth.js";
import { liveUnitCheckpointEvents } from "../observability/counter.js";

test("feature readers and admin use identical DB values, invalid-value fallback and absent-row defaults", async (t) => {
  let rows: object[] = [];
  const pool = {
    async query(sql: string, args: string[]) {
      assert.match(sql, /FROM system_settings WHERE key = \$1/);
      assert.equal(args.length, 1);
      return { rows };
    },
    async end() {},
  } as unknown as Pool;
  setPoolOverride(pool);
  t.after(resetPool);
  for (const value of [null, false, true, 12, "", "example", "x".repeat(65)]) {
    rows = value === null ? [] : [{ value, description: "fixture", updated_by: "7", updated_at: new Date(0) }];
    for (const key of ["onboarding_enabled", "onboarding_dry_run"] as const) {
      const admin = await getSystemSetting(key);
      const runtime = await readFeatureSetting(key);
      assert.deepEqual(runtime, admin);
      if (value === true || value === false) assert.equal(runtime.value, value);
    }
    assert.deepEqual(await readFeatureSetting("auto_dream_model"), await getSystemSetting("auto_dream_model"));
  }
  await assert.rejects(getSystemSetting("not_a_real_setting"), { name: "SystemSettingNotFoundError" });
});

test("active account checks keep rejection and read failure distinct and retain both credential grammars", async () => {
  assert.equal(handlerCheck, checkCommercialAccountActiveDb);
  const req = { headers: { authorization: "Bearer header ", cookie: "n=1; oc_session=original=padding" } } as IncomingMessage;
  assert.equal(getBearerToken(req), "header");
  assert.equal(getSessionCookieToken(req), "original=padding");
  let calls = 0;
  const failing = {
    async query(sql: string, params: unknown[]) {
      calls++;
      assert.match(sql, /status = 'active'/);
      assert.deepEqual(params, ["55", ["user", "admin"]]);
      throw new Error("fixture DB unavailable");
    },
  } as unknown as Pool;
  assert.equal(await handlerCheck("not_an_id", failing), false);
  assert.equal(calls, 0);
  await assert.rejects(handlerCheck("55", failing), /fixture DB unavailable/);
  assert.equal(calls, 1);
});

test("both recovery paths take the session lock before the lineage lock on the supplied transaction", async () => {
  assert.equal(legacyLock, lockRecoveryRoot);
  const seen: Array<[string, unknown[]]> = [];
  const tx = { async query(sql: string, params: unknown[]) { seen.push([sql, params]); } } as unknown as Pool;
  await lockRecoveryRoot(tx, { userId: 15n, sessionId: "session", rootClientMessageId: "root" });
  assert.equal(seen.length, 2);
  assert.match(seen[0]![0], /oc_recovery_session:/);
  assert.deepEqual(seen[0]![1], ["15", "session"]);
  assert.match(seen[1]![0], /oc_recovery:/);
  assert.deepEqual(seen[1]![1], ["15", "session", "root"]);
});

test("settled-credit read preserves the parent-turn scope and bigint amounts; checkpoint metrics share one counter", async () => {
  assert.equal(readDispatchSettledCredits, sharedCredits);
  const admittedAt = new Date(0);
  const pool = {
    async query(sql: string, params: unknown[]) {
      assert.match(sql, /COALESCE\(ur\.parent_turn_key, ur\.turn_key\)/);
      assert.match(sql, /NOT EXISTS/);
      assert.deepEqual(params, ["15", "dispatch", 2, admittedAt, "c:15"]);
      return { rows: [{ settled: "9007199254740993", requests: 2, as_of: "123" }] };
    },
  } as unknown as Pool;
  assert.deepEqual(await sharedCredits(pool, { uid: "15", dispatchId: "dispatch", attemptNo: 2, admittedAt }),
    { settled: "9007199254740993", requests: 2, asOf: 123 });
  assert.equal(exportedCounter, liveUnitCheckpointEvents);
  liveUnitCheckpointEvents.reset();
  liveUnitCheckpointEvents.inc({ outcome: "written", ignored: "not-a-label" });
  const rendered: string[] = [];
  exportedCounter.render(rendered);
  assert.equal(rendered.at(-1), 'live_unit_checkpoint_events_total{outcome="written"} 1');
  liveUnitCheckpointEvents.reset();
});
