import { describe, expect, it, vi } from "vitest";
import { RETRYING_STATUS_LABEL } from "@openclaude/client-core/chat/retryStatus";
import {
  buildProfileBroadcastChannelName,
  buildProfileDispatchStoreName,
  buildProfileSessionStoreName,
} from "@openclaude/client-core/profile";
import { STATUS } from "../ui/statusTone";
import {
  createWebAuthCredentialAdapter,
  createWebCrossTabSync,
  createWebKeyValueStorage,
  createWebRefreshLock,
  createWebRuntimeEnv,
  createWebSessionStorage,
} from "./index";

describe("web-react 6 host adapters (OCV5-1167)", () => {
  it("KeyValueStorageAdapter proxies localStorage", () => {
    const kv = createWebKeyValueStorage();
    kv.setItem("oc_test_kv_u6", "hello");
    expect(kv.getItem("oc_test_kv_u6")).toBe("hello");
    kv.removeItem("oc_test_kv_u6");
    expect(kv.getItem("oc_test_kv_u6")).toBeNull();
  });

  it("AuthCredentialAdapter uses cookie mode and never exposes refresh tokens to JS", async () => {
    const cred = createWebAuthCredentialAdapter();
    expect(cred.mode).toBe("cookie");
    await cred.setRefreshToken("prod", "rt_secret", Date.now() + 60_000, "u1");
    expect(await cred.getRefreshToken("prod", "u1")).toBeNull();
    await cred.clearRefreshToken("prod", "u1");
  });

  it("CrossTabSyncAdapter supports broadcast mode and profile-scoped channel names", () => {
    const posted: unknown[] = [];
    const handlers: Array<(ev: { data: unknown }) => void> = [];
    const channelName = buildProfileBroadcastChannelName("dogfood", "u1");
    const sync = createWebCrossTabSync({
      channelName,
      tabId: "tab-self",
      createChannel: () => ({
        postMessage: (m) => posted.push(m),
        close: () => {},
        onmessage: null,
        addEventListener: (_t, fn) => {
          handlers.push(fn);
        },
        removeEventListener: (_t, fn) => {
          const i = handlers.indexOf(fn);
          if (i >= 0) handlers.splice(i, 1);
        },
      }),
    });
    expect(sync.mode).toBe("broadcast");
    expect(sync.channelName).toBe("oc-session-sync:dogfood:u1");
    const seen: unknown[] = [];
    sync.subscribe((ev) => seen.push(ev));

    sync.publishSessionPersisted({ sessionId: "s1", writeEpoch: 3, updatedAt: 100 });
    expect(posted).toEqual([
      {
        type: "session_persisted",
        sessionId: "s1",
        writeEpoch: 3,
        updatedAt: 100,
        senderTabId: "tab-self",
      },
    ]);

    // Self-echo filtered; peer event delivered
    for (const fn of handlers) fn({ data: posted[0] });
    expect(seen).toHaveLength(0);
    for (const fn of handlers) {
      fn({
        data: {
          type: "session_persisted",
          sessionId: "s1",
          writeEpoch: 4,
          updatedAt: 200,
          senderTabId: "tab-peer",
        },
      });
    }
    expect(seen).toHaveLength(1);
    sync.close();
  });

  it("RefreshLockAdapter executes callback under web cross-tab lock", async () => {
    const lock = createWebRefreshLock();
    const res = await lock.withRefreshLock("prod", async () => "ok");
    expect(res).toBe("ok");
  });

  it("RuntimeEnvAdapter reads web environment safely", () => {
    const env = createWebRuntimeEnv({ clientVersion: "0.5.0-test" });
    expect(env.clientKind).toBe("web");
    expect(env.clientVersion).toBe("0.5.0-test");
    expect(typeof env.isBackground()).toBe("boolean");
    expect(typeof env.isOnline()).toBe("boolean");
    expect(typeof env.createWebSocket).toBe("function");
    expect(typeof env.fetch).toBe("function");
  });

  it("SessionStorageAdapter supports profileId dual-dimension DB naming", async () => {
    const opened: string[] = [];
    const fakeFactory = {
      open: vi.fn((name: string) => {
        opened.push(name);
        const req: Record<string, unknown> = {};
        queueMicrotask(() => {
          if (typeof req.onerror === "function") (req.onerror as () => void)();
        });
        return req;
      }),
    } as unknown as IDBFactory;

    const store = createWebSessionStorage("u1", { profileId: "dogfood-sg" }, fakeFactory);
    await store.getAll();
    await store.getPendingDispatches();
    expect(opened).toContain(buildProfileSessionStoreName("dogfood-sg", "u1"));
    expect(opened).toContain(buildProfileDispatchStoreName("dogfood-sg", "u1"));
    store.close();
  });

  it("keeps client-core RETRYING_STATUS_LABEL in sync with UI STATUS.retrying.label", () => {
    expect(RETRYING_STATUS_LABEL).toBe(STATUS.retrying.label);
  });
});
