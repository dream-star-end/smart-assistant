import {
  Check,
  ChevronDown,
  Maximize2,
  Minimize2,
  Rocket,
  Smartphone,
  Sparkles,
  X,
} from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import { useChatLiveContext } from "../../hooks/chatLiveContext";
import { useViewportClass } from "../../hooks/useMdViewport";
import { LazyBoundary } from "../ChunkErrorBoundary";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Spinner,
} from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
import {
  PHONE_MODELS,
  defaultPhoneModelForPlatform,
  getPhoneModel,
  type PhoneModelId,
} from "./PhoneDeviceFrame";
import {
  type DeviceRequest,
  clearReceiptDismissed,
  isReceiptDismissed,
  markReceiptDismissed,
  setAppDevicePreviewOpenState,
  subscribeAppDevicePreviewOpen,
  subscribeAppDevicePreviewToggle,
} from "./appDeviceRequests";
import type { Platform } from "./harmonyVideo";
import type { SendToAiFixPayload } from "./simulatorHelpers";
import {
  DEFAULT_RAIL_WIDTH,
  MINIMIZE_KEEPALIVE_MS,
  buildBrief,
  clampRailWidth,
  loadPhoneModelMap,
  loadRailWidth,
  receiptKey,
  savePhoneModelMap,
  saveRailWidth,
  useDeviceRequests,
} from "./useAppPreviewRequests";

const DeviceSimulator = createRetryableLazy(() =>
  import("./HarmonySimulator").then((m) => ({ default: m.DeviceSimulator })),
);

const platforms = { harmony: "鸿蒙", android: "安卓", ios: "iOS" } as const;

type Props = {
  onDraft?: (brief: string) => void;
  onQuickSend?: (brief: string) => void;
  onSendToAiFix?: (payload: SendToAiFixPayload) => void;
  paneShown?: boolean;
};

type Projects = Partial<Record<Platform, DeviceRequest>>;

