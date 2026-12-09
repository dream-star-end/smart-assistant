import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { containerLinkEnabled } from "../containerLinkPolicy.js";
import { isToolBrokerBridgeEnabled } from "../containerLinkToolBroker.js";

describe("containerLinkEnabled: default-on only for dogfood env", () => {
  test("dogfood (and legacy selfhost flavor) default on; prod/commercial/unknown default off", () => {
    assert.equal(containerLinkEnabled("dogfood", {}), true);
    assert.equal(containerLinkEnabled("selfhost", {}), true);
    assert.equal(containerLinkEnabled("prod", {}), false);
    assert.equal(containerLinkEnabled("commercial", {}), false);
    assert.equal(containerLinkEnabled(undefined, {}), false);
  });

  test("explicit OC_CONTAINER_LINK override still wins", () => {
    assert.equal(containerLinkEnabled("prod", { OC_CONTAINER_LINK: "1" }), true);
    assert.equal(containerLinkEnabled("dogfood", { OC_CONTAINER_LINK: "0" }), false);
  });
});

describe("isToolBrokerBridgeEnabled: deployEnv=dogfood gate", () => {
  test("dogfood identity enables, prod / skipped / legacy commercial stay disabled", () => {
    const opts = { runtimeChannel: "v5" };
    assert.equal(isToolBrokerBridgeEnabled({ ...opts, flavorIdentity: { status: "ok", deployEnv: "dogfood" } }), true);
    assert.equal(isToolBrokerBridgeEnabled({ ...opts, flavorIdentity: { status: "ok", flavor: "selfhost" } }), true);
    assert.equal(isToolBrokerBridgeEnabled({ ...opts, flavorIdentity: { status: "ok", deployEnv: "prod" } }), false);
    assert.equal(isToolBrokerBridgeEnabled({ ...opts, flavorIdentity: { status: "ok", flavor: "commercial" } }), false);
    assert.equal(isToolBrokerBridgeEnabled({ ...opts, flavorIdentity: { status: "skipped" } }), false);
    assert.equal(isToolBrokerBridgeEnabled({ runtimeChannel: "v3", flavorIdentity: { status: "ok", deployEnv: "dogfood" } }), false);
  });
});
