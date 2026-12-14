import { normalizeServiceTierForModel, type ServiceTier } from "@openclaude/protocol/serviceTiers";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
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
import { writeSessionServiceTier } from "../lib/sessionServiceTier";
import type { AuthSession, PublicModel, Session } from "../lib/types";
import type { UseChatSocket } from "./useChatSocket";

export const EXECUTION_ENV_CHANGED_EVENT = "openclaude:execution-env-changed";

export interface ExecutionEnvChangedDetail {
  mode: ExecutionEnv;
  previousMode: ExecutionEnv;
  hasDevice: boolean;
  deviceId: string | null;
}

export interface DesktopExecutionEnvSnapshot {
  routingMode: ExecutionEnv;
  /** 生效中的执行环境（killSwitch 熔断时强制回落为 cloud）。 */
  executionEnv: ExecutionEnv;
  devices: DesktopDeviceSummary[];
  onlineDevice: DesktopDeviceSummary | null;
  localModeAvailable: boolean;
  killSwitch: boolean;
  loading: boolean;
  switching: boolean;
  loaded: boolean;
}

export interface UseDesktopExecutionEnvResult extends DesktopExecutionEnvSnapshot {
  refresh: (opts?: { force?: boolean; silent?: boolean }) => Promise<DesktopDevicesResponse | null>;
  switchExecutionEnv: (next: ExecutionEnv) => Promise<DesktopRoutingModeResponse | null>;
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
let dispatchingOwnEvent = false;
let windowListenerBound = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function buildSnapshot(partial: {
  routingMode: ExecutionEnv;
  devices: DesktopDeviceSummary[];
  localModeAvailable: boolean;
  killSwitch: boolean;
  loading: boolean;
  switching: boolean;
  loaded: boolean;
}): DesktopExecutionEnvSnapshot {
  const onlineDevice = partial.devices.find((device) => device.online) ?? null;
  const executionEnv: ExecutionEnv = partial.killSwitch ? "cloud" : partial.routingMode;
  return {
    routingMode: partial.routingMode,
    executionEnv,
    devices: partial.devices,
    onlineDevice,
    localModeAvailable: partial.localModeAvailable,
    killSwitch: partial.killSwitch,
    loading: partial.loading,
    switching: partial.switching,
    loaded: partial.loaded,
  };
}

function updateStore(next: DesktopExecutionEnvSnapshot): void {
  storeSnapshot = next;
  emit();
}

function handleExternalEnvChanged(event: Event): void {
  if (dispatchingOwnEvent) return;
  const detail = (event as CustomEvent<Partial<ExecutionEnvChangedDetail>>).detail;
  if (!detail || (detail.mode !== "desktop" && detail.mode !== "cloud")) return;
  if (!storeScopeKey) return;
  const nextMode = detail.mode;
  if (storeSnapshot.routingMode === nextMode) return;
  updateStore(
    buildSnapshot({
      ...storeSnapshot,
      routingMode: nextMode,
      devices: storeSnapshot.devices.map((device) => ({ ...device, routing_mode: nextMode })),
    }),
  );
}

function ensureWindowListener(): void {
  if (windowListenerBound || typeof window === "undefined") return;
  windowListenerBound = true;
  window.addEventListener(EXECUTION_ENV_CHANGED_EVENT, handleExternalEnvChanged);
}

function subscribe(listener: () => void): () => void {
  ensureWindowListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 退出登录 / 切换账号时清空共享桌面执行环境缓存，避免跨账号串态。 */
export function clearDesktopExecutionEnvStore(): void {
  storeScopeKey = null;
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
      kill_switch: storeSnapshot.killSwitch,
      active_routing_mode: storeSnapshot.routingMode,
      devices: storeSnapshot.devices,
    });
  }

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
      if (storeScopeKey !== scopeKey || auth.snapshot().epoch !== startEpoch) {
        return null;
      }
      lastFetchedAt = Date.now();
      updateStore(
        buildSnapshot({
          routingMode: res.active_routing_mode,
          devices: res.devices,
          localModeAvailable: res.local_mode_available,
          killSwitch: res.kill_switch,
          loading: false,
          switching: storeSnapshot.switching,
          loaded: true,
        }),
      );
      return res;
    })
    .catch(() => {
      if (storeScopeKey === scopeKey && auth.snapshot().epoch === startEpoch && storeSnapshot.loading) {
        updateStore(
          buildSnapshot({
            ...storeSnapshot,
            loading: false,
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
): Promise<DesktopRoutingModeResponse | null> {
  const scopeKey = scopeKeyFor(auth);
  if (!scopeKey) return null;
  const startEpoch = auth.snapshot().epoch;
  ensureScope(scopeKey);

  const previousMode = storeSnapshot.routingMode;
  updateStore(
    buildSnapshot({
      ...storeSnapshot,
      switching: true,
    }),
  );

  try {
    const res = await api.setDesktopRoutingMode(auth, next);
    if (storeScopeKey !== scopeKey || auth.snapshot().epoch !== startEpoch) {
      return res;
    }
    const nextMode: ExecutionEnv = res.mode;
    lastFetchedAt = Date.now();
    updateStore(
      buildSnapshot({
        ...storeSnapshot,
        routingMode: nextMode,
        devices: storeSnapshot.devices.map((device) => ({
          ...device,
          routing_mode: nextMode,
        })),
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
      dispatchingOwnEvent = true;
      try {
        window.dispatchEvent(new CustomEvent<ExecutionEnvChangedDetail>(EXECUTION_ENV_CHANGED_EVENT, { detail }));
      } finally {
        dispatchingOwnEvent = false;
      }
    }
    return res;
  } catch (err) {
    if (storeScopeKey === scopeKey && auth.snapshot().epoch === startEpoch) {
      updateStore(
        buildSnapshot({
          ...storeSnapshot,
          switching: false,
        }),
      );
    }
    throw err;
  }
}

/**
 * 共享执行环境状态 Hook（本机桌面 vs 云端容器）：
 * 统一同步输入区切换器、模型选择器、设置页 DesktopDevicesSection 与断线横幅 ConnectionStatusBanner。
 */
export function useDesktopExecutionEnv(
  auth: AuthSession | null,
  options?: { enabled?: boolean },
): UseDesktopExecutionEnvResult {
  const enabled = options?.enabled !== false && Boolean(auth);
  const scopeKey = enabled ? scopeKeyFor(auth) : null;

  const snapshot = useSyncExternalStore(
    subscribe,
    () => {
      if (!scopeKey || storeScopeKey !== scopeKey) return IDLE_SNAPSHOT;
      return storeSnapshot;
    },
    () => IDLE_SNAPSHOT,
  );

  useEffect(() => {
    if (!enabled || !auth || !scopeKey) return;
    if (storeScopeKey !== scopeKey || (!storeSnapshot.loaded && !inflightLoad)) {
      void fetchDesktopDevices(auth, { force: false });
    }
  }, [auth, enabled, scopeKey]);

  const refresh = useCallback(
    (opts?: { force?: boolean; silent?: boolean }) => {
      if (!auth) return Promise.resolve(null);
      return fetchDesktopDevices(auth, { force: opts?.force ?? true, silent: opts?.silent });
    },
    [auth],
  );

  const switchExecutionEnv = useCallback(
    (next: ExecutionEnv) => {
      if (!auth) return Promise.resolve(null);
      return performSwitchExecutionEnv(auth, next);
    },
    [auth],
  );

  return {
    ...snapshot,
    refresh,
    switchExecutionEnv,
  };
}

export interface DesktopModelAutoAdaptInput {
  demo: boolean;
  executionEnv: ExecutionEnv;
  activeId: string | undefined;
  modelId: string | undefined;
  models: readonly PublicModel[];
  serviceTier: ServiceTier | null;
  setServiceTier?: (tier: ServiceTier | null) => void;
  setModelId: Dispatch<SetStateAction<string | undefined>>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  sockRef: RefObject<UseChatSocket | null>;
  queueModelPatch: (sessId: string, modelId: string) => void;
  toast: ToastFn;
  onDraftAdapted: () => void;
}

/**
 * 本机执行环境模型自动适配（从 useSessionModelAndCollab 抽离以保持文件与复杂度在基线内）：
 * 当处于 `desktop` 模式且目标/当前模型不在远程服务池时，自动同族回落并同步会话/WS/Toast。
 */
export function useDesktopModelAutoAdapt({
  demo,
  executionEnv,
  activeId,
  modelId,
  models,
  serviceTier,
  setServiceTier,
  setModelId,
  setSessions,
  sockRef,
  queueModelPatch,
  toast,
  onDraftAdapted,
}: DesktopModelAutoAdaptInput) {
  const lastAdaptTargetRef = useRef<string | null>(null);

  const applyFallback = useCallback(
    (fallback: PublicModel, sid: string | undefined) => {
      const adaptKey = `${sid ?? "__draft__"}:${fallback.id}`;
      if (lastAdaptTargetRef.current === adaptKey) return;
      lastAdaptTargetRef.current = adaptKey;
      setModelId(fallback.id);
      if (setServiceTier) {
        const nextTier = normalizeServiceTierForModel(fallback.id, serviceTier);
        if (sid) writeSessionServiceTier(sid, nextTier);
        setServiceTier(nextTier);
      }
      if (!sid) {
        onDraftAdapted();
      } else if (!demo) {
        setSessions((c) => c.map((s) => (s.id === sid ? { ...s, modelId: fallback.id } : s)));
        sockRef.current?.setSessionModel(sid, fallback.id);
        queueModelPatch(sid, fallback.id);
      }
      const displayName =
        typeof fallback.display_name === "string" && fallback.display_name.trim()
          ? fallback.display_name.trim()
          : fallback.id;
      toast(`已切换至本机执行环境，模型已自动适配为「${displayName}」`, "info");
    },
    [
      demo,
      onDraftAdapted,
      queueModelPatch,
      serviceTier,
      setModelId,
      setServiceTier,
      setSessions,
      sockRef,
      toast,
    ],
  );

  const applyResolvedForEnv = useCallback(
    (candidateId: string | undefined, sid: string | undefined): boolean => {
      if (executionEnv !== "desktop" || isModelIdRemotePool(candidateId, models)) {
        setModelId(candidateId);
        return false;
      }
      const fallback = pickRemotePoolFallbackModel(candidateId ?? "", models);
      if (fallback) {
        applyFallback(fallback, sid);
      } else {
        setModelId(undefined);
      }
      return true;
    },
    [applyFallback, executionEnv, models, setModelId],
  );

  useEffect(() => {
    if (demo || executionEnv !== "desktop") {
      lastAdaptTargetRef.current = null;
      return;
    }
    if (models.length === 0 || isModelIdRemotePool(modelId, models)) return;
    const fallback = pickRemotePoolFallbackModel(modelId ?? "", models);
    if (fallback) applyFallback(fallback, activeId);
  }, [demo, executionEnv, models, modelId, activeId, applyFallback]);

  return { applyResolvedForEnv };
}
