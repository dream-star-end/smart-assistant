// Preferences are private to this profile and account. Never infer an execution
// target from a user agent or from the last device the account enrolled.
//
// The server owns a session's environment (Session.executionDeviceId, see
// listSessions / PATCH /api/sessions/:id). This store is the optimistic cache
// the socket pool routes by: drafts live only here until their first message,
// and server values overwrite it on every list refresh.
import type { DesktopDeviceSummary } from "./api/desktopApi";

const key = (uid: string, sid: string) => JSON.stringify(["clarvy.execution.v1", uid, sid]);
const draftKey = (uid: string) => JSON.stringify(["clarvy.execution.draft.v1", uid]);
const changed = "clarvy:session-execution";
const PREF_CACHE_MAX_ENTRIES = 4096;

// In-memory mirror of localStorage session preferences to eliminate repeated
// synchronous localStorage.getItem + JSON.stringify calls on hot render/sidebar paths.
const prefCache = new Map<string, string | null>();
let cachedStorageRef: Storage | null = null;
let cachedStorageLength = -1;

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", () => {
    prefCache.clear();
    cachedStorageLength = -1;
  });
}

function prefCacheKey(uid: string, sid: string): string {
  return `${uid}\0${sid}`;
}

function getSyncedStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const storage = localStorage;
    const len = storage.length;
    if (typeof len !== "number") return null;
    if (cachedStorageRef !== storage || cachedStorageLength !== len) {
      prefCache.clear();
      cachedStorageRef = storage;
      cachedStorageLength = len;
    }
    return storage;
  } catch {
    return null;
  }
}

function updatePrefCache(uid: string, sid: string, value: string): void {
  try {
    const storage = localStorage;
    if (typeof storage.length !== "number") {
      prefCache.clear();
      cachedStorageRef = null;
      cachedStorageLength = -1;
      return;
    }
    if (cachedStorageRef !== storage) {
      prefCache.clear();
      cachedStorageRef = storage;
    }
    if (prefCache.size >= PREF_CACHE_MAX_ENTRIES) prefCache.clear();
    prefCache.set(prefCacheKey(uid, sid), value);
    cachedStorageLength = storage.length;
  } catch {
    prefCache.clear();
    cachedStorageRef = null;
    cachedStorageLength = -1;
  }
}

export function sessionPreference(uid: string | null | undefined, sid: string): string | null {
  if (!uid || !sid) return null;
  const storage = getSyncedStorage();
  if (!storage) {
    try {
      return localStorage.getItem(key(uid, sid)) || null;
    } catch {
      return null;
    }
  }
  const cacheKey = prefCacheKey(uid, sid);
  if (prefCache.has(cacheKey)) return prefCache.get(cacheKey)!;
  try {
    const value = storage.getItem(key(uid, sid)) || null;
    if (prefCache.size >= PREF_CACHE_MAX_ENTRIES) prefCache.clear();
    prefCache.set(cacheKey, value);
    return value;
  } catch {
    return null;
  }
}

// A deliberate cloud choice is distinct from a new, unassigned draft.
export function sessionDevice(uid: string | null | undefined, sid: string): string | null {
  const pref = sessionPreference(uid, sid);
  return pref === "cloud" ? null : pref;
}

export function selectSessionDevice(uid: string, sid: string, deviceId: string | null) {
  if (!uid || !sid) throw new Error("会话尚未就绪");
  const value = deviceId ?? "cloud";
  localStorage.setItem(key(uid, sid), value);
  updatePrefCache(uid, sid, value);
  window.dispatchEvent(new Event(changed));
}

export function subscribeExecution(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener("storage", listener);
  };
}

export type ServerSessionExecution = {
  id: string;
  executionDeviceId?: string | null;
  messageCount?: number;
};

/**
 * Server wins: a recorded device overwrites the local cache. A conversation the
 * server has no device for, but this profile ran locally (older clients only
 * kept it here, or the first-send PATCH was lost), is returned for upload.
 */
