import { useMemo, useSyncExternalStore } from "react";
import type { AuthSession } from "../lib/types";
import { selectSessionDevice, sessionDevice, subscribeExecution } from "../lib/sessionExecution";
import { useDesktopExecutionEnv, type UseDesktopExecutionEnvResult } from "./useDesktopExecutionEnv";

export type SessionExecution = UseDesktopExecutionEnvResult & {
  sessionId: string;
  deviceId: string | null;
  canChange: () => boolean;
};

export function useSessionExecution(
  auth: AuthSession | null, userId: string | undefined, sessionId: string, canChange: () => boolean,
): SessionExecution {
  const deviceId = useSyncExternalStore(subscribeExecution,
    () => sessionDevice(userId, sessionId), () => null);
  // Ordinary cloud visits never depend on the desktop API.
  const devices = useDesktopExecutionEnv(auth, {
    manageDevices: true, watchFocus: !!deviceId, lazy: !deviceId,
  });
  const epoch = auth?.snapshot().epoch;
  return useMemo<SessionExecution>(() => {
    const paired = devices.devices.find(d => d.id === deviceId);
    const usable = (d: typeof paired) => d?.online && d.routing_mode === "desktop" &&
      devices.localModeAvailable && !devices.killSwitch && !devices.loadFailed;
    return {
      ...devices, sessionId, deviceId, canChange,
      executionEnv: deviceId ? "desktop" : "cloud",
      awaitingConfirmation: Boolean(deviceId && !usable(paired)),
      async switchExecutionEnv(next, requestedId) {
        if (!auth || !userId || auth.snapshot().epoch !== epoch || !canChange()) return null;
        const target = requestedId ? devices.devices.find(d => d.id === requestedId) : devices.devices.length === 1 ? devices.onlineDevice : null;
        if (next === "desktop" && (!target?.id || !usable(target))) return null;
        const id = next === "desktop" ? target!.id : null;
        selectSessionDevice(userId, sessionId, id);
        return { ok: true, mode: next, device_id: id, has_device: devices.devices.length > 0 };
      },
    };
  }, [auth, userId, sessionId, canChange, epoch, deviceId, devices]);
}
