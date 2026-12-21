import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { ToastFn } from "../components/ui/Toast";
import {
  api,
  type DesktopDeviceSummary,
  type DesktopDevicesResponse,
  type DesktopRoutingModeResponse,
} from "../lib/api";
import {
  type ExecutionEnv,
  isModelIdRemotePool,
  pickRemotePoolFallbackModel,
} from "../lib/modelExecutionEnv";
import { isRunningInDesktopApp } from "../lib/desktopClientEnv";
import type { AuthSession, PublicModel } from "../lib/types";

export const EXECUTION_ENV_CHANGED_EVENT = "openclaude:execution-env-changed";

export interface ExecutionEnvChangedDetail {
  mode: ExecutionEnv;
  previousMode: ExecutionEnv;
  hasDevice: boolean;
  deviceId: string | null;
}

export interface DesktopExecutionEnvSnapshot {
  nativeLocal?: DesktopDevicesResponse["native_local"];
  routingMode: ExecutionEnv;
  /** 生效中的执行环境（killSwitch 熔断时强制回落为 cloud）。 */
  executionEnv: ExecutionEnv;
  devices: DesktopDeviceSummary[];
  onlineDevice: DesktopDeviceSummary | null;
  localModeAvailable: boolean;
  deviceLimit?: number;
  killSwitch: boolean;
  loading: boolean;
  switching: boolean;
  loaded: boolean;
  loadFailed: boolean;
}

export interface UseDesktopExecutionEnvResult extends DesktopExecutionEnvSnapshot {
  awaitingConfirmation: boolean;
  refresh: (opts?: { force?: boolean; silent?: boolean }) => Promise<DesktopDevicesResponse | null>;
  /**
   * 设备级：暂停 / 恢复某台电脑的本机服务（仅桌面端）。与单个对话的运行位置无关，
   * 后者见 useSessionExecution().switchExecutionEnv。
   */
  setDeviceRoutingMode: (next: ExecutionEnv, deviceId?: string) => Promise<DesktopRoutingModeResponse | null>;
}

const EMPTY_DEVICES: DesktopDeviceSummary[] = [];

const IDLE_SNAPSHOT: DesktopExecutionEnvSnapshot = Object.freeze({
  routingMode: "cloud",
  executionEnv: "cloud",
  devices: EMPTY_DEVICES,
  onlineDevice: null,
  localModeAvailable: false,
  killSwitch: false,
  loading: false,
  switching: false,
  loaded: false,
  loadFailed: false,
});

const authIds = new WeakMap<AuthSession, number>();
let nextAuthId = 1;

function scopeKeyFor(auth: AuthSession | null): string | null {
  if (!auth) return null;
  let id = authIds.get(auth);
  if (id === undefined) {
    id = nextAuthId++;
    authIds.set(auth, id);
  }
  return `${id}:${auth.snapshot().epoch}`;
}

let storeScopeKey: string | null = null;
let storeSnapshot: DesktopExecutionEnvSnapshot = IDLE_SNAPSHOT;
let inflightLoad: { scopeKey: string; promise: Promise<DesktopDevicesResponse | null> } | null = null;
let lastFetchedAt = 0;
let revision = 0;
// A shell notification may land before the routing POST resolves. Coalesce
// such reads behind that write, without replaying them into another account.
let refreshAfterWrite: number | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function buildSnapshot(partial: {
  nativeLocal?: DesktopDevicesResponse["native_local"];
  routingMode: ExecutionEnv;
  devices: DesktopDeviceSummary[];
  localModeAvailable: boolean;
  deviceLimit?: number;
  killSwitch: boolean;
  loading: boolean;
  switching: boolean;
  loaded: boolean;
  loadFailed?: boolean;
}): DesktopExecutionEnvSnapshot {
  const onlineDevice = partial.devices.find((device) => device.online) ?? null;
  const executionEnv: ExecutionEnv = partial.killSwitch ? "cloud" : partial.routingMode;
  return {
    ...(partial.nativeLocal ? { nativeLocal: partial.nativeLocal } : {}),
    routingMode: partial.routingMode,
    executionEnv,
    devices: partial.devices,
    onlineDevice,
    localModeAvailable: partial.localModeAvailable,
    deviceLimit: partial.deviceLimit,
    killSwitch: partial.killSwitch,
    loading: partial.loading,
    switching: partial.switching,
    loaded: partial.loaded,
    loadFailed: partial.loadFailed === true,
  };
}

