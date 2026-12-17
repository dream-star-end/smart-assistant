// Preferences are private to this profile and account. Never infer an execution
// target from a user agent or from the last device the account enrolled.
const key = (uid: string, sid: string) => JSON.stringify(["clarvy.execution.v1", uid, sid]);
const changed = "clarvy:session-execution";

export function sessionPreference(uid: string | null | undefined, sid: string): string | null {
  if (!uid || !sid) return null;
  try {
    return localStorage.getItem(key(uid, sid)) || null;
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
  localStorage.setItem(key(uid, sid), deviceId ?? "cloud");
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
