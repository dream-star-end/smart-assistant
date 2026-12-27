import { REMOTE_POOL_PROVIDER_ID as catalogProvider } from "../../types/remotePoolProvider.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCapabilityProfile } from "../../billing/modelCatalog.js";
import {
  BOX_NATIVE_CONTEXT_ROUTE_READY,
  REMOTE_POOL_PROVIDER_ID,
  getBoxNativeContextOwner,
  issueLocalCatalogBoxContextOwner,
  selectBoxNativeByteBudget,
  signedCcbCapability,
} from "./boxNativeContextOwner.js";

const base = {
  supports_vision: false,
  reasoning: { supported: ["high"], codex_model_default: null },
  ccb: { capability_zero: false, supports_thinking: true },
};

describe("box native context owner", () => {
  it("keeps the standalone provider id aligned with the offer catalog", () => {
    const mirror: typeof catalogProvider = REMOTE_POOL_PROVIDER_ID;
    assert.equal(mirror, catalogProvider);
  });

  it("explicit route on issues box-native-v1 and explicit route off does not", () => {
    assert.equal(BOX_NATIVE_CONTEXT_ROUTE_READY, true);
    const declared = parseCapabilityProfile("box-api-claude-opus-5-5", {
      ...base,
      ccb: { ...base.ccb, context_owner: "box-native-v1" },
    });
    assert.equal(declared.ccb.contextOwner, "box-native-v1");
    const off = signedCcbCapability({
      canonicalModel: "box-api-claude-opus-5-5",
      providerId: "box_cli",
      capabilityZero: false,
      supportsThinking: true,
      declaredContextOwner: declared.ccb.contextOwner,
      routeReady: false,
    });
    assert.equal(off.contextOwner, undefined);
    const bySourceDefault = signedCcbCapability({
      canonicalModel: "box-api-claude-opus-5-5",
      providerId: "box_cli",
      capabilityZero: false,
      supportsThinking: true,
      declaredContextOwner: declared.ccb.contextOwner,
    });
    assert.equal(bySourceDefault.contextOwner, "box-native-v1");
    const on = signedCcbCapability({
      canonicalModel: "box-api-claude-opus-5-5",
      providerId: "box_cli",
      capabilityZero: false,
      supportsThinking: true,
      declaredContextOwner: declared.ccb.contextOwner,
      routeReady: true,
    });
    assert.deepEqual(on, {
      capabilityZero: false,
      supportsThinking: true,
      contextOwner: "box-native-v1",
    });
    const gate = {
      authorityKind: "bridge_signed" as const,
      verifiedSignedContextOwner: on.contextOwner,
      descriptor: {
        canonicalModel: "box-api-claude-opus-5-5",
        providerId: "box_cli",
        capabilityProfile: { ccb: { contextOwner: on.contextOwner } },
      },
    };
    assert.equal(getBoxNativeContextOwner(gate, { kind: "box" }, false), null);
    assert.equal(getBoxNativeContextOwner(gate, { kind: "box" }, true), "box-native-v1");
    assert.equal(getBoxNativeContextOwner(gate, { kind: "box" }), "box-native-v1");
    assert.equal(getBoxNativeContextOwner({
      ...gate,
      authorityKind: "local_catalog",
      verifiedSignedContextOwner: null,
    }, { kind: "box" }, true), null);
  });

  it("wrong model, provider, fake token, and non-box route do not issue or read", () => {
    assert.throws(() => parseCapabilityProfile("box-api-claude-opus-5-5", {
      ...base,
      ccb: { ...base.ccb, context_owner: "body-said-so" },
    }));
    const args = {
      capabilityZero: false,
      supportsThinking: true,
      declaredContextOwner: "box-native-v1",
      routeReady: true,
    };
    assert.equal(signedCcbCapability({
      ...args,
      canonicalModel: "glm-5.2",
      providerId: "box_cli",
    }).contextOwner, undefined);
    assert.equal(signedCcbCapability({
      ...args,
      canonicalModel: "box-api-claude-opus-5-5",
      providerId: "ark",
    }).contextOwner, undefined);
    assert.equal(signedCcbCapability({
      ...args,
      canonicalModel: "box-api-claude-opus-5-5",
      providerId: "box_cli",
      declaredContextOwner: undefined,
    }).contextOwner, undefined);
    const declaredGate = {
      verifiedSignedContextOwner: "box-native-v1" as const,
      descriptor: {
        canonicalModel: "box-api-claude-opus-5-5",
        providerId: "box_cli",
        capabilityProfile: { ccb: { contextOwner: "box-native-v1" } },
      },
    };
    const localGate = { ...declaredGate, authorityKind: "local_catalog" as const, verifiedSignedContextOwner: null };
    assert.equal(getBoxNativeContextOwner(localGate, { kind: "box" }, true), null);
    const localBudget = {
      authorityKind: "local_catalog" as const,
      routeKind: "box",
      canonicalModel: "box-api-claude-opus-5-5",
      providerId: "box_cli",
      declaredContextOwner: "box-native-v1",
      verifiedSignedContextOwner: null,
      routeReady: true,
      containerId: 7n,
      externalApiKey: false,
      transportConfigured: true,
    };
    assert.equal(selectBoxNativeByteBudget(localBudget), "box-native-v1");
    assert.equal(selectBoxNativeByteBudget({ ...localBudget, routeReady: false }), "legacy");
    assert.equal(selectBoxNativeByteBudget({ ...localBudget, externalApiKey: true }), "legacy");
    assert.equal(selectBoxNativeByteBudget({ ...localBudget, containerId: null }), "legacy");
    assert.equal(selectBoxNativeByteBudget({ ...localBudget, transportConfigured: false }), "legacy");
    assert.equal(selectBoxNativeByteBudget({ ...localBudget, declaredContextOwner: "client-said" }), "legacy");
    assert.equal(selectBoxNativeByteBudget({ ...localBudget, providerId: "ark" }), "legacy");
    assert.equal(selectBoxNativeByteBudget({
      ...localBudget,
      verifiedSignedContextOwner: "box-native-v1",
    }), "box-native-v1");
    assert.equal(getBoxNativeContextOwner({
      ...localGate,
      verifiedSignedContextOwner: "box-native-v1",
    }, { kind: "box" }, true), null);
    assert.equal(getBoxNativeContextOwner(
      { ...declaredGate, authorityKind: "bridge_signed", verifiedSignedContextOwner: null },
      { kind: "box" },
      true,
    ), null);
    assert.equal(getBoxNativeContextOwner(
      { ...declaredGate, authorityKind: "bridge_signed" },
      { kind: "static" },
      true,
    ), null);
    assert.equal(getBoxNativeContextOwner(
      {
        authorityKind: "bridge_signed",
        verifiedSignedContextOwner: "box-native-v1",
        descriptor: {
          canonicalModel: "box-api-claude-opus-5-5",
          providerId: "box_cli",
          capabilityProfile: { ccb: { contextOwner: "fake" } },
        },
      },
      { kind: "box" },
      true,
    ), null);
  });

  it("remote_pool issues signed lane contextOwner but never local-catalog contextOwner", () => {
    assert.equal(
      signedCcbCapability({
        canonicalModel: "claude-opus-5-5-remote",
        providerId: REMOTE_POOL_PROVIDER_ID,
        capabilityZero: true,
        supportsThinking: false,
        declaredContextOwner: "box-native-v1",
      }).contextOwner,
      "box-native-v1",
    );
    assert.equal(
      issueLocalCatalogBoxContextOwner({
        canonicalModel: "claude-opus-5-5-remote",
        providerId: REMOTE_POOL_PROVIDER_ID,
        declared: "box-native-v1",
        routeReady: true,
      }),
      undefined,
    );
    assert.equal(
      issueLocalCatalogBoxContextOwner({
        canonicalModel: "box-api-claude-opus-5-5",
        providerId: "box_cli",
        declared: "box-native-v1",
        routeReady: true,
      }),
      "box-native-v1",
    );
    assert.equal(
      selectBoxNativeByteBudget({
        authorityKind: "local_catalog",
        routeKind: "box",
        canonicalModel: "claude-opus-5-5-remote",
        providerId: REMOTE_POOL_PROVIDER_ID,
        declaredContextOwner: "box-native-v1",
        verifiedSignedContextOwner: null,
        routeReady: true,
        containerId: 7n,
        externalApiKey: false,
        transportConfigured: true,
      }),
      "legacy",
    );
  });
});
