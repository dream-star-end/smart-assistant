import { useEffect, useState } from "react";

export const DEVELOPER_MODE_STORAGE_KEY = "oc_developer_mode";
export const DEVELOPER_MODE_EVENT = "oc:developer-mode-changed";

export function isDeveloperModeEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setDeveloperModeEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (enabled) {
      window.localStorage.setItem(DEVELOPER_MODE_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(DEVELOPER_MODE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage write errors in restricted browsing contexts.
  }
  window.dispatchEvent(new CustomEvent(DEVELOPER_MODE_EVENT, { detail: { enabled } }));
}

export function useDeveloperMode(): [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(() => isDeveloperModeEnabled());

  useEffect(() => {
    const sync = () => setEnabled(isDeveloperModeEnabled());
    window.addEventListener(DEVELOPER_MODE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(DEVELOPER_MODE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  return [enabled, setDeveloperModeEnabled];
}
