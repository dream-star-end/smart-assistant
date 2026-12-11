import {
  SERVER_FEATURES_OFF,
  parseServerFeatures,
  type ServerFeatures,
} from "@openclaude/protocol/serverFeatures";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { fetchAuthenticated } from "../lib/api";
import {
  clearServerFeaturesSnapshot,
  getServerFeaturesSnapshot as readRawServerFeaturesSnapshot,
  setServerFeaturesSnapshot,
} from "../lib/serverFeaturesSnapshot";
import type { AuthSession } from "../lib/types";

export type RuntimeOptionalFeatureKey = "sites" | "connectors" | "plugins" | "org";
export type WebServerFeatures = ServerFeatures &
  Partial<Record<RuntimeOptionalFeatureKey, boolean>>;
export type { ServerFeatures };
export { SERVER_FEATURES_OFF };

const RUNTIME_OPTIONAL_FEATURE_KEYS: readonly RuntimeOptionalFeatureKey[] = [
  "sites",
  "connectors",
  "plugins",
  "org",
];

function parseWebServerFeatures(body: unknown): WebServerFeatures {
  const base = parseServerFeatures(body);
  const raw =
    body && typeof body === "object"
      ? (body as { features?: Record<string, unknown> }).features
      : undefined;
  if (!raw || typeof raw !== "object") return base;
  let extra: Partial<Record<RuntimeOptionalFeatureKey, boolean>> | null = null;
  for (const key of RUNTIME_OPTIONAL_FEATURE_KEYS) {
    if (typeof raw[key] === "boolean") {
      if (!extra) extra = {};
      extra[key] = raw[key] as boolean;
    }
  }
  return extra ? { ...base, ...extra } : base;
}

/** Active foreground low-frequency conditional polling interval (ETag 304 zero-render). */
export const SERVER_FEATURES_POLL_INTERVAL_MS = 25_000;

/** Minimum elapsed time since last fetch before `visibilitychange -> visible` triggers a conditional refresh. */
export const SERVER_FEATURES_VISIBILITY_MIN_INTERVAL_MS = 5_000;

type SessionFeatureStore = {
  auth: AuthSession;
  epoch: number;
  value: ServerFeatures;
  hydrated: boolean;
  etag: string | null;
  lastFetchedAt: number;
  inflight: Promise<ServerFeatures> | null;
  listeners: Set<() => void>;
  pollTimer: ReturnType<typeof setTimeout> | null;
  visibilityHandler: (() => void) | null;
  authUnsub: (() => void) | null;
};

/**
 * Per-AuthSession external feature store (isolated by AuthSession + epoch):
 * - Initial fetch on mount + `If-None-Match` ETag conditional requests (304 = zero JSON parse, zero re-render).
 * - Immediate conditional refresh on `document.visibilitychange === "visible"` when > 5s since last fetch.
 * - Low-frequency 25s foreground polling; automatically pauses when page is hidden or no subscribers remain.
 * - Shallow equality check ensures subscribers only re-render when flags actually change.
 * - Logout / account switch immediately resets state, ETag, and global snapshot.
 */
const stores = new WeakMap<AuthSession, SessionFeatureStore>();

const noopUnsubscribe = () => {};
const getServerSnapshot = (): ServerFeatures => SERVER_FEATURES_OFF;

function shallowEqualFeatures(a: ServerFeatures, b: ServerFeatures): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a) as Array<keyof ServerFeatures>;
  const bKeys = Object.keys(b) as Array<keyof ServerFeatures>;
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function notifyListeners(store: SessionFeatureStore): void {
  for (const listener of [...store.listeners]) {
    try {
      listener();
    } catch {
      /* An observer error must not interrupt other feature subscribers. */
    }
  }
}

function clearPollTimer(store: SessionFeatureStore): void {
  if (store.pollTimer !== null) {
    clearTimeout(store.pollTimer);
    store.pollTimer = null;
  }
}

function resetStoreForEpoch(store: SessionFeatureStore, nextEpoch: number): void {
  store.epoch = nextEpoch;
  store.value = SERVER_FEATURES_OFF;
  store.hydrated = false;
  store.etag = null;
  store.lastFetchedAt = 0;
  store.inflight = null;
  clearServerFeaturesSnapshot(store.auth);
}

