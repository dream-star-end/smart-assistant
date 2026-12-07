import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveSystemActionsStateParent } from "../bootstrap/modules/sandboxAndRemotePoolModule.js";
import type { FlavorIdentity } from "../flavor/assertFlavor.js";

function okFlavor(flavor: "selfhost" | "commercial"): FlavorIdentity {
  return {
    status: "ok",
    flavor,
    manifestPath: "/tmp/flavor.manifest.json",
    manifest: {
      schema: 1,
      flavor,
      sourceCommit: "a".repeat(40),
      guardGeneration: 1,
      builder: flavor === "selfhost" ? "deploy-v5-selfhost.sh" : "deploy-v5.sh",
      expectedHosts: [],
      expectedRoots: [],
      expectedDbNames: [],
    },
  };
}

describe("System Assistant commercial bootstrap decoupling (OCV5-1127)", () => {
  test("allows both commercial and selfhost verified V5 deployments with flavor-specific default stateParent", () => {
    assert.equal(
      resolveSystemActionsStateParent({
        runtimeChannel: "v5",
        flavorIdentity: okFlavor("commercial"),
        hasV3Deps: true,
        env: {},
      }),
      "/var/lib/openclaude-v5",
    );
    assert.equal(
      resolveSystemActionsStateParent({
        runtimeChannel: "v5",
        flavorIdentity: okFlavor("selfhost"),
        hasV3Deps: true,
        env: {},
      }),
      "/var/lib/openclaude-v5-selfhost",
    );
  });

  test("honors explicit OC_SYSTEM_ACTIONS_STATE_PARENT override", () => {
    assert.equal(
      resolveSystemActionsStateParent({
        runtimeChannel: "v5",
        flavorIdentity: okFlavor("commercial"),
        hasV3Deps: true,
        env: { OC_SYSTEM_ACTIONS_STATE_PARENT: "  /srv/custom-v5-state  " },
      }),
      "/srv/custom-v5-state",
    );
  });

  test("rejects unverified flavor, non-v5 channel, or missing v3Deps", () => {
    assert.throws(
      () =>
        resolveSystemActionsStateParent({
          runtimeChannel: "v3",
          flavorIdentity: okFlavor("commercial"),
          hasV3Deps: true,
          env: {},
        }),
      /verified V5 Docker deployment/,
    );
    assert.throws(
      () =>
        resolveSystemActionsStateParent({
          runtimeChannel: "v5",
          flavorIdentity: { status: "skipped", reason: "no-manifest" },
          hasV3Deps: true,
          env: {},
        }),
      /verified V5 Docker deployment/,
    );
    assert.throws(
      () =>
        resolveSystemActionsStateParent({
          runtimeChannel: "v5",
          flavorIdentity: okFlavor("commercial"),
          hasV3Deps: false,
          env: {},
        }),
      /verified V5 Docker deployment/,
    );
  });
});
