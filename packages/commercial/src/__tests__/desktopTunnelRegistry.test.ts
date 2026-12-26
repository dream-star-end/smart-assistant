import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createMemoryDesktopTunnelRegistry } from "../ws/desktopTunnelRegistry.js";
import { createMemoryDesktopTunnelOwnerStore } from "../ws/desktopTunnelOwnerStore.js";

describe("DesktopTunnelRegistry", () => {
  test("local-only scopes are enforced even for shared links; same account is not enough", async () => {
    const { getDesktopTunnelRegistry, resetDesktopTunnelRegistryForTest } = await import("../ws/desktopTunnelRegistry.js");
    const { attachContainerTransport } = await import("../ws/containerLinkTransport.js");
    resetDesktopTunnelRegistryForTest();
    const reg = getDesktopTunnelRegistry();
    const meta = { deviceId: "local", uid: 9, expiresAt: new Date(Date.now() + 60_000) };
    let count = 0;
    const open = (proofHash?: string, deviceId?: string) => attachContainerTransport({
      uid: 9n, connId: "test", proofHash, maxFrameBytes: 4096, signal: AbortSignal.timeout(5000),
      endpoint: { host: "desktop-reverse", port: 0, containerId: 1, desktop: { containerId: 1, deviceId } },
      deps: {} as never,
      links: { attach() { count++; return {}; } } as never,
    });
    try {
      await reg.attach(1, null, { ...meta, localProofHash: "a".repeat(64) });
      await assert.rejects(open(undefined, "local"), /desktop_offline/);
      await assert.rejects(open("a".repeat(64)), /desktop_offline/);
      await assert.rejects(open("b".repeat(64), "local"), /desktop_offline/);
      await assert.rejects(open("a".repeat(64), "other"), /desktop_offline/);
      assert.equal(count, 0);
      await open("a".repeat(64), "local");
      await reg.attach(1, null, meta); // trusted native user enabled remote access
      await open(undefined, "local");
      assert.equal(count, 2);
    } finally {
      reg.dropAll();
      resetDesktopTunnelRegistryForTest();
    }
  });

  test("single slot kicks previous handle", async () => {
    const reg = createMemoryDesktopTunnelRegistry();
    let closed = 0;
    await reg.attach(1, { close: () => { closed += 1; } }, {
      deviceId: "d1", uid: 1, expiresAt: new Date(Date.now() + 60_000),
    });
    await reg.attach(1, { close: () => {} }, {
      deviceId: "d1", uid: 1, expiresAt: new Date(Date.now() + 60_000),
    });
    assert.equal(closed, 1);
    assert.equal(reg.size(), 1);
  });

  test("late close cannot evict a replacement connection or another desktop", async () => {
    const registry = createMemoryDesktopTunnelRegistry();
    const first = { close() {} };
    const second = { close() {} };
    const meta = { deviceId: "first", uid: 1, expiresAt: new Date(Date.now() + 60_000), generation: 2 };
    await registry.attach(10, first, meta);
    await registry.attach(20, { close() {} }, { ...meta, deviceId: "other" });
    await registry.attach(10, second, meta);
    assert.equal(registry.drop(10, "ws_close", undefined, first), false);
    assert.equal(registry.get(10)?.deviceId, "first");
    assert.equal(registry.drop(10, "ws_close", undefined, second), true);
    assert.equal(registry.get(20)?.deviceId, "other");
    registry.dropAll();
  });

  test("idle cleanup checks the current heartbeat and reports only one real drop", async () => {
    const reg = createMemoryDesktopTunnelRegistry();
    const reasons: (string | undefined)[] = [];
    await reg.attach(1, { close: (_code, reason) => reasons.push(reason) }, {
      deviceId: "d1", uid: 1, expiresAt: new Date(Date.now() + 60_000),
    });
    const heartbeat = reg.get(1)!.lastHeartbeatAt.getTime();
    assert.equal(reg.dropIfIdle(1, heartbeat), false);
    assert.equal(reg.dropIfIdle(1, heartbeat + 1), true);
    assert.equal(reg.dropIfIdle(1, heartbeat + 1), false);
    assert.deepEqual(reasons, ["desktop_offline"]);
  });

  test("expiry timer drops the slot", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    const reg = createMemoryDesktopTunnelRegistry();
    let closed = 0;
    await reg.attach(3, { close: () => { closed += 1; } }, {
      deviceId: "d3", uid: 1, expiresAt: new Date(Date.now() + 25),
    });
    t.mock.timers.tick(24);
    assert.equal(closed, 0);
    assert.ok(reg.get(3));
    t.mock.timers.tick(1);
    assert.equal(closed, 1);
    assert.equal(reg.get(3), undefined);
    assert.equal(reg.size(), 0);
  });

  test("http and openWs require an attached mux", async () => {
    const { DesktopMuxSession, MuxType, FLAG_FIN, encodeFrame, encodeJsonFrame, decodeFrames, createMuxLoopbackPair } = await import("../ws/desktopMux.js");
    const pair = createMuxLoopbackPair();
    const mux = new DesktopMuxSession(pair.master);
    pair.desktop.on("message", (raw) => {
      const { frames } = decodeFrames(raw as Buffer);
      for (const f of frames) {
        if (f.type === MuxType.OPEN_HTTP) {
          pair.desktop.send(encodeJsonFrame(MuxType.HTTP_RESPONSE_START, f.streamId, { status: 204, headers: [] }));
          pair.desktop.send(encodeFrame(MuxType.HTTP_END, FLAG_FIN, f.streamId));
        }
      }
    });
    const reg = createMemoryDesktopTunnelRegistry();
    assert.throws(() => { void reg.http(1, "GET", "/", {}, null, 500); }, /not attached/);
    await reg.attach(1, { mux, close: () => {} }, {
      deviceId: "d1", uid: 1, expiresAt: new Date(Date.now() + 60_000),
    });
    const res = await reg.http(1, "GET", "/healthz", {}, null, 2_000);
    assert.equal(res.status, 204);
    const sock = reg.openWs(1, "/ws");
    assert.equal(typeof sock.send, "function");
    mux.close();
  });

  test("drop closes handle and mint-style drop is idempotent", async () => {
    const reg = createMemoryDesktopTunnelRegistry();
    let closed = 0;
    await reg.attach(9, { close: () => { closed += 1; } }, {
      deviceId: "d9", uid: 2, expiresAt: new Date(Date.now() + 60_000),
    });
    assert.equal(reg.drop(9, "token_rotated"), true);
    assert.equal(closed, 1);
    assert.equal(reg.drop(9), false);
    assert.equal(reg.get(9), undefined);
  });

  test("drop(g) rejects later attach with generation <= g", async () => {
    const reg = createMemoryDesktopTunnelRegistry();
    let closedCode: number | undefined;
    reg.drop(4, "token_rotated", 3);
    await assert.rejects(
      () => reg.attach(4, { close: (code) => { closedCode = code; } }, {
        deviceId: "d4", uid: 1, expiresAt: new Date(Date.now() + 60_000), generation: 3,
      }),
      /generation 3 <= fence 3/,
    );
    assert.equal(closedCode, 1008);
    await reg.attach(4, { close: () => {} }, {
      deviceId: "d4", uid: 1, expiresAt: new Date(Date.now() + 60_000), generation: 4,
    });
    assert.equal(reg.size(), 1);
  });

  test("owner upsert failure rolls back the in-process slot", async () => {
    const owners = createMemoryDesktopTunnelOwnerStore();
    const orig = owners.upsert.bind(owners);
    owners.upsert = async () => {
      throw new Error("pg down");
    };
    const reg = createMemoryDesktopTunnelRegistry({ instanceId: "self", owners });
    await assert.rejects(
      () => reg.attach(1, { close: () => {} }, {
        deviceId: "d1", uid: 1, expiresAt: new Date(Date.now() + 60_000),
      }),
      /pg down/,
    );
    assert.equal(reg.size(), 0);
    owners.upsert = orig;
  });

  test("refreshSession keeps live tunnel attached, advances generation/expiry/fence, and notifies handle", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    const owners = createMemoryDesktopTunnelOwnerStore();
    const reg = createMemoryDesktopTunnelRegistry({ instanceId: "self", owners });
    let closed = 0;
    const refreshedGens: number[] = [];
    await reg.attach(
      11,
      {
        close: () => { closed += 1; },
        onSessionRefresh: (gen) => { refreshedGens.push(gen); },
      },
      {
        deviceId: "d11",
        uid: 3,
        expiresAt: new Date(Date.now() + 40),
        generation: 1,
      },
    );
    const nextExp = new Date(Date.now() + 60_000);
    assert.equal(reg.refreshSession?.(11, { generation: 2, expiresAt: nextExp, fenceGeneration: 1 }), true);
    assert.equal(closed, 0);
    assert.deepEqual(refreshedGens, [2]);
    assert.equal(reg.get(11)?.generation, 2);
    assert.equal(reg.isFenced?.(11, 1), true);
    assert.equal(reg.isFenced?.(11, 2), false);
    // Original 40ms expiry timer must have been replaced by the extended expiry.
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(40);
    assert.equal(closed, 0);
    assert.equal(reg.get(11)?.generation, 2);
    const owner = await owners.get(11);
    assert.equal(owner?.generation, 2);
    t.mock.timers.tick(60_000 - 40);
    assert.equal(closed, 1);
    assert.equal(reg.get(11), undefined);
    reg.dropAll();
  });
});
