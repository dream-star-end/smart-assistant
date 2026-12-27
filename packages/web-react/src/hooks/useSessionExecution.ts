import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { DesktopDeviceSummary, DesktopRoutingModeResponse } from "../lib/api";
import type { ExecutionEnv } from "../lib/modelExecutionEnv";
import { isRunningInDesktopApp, supportsDesktopComputerUse } from "../lib/desktopClientEnv";
import type { AuthSession } from "../lib/types";
import {
  clearExecutionHandoff,
  clearProjectCloudStart,
  lastDraftChoice,
  peekExecutionHandoff,
  peekProjectCloudStart,
  rememberDraftChoice,
  selectSessionDevice,
  sessionPreference,
  subscribeExecution,
} from "../lib/sessionExecution";
import { useDesktopExecutionEnv, type UseDesktopExecutionEnvResult } from "./useDesktopExecutionEnv";

export type SessionExecution = UseDesktopExecutionEnvResult & {
  sessionId: string;
  deviceId: string | null;
  /** 尚未发出首条消息的新对话：可自由切换。已有对话锁定运行位置，只能新建对话继续。 */
  draft: boolean;
  canChange: () => boolean;
  /** 设备当前可以接收本账号的对话（在线、本机服务开启、无维护）。 */
  deviceUsable: (device: DesktopDeviceSummary | undefined) => boolean;
  /** 选中设备不可用时的说明；undefined = 无需提示。 */
  localMessage?: string;
  /** 本机启动等待与当前对话选中了哪台电脑无关。 */
  localStartupTimedOut: boolean;
  /** 本对话的运行位置（仅新对话可改；已有对话返回 null）。 */
  switchExecutionEnv: (next: ExecutionEnv, deviceId?: string) => Promise<DesktopRoutingModeResponse | null>;
};

export type SessionExecutionOptions = {
  /** 新草稿才应用默认运行位置；已有对话保持服务端记录的环境。 */
  draft?: boolean;
  /** 草稿所属项目：项目已绑定某台电脑上的文件夹时默认在那台电脑运行。 */
  projectId?: string | null;
};

// The shell sends edge-triggered notifications, not a durable stream. A GET
// can capture "starting" just before readiness, including before a draft has
// picked a device. Re-read only during that transition, never on a steady PC.
function useLocalStartupDeadline(
  pendingId: string | null, refresh: UseDesktopExecutionEnvResult["refresh"],
) {
  const [expired, setExpired] = useState<string | null>(null);
  useEffect(() => {
    setExpired(null);
    if (!pendingId) return;
    let checking = false;
    const timers = [1_000, 3_000, 7_000, 15_000, 30_000].map(ms => window.setTimeout(() => {
      if (ms === 30_000) setExpired(pendingId);
      if (checking) return;
      checking = true;
      void refresh({ force: true, silent: true }).finally(() => { checking = false; });
    }, ms));
    return () => { for (const timer of timers) window.clearTimeout(timer); };
  }, [pendingId, refresh]);
  return pendingId !== null && expired === pendingId;
}

