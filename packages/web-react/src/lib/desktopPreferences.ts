import { useCallback, useEffect, useRef, useState } from "react";
import { DESKTOP_DEVICES_CHANGED_EVENT, isRunningInDesktopApp } from "./desktopClientEnv";

export interface DesktopPreferences {
  phase: string;
  message: string;
  signedIn: boolean;
  remoteAccess: boolean;
  autoLaunch: boolean;
  closeToTray: boolean;
  permissionMode: "default" | "bypassPermissions";
  folders: { id: string; name: string; available: boolean }[];
}

export type DesktopPreferenceAction =
  | "refresh" | "connect" | "pause" | "remote-on" | "remote-off"
  | "autostart-on" | "autostart-off" | "tray-on" | "tray-off"
  | "automatic" | "full-access" | "add-folder" | "diagnostics" | "servers" | "update" | "rebind"
  | { type: "remove-folder" | "relocate-folder"; id: string };

const EVENT = "clarvy:desktop-preferences";
type Receipt = { refresh?: boolean; request: string; scope?: string; state?: DesktopPreferences; error?: string };
const unavailable = "没能读取本机设置，请重试或检查桌面版更新。";

// Like other native actions, the product view has no preload or privileged IPC.
// Paths, device credentials and approval decisions never pass through this channel.
export function useDesktopPreferences(enabled: boolean) {
  const [state, setState] = useState<DesktopPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scope = useRef("");
  const pending = useRef("");
  const timer = useRef<number | undefined>(undefined);
  const run = useCallback((action: DesktopPreferenceAction) => {
    if (!enabled || !isRunningInDesktopApp() || pending.current) return;
    const request = crypto.randomUUID();
    const op = typeof action === "string" ? action : action.type;
    const params = new URLSearchParams({ request, op });
    if (op !== "refresh") params.set("scope", scope.current);
    if (typeof action === "object") params.set("folder", action.id);
    pending.current = request;
    setBusy(true);
    setError(null);
    const fail = () => {
      if (pending.current !== request) return;
      pending.current = "";
      setBusy(false);
      setError(unavailable);
    };
    timer.current = window.setTimeout(fail, op === "refresh" ? 8000 : 120000);
    try {
      window.open(`/__desktop/preferences?${params}`, "_blank");
    } catch {
      window.clearTimeout(timer.current);
      fail();
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setState(null);
      setError(null);
      setBusy(false);
      return;
    }
    const onReceipt = (event: Event) => {
      const receipt = (event as CustomEvent<Receipt>).detail;
      if (!pending.current || receipt?.request !== pending.current) return;
      pending.current = "";
      window.clearTimeout(timer.current);
      setBusy(false);
      if (receipt.refresh) {
        scope.current = "";
        setState(null);
        run("refresh");
        return;
      }
      if (receipt.scope && receipt.state && Array.isArray(receipt.state.folders)) {
        scope.current = receipt.scope;
        setState(receipt.state);
        setError(receipt.error || null);
      } else {
        scope.current = "";
        setState(null);
        setError(receipt.error || unavailable);
      }
    };
    const refresh = () => run("refresh");
    window.addEventListener(EVENT, onReceipt);
    window.addEventListener(DESKTOP_DEVICES_CHANGED_EVENT, refresh);
    refresh();
    return () => {
      window.removeEventListener(EVENT, onReceipt);
      window.removeEventListener(DESKTOP_DEVICES_CHANGED_EVENT, refresh);
      window.clearTimeout(timer.current);
      pending.current = "";
      scope.current = "";
    };
  }, [enabled, run]);
  return { state, busy, error, run };
}
