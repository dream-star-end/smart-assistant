import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DESKTOP_ENGINE_NOT_ENABLED,
  DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS,
  classifyDesktopPath,
  desktopMasterInternalAction,
  desktopRemoteRelayAction,
  desktopRuntimeManifestAction,
  parseDesktopRemoteRelayPath,
} from "../http/desktopInternalDispatch.js";
import { CODEX_RELAY_PREFIX, GROK_RELAY_PREFIX, ZCODE_RELAY_PREFIX } from "@openclaude/protocol";
import { desktopAllowsEngine, desktopAllowsTurnPlacement } from "../ws/containerTransportKind.js";

describe("desktop 18445 whitelist", () => {
  test("allows P1 paths", () => {
    assert.equal(classifyDesktopPath("POST", "/v1/messages"), "messages");
    assert.equal(classifyDesktopPath("POST", "/internal/v3/server-authored-message"), "serverAuthored");
    assert.equal(classifyDesktopPath("GET", "/internal/v3/turn-tape-state"), "turnTape");
    assert.equal(classifyDesktopPath("POST", "/internal/v3/turn-lease/renew"), "turnLease");
    assert.equal(classifyDesktopPath("GET", "/internal/v3/model-catalog"), "catalog");
    assert.equal(classifyDesktopPath("GET", "/internal/v3/model-catalog-epoch"), "catalogEpoch");
  });

  test("Grok/Codex/ZCode prefixes are 404 on the TLS face (W-01; 403 stays on turn admission)", () => {
    assert.equal(classifyDesktopPath("POST", GROK_RELAY_PREFIX), "not_found");
    assert.equal(classifyDesktopPath("POST", `${CODEX_RELAY_PREFIX}/x`), "not_found");
    assert.equal(classifyDesktopPath("POST", `${ZCODE_RELAY_PREFIX}/y`), "not_found");
    assert.equal(DESKTOP_ENGINE_NOT_ENABLED, "ENGINE_NOT_ENABLED");
  });

  test("token mint/refresh are master whitelist paths", () => {
    assert.equal(classifyDesktopPath("POST", "/api/desktop/token"), "tokenMint");
    assert.equal(classifyDesktopPath("POST", "/api/desktop/token/refresh"), "tokenRefresh");
    assert.equal(classifyDesktopPath("GET", "/api/desktop/token"), "not_found");
  });

  test("runtime-manifest GET is whitelisted on 18445; other methods/bootstrap are not", () => {
    assert.equal(classifyDesktopPath("GET", "/api/desktop/runtime-manifest"), "runtimeManifest");
    assert.equal(classifyDesktopPath("POST", "/api/desktop/runtime-manifest"), "not_found");
    assert.equal(classifyDesktopPath("PUT", "/api/desktop/runtime-manifest"), "not_found");
    assert.equal(classifyDesktopPath("GET", "/api/desktop/bootstrap"), "not_found");
    assert.equal(desktopRuntimeManifestAction("master", "runtimeManifest"), "handle");
    assert.equal(desktopRuntimeManifestAction("egress", "runtimeManifest"), "not_found");
    assert.equal(desktopRuntimeManifestAction("master", "tokenMint"), "not_found");
  });

  test("remote-relay lane binding and allowlisted POST paths are master-only whitelisted", () => {
    const opId = "11111111-2222-4333-8444-555555555555";
    assert.equal(
      classifyDesktopPath("GET", `/internal/v3/remote-relay/lanes/${opId}/binding`),
      "remoteRelayBinding",
    );
    assert.equal(
      classifyDesktopPath("POST", `/internal/v3/remote-relay/lanes/${opId}/binding`),
      "not_found",
    );
    for (const subPath of DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS) {
      assert.equal(
        classifyDesktopPath("POST", `/internal/v3/remote-relay/lanes/${opId}/${subPath}`),
        "remoteRelayRpc",
        `POST ${subPath} must be whitelisted`,
      );
      assert.deepEqual(
        parseDesktopRemoteRelayPath("POST", `/internal/v3/remote-relay/lanes/${opId}/${subPath}`),
        { kind: "remoteRelayRpc", operationId: opId, subPath },
      );
      assert.equal(
        classifyDesktopPath("GET", `/internal/v3/remote-relay/lanes/${opId}/${subPath}`),
        "not_found",
      );
    }
    assert.equal(
      classifyDesktopPath("GET", "/internal/v3/remote-relay/lanes/not-a-uuid/binding"),
      "not_found",
    );
    assert.equal(
      classifyDesktopPath("POST", `/internal/v3/remote-relay/lanes/${opId}/rpc/prepare`),
      "not_found",
    );
    assert.equal(desktopRemoteRelayAction("master", "remoteRelayBinding"), "handle");
    assert.equal(desktopRemoteRelayAction("master", "remoteRelayRpc"), "handle");
    assert.equal(desktopRemoteRelayAction("egress", "remoteRelayBinding"), "not_found");
    assert.equal(desktopRemoteRelayAction("egress", "remoteRelayRpc"), "not_found");
  });

  test("marketplace sync, platform prompt slots, and delegate remote-lane routes are master-only whitelisted", () => {
    assert.equal(classifyDesktopPath("GET", "/internal/v3/marketplace/sync"), "marketplaceSync");
    assert.equal(classifyDesktopPath("POST", "/internal/v3/marketplace/sync"), "not_found");
    assert.equal(classifyDesktopPath("GET", "/internal/v3/platform-prompt-slots"), "platformPromptSlots");
    assert.equal(classifyDesktopPath("POST", "/internal/v3/platform-prompt-slots"), "not_found");
    assert.equal(
      classifyDesktopPath("POST", "/internal/v3/delegate/remote-lane/ensure"),
      "delegateRemoteLaneEnsure",
    );
    assert.equal(classifyDesktopPath("GET", "/internal/v3/delegate/remote-lane/ensure"), "not_found");
    assert.equal(
      classifyDesktopPath("POST", "/internal/v3/delegate/remote-lane/release"),
      "delegateRemoteLaneRelease",
    );
    assert.equal(classifyDesktopPath("GET", "/internal/v3/delegate/remote-lane/release"), "not_found");

    for (const kind of [
      "marketplaceSync",
      "platformPromptSlots",
      "delegateRemoteLaneEnsure",
      "delegateRemoteLaneRelease",
    ] as const) {
      assert.equal(desktopMasterInternalAction("master", kind), "handle");
      assert.equal(desktopMasterInternalAction("egress", kind), "not_found");
    }
    assert.equal(desktopMasterInternalAction("master", "messages"), "not_found");
  });

  test("desktop allows remote_pool placement across remote engines and rejects local models", () => {
    assert.equal(desktopAllowsTurnPlacement(false, "local"), true);
    assert.equal(desktopAllowsTurnPlacement(false, "remote_pool"), true);
    assert.equal(desktopAllowsTurnPlacement(true, "remote_pool"), true);
    assert.equal(desktopAllowsTurnPlacement(true, "local"), false);
    assert.equal(desktopAllowsTurnPlacement(true, undefined), false);

    assert.equal(desktopAllowsEngine(false, "grok"), true);
    assert.equal(desktopAllowsEngine(true, "ccb"), true);
    assert.equal(desktopAllowsEngine(true, "codex"), true);
    assert.equal(desktopAllowsEngine(true, "antigravity"), true);
    assert.equal(desktopAllowsEngine(true, "ccb", "remote_pool"), true);
    assert.equal(desktopAllowsEngine(true, "ccb", "local"), false);
    assert.equal(desktopAllowsEngine(true, "codex", "remote_pool"), true);
    assert.equal(desktopAllowsEngine(true, "codex", "local"), false);
    assert.equal(desktopAllowsEngine(true, "antigravity", "remote_pool"), true);
    assert.equal(desktopAllowsEngine(true, "grok"), false);
    assert.equal(desktopAllowsEngine(true, "cursor"), false);
  });

  test("everything else 404", () => {
    assert.equal(classifyDesktopPath("POST", "/internal/v5/foo"), "not_found");
    assert.equal(classifyDesktopPath("GET", "/v1/messages"), "not_found");
    assert.equal(classifyDesktopPath("POST", "/api/desktop/enroll/start"), "not_found");
  });
});