export function useSessionExecution(
  auth: AuthSession | null, userId: string | undefined, sessionId: string, canChange: () => boolean,
  opts: SessionExecutionOptions = {},
): SessionExecution {
  const draft = opts.draft === true;
  const projectId = opts.projectId ?? null;
  const pref = useSyncExternalStore(subscribeExecution,
    () => sessionPreference(userId, sessionId), () => null);
  const deviceId = pref === "cloud" ? null : pref;
  // UA enables the native default, never the destination. Only an authenticated
  // native hint matched against this account's online devices may set the pin.
  const native = !!auth && !!userId && isRunningInDesktopApp() && /\bClarvyLocal\/1\b/.test(navigator.userAgent);
  const devices = useDesktopExecutionEnv(auth, { manageDevices: true, watchFocus: native || !!deviceId || !!projectId });
  const epoch = auth?.snapshot().epoch;
  const view = native && devices.nativeLocal?.account === userId ? devices.nativeLocal : undefined;
  const current = devices.devices.find(d => d.id === view?.device_id);
  const usable = (d: DesktopDeviceSummary | undefined) => Boolean(d?.online && d.routing_mode === "desktop" &&
    devices.localModeAvailable && !devices.killSwitch && !devices.loadFailed &&
    (d.id !== view?.device_id || view?.state === "ready"));
  const handoff = draft && !pref ? peekExecutionHandoff(userId) : null;
  const projectCloudOverride = draft && !pref && peekProjectCloudStart(projectId);
  // Unbound (cloud) projects must not run in the last unrelated local folder.
  // Conversely a bound project cannot silently fall back while the PC is
  // offline, while device metadata is loading, or before its draft is pinned.
  const defaultTarget = !draft || pref ? undefined
    : handoff ? handoff.deviceId
    : projectCloudOverride ? null
    : projectId ? pickProjectDevice(devices.devices, projectId, view?.device_id, usable)?.id
    : native && usable(current) && lastDraftChoice(userId) !== "cloud" ? current!.id : undefined;
  const resolvingProject = Boolean(auth && draft && projectId && !pref && !handoff && !projectCloudOverride &&
    (!devices.loaded || defaultTarget));
  const paired = devices.devices.find(d => d.id === deviceId);
  const pairedUsable = usable(paired);
  const here = Boolean(deviceId && deviceId === view?.device_id);
  const pending = view?.state === "starting" && devices.localModeAvailable && !devices.killSwitch;
  const slow = useLocalStartupDeadline(pending ? view.device_id ?? "unbound" : null, devices.refresh);
  const [storageError, setStorageError] = useState(false);
  useEffect(() => {
    if (defaultTarget === undefined || !auth || !userId || !sessionId ||
        epoch !== auth.snapshot().epoch || !canChange() || sessionPreference(userId, sessionId)) return;
    try {
      selectSessionDevice(userId, sessionId, defaultTarget);
      if (handoff) clearExecutionHandoff();
      if (projectCloudOverride) clearProjectCloudStart();
      setStorageError(false);
    } catch { setStorageError(true); }
    // canChange reads the socket ref. Its function identity is stable while
    // a turn finishes, so re-check on commits until this draft is pinned.
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: usable only closes over devices and view, both listed
  return useMemo<SessionExecution>(() => {
    const name = paired ? (paired.id === view?.device_id ? "这台电脑" : paired.public_name.trim() || "该电脑") : "";
    const unavailable = devices.killSwitch || (devices.loaded && !devices.loadFailed && !devices.localModeAvailable);
    const localMessage = storageError ? "无法保存运行位置，请检查浏览器存储设置。"
      : resolvingProject && devices.loadFailed ? "暂时无法确认项目的运行位置，请重试或明确选择云端。"
      : resolvingProject ? "正在确认项目的运行位置…"
      : !deviceId || pairedUsable ? undefined
      : unavailable ? "本机执行临时维护中，消息不会自动发往云端。"
      : here && view?.state !== "ready" ? (
        view?.state === "folder" ? (supportsDesktopComputerUse()
          ? "请先在「设置 → 我的电脑」启用这台电脑。"
          : "选择项目文件夹后，即可在这台电脑上工作。")
        : view?.state === "revoked" ? "这台电脑的授权已撤销，请在桌面端重新确认。"
        : view?.state === "limit" ? "电脑数量已达上限，请先在「我的电脑」中移除不用的设备。"
        : view?.state === "paused" ? "本机服务已暂停。"
        : view?.state === "unavailable" ? "本机执行临时维护中，消息不会自动发往云端。"
        : devices.loadFailed ? "暂时无法获取电脑状态。"
        : slow ? "本机启动超时，请检查连接。消息不会自动发往云端。"
        : view?.state === "starting" ? "正在连接本机…"
        : "本机暂未连接，消息不会自动发往云端。")
      : devices.loadFailed ? "暂时无法获取电脑状态。"
      : !devices.loaded ? "正在确认电脑状态…"
      : !paired ? "原来的电脑已解绑，这个对话无法继续在那台电脑上运行。"
      : paired.local_only ? `「${name}」仅限该电脑使用。`
      : paired.routing_mode === "cloud" ? `「${name}」已暂停本机服务。`
      : !paired.online ? `「${name}」当前离线，消息不会自动发往云端。`
      : "暂时无法确认电脑状态。";
    return {
      ...devices, nativeLocal: view, sessionId, deviceId, draft, canChange, localMessage,
      deviceUsable: usable, localStartupTimedOut: slow,
      executionEnv: deviceId ? "desktop" : "cloud",
      awaitingConfirmation: resolvingProject || Boolean(deviceId && !pairedUsable),
      async switchExecutionEnv(next, requestedId) {
        // Existing conversations keep their environment; the UI offers a new
        // conversation in the other place instead of moving this one.
        if (!auth || !userId || auth.snapshot().epoch !== epoch || !draft || !canChange()) return null;
        const target = next === "cloud" ? undefined : requestedId ? devices.devices.find(d => d.id === requestedId)
          : native ? current : devices.devices.length === 1 ? devices.onlineDevice ?? undefined : undefined;
        if (next === "desktop" && !usable(target)) return null;
        const id = target?.id ?? null;
        selectSessionDevice(userId, sessionId, id);
        if (native && (!id || id === view?.device_id)) rememberDraftChoice(userId, id ? "local" : "cloud");
        return { ok: true, mode: next, device_id: id, has_device: devices.devices.length > 0 };
      },
    };
  }, [auth, userId, sessionId, canChange, epoch, deviceId, draft, devices, native, view, current, paired,
    pairedUsable, here, slow, storageError, resolvingProject]);
}

function pickProjectDevice(
  devices: readonly DesktopDeviceSummary[], projectId: string, hereId: string | null | undefined,
  usable: (d: DesktopDeviceSummary | undefined) => boolean,
) {
  const bound = devices.filter(d => d.project_roots.some(r => r.project_id === projectId));
  if (bound.length === 0) return undefined;
  const usableBound = bound.filter(usable);
  if (usableBound.length > 0) {
    return usableBound.find(d => d.id === hereId) ?? usableBound[0];
  }
  // Never silently fall back to cloud when a project is bound to a local folder
  // and its computer(s) are offline/paused/unavailable.
  return bound.find(d => d.id === hereId) ?? bound[0];
}
