import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RuntimeEnvAdapter, WebSocketLike } from "../adapters";
import { createMemoryAuthSession } from "../auth/authSession";
import {
  createCookieAuthCredentialAdapter,
  createKeyValueAuthCredentialAdapter,
  createMemoryKeyValueStorage,
  createMemoryRefreshLock,
} from "../hosts/memoryHosts";
import { buildProfileRefreshTokenKey } from "../profile";

describe("memory host adapters", () => {
  it("KeyValueStorageAdapter round-trips and removes", () => {
    const kv = createMemoryKeyValueStorage({ a: "1" });
    assert.equal(kv.getItem("a"), "1");
    assert.equal(kv.getItem("missing"), null);
    kv.setItem("b", "2");
    kv.removeItem("a");
    assert.deepEqual(kv.snapshot(), { b: "2" });
  });

  it("token-mode credentials are isolated per (profile × user) and expire", async () => {
    let now = 1_000;
    const kv = createMemoryKeyValueStorage();
    const cred = createKeyValueAuthCredentialAdapter(kv, buildProfileRefreshTokenKey, () => now);
    assert.equal(cred.mode, "token");
    await cred.setRefreshToken("prod", "tok-prod", 5_000, "alice");
    await cred.setRefreshToken("dogfood", "tok-dog", 5_000, "alice");
    await cred.setRefreshToken("prod", "tok-bob", 5_000, "bob");
    assert.equal(await cred.getRefreshToken("prod", "alice"), "tok-prod");
    assert.equal(await cred.getRefreshToken("dogfood", "alice"), "tok-dog");
    assert.equal(await cred.getRefreshToken("prod", "bob"), "tok-bob");
    await cred.clearRefreshToken("prod", "alice");
    assert.equal(await cred.getRefreshToken("prod", "alice"), null);
    assert.equal(await cred.getRefreshToken("dogfood", "alice"), "tok-dog");
    now = 5_000;
    assert.equal(await cred.getRefreshToken("dogfood", "alice"), null);
    assert.equal(kv.getItem(buildProfileRefreshTokenKey("dogfood", "alice")), null);
    await kv.setItem(buildProfileRefreshTokenKey("prod", "mallory"), "not-json");
    assert.equal(await cred.getRefreshToken("prod", "mallory"), null);
  });

  it("cookie-mode (Web) credentials never expose a token to JS", async () => {
    const cred = createCookieAuthCredentialAdapter();
    assert.equal(cred.mode, "cookie");
    await cred.setRefreshToken("prod", "secret", 1);
    assert.equal(await cred.getRefreshToken("prod"), null);
  });

  it("RefreshLockAdapter serialises per profile, isolates profiles and survives failures", async () => {
    const lock = createMemoryRefreshLock();
    const order: string[] = [];
    const slow = (label: string, ms: number, fail = false) => async () => {
      order.push(`${label}:start`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${label}:end`);
      if (fail) throw new Error(label);
      return label;
    };
    const p1 = lock.withRefreshLock("prod", slow("a", 20));
    const p2 = lock.withRefreshLock("prod", slow("b", 1, true));
    const p3 = lock.withRefreshLock("prod", slow("c", 1));
    const other = lock.withRefreshLock("dogfood", slow("x", 1));
    assert.equal(await p1, "a");
    await assert.rejects(p2, /b/);
    assert.equal(await p3, "c");
    assert.equal(await other, "x");
    assert.deepEqual(order.filter((e) => e.startsWith("a") || e.startsWith("b") || e.startsWith("c")), [
      "a:start", "a:end", "b:start", "b:end", "c:start", "c:end",
    ]);
    assert.ok(order.indexOf("x:end") < order.indexOf("a:end"), "other profile must not wait for prod");
  });

  it("RuntimeEnvAdapter is implementable without any DOM type", () => {
    const sockets: string[] = [];
    const env: RuntimeEnvAdapter = {
      clientKind: "mobile",
      clientVersion: "1.0.0",
      isBackground: () => true,
      isOnline: () => false,
      createWebSocket: (url) => {
        sockets.push(url);
        const ws: WebSocketLike = {
          readyState: 0,
          send() {},
          close() {},
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        };
        return ws;
      },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }),
    };
    env.createWebSocket("wss://x/ws");
    assert.deepEqual(sockets, ["wss://x/ws"]);
    assert.equal(env.clientBuildId, undefined);
  });
});

describe("createMemoryAuthSession (moved from web-react)", () => {
  it("fences stale epochs and bumps the access generation", () => {
    let expired = 0;
    const auth = createMemoryAuthSession(() => {
      expired += 1;
    });
    const gens: number[] = [];
    auth.subscribeAccessGeneration(() => gens.push(auth.getAccessGeneration()));
    const e1 = auth.beginIdentity();
    assert.equal(auth.commitToken(e1, "t1"), true);
    const e2 = auth.beginIdentity();
    assert.equal(auth.commitToken(e1, "stale"), false);
    assert.equal(auth.snapshot().token, "");
    assert.equal(auth.commitToken(e2, "t2"), true);
    assert.equal(auth.expire(e1), false);
    assert.equal(auth.expire(e2), true);
    assert.equal(auth.expire(e2), false);
    assert.equal(expired, 1);
    assert.ok(gens.length >= 4);
  });
});
