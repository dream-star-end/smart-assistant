import assert from "node:assert/strict";
import test from "node:test";

import * as loader from "../auth/userModelAuthz.js";
import { quoteFastServiceTierPricing } from "../billing/fastServiceTierPricing.js";
import * as waiver from "../billing/billingContracts.js";
import * as reads from "../db/orgBillingReads.js";
import type { Params, QueryRunner } from "../db/queries.js";
import { applyFastServiceTierPricing } from "../http/proxy/fastServiceTier.js";
import { boxContextLocation } from "../http/proxy/boxNativeContextOwner.js";
import * as org from "../org/orgBilling.js";
import { engineWireRoute } from "../providers/engineRouting.js";
import { isPermanentCodexWaiver } from "../types/dispatchWaiver.js";
import { scopeFromAuthz, UserModelAuthzEpochMismatchError } from "../types/userModelScope.js";

test("authorization loader and billing share epoch errors, grants and denials, without inheriting UID", () => {
  const grants = new Set(["alpha"]);
  const denials = new Set(["alpha", "beta"]);
  assert.equal(loader.scopeFromAuthz, scopeFromAuthz);
  assert.ok(new loader.UserModelAuthzEpochMismatchError(5n, 4n) instanceof UserModelAuthzEpochMismatchError);
  const scope = scopeFromAuthz(77n, {
    uid: "88", role: "user", grantedModelIds: grants, deniedModelIds: denials, userPlanTier: 0,
  });
  assert.equal(scope.uid, 77n);
  assert.equal(scope.grantedModelIds, grants);
  assert.equal(scope.deniedModelIds, denials);
  assert.equal(scope.userPlanTier, 0);
  assert.equal(scope.orgPlanCode, null);
});

test("a monthly org budget and two-pool balance use the same runner and stay exact beyond safe integers", async () => {
  assert.equal(org.resolveOrgBillingContext, reads.resolveOrgBillingContext);
  assert.equal(org.getOrgSpendableForUser, reads.getOrgSpendableForUser);
  const id = 9007199254740993n;
  const calls: string[] = [];
  const runner = {
    async query(sql: string, params: Params) {
      calls.push(sql);
      if (calls.length === 1) {
        assert.deepEqual(params, [String(id)]);
        assert.match(sql, /m\.billing_enabled/);
        assert.match(sql, /os\.period_end > NOW\(\)/);
        return { rows: [{ org_id: "19", spendable: "48", monthly_org_budget: String(id + 3n) }] };
      }
      assert.deepEqual(params, ["19", String(id)]);
      assert.match(sql, /Asia\/Shanghai/);
      assert.match(sql, /NOT IN \('subscription_expire', 'admin_adjust'\)/);
      return { rows: [{ spent: String(id) }] };
    },
  } as unknown as QueryRunner;
  assert.equal(await reads.getOrgSpendableForUser(id, runner), 3n);
  assert.equal(calls.length, 2);
});

test("an estimate never rewrites the request; only the proxy strips unsupported priority", () => {
  const request = { model: "unsupported", service_tier: "priority" };
  const price = { multiplier: "1.25" };
  const quote = quoteFastServiceTierPricing(request, price);
  assert.equal(quote.fast, false);
  assert.equal(quote.pricing, price);
  assert.equal(request.service_tier, "priority");
  assert.deepEqual(applyFastServiceTierPricing(request, price), quote);
  assert.equal(Object.hasOwn(request, "service_tier"), false);
});

test("wire routing cannot infer a legacy backend or local Box capability from an unknown model", () => {
  assert.equal(engineWireRoute("ccb").legacyNative, "cc5-interactive-v1");
  assert.equal(engineWireRoute("codex").legacyNative, "codex-app-server-v1");
  for (const engine of ["__proto__", "CCB", "codex-app-server-v1", null, undefined]) {
    assert.deepEqual(engineWireRoute(engine), { protocol: null, legacyNative: null });
  }
  assert.equal(boxContextLocation("box_cli"), "local");
  assert.equal(boxContextLocation("remote_pool"), "remote");
  assert.equal(boxContextLocation("box"), null);
  assert.equal(boxContextLocation(undefined), null);
});

test("dispatch only recognizes the permanent waiver prefix emitted by settlement", () => {
  assert.equal(waiver.isPermanentCodexWaiver, isPermanentCodexWaiver);
  const reason = waiver.permanentCodexWaiverReason("x".repeat(900));
  assert.equal(reason.length, 500);
  assert.equal(isPermanentCodexWaiver(reason), true);
  assert.equal(isPermanentCodexWaiver(`temporary_${reason}`), false);
  assert.equal(isPermanentCodexWaiver(null), false);
});
