import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BUILTIN_PROFILES,
  DEFAULT_PROFILE_ID,
  ProfileKeyError,
  buildProfileApiUrl,
  buildProfileBroadcastChannelName,
  buildProfileDispatchStoreName,
  buildProfileRefreshTokenKey,
  buildProfileSessionStoreName,
  buildProfileWsUrl,
  createCustomProfile,
  isValidProfileId,
  safeUserKey,
  validateServerProfile,
} from "../profile";

describe("profile × user isolation keys", () => {
  it("builds the four keys exactly as specified (plan §2.3)", () => {
    assert.equal(buildProfileSessionStoreName("prod", "u_123"), "ocv5_sessions__prod__u_123");
    assert.equal(buildProfileDispatchStoreName("prod", "u_123"), "ocv5_dispatches__prod__u_123");
    assert.equal(buildProfileRefreshTokenKey("dogfood-sg", "u-1"), "openclaude.rt.dogfood-sg.u-1");
    assert.equal(buildProfileBroadcastChannelName("prod", "u_123"), "oc-session-sync:prod:u_123");
  });

  it("never lets one profile reach another profile's keys", () => {
    for (const build of [
      buildProfileSessionStoreName,
      buildProfileDispatchStoreName,
      buildProfileRefreshTokenKey,
      buildProfileBroadcastChannelName,
    ]) {
      assert.notEqual(build("prod", "alice"), build("dogfood", "alice"));
      assert.notEqual(build("prod", "alice"), build("prod", "bob"));
    }
  });

  it("rejects unsafe or ambiguous profile ids", () => {
    for (const bad of ["", " ", "a b", "a/b", "../x", "a__b", "a.b", "-lead", "x".repeat(65), "中文", "a\0b"]) {
      assert.equal(isValidProfileId(bad), false, JSON.stringify(bad));
      assert.throws(() => buildProfileSessionStoreName(bad, "u"), ProfileKeyError);
      assert.throws(() => buildProfileRefreshTokenKey(bad, "u"), ProfileKeyError);
    }
    assert.throws(() => buildProfileBroadcastChannelName(undefined as unknown as string, "u"), ProfileKeyError);
  });

  it("keeps already-safe user ids verbatim (legacy IndexedDB name compatible)", () => {
    assert.equal(safeUserKey("user_01-A"), "user_01-A");
    assert.equal(safeUserKey(null), "anon");
    assert.equal(safeUserKey(undefined), "anon");
    assert.equal(safeUserKey(""), "anon");
  });

  it("is injective for hostile user ids: sanitising can never merge two different users", () => {
    const a = safeUserKey("a/b");
    const b = safeUserKey("a_b");
    const c = safeUserKey("a.b");
    assert.equal(b, "a_b");
    assert.notEqual(a, b);
    assert.notEqual(a, c);
    assert.match(a, /^[A-Za-z0-9_-]+~[0-9a-f]{16}$/);
    // 注入分隔符的 userId 不能伪造另一个 profile 的键
    const forged = buildProfileSessionStoreName("prod", "x__dogfood__y");
    assert.equal(forged, "ocv5_sessions__prod__x__dogfood__y");
    assert.notEqual(forged, buildProfileSessionStoreName("dogfood", "y"));
    const dotted = buildProfileRefreshTokenKey("prod", "u.evil.dogfood");
    assert.ok(dotted.startsWith("openclaude.rt.prod."));
    assert.ok(!dotted.slice("openclaude.rt.prod.".length).includes("."));
    assert.ok(safeUserKey("x".repeat(500)).length <= 80);
  });
});

describe("ServerProfile model", () => {
  it("ships a valid builtin prod profile", () => {
    assert.ok(BUILTIN_PROFILES.length >= 1);
    for (const profile of BUILTIN_PROFILES) {
      assert.deepEqual(validateServerProfile(profile), { ok: true, errors: [] });
      assert.equal(profile.isBuiltin, true);
    }
    assert.equal(BUILTIN_PROFILES[0]?.id, DEFAULT_PROFILE_ID);
    assert.throws(() => {
      (BUILTIN_PROFILES as unknown as unknown[]).push({});
    });
  });

  it("creates custom profiles with isBuiltin forced to false and validates transport", () => {
    const p = createCustomProfile({
      id: "dogfood-sg",
      name: "Dogfood",
      baseUrl: "https://dogfood.example.com",
      wsUrl: "wss://dogfood.example.com",
      deployEnv: "dogfood",
      spkiPin: `${"A".repeat(43)}=`,
    });
    assert.equal(p.isBuiltin, false);
    assert.equal(buildProfileApiUrl(p, "/api/client/bootstrap"), "https://dogfood.example.com/api/client/bootstrap");
    assert.equal(buildProfileWsUrl(p, "ws/user-chat-bridge"), "wss://dogfood.example.com/ws/user-chat-bridge");
    // loopback http/ws is allowed for local dev
    assert.ok(
      validateServerProfile({ ...p, baseUrl: "http://127.0.0.1:8080", wsUrl: "ws://127.0.0.1:8080" }).ok,
    );
  });

  it("rejects insecure, mismatched or malformed profiles", () => {
    const base = {
      id: "x1",
      name: "X",
      baseUrl: "https://a.example.com",
      wsUrl: "wss://a.example.com",
      deployEnv: "staging" as const,
      isBuiltin: false,
    };
    assert.ok(validateServerProfile(base).ok);
    assert.ok(validateServerProfile({ ...base, baseUrl: "http://a.example.com" }).errors.includes("baseUrl"));
    assert.ok(validateServerProfile({ ...base, wsUrl: "ws://a.example.com" }).errors.includes("wsUrl"));
    assert.ok(validateServerProfile({ ...base, wsUrl: "wss://evil.example.com" }).errors.includes("wsUrl_host_mismatch"));
    assert.ok(validateServerProfile({ ...base, baseUrl: "https://a.example.com/path" }).errors.includes("baseUrl"));
    assert.ok(validateServerProfile({ ...base, baseUrl: "https://a.example.com:99999" }).errors.includes("baseUrl"));
    assert.ok(validateServerProfile({ ...base, baseUrl: "javascript:alert(1)" }).errors.includes("baseUrl"));
    assert.ok(validateServerProfile({ ...base, deployEnv: "local" as never }).errors.includes("deployEnv"));
    assert.ok(validateServerProfile({ ...base, spkiPin: "nope" }).errors.includes("spkiPin"));
    assert.ok(validateServerProfile({ ...base, id: "a__b" }).errors.includes("id"));
    assert.throws(() => createCustomProfile({ ...base, baseUrl: "http://a.example.com" }), ProfileKeyError);
    assert.throws(() => createCustomProfile({ ...base, id: DEFAULT_PROFILE_ID }), ProfileKeyError);
  });
});