function syncStoreEpoch(store: SessionFeatureStore): boolean {
  const currentEpoch = store.auth.snapshot().epoch;
  if (store.epoch !== currentEpoch) {
    resetStoreForEpoch(store, currentEpoch);
    return true;
  }
  return false;
}

function getOrCreateStore(auth: AuthSession): SessionFeatureStore {
  const existing = stores.get(auth);
  if (existing) return existing;
  const created: SessionFeatureStore = {
    auth,
    epoch: auth.snapshot().epoch,
    value: SERVER_FEATURES_OFF,
    hydrated: false,
    etag: null,
    lastFetchedAt: 0,
    inflight: null,
    listeners: new Set(),
    pollTimer: null,
    visibilityHandler: null,
    authUnsub: null,
  };
  stores.set(auth, created);
  return created;
}

function schedulePollTimer(store: SessionFeatureStore): void {
  clearPollTimer(store);
  if (store.listeners.size === 0 || !isDocumentVisible()) return;
  store.pollTimer = setTimeout(() => {
    store.pollTimer = null;
    if (store.listeners.size === 0 || !isDocumentVisible()) return;
    const snap = store.auth.snapshot();
    if (snap.epoch !== store.epoch) {
      resetStoreForEpoch(store, snap.epoch);
      notifyListeners(store);
    }
    if (snap.token) {
      void fetchStoreFeatures(store).finally(() => {
        if (store.listeners.size > 0 && isDocumentVisible()) {
          schedulePollTimer(store);
        }
      });
    } else {
      schedulePollTimer(store);
    }
  }, SERVER_FEATURES_POLL_INTERVAL_MS);
}

function fetchStoreFeatures(store: SessionFeatureStore): Promise<ServerFeatures> {
  syncStoreEpoch(store);
  if (store.inflight) return store.inflight;

  const requestEpoch = store.epoch;
  const hadToken = store.auth.snapshot().token !== "";
  const init: RequestInit | undefined = store.etag
    ? { headers: { "If-None-Match": store.etag } }
    : undefined;

  const flight: Promise<ServerFeatures> = fetchAuthenticated(store.auth, "/api/features", init)
    .then(async (res) => {
      if (store.auth.snapshot().epoch !== requestEpoch || store.epoch !== requestEpoch) {
        return SERVER_FEATURES_OFF;
      }
      if (res.status === 304) {
        store.lastFetchedAt = Date.now();
        const nextEtag = res.headers.get("etag");
        if (nextEtag) store.etag = nextEtag;
        // 304 Not Modified: zero JSON parse, zero state mutation, zero re-render.
        return store.value;
      }
      if (!res.ok) {
        if (store.hydrated) {
          store.lastFetchedAt = Date.now();
          return store.value;
        }
        return SERVER_FEATURES_OFF;
      }

      const body: unknown = await res.json();
      if (store.auth.snapshot().epoch !== requestEpoch || store.epoch !== requestEpoch) {
        return SERVER_FEATURES_OFF;
      }

      const parsed = parseWebServerFeatures(body);
      store.lastFetchedAt = Date.now();
      store.etag = res.headers.get("etag");
      store.hydrated = true;

      const changed = !shallowEqualFeatures(store.value, parsed);
      if (changed) {
        store.value = parsed;
      }
      setServerFeaturesSnapshot(
        store.value,
        store.auth,
        () =>
          store.auth.snapshot().epoch === requestEpoch &&
          (!hadToken || store.auth.snapshot().token !== ""),
      );
      if (changed) {
        notifyListeners(store);
      }
      return store.value;
    })
    .catch(() => {
      if (store.auth.snapshot().epoch !== requestEpoch || store.epoch !== requestEpoch) {
        return SERVER_FEATURES_OFF;
      }
      if (store.hydrated) {
        store.lastFetchedAt = Date.now();
        return store.value;
      }
      return SERVER_FEATURES_OFF;
    })
    .finally(() => {
      if (store.inflight === flight) {
        store.inflight = null;
      }
    });

  store.inflight = flight;
  return flight;
}

function triggerRefreshAndReschedule(store: SessionFeatureStore): void {
  clearPollTimer(store);
  void fetchStoreFeatures(store).finally(() => {
    if (store.listeners.size > 0 && isDocumentVisible()) {
      schedulePollTimer(store);
    }
  });
}

