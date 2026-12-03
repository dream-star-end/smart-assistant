import { useCallback, useSyncExternalStore } from "react";

export type SendKey = "enter" | "mod-enter";
export type FontSize = "default" | "large";
export type RunningSendBehavior = "steer" | "queue" | "interrupt";

export const COMPOSER_PREFS_STORAGE_KEY = "oc_v5_composer_prefs";
export const COMPOSER_PREFS_CHANGED_EVENT = "oc:composer-prefs-changed";

export type ComposerPrefs = {
  sendKey: SendKey;
  fontSize: FontSize;
  runningSendBehavior: RunningSendBehavior;
};

const DEFAULT_PREFS: ComposerPrefs = {
  sendKey: "enter",
  fontSize: "default",
  runningSendBehavior: "queue",
};

const listeners = new Set<() => void>();

let cachedRaw: string | null | undefined;
let cached: ComposerPrefs = DEFAULT_PREFS;
let windowListenersAttached = false;

export function parseRunningSendBehavior(value: unknown): RunningSendBehavior {
  if (value === "steer" || value === "queue" || value === "interrupt") return value;
  // 历史设置页私有枚举 `"send-without-interrupting"` 迁移到规范枚举 `"steer"`。
  if (value === "send-without-interrupting") return "steer";
  return "queue";
}

function parsePrefs(raw: string | null): ComposerPrefs {
  if (!raw) return DEFAULT_PREFS;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_PREFS;
    const rec = parsed as Record<string, unknown>;
    const sendKey: SendKey = rec.sendKey === "mod-enter" ? "mod-enter" : "enter";
    const fontSize: FontSize = rec.fontSize === "large" ? "large" : "default";
    const runningSendBehavior = parseRunningSendBehavior(rec.runningSendBehavior);
    return { sendKey, fontSize, runningSendBehavior };
  } catch {
    return DEFAULT_PREFS;
  }
}

function readRaw(): string | null {
  try {
    return localStorage.getItem(COMPOSER_PREFS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function getSnapshot(): ComposerPrefs {
  const raw = readRaw();
  if (raw === cachedRaw) return cached;
  cachedRaw = raw;
  cached = parsePrefs(raw);
  return cached;
}

export function readLocalComposerPrefs(): ComposerPrefs {
  return getSnapshot();
}

/**
 * 幂等同步运行中发送策略（用于后端偏好水合或跨模块对齐）：
 * 若当前值已一致则不写 localStorage 也不派发变更事件，避免死循环。
 */
export function syncRunningSendBehavior(behavior: RunningSendBehavior): void {
  const normalized = parseRunningSendBehavior(behavior);
  const current = getSnapshot();
  if (current.runningSendBehavior === normalized) return;
  writePrefs({ ...current, runningSendBehavior: normalized });
}

function emit(): void {
  for (const listener of listeners) listener();
}

function handleExternalPrefsChange(): void {
  cachedRaw = undefined;
  emit();
}

function handleStorageChange(event: StorageEvent): void {
  if (event.key !== null && event.key !== COMPOSER_PREFS_STORAGE_KEY) return;
  cachedRaw = undefined;
  emit();
}

function ensureWindowListeners(): void {
  if (windowListenersAttached || typeof window === "undefined") return;
  windowListenersAttached = true;
  window.addEventListener(COMPOSER_PREFS_CHANGED_EVENT, handleExternalPrefsChange);
  window.addEventListener("storage", handleStorageChange);
}

function maybeDetachWindowListeners(): void {
  if (!windowListenersAttached || listeners.size > 0 || typeof window === "undefined") return;
  windowListenersAttached = false;
  window.removeEventListener(COMPOSER_PREFS_CHANGED_EVENT, handleExternalPrefsChange);
  window.removeEventListener("storage", handleStorageChange);
}

function writePrefs(next: ComposerPrefs): void {
  const raw = JSON.stringify(next);
  try {
    localStorage.setItem(COMPOSER_PREFS_STORAGE_KEY, raw);
  } catch {
    /* private mode / quota */
  }
  cachedRaw = raw;
  cached = next;
  emit();
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent(COMPOSER_PREFS_CHANGED_EVENT, { detail: next }));
    } catch {
      /* synthetic / restricted window */
    }
  }
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  ensureWindowListeners();
  return () => {
    listeners.delete(onStoreChange);
    maybeDetachWindowListeners();
  };
}

export function useLocalComposerPrefs(): {
  sendKey: SendKey;
  fontSize: FontSize;
  runningSendBehavior: RunningSendBehavior;
  setSendKey: (sendKey: SendKey) => void;
  setFontSize: (fontSize: FontSize) => void;
  setRunningSendBehavior: (runningSendBehavior: RunningSendBehavior) => void;
} {
  const prefs = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_PREFS);
  const setSendKey = useCallback((sendKey: SendKey) => {
    writePrefs({ ...getSnapshot(), sendKey });
  }, []);
  const setFontSize = useCallback((fontSize: FontSize) => {
    writePrefs({ ...getSnapshot(), fontSize });
  }, []);
  const setRunningSendBehavior = useCallback((runningSendBehavior: RunningSendBehavior) => {
    writePrefs({ ...getSnapshot(), runningSendBehavior });
  }, []);
  return {
    sendKey: prefs.sendKey,
    fontSize: prefs.fontSize,
    runningSendBehavior: prefs.runningSendBehavior,
    setSendKey,
    setFontSize,
    setRunningSendBehavior,
  };
}