function updateStore(next: DesktopExecutionEnvSnapshot): void {
  storeSnapshot = next;
  emit();
}

const noopSubscribe = () => () => {};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 退出登录 / 切换账号时清空共享桌面执行环境缓存，避免跨账号串态。 */
export function clearDesktopExecutionEnvStore(): void {
  storeScopeKey = null;
  revision++;
  storeSnapshot = IDLE_SNAPSHOT;
  inflightLoad = null;
  lastFetchedAt = 0;
  emit();
}

/** 单测复位共享 store。 */
export function resetDesktopExecutionEnvStoreForTest(): void {
  clearDesktopExecutionEnvStore();
}

function ensureScope(scopeKey: string): void {
  if (storeScopeKey === scopeKey) return;
  storeScopeKey = scopeKey;
  revision++;
  storeSnapshot = IDLE_SNAPSHOT;
  inflightLoad = null;
  lastFetchedAt = 0;
}

const REFRESH_STALE_MS = 15_000;

function fetchDesktopDevices(
  auth: AuthSession,
  opts?: { force?: boolean; silent?: boolean },
): Promise<DesktopDevicesResponse | null> {
  const scopeKey = scopeKeyFor(auth);
  if (!scopeKey) return Promise.resolve(null);
  const startEpoch = auth.snapshot().epoch;
  ensureScope(scopeKey);

  const force = opts?.force === true;
  const silent = opts?.silent === true;
  if (storeSnapshot.switching) {
    if (force) refreshAfterWrite = revision;
    return Promise.resolve(null);
  }
  if (!force && inflightLoad && inflightLoad.scopeKey === scopeKey) {
    return inflightLoad.promise;
  }
  if (
    !force &&
    storeSnapshot.loaded &&
    Date.now() - lastFetchedAt < REFRESH_STALE_MS
  ) {
    return Promise.resolve({
      local_mode_available: storeSnapshot.localModeAvailable,
      device_limit: storeSnapshot.deviceLimit,
      kill_switch: storeSnapshot.killSwitch,
      native_local: storeSnapshot.nativeLocal,
      active_routing_mode: storeSnapshot.routingMode,
      devices: storeSnapshot.devices,
    });
  }

  const request = ++revision;
  if (!silent) {
    updateStore(
      buildSnapshot({
        ...storeSnapshot,
        loading: true,
      }),
    );
  }

  const req = api
    .getDesktopDevices(auth)
    .then((res) => {
      if (revision !== request || storeScopeKey !== scopeKey || auth.snapshot().epoch !== startEpoch) {
        return null;
      }
      lastFetchedAt = Date.now();
      updateStore(
        buildSnapshot({
          nativeLocal: res.native_local,
          routingMode: res.active_routing_mode,
          devices: res.devices,
          localModeAvailable: res.local_mode_available,
          deviceLimit: res.device_limit,
          killSwitch: res.kill_switch,
          loading: false,
          switching: storeSnapshot.switching,
          loaded: true,
        }),
      );
      return res;
    })
    .catch(() => {
      if (revision === request && storeScopeKey === scopeKey && auth.snapshot().epoch === startEpoch) {
        updateStore(
          buildSnapshot({
            ...storeSnapshot,
            loading: false,
            loadFailed: true,
          }),
        );
      }
      return null;
    })
    .finally(() => {
      if (inflightLoad?.promise === req) {
        inflightLoad = null;
      }
    });

  inflightLoad = { scopeKey, promise: req };
  return req;
}