function attachStoreLifecycle(store: SessionFeatureStore): void {
  if (!store.authUnsub) {
    store.authUnsub = store.auth.subscribeAccessGeneration(() => {
      const snap = store.auth.snapshot();
      if (snap.epoch !== store.epoch) {
        clearPollTimer(store);
        resetStoreForEpoch(store, snap.epoch);
        notifyListeners(store);
        if (snap.token && store.listeners.size > 0) {
          triggerRefreshAndReschedule(store);
        }
        return;
      }
      if (!store.hydrated && !store.inflight && snap.token && store.listeners.size > 0) {
        triggerRefreshAndReschedule(store);
      }
    });
  }

  if (typeof document !== "undefined" && !store.visibilityHandler) {
    const onVisibilityChange = () => {
      if (!isDocumentVisible()) {
        clearPollTimer(store);
        return;
      }
      const snap = store.auth.snapshot();
      if (snap.epoch !== store.epoch) {
        resetStoreForEpoch(store, snap.epoch);
        notifyListeners(store);
      }
      if (store.listeners.size === 0) return;
      if (
        snap.token &&
        (!store.hydrated ||
          Date.now() - store.lastFetchedAt > SERVER_FEATURES_VISIBILITY_MIN_INTERVAL_MS)
      ) {
        triggerRefreshAndReschedule(store);
      } else if (store.pollTimer === null) {
        schedulePollTimer(store);
      }
    };
    store.visibilityHandler = onVisibilityChange;
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const snap = store.auth.snapshot();
  if (snap.epoch !== store.epoch) {
    resetStoreForEpoch(store, snap.epoch);
  }

  if (snap.token) {
    if (
      !store.hydrated ||
      Date.now() - store.lastFetchedAt >= SERVER_FEATURES_POLL_INTERVAL_MS
    ) {
      triggerRefreshAndReschedule(store);
    } else if (isDocumentVisible() && store.pollTimer === null) {
      schedulePollTimer(store);
    }
  }
}

function detachStoreLifecycle(store: SessionFeatureStore): void {
  clearPollTimer(store);
  if (store.visibilityHandler && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", store.visibilityHandler);
    store.visibilityHandler = null;
  }
  if (store.authUnsub) {
    store.authUnsub();
    store.authUnsub = null;
  }
}

function subscribeStore(store: SessionFeatureStore, listener: () => void): () => void {
  const wasEmpty = store.listeners.size === 0;
  store.listeners.add(listener);
  if (wasEmpty) {
    attachStoreLifecycle(store);
  }
  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size === 0) {
      detachStoreLifecycle(store);
    }
  };
}

/**
 * Synchronous read of the latest hydrated `/api/features` snapshot for non-React
 * contexts (`taskboardFeature.ts`, `download.ts`). Returns `null` before hydration
 * or after logout/identity switch so callers can gracefully fall back to `VITE_*`.
 */
export function getServerFeaturesSnapshot(): ServerFeatures | null {
  return readRawServerFeaturesSnapshot();
}

/**
 * Load `/api/features` for an authenticated session (cached per AuthSession + epoch).
 * Failed reads are not cached so subsequent calls can retry.
 */
export function loadServerFeatures(a: AuthSession): Promise<ServerFeatures> {
  const store = getOrCreateStore(a);
  syncStoreEpoch(store);
  if (store.hydrated) return Promise.resolve(store.value);
  return fetchStoreFeatures(store);
}

export function useServerFeatures(auth: AuthSession | null, demo: boolean): ServerFeatures {
  const activeAuth = auth && !demo ? auth : null;
  const prevActiveAuthRef = useRef<AuthSession | null>(activeAuth);

  useEffect(() => {
    const prev = prevActiveAuthRef.current;
    if (prev && prev !== activeAuth) {
      const prevStore = stores.get(prev);
      if (prevStore && prevStore.listeners.size === 0) {
        clearPollTimer(prevStore);
        resetStoreForEpoch(prevStore, prev.snapshot().epoch);
      } else {
        clearServerFeaturesSnapshot(prev);
      }
    }
    prevActiveAuthRef.current = activeAuth;
  }, [activeAuth]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!activeAuth) return noopUnsubscribe;
      const store = getOrCreateStore(activeAuth);
      return subscribeStore(store, onStoreChange);
    },
    [activeAuth],
  );

  const getSnapshot = useCallback((): ServerFeatures => {
    if (!activeAuth) return SERVER_FEATURES_OFF;
    const store = getOrCreateStore(activeAuth);
    syncStoreEpoch(store);
    return store.value;
  }, [activeAuth]);

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
