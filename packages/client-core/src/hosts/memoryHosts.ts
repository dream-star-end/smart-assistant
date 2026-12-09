/**
 * 纯内存宿主实现（零 DOM）：供纯 Node 单测、SSR、以及「单进程无持久化」的 Native 兜底使用。
 * 生产 Web / Desktop / Mobile 宿主各自提供自己的实现并注入。
 */
import type {
  AuthCredentialAdapter,
  KeyValueStorageAdapter,
  RefreshLockAdapter,
} from "../adapters";

export function createMemoryKeyValueStorage(initial?: Record<string, string>): KeyValueStorageAdapter & {
  snapshot(): Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    snapshot: () => Object.fromEntries(map),
  };
}

/** token 模式凭证（Native）：按 (profileId, userId) 隔离存放到注入的 KV（Keychain / Keystore / 内存）。 */
export function createKeyValueAuthCredentialAdapter(
  kv: KeyValueStorageAdapter,
  keyFor: (profileId: string, userId?: string) => string,
  now: () => number = Date.now,
): AuthCredentialAdapter {
  return {
    mode: "token",
    async getRefreshToken(profileId, userId) {
      const raw = await kv.getItem(keyFor(profileId, userId));
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as { token?: unknown; exp?: unknown };
        if (typeof parsed.token !== "string" || !parsed.token) return null;
        if (typeof parsed.exp === "number" && parsed.exp > 0 && parsed.exp <= now()) {
          await kv.removeItem(keyFor(profileId, userId));
          return null;
        }
        return parsed.token;
      } catch {
        return null;
      }
    },
    async setRefreshToken(profileId, token, exp, userId) {
      await kv.setItem(keyFor(profileId, userId), JSON.stringify({ token, exp }));
    },
    async clearRefreshToken(profileId, userId) {
      await kv.removeItem(keyFor(profileId, userId));
    },
  };
}

/** Web 语义的凭证适配器：refresh token 在 HttpOnly cookie 里，JS 永远读不到，也不写。 */
export function createCookieAuthCredentialAdapter(): AuthCredentialAdapter {
  return {
    mode: "cookie",
    getRefreshToken: async () => null,
    setRefreshToken: async () => {},
    clearRefreshToken: async () => {},
  };
}

/** 进程内 refresh 互斥：同一 profileId 的 run 严格串行（FIFO），不同 profile 互不阻塞；失败不毒化队列。 */
export function createMemoryRefreshLock(): RefreshLockAdapter {
  const tails = new Map<string, Promise<unknown>>();
  return {
    withRefreshLock<T>(profileId: string, run: () => Promise<T>): Promise<T> {
      const prev = tails.get(profileId) ?? Promise.resolve();
      const next = prev.then(run, run);
      const tail = next.catch(() => undefined);
      tails.set(profileId, tail);
      void tail.then(() => {
        if (tails.get(profileId) === tail) tails.delete(profileId);
      });
      return next;
    },
  };
}