function Preview({ onDraft, onQuickSend, onSendToAiFix, paneShown = false }: Props) {
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [platform, select] = useState<Platform>("harmony");
  const [projects, setProjects] = useState<Projects>({});
  const [active, setActive] = useState<DeviceRequest>();
  const [demoRequest, setDemoRequest] = useState<string>();
  const [openNonce, setOpenNonce] = useState(0);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [railWidth, setRailWidth] = useState<number>(loadRailWidth);
  const [phoneModels, setPhoneModels] =
    useState<Partial<Record<Platform, PhoneModelId>>>(loadPhoneModelMap);

  const { sid, hints } = useDeviceRequests();
  const seen = useRef(new Set<string>());
  const openedKeysRef = useRef(new Set<string>());
  const keepAliveTimerRef = useRef<number | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const stateRef = useRef({
    open: false,
    minimized: false,
    active: undefined as DeviceRequest | undefined,
    platform: "harmony" as Platform,
  });
  stateRef.current = { open, minimized, active, platform };

  const viewportClass = useViewportClass();
  const triggerBuild = onQuickSend ?? onDraft;

  const clearKeepAliveTimer = () => {
    if (keepAliveTimerRef.current !== null) {
      window.clearTimeout(keepAliveTimerRef.current);
      keepAliveTimerRef.current = null;
    }
  };

  const destroyAndClose = () => {
    clearKeepAliveTimer();
    setExpanded(false);
    setMinimized(false);
    setOpen(false);
    setDemoRequest(undefined);
    setActive(undefined);
    setReplaceExisting(false);
  };

  const closeOrMinimize = () => {
    if (sid) {
      for (const key of openedKeysRef.current) {
        markReceiptDismissed(sid, key);
      }
    }
    setExpanded(false);
    if (stateRef.current.active) {
      setMinimized(true);
      clearKeepAliveTimer();
      keepAliveTimerRef.current = window.setTimeout(() => {
        keepAliveTimerRef.current = null;
        destroyAndClose();
      }, MINIMIZE_KEEPALIVE_MS);
      return;
    }
    destroyAndClose();
  };

  const visiblyOpen = open && !minimized;
  useEffect(() => {
    setAppDevicePreviewOpenState(sid, visiblyOpen);
  }, [sid, visiblyOpen]);

  useEffect(() => {
    return () => {
      clearKeepAliveTimer();
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      setAppDevicePreviewOpenState(sid, false);
    };
  }, [sid]);

  useEffect(() => {
    if (minimized && !active) {
      destroyAndClose();
    }
  }, [minimized, active]);

  useEffect(() => {
    if (!sid) return;
    const next = hints.filter((hint) => {
      const key = receiptKey(hint);
      if (seen.current.has(key) || isReceiptDismissed(sid, key)) return false;
      seen.current.add(key);
      return !hint.projectDigest || projects[hint.platform]?.projectDigest !== hint.projectDigest;
    });
    const first = next[0];
    if (!first) return;
    for (const hint of next) openedKeysRef.current.add(receiptKey(hint));
    if (first.projectDigest) {
      const updates = { ...projects };
      for (const hint of next) updates[hint.platform] = hint;
      setProjects(updates);
    }
    if (active) return;
    clearKeepAliveTimer();
    setMinimized(false);
    setDemoRequest(first.projectDigest || projects[first.platform] ? undefined : first.id);
    select(first.platform);
    setOpenNonce((n) => n + 1);
    setOpen(true);
  }, [sid, hints, active, projects]);

  useEffect(() => {
    return subscribeAppDevicePreviewOpen((req) => {
      if (req.sessionId && sid && req.sessionId !== sid) return;
      clearKeepAliveTimer();
      const cur = stateRef.current;
      const sameRunningTarget =
        cur.open &&
        cur.active &&
        cur.platform === req.platform &&
        (cur.active.projectDigest ?? undefined) === (req.projectDigest ?? undefined);
      if (sameRunningTarget) {
        setMinimized(false);
        return;
      }
      const syntheticId = req.id || `manual-${Date.now()}`;
      const targetReq: DeviceRequest = {
        id: syntheticId,
        platform: req.platform,
        projectDigest: req.projectDigest,
      };
      const key = receiptKey(targetReq);
      if (sid) clearReceiptDismissed(sid, key);
      seen.current.delete(key);
      if (req.projectDigest) {
        setProjects((prev) => ({ ...prev, [req.platform]: targetReq }));
        setDemoRequest(undefined);
      } else {
        setProjects((prev) => ({ ...prev, [req.platform]: undefined }));
        setDemoRequest(syntheticId);
      }
      if (cur.active) {
        setReplaceExisting(true);
        setActive(undefined);
      }
      setMinimized(false);
      select(req.platform);
      setOpenNonce((n) => n + 1);
      setOpen(true);
    });
  }, [sid]);

  useEffect(() => {
    return subscribeAppDevicePreviewToggle((reqSid) => {
      if (reqSid && sid && reqSid !== sid) return;
      const cur = stateRef.current;
      if (cur.open && !cur.minimized) {
        closeOrMinimize();
        return;
      }
      clearKeepAliveTimer();
      if (cur.open && cur.minimized) {
        setMinimized(false);
        return;
      }
      setMinimized(false);
      setOpenNonce((n) => n + 1);
      setOpen(true);
    });
  }, [sid]);

  const inline = (viewportClass === "wide" || viewportClass === "expanded") && !paneShown;

  useEffect(() => {
    if (!visiblyOpen) return;
    if (!expanded && inline) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (expanded) setExpanded(false);
        else closeOrMinimize();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visiblyOpen, expanded, inline]);

  if (!open) return null;

  const selected = active ?? projects[platform];
  const pendingDigest = projects[platform]?.projectDigest;
  const pending = Boolean(active && pendingDigest && pendingDigest !== active.projectDigest);
  const currentPhoneModel = phoneModels[platform] ?? defaultPhoneModelForPlatform(platform);
  const currentPhoneSpec = getPhoneModel(currentPhoneModel);
  const isProjectBuild = Boolean(selected?.projectDigest);

  const choosePhoneModel = (modelId: PhoneModelId) => {
    setPhoneModels((prev) => {
      const next = { ...prev, [platform]: modelId };
      savePhoneModelMap(next);
      return next;
    });
  };

  const handleHotUpdate = () => {
    if (!pendingDigest) return;
    setReplaceExisting(true);
    setActive(undefined);
    setOpenNonce((n) => n + 1);
  };

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startWidth = railWidth;
    let latest = startWidth;
    const onMove = (ev: PointerEvent) => {
      latest = clampRailWidth(startWidth + (startX - ev.clientX));
      setRailWidth(latest);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      resizeCleanupRef.current = null;
    };
    const onEnd = () => {
      cleanup();
      saveRailWidth(latest);
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };

  const content = (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center justify-between gap-1.5 border-b border-border px-3 py-2">
        <fieldset aria-label="预览平台" className="m-0 flex items-center gap-1 border-0 p-0">
          {(Object.keys(platforms) as Platform[]).map((id) => (
            <Button
              key={id}
              type="button"
              size="sm"
              aria-pressed={platform === id}
              variant={platform === id ? "primary" : "secondary"}
              title={id === "ios" ? "iOS 预览需配置 Mac 节点" : undefined}
              onClick={() => {
                if (platform === id) return;
                if (active) setReplaceExisting(true);
                setDemoRequest(undefined);
                setActive(undefined);
                select(id);
              }}
            >
              {platforms[id]}
              {projects[id] && (
                <span aria-hidden className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-current" />
              )}
            </Button>
          ))}
        </fieldset>

        <div className="flex shrink-0 items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-label="切换手机样式"
                title="切换手机外观"
                className="gap-1 px-2"
              >
                <Smartphone size={13} strokeWidth={1.75} aria-hidden />
                <span className="max-w-20 truncate">{currentPhoneSpec.shortLabel}</span>
                <ChevronDown size={12} strokeWidth={1.75} aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuLabel className="text-caption text-muted">切换手机样式</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {PHONE_MODELS.map((item) => (
                <DropdownMenuItem
                  key={item.id}
                  onSelect={() => choosePhoneModel(item.id)}
                  className="flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="truncate text-meta font-medium text-fg">{item.label}</div>
                    <div className="truncate text-caption text-muted">{item.brandHint}</div>
                  </div>
                  {item.id === currentPhoneModel && (
                    <Check size={14} className="shrink-0 text-accent" aria-hidden />
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {viewportClass !== "compact" && (
            <IconButton
              type="button"
              size="sm"
              aria-label={expanded ? "还原预览大小" : "放大预览"}
              title={expanded ? "还原大小" : "放大预览"}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? (
                <Minimize2 size={15} strokeWidth={1.75} aria-hidden />
              ) : (
                <Maximize2 size={15} strokeWidth={1.75} aria-hidden />
              )}
            </IconButton>
          )}

          <IconButton
            type="button"
            size="sm"
            aria-label="关闭应用开发预览"
            title={active ? "收起预览（后台保活 3 分钟）" : "关闭预览"}
            onClick={closeOrMinimize}
          >
            <X size={15} strokeWidth={1.75} aria-hidden />
          </IconButton>
        </div>
      </header>

      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-bg/40 px-3 py-1.5 text-caption">
        <div className="flex min-w-0 items-center gap-1.5">
          {platform === "ios" ? (
            <span className="inline-flex items-center rounded-full bg-warning/15 px-2 py-0.5 text-micro font-medium text-warning-fg">
              需配置 Mac 节点
            </span>
          ) : isProjectBuild ? (
            <span className="inline-flex items-center rounded-full bg-success/15 px-2 py-0.5 text-micro font-medium text-success">
              当前项目
            </span>
          ) : (
            <span className="inline-flex items-center rounded-full bg-accent-soft px-2 py-0.5 text-micro font-medium text-accent">
              演示体验
            </span>
          )}
          <span className="truncate text-muted">
            {platform === "ios"
              ? "iOS 模拟器预览"
              : isProjectBuild
                ? `${platforms[platform]}最新构建`
                : `内置${platforms[platform]}演示应用`}
          </span>
        </div>

        {platform !== "ios" && !isProjectBuild && triggerBuild && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-6 shrink-0 gap-1 px-2 text-micro"
            onClick={() => triggerBuild(buildBrief(platform))}
          >
            <Rocket size={11} strokeWidth={2} aria-hidden />
            <span>运行我的项目</span>
          </Button>
        )}
      </div>

      {pending && (
        <div
          role="status"
          data-testid="app-preview-hot-update-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-accent/25 bg-accent-soft/70 px-3 py-2 text-caption"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-fg">
            <Sparkles size={13} className="shrink-0 text-accent" aria-hidden />
            <span className="truncate">新版本已就绪</span>
          </span>
          <Button
            type="button"
            size="sm"
            variant="primary"
            className="h-7 shrink-0 px-2.5 text-caption"
            onClick={handleHotUpdate}
          >
            立即更新
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto px-3 py-2.5">
        <section className="flex w-full min-w-0 justify-center" aria-label="运行状态">
          <LazyBoundary
            fallback={
              <div className="flex items-center justify-center gap-2 py-12 text-meta text-muted">
                <Spinner />
                <span>正在加载模拟器…</span>
              </div>
            }
          >
            <DeviceSimulator
              key={`${platform}:${selected?.projectDigest ?? ""}`}
              platform={platform}
              embedded
              phoneModel={currentPhoneModel}
              expanded={expanded}
              autoStart
              autoEnable
              openNonce={openNonce}
              replaceExisting={replaceExisting}
              projectDigest={selected?.projectDigest}
              requestId={selected?.projectDigest ? undefined : demoRequest}
              onActive={(value) => {
                setActive(value ? selected ?? { platform, id: "" } : undefined);
                if (value) {
                  setDemoRequest(undefined);
                  setReplaceExisting(false);
                }
              }}
              onBuildCurrent={
                platform !== "ios" && triggerBuild
                  ? () => triggerBuild(buildBrief(platform))
                  : undefined
              }
              onReturnDemo={
                platform !== "ios" && selected?.projectDigest
                  ? () => {
                      setProjects((prev) => ({ ...prev, [platform]: undefined }));
                      setDemoRequest(undefined);
                    }
                  : undefined
              }
              onSendToAiFix={onSendToAiFix}
            />
          </LazyBoundary>
        </section>
      </div>
    </div>
  );

  // Unified stable container tree across inline / overlay / expanded / minimized:
  // toggling paneShown, resizing viewport, expanding, or folding NEVER unmounts DeviceSimulator!
  const isOverlay = !minimized && (!inline || expanded);
  const showResizeHandle = inline && !expanded && !minimized;

  const wrapperClass = minimized
    ? "hidden"
    : inline && !expanded
      ? "contents"
      : expanded && viewportClass !== "compact"
        ? "fixed inset-0 z-50 flex items-center justify-center p-4"
        : viewportClass === "compact"
          ? "fixed inset-0 z-50 flex items-end justify-center"
          : "fixed inset-0 z-50 flex justify-end";

  const asideClass =
    inline && !expanded
      ? "relative flex min-h-0 shrink-0 flex-col border-l border-border bg-surface"
      : expanded && viewportClass !== "compact"
        ? "relative z-50 flex max-h-[94dvh] w-[min(560px,96vw)] min-h-0 flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-pop"
        : viewportClass === "compact"
          ? "relative z-50 flex max-h-[88dvh] w-full min-h-0 flex-col overflow-hidden rounded-t-2xl border-t border-border bg-surface shadow-pop"
          : "relative z-50 flex h-full max-w-full min-h-0 flex-col border-l border-border bg-surface shadow-pop";

  const asideStyle =
    !minimized && !expanded && viewportClass !== "compact" ? { width: `${railWidth}px` } : undefined;

  return (
    <div
      className={wrapperClass}
      data-testid={minimized ? "composer-app-preview-rail-minimized" : undefined}
      aria-hidden={minimized ? true : undefined}
    >
      {isOverlay && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={expanded ? "退出放大预览" : "收起应用开发预览"}
          className="fixed inset-0 z-40 cursor-default bg-black/55 backdrop-blur-xs"
          onClick={() => (expanded ? setExpanded(false) : closeOrMinimize())}
        />
      )}
      <aside
        role={isOverlay ? "dialog" : undefined}
        aria-modal={isOverlay ? true : undefined}
        aria-label="应用开发右侧预览工作台"
        data-testid={minimized ? undefined : "composer-app-preview-rail"}
        data-expanded={expanded ? "true" : "false"}
        data-mode={
          inline && !expanded
            ? "inline"
            : viewportClass === "compact"
              ? "bottom-sheet"
              : "overlay"
        }
        className={asideClass}
        style={asideStyle}
      >
        {showResizeHandle && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整预览面板宽度"
            title="拖拽调整宽度，双击恢复默认"
            data-testid="app-preview-resize-handle"
            onPointerDown={startResize}
            onDoubleClick={() => {
              setRailWidth(DEFAULT_RAIL_WIDTH);
              saveRailWidth(DEFAULT_RAIL_WIDTH);
            }}
            className="group absolute inset-y-0 -left-1 z-20 w-2.5 cursor-col-resize select-none"
          >
            <span className="mx-auto block h-full w-0.5 bg-transparent transition-colors group-hover:bg-accent/60 group-active:bg-accent" />
          </div>
        )}
        {content}
      </aside>
    </div>
  );
}

export function AppModePreviewRail(props: Props) {
  const live = useChatLiveContext();
  return <Preview key={live?.activeId ?? "draft"} {...props} />;
}
