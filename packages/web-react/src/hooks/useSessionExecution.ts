import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isRunningInDesktopApp } from "../lib/desktopClientEnv";
import type { AuthSession } from "../lib/types";
import { selectSessionDevice, sessionPreference, subscribeExecution } from "../lib/sessionExecution";
import { useDesktopExecutionEnv, type UseDesktopExecutionEnvResult } from "./useDesktopExecutionEnv";

export type SessionExecution = UseDesktopExecutionEnvResult & {
  sessionId: string;
  deviceId: string | null;
  canChange: () => boolean;
  startingLocal?: boolean;
  localMessage?: string;
};

export function useSessionExecution(
  auth: AuthSession | null, userId: string | undefined, sessionId: string, canChange: () => boolean,
): SessionExecution {
  const pref = useSyncExternalStore(subscribeExecution,
    () => sessionPreference(userId, sessionId), () => null);
  const deviceId = pref === "cloud" ? null : pref;
  // UA enables the startup gate, never the destination. Only an authenticated
  // native hint matched against this account's online devices may set the pin.
  const native = !!auth && !!userId && isRunningInDesktopApp() && /\bClarvyLocal\/1\b/.test(navigator.userAgent);
  const devices = useDesktopExecutionEnv(auth, {
    manageDevices: true, watchFocus: native || !!deviceId, lazy: !native && !deviceId,
  });
  const epoch = auth?.snapshot().epoch;
  const view = native && devices.nativeLocal?.account === userId ? devices.nativeLocal : undefined;
  const startingLocal = native && !pref && view?.state !== "paused";
  const waiting = startingLocal || Boolean(view?.device_id && view.device_id === deviceId);
  const [slow, setSlow] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const current = devices.devices.find(d => d.id === view?.device_id);
  const localReady = view?.state === "ready" && current?.online && current.routing_mode === "desktop" &&
    devices.localModeAvailable && !devices.killSwitch && !devices.loadFailed;
  useEffect(() => {
    setSlow(false);
    if (!waiting || localReady || view?.state === "folder") return;
    const timer = window.setTimeout(() => setSlow(true), 30_000);
    return () => window.clearTimeout(timer);
  }, [waiting, sessionId, userId, localReady, view?.state]);
  useEffect(() => {
    if (!startingLocal || !localReady || !auth || !userId || !sessionId || !current?.id ||
        epoch !== auth.snapshot().epoch || !canChange() || sessionPreference(userId, sessionId)) return;
    try {
      selectSessionDevice(userId, sessionId, current.id);
      setStorageError(false);
    } catch { setStorageError(true); }
    // canChange reads the socket ref. Its function identity is stable while
    // a turn finishes, so re-check on commits until this draft is pinned.
  });
  return useMemo<SessionExecution>(() => {
    const paired = devices.devices.find(d => d.id === deviceId);
    const usable = (d: typeof paired) => d?.online && d.routing_mode === "desktop" &&
      devices.localModeAvailable && !devices.killSwitch && !devices.loadFailed &&
      (d.id !== view?.device_id || view?.state === "ready");
    const localMessage = !waiting ? undefined
      : storageError ? "无法保存运行位置，请检查本地存储。"
      : startingLocal && localReady && !canChange() ? "当前任务结束后可使用本机。"
      : view?.state === "folder" ? "打开项目文件夹后，即可在这台电脑上工作。"
      : view?.state === "revoked" ? "这台电脑的授权已撤销，需在本机确认后恢复。"
      : view?.state === "limit" ? "设备数量已达上限，请先管理设备。"
      : view?.state === "paused" ? "已暂停本机服务。"
      : view?.state === "unavailable" || devices.killSwitch || (devices.loaded && !view) ? "当前服务器暂不支持自动本机连接。"
      : slow || devices.loadFailed || view?.state === "failed" ? "本机暂未连接，未切到云端。"
      : "正在准备本机工作区…";
    return {
      ...devices, nativeLocal: view, sessionId, deviceId, canChange, startingLocal, localMessage,
      executionEnv: deviceId || startingLocal ? "desktop" : "cloud",
      awaitingConfirmation: startingLocal || Boolean(deviceId && !usable(paired)),
      async switchExecutionEnv(next, requestedId) {
        if (!auth || !userId || auth.snapshot().epoch !== epoch || !canChange()) return null;
        const target = requestedId ? devices.devices.find(d => d.id === requestedId)
          : native ? current : devices.devices.length === 1 ? devices.onlineDevice : null;
        if (next === "desktop" && (!target?.id || !usable(target))) return null;
        const id = next === "desktop" ? target!.id : null;
        selectSessionDevice(userId, sessionId, id);
        return { ok: true, mode: next, device_id: id, has_device: devices.devices.length > 0 };
      },
    };
  }, [auth, userId, sessionId, canChange, epoch, deviceId, devices, native, view, startingLocal, waiting, slow, storageError, current]);
}
