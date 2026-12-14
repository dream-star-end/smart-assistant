import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { foregroundTurnTarget, requestRuntimeRecycleDrain } from "../agent-sandbox/v3ensureRunning.js";
import type { V3ContainerStatus, V3SupervisorDeps } from "../agent-sandbox/v3supervisor.js";
import { RUNTIME_BOOT_HASH_LABEL_KEY, RUNTIME_RELEASE_LABEL_KEY } from "../agent-sandbox/platformBundle.js";

const release = "rel-abcdef123456";
const imageId = "sha256:" + "1".repeat(64);
const bootHash = "a".repeat(12);
const releasePath = "/releases/" + release;
const deps = {
  localTurnRollout: true,
  bridgeSecret: "unit-test",
  selfHostId: "local",
  runtimeTuple: { releasePath, releaseResolvedPath: releasePath, imageId, bootHash },
} as V3SupervisorDeps;
const status: V3ContainerStatus = {
  containerId: 8, userId: 5, boundIp: "127.0.0.1", port: 0, dockerContainerId: "container",
  state: "running", hostId: "local", lastWsActivity: null, imageId,
  labels: { [RUNTIME_BOOT_HASH_LABEL_KEY]: bootHash, [RUNTIME_RELEASE_LABEL_KEY]: "rel-111111111111" },
};

test("hot target only for local selfhost release skew, not an image, boot or retirement change", () => {
  assert.equal(foregroundTurnTarget(deps, status), release);
  assert.equal(foregroundTurnTarget({ ...deps, localTurnRollout: false }, status), undefined);
  for (const patch of [
    { hostId: "elsewhere" }, { retiring: true }, { imageId: "other" }, { imageId: undefined },
    { labels: { ...status.labels, [RUNTIME_BOOT_HASH_LABEL_KEY]: "other" } },
    { labels: { ...status.labels, [RUNTIME_RELEASE_LABEL_KEY]: release } },
  ]) assert.equal(foregroundTurnTarget(deps, { ...status, ...patch }), undefined);
});

test("real local drain request distinguishes a warm response; owned retire never sends the optimization", async () => {
  const seen: (string | string[] | undefined)[] = [];
  const server = createServer((req, res) => {
    const target = req.headers["x-openclaude-turn-target"];
    seen.push(target);
    res.writeHead(target ? 409 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(target ? { reason: "turn_runtime_ready" } : { ok: true, retired: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const endpoint = { ...status, port: addr.port };
    let reason: string | undefined;
    const turnTarget = foregroundTurnTarget(deps, endpoint);
    assert.equal(await requestRuntimeRecycleDrain(deps, endpoint, 1500, {
      turnTarget, onConflictReason: v => { reason = v; },
    }), "busy");
    assert.equal(reason, "turn_runtime_ready");
    assert.equal(await requestRuntimeRecycleDrain(deps, endpoint, 1500, {
      ownerToken: "owned", mode: "retire", turnTarget,
    }), "accepted");
    assert.deepEqual(seen, [release, undefined]);
  } finally { server.close(); }
});
