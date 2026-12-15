// Preferences are private to this profile and account. Never infer an execution
// target from a user agent or from the last device the account enrolled.
const key = (uid: string, sid: string) => JSON.stringify(["clarvy.execution.v1", uid, sid]);
const changed = "clarvy:session-execution";

export function sessionDevice(uid: string | null | undefined, sid: string): string | null {
  if (!uid || !sid) return null;
  try {
    return localStorage.getItem(key(uid, sid)) || null;
  } catch {
    return null;
  }
}

export function selectSessionDevice(uid: string, sid: string, deviceId: string | null) {
  if (!uid || !sid) throw new Error("会话尚未就绪");
  if (deviceId) localStorage.setItem(key(uid, sid), deviceId);
  else localStorage.removeItem(key(uid, sid));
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