export function reconcileSessionExecution(
  uid: string,
  sessions: readonly ServerSessionExecution[],
): Array<{ id: string; deviceId: string }> {
  const uploads: Array<{ id: string; deviceId: string }> = [];
  let wrote = false;
  for (const s of sessions) {
    const local = sessionPreference(uid, s.id);
    if (s.executionDeviceId) {
      if (local === s.executionDeviceId) continue;
      try {
        localStorage.setItem(key(uid, s.id), s.executionDeviceId);
        updatePrefCache(uid, s.id, s.executionDeviceId);
        wrote = true;
      } catch {
        // Routing falls back to the in-memory owner; the next refresh retries.
      }
    } else if (local && local !== "cloud" && (s.messageCount ?? 0) > 0) {
      uploads.push({ id: s.id, deviceId: local });
    }
  }
  if (wrote) window.dispatchEvent(new Event(changed));
  return uploads;
}

/** Where the last new conversation was explicitly started (desktop default). */
export function lastDraftChoice(uid: string | null | undefined): "cloud" | "local" | null {
  if (!uid) return null;
  try {
    const v = localStorage.getItem(draftKey(uid));
    return v === "cloud" || v === "local" ? v : null;
  } catch {
    return null;
  }
}

export function rememberDraftChoice(uid: string, choice: "cloud" | "local") {
  try {
    localStorage.setItem(draftKey(uid), choice);
  } catch {
    // Only a default; the explicit choice for this draft is already saved.
  }
}

// "Continue in a new conversation": the next draft starts in this environment.
let handoff: { uid: string; deviceId: string | null } | null = null;

export function queueExecutionHandoff(uid: string, deviceId: string | null) {
  handoff = { uid, deviceId };
}

export function peekExecutionHandoff(uid: string | null | undefined) {
  return handoff && handoff.uid === uid ? handoff : null;
}

export function clearExecutionHandoff() {
  handoff = null;
}

// One-shot explicit "start in cloud" chosen from ProjectHome when a project's
// bound local device is offline/unavailable.
let projectCloudStart: { projectId: string; at: number } | null = null;

export function queueProjectCloudStart(projectId: string) {
  if (!projectId) return;
  projectCloudStart = { projectId, at: Date.now() };
}

export function peekProjectCloudStart(projectId: string | null | undefined): boolean {
  if (!projectId || !projectCloudStart) return false;
  if (Date.now() - projectCloudStart.at > 15_000) {
    projectCloudStart = null;
    return false;
  }
  return projectCloudStart.projectId === projectId;
}

export function clearProjectCloudStart() {
  projectCloudStart = null;
}

export function desktopPlatformLabel(platform: string): string {
  return platform === "macos" ? "macOS" : platform === "windows" ? "Windows"
    : platform === "linux" || platform === "sim" ? "Linux" : platform;
}

export function desktopDeviceName(device: Pick<DesktopDeviceSummary, "public_name" | "platform">): string {
  return device.public_name.trim() || `${desktopPlatformLabel(device.platform)} 电脑`;
}

const minute = 60_000;
/** 「刚刚活跃 / 3 分钟前活跃 / 2 天前活跃」，用于同名电脑消歧。 */
export function lastActiveLabel(iso: string | null, now = Date.now()): string | null {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const diff = Math.max(0, now - at);
  if (diff < minute) return "刚刚活跃";
  if (diff < 60 * minute) return `${Math.floor(diff / minute)} 分钟前活跃`;
  if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))} 小时前活跃`;
  return `${Math.floor(diff / (24 * 60 * minute))} 天前活跃`;
}

/** 只有确实重名时才给出「系统 · 最近活跃」副文案，不展示设备 ID。 */
export function deviceDisambiguation(
  device: DesktopDeviceSummary, all: readonly DesktopDeviceSummary[], now = Date.now(),
): string | null {
  const name = desktopDeviceName(device);
  if (!all.some(d => d.id !== device.id && desktopDeviceName(d) === name)) return null;
  const active = lastActiveLabel(device.last_seen_at ?? device.last_enrolled_at, now);
  return [desktopPlatformLabel(device.platform), active].filter(Boolean).join(" · ");
}