async function performSwitchExecutionEnv(
  auth: AuthSession,
  next: ExecutionEnv,
  deviceId?: string,
): Promise<DesktopRoutingModeResponse | null> {
  const scopeKey = scopeKeyFor(auth);
  if (!scopeKey) return null;
  const startEpoch = auth.snapshot().epoch;
  ensureScope(scopeKey);

  if (storeSnapshot.switching) return null;
  if (next === "desktop" && (!storeSnapshot.onlineDevice || storeSnapshot.killSwitch ||
      !storeSnapshot.localModeAvailable || storeSnapshot.loadFailed)) return null;
  if (!deviceId && storeSnapshot.devices.length > 1) return null;
  if (deviceId && !storeSnapshot.devices.some(d => d.id === deviceId && (next === "cloud" || d.online))) return null;
  // A GET issued before this write cannot restore the previous routing mode.
  const request = ++revision;
  inflightLoad = null;
  const previousMode = storeSnapshot.devices.find(d => d.id === deviceId)?.routing_mode
    ?? storeSnapshot.routingMode;
  updateStore(
    buildSnapshot({
      ...storeSnapshot,
      switching: true,
      loading: false,
    }),
  );

  try {
    const res = deviceId ? await api.setDesktopRoutingMode(auth, next, deviceId)
      : await api.setDesktopRoutingMode(auth, next);
    if (deviceId && res.device_id !== deviceId) throw new Error("设备已变更，请刷新列表");
    if (revision !== request || storeScopeKey !== scopeKey || auth.snapshot().epoch !== startEpoch) {
      return null;
    }
    const nextMode: ExecutionEnv = res.mode;
    const devices = storeSnapshot.devices.map(d => !res.device_id || d.id === res.device_id
      ? { ...d, routing_mode: nextMode } : d);
    lastFetchedAt = Date.now();
    updateStore(
      buildSnapshot({
        ...storeSnapshot,
        routingMode: devices.some(d => d.routing_mode === "desktop") ? "desktop" : "cloud",
        loadFailed: false,
        devices,
        switching: false,
        loaded: true,
      }),
    );

    if (typeof window !== "undefined") {
      const detail: ExecutionEnvChangedDetail = {
        mode: nextMode,
        previousMode,
        hasDevice: res.has_device,
        deviceId: res.device_id ?? null,
      };
      window.dispatchEvent(new CustomEvent<ExecutionEnvChangedDetail>(EXECUTION_ENV_CHANGED_EVENT, { detail }));
    }
    return res;
  } catch (err) {
    if (revision !== request || storeScopeKey !== scopeKey || auth.snapshot().epoch !== startEpoch) return null;
    updateStore(buildSnapshot({ ...storeSnapshot, switching: false }));
    throw err;
  } finally {
    if (refreshAfterWrite === request) {
      refreshAfterWrite = null;
      if (revision === request && storeScopeKey === scopeKey && auth.snapshot().epoch === startEpoch) {
        void fetchDesktopDevices(auth, { force: true, silent: true });
      }
    }
  }
}

/** 只读当前账号已加载的电脑列表（侧栏等展示用），不发起请求。 */
export function useKnownDesktopDevices(): Pick<DesktopExecutionEnvSnapshot, "devices" | "loaded" | "localModeAvailable"> {
  return useSyncExternalStore(subscribe, () => storeSnapshot, () => IDLE_SNAPSHOT);
}

/**
 * 共享电脑列表与设备级状态 Hook：同步输入区「＋ → 运行环境」、模型选择器、侧栏与设置页 DesktopDevicesSection。
 * 单个对话的运行位置由 useSessionExecution 管理。
 */
export function useDesktopExecutionEnv(
  auth: AuthSession | null,
  options?: { enabled?: boolean; manageDevices?: boolean; watchFocus?: boolean; lazy?: boolean },
): UseDesktopExecutionEnvResult {
  const desktop = isRunningInDesktopApp();
  const enabled = options?.enabled !== false && Boolean(auth) && (desktop || options?.manageDevices === true);
  const scopeKey = enabled ? scopeKeyFor(auth) : null;

  const snapshot = useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    () => {
      if (!scopeKey || storeScopeKey !== scopeKey) return IDLE_SNAPSHOT;
      return storeSnapshot;
    },
    () => IDLE_SNAPSHOT,
  );

  useEffect(() => {
    if (!enabled || !auth || !scopeKey || options?.lazy) return;
    if (storeScopeKey !== scopeKey || (!storeSnapshot.loaded && !inflightLoad)) {
      void fetchDesktopDevices(auth, { force: false });
    }
  }, [auth, enabled, scopeKey, options?.lazy]);

  const refresh = useCallback(
    (opts?: { force?: boolean; silent?: boolean }) => {
      if (!auth || !enabled || scopeKeyFor(auth) !== scopeKey) return Promise.resolve(null);
      return fetchDesktopDevices(auth, { force: opts?.force ?? true, silent: opts?.silent });
    },
    [auth, enabled, scopeKey],
  );

  useEffect(() => {
    if (!options?.watchFocus || !enabled) return;
    const refreshOnReturn = () => void refresh({ force: true, silent: true });
    window.addEventListener("focus", refreshOnReturn);
    window.addEventListener("online", refreshOnReturn);
    window.addEventListener("clarvy:devices-changed", refreshOnReturn);
    return () => {
      window.removeEventListener("focus", refreshOnReturn);
      window.removeEventListener("online", refreshOnReturn);
      window.removeEventListener("clarvy:devices-changed", refreshOnReturn);
    };
  }, [enabled, options?.watchFocus, refresh]);

  const setDeviceRoutingMode = useCallback(
    (next: ExecutionEnv, deviceId?: string) => {
      if (!auth || !desktop || !enabled || scopeKeyFor(auth) !== scopeKey) return Promise.resolve(null);
      return performSwitchExecutionEnv(auth, next, deviceId);
    },
    [auth, desktop, enabled, scopeKey],
  );

  return useMemo<UseDesktopExecutionEnvResult>(() => ({
    ...snapshot,
    executionEnv: desktop ? snapshot.executionEnv : "cloud",
    awaitingConfirmation: desktop && enabled && (!snapshot.loaded || snapshot.loadFailed),
    refresh,
    setDeviceRoutingMode,
  }), [snapshot, desktop, enabled, refresh, setDeviceRoutingMode]);
}

export interface DesktopModelAutoAdaptInput {
  executionEnv: ExecutionEnv;
  models: readonly PublicModel[];
  setModelId: Dispatch<SetStateAction<string | undefined>>;
  toast: ToastFn;
}

/**
 * A desktop-only projection, not a user model selection. Never persist it to
 * the shared session or replace an unavailable model with an unrelated one.
 */
export function useDesktopModelAutoAdapt({
  executionEnv,
  models,
  setModelId,
  toast,
}: DesktopModelAutoAdaptInput) {
  const lastAdaptTargetRef = useRef<string | null>(null);

  const applyFallback = useCallback(
    (fallback: PublicModel, sid: string | undefined) => {
      const adaptKey = `${sid ?? "__draft__"}:${fallback.id}`;
      setModelId(fallback.id);
      if (lastAdaptTargetRef.current === adaptKey) return;
      lastAdaptTargetRef.current = adaptKey;
      const displayName =
        typeof fallback.display_name === "string" && fallback.display_name.trim()
          ? fallback.display_name.trim()
          : fallback.id;
      toast(`在本机运行，已换用同系列的「${displayName}」`, "info");
    },
    [
      setModelId,
      toast,
    ],
  );

  const applyResolvedForEnv = useCallback(
    (candidateId: string | undefined, sid: string | undefined): boolean => {
      if (!candidateId) {
        setModelId(undefined);
        return false;
      }
      if (executionEnv !== "desktop" || isModelIdRemotePool(candidateId, models)) {
        setModelId(candidateId);
        return false;
      }
      const fallback = pickRemotePoolFallbackModel(candidateId, models);
      if (!fallback) {
        // No same-family model runs locally. Keep the user's choice visible:
        // the composer marks it "该模型仅在云端可用" next to the model button
        // and the send guard holds the message, so nothing reaches the computer.
        setModelId(candidateId);
        return false;
      }
      applyFallback(fallback, sid);
      return true;
    },
    [applyFallback, executionEnv, models, setModelId],
  );

  useEffect(() => {
    if (executionEnv !== "desktop") lastAdaptTargetRef.current = null;
  }, [executionEnv]);

  return { applyResolvedForEnv };
}
