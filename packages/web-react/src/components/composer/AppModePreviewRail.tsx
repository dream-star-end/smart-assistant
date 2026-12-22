import { Check, ChevronDown, Maximize2, Minimize2, Smartphone, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useChatLiveContext } from "../../hooks/chatLiveContext";
import type { ChatMessage } from "../../lib/chat/model";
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
  Sheet,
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
  clearReceiptDismissed,
  deviceRequests,
  getSessionWatermark,
  isReceiptDismissed,
  markReceiptDismissed,
  subscribeAppDevicePreviewOpen,
  type DeviceRequest,
} from "./appDeviceRequests";
import type { Platform } from "./harmonyVideo";

const DeviceSimulator = createRetryableLazy(() =>
  import("./HarmonySimulator").then((m) => ({ default: m.DeviceSimulator })),
);

const platforms = { harmony: "鸿蒙", android: "安卓", ios: "iOS" } as const;
const PHONE_MODEL_STORAGE_KEY = "oc:app-preview-phone-models:v1";

function buildBrief(platform: "harmony" | "android") {
  const name = platform === "harmony" ? "鸿蒙" : "Android";
  return `请识别本会话的 ${name} 项目，目标不明确时先询问我。用平台原生预览工具隔离构建，校验后在右侧提供本次构建的安装预览；不要用演示包或网页替代。`;
}

function loadPhoneModelMap(): Partial<Record<Platform, PhoneModelId>> {
  try {
    const raw = localStorage.getItem(PHONE_MODEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<Record<Platform, PhoneModelId>>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function savePhoneModelMap(next: Partial<Record<Platform, PhoneModelId>>): void {
  try {
    localStorage.setItem(PHONE_MODEL_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore private-mode storage quota errors.
  }
}

type Props = { onDraft?: (brief: string) => void; paneShown?: boolean };
type Projects = Partial<Record<Platform, DeviceRequest>>;

const EMPTY_HINTS: DeviceRequest[] = [];
const NOOP_SUBSCRIBE = () => () => {};
const ASSISTANT_PREVIEW_MARKER = "【设备预览：";
const TOOL_PREVIEW_MARKER = "CLARVY_PREVIEW_V1 ";
const PREVIEW_SCAN_WINDOW = 32;

function hasRowPreviewMarker(row: ChatMessage): boolean {
  if (row.role === "assistant") {
    return typeof row.text === "string" && row.text.includes(ASSISTANT_PREVIEW_MARKER);
  }
  return (
    row.role === "tool" &&
    row._completed === true &&
    row.error === false &&
    !row.cancelled &&
    row._source !== "server" &&
    typeof row.output === "string" &&
    row.output.includes(TOOL_PREVIEW_MARKER)
  );
}

function tailHasPreviewMarker(
  rows: ChatMessage[],
  initial: { since: number; id?: string },
): boolean {
  for (let i = rows.length - 1; i >= 0 && i >= rows.length - PREVIEW_SCAN_WINDOW; i -= 1) {
    const row = rows[i];
    if (!row || row.ts < initial.since || row.id === initial.id || row.role === "user") break;
    if (hasRowPreviewMarker(row)) return true;
  }
  return false;
}

type DeviceRequestsCache = {
  sid: string;
  rowsRef: ChatMessage[];
  rowsLen: number;
  tailRef: ChatMessage | undefined;
  tailId: string | undefined;
  tailTextLen: number;
  tailOutputLen: number;
  tailCompleted: boolean;
  streamingId: string | undefined;
  hasCandidate: boolean;
  sig: string;
  hints: DeviceRequest[];
};

function useDeviceRequests() {
  const live = useChatLiveContext();
  const sid = live?.activeId;
  const enabled = Boolean(sid && live && !live.demo);
  const watermarkRef = useRef<{ sid: string; initial: { since: number; id?: string } } | null>(
    null,
  );
  const cacheRef = useRef<DeviceRequestsCache | null>(null);

  const subscribe =
    enabled && live?.source.subscribeLive ? live.source.subscribeLive : NOOP_SUBSCRIBE;

  const getSnapshot = (): DeviceRequest[] => {
    if (!enabled || !sid || !live) return EMPTY_HINTS;
    const rows = live.source.getMessages(sid);
    if (!rows) return EMPTY_HINTS;
    if (!watermarkRef.current || watermarkRef.current.sid !== sid) {
      watermarkRef.current = { sid, initial: getSessionWatermark(sid, rows) };
    }
    if (rows.length === 0) return EMPTY_HINTS;
    const initial = watermarkRef.current.initial;
    const tail = rows[rows.length - 1];
    const streamingId = live.source.getSession?.(sid)?._streamingAssistant?.id;
    const tailTextLen = typeof tail?.text === "string" ? tail.text.length : 0;
    const tailOutputLen = typeof tail?.output === "string" ? tail.output.length : 0;
    const tailCompleted = Boolean(tail?._completed);
    const cache = cacheRef.current;

    if (
      cache &&
      cache.sid === sid &&
      cache.rowsRef === rows &&
      cache.rowsLen === rows.length &&
      cache.tailRef === tail &&
      cache.tailId === tail?.id &&
      cache.tailTextLen === tailTextLen &&
      cache.tailOutputLen === tailOutputLen &&
      cache.tailCompleted === tailCompleted &&
      cache.streamingId === streamingId
    ) {
      return cache.hints;
    }

    if (!tail || tail.ts < initial.since || tail.id === initial.id || tail.role === "user") {
      cacheRef.current = {
        sid,
        rowsRef: rows,
        rowsLen: rows.length,
        tailRef: tail,
        tailId: tail?.id,
        tailTextLen,
        tailOutputLen,
        tailCompleted,
        streamingId,
        hasCandidate: false,
        sig: "",
        hints: EMPTY_HINTS,
      };
      return EMPTY_HINTS;
    }

    // Short-circuit streaming updates when this turn has no preview marker yet:
    // skip full tail scans and return stable EMPTY_HINTS so React does not re-render.
    if (cache && cache.sid === sid && !cache.hasCandidate) {
      if (rows.length === cache.rowsLen && tail.id === cache.tailId) {
        const tailChanged =
          tail !== cache.tailRef ||
          tailTextLen !== cache.tailTextLen ||
          tailOutputLen !== cache.tailOutputLen;
        if (tailChanged && (tail.role === "thinking" || (tail.role === "tool" && !tailCompleted))) {
          cache.rowsRef = rows;
          cache.tailRef = tail;
          cache.tailTextLen = tailTextLen;
          cache.tailOutputLen = tailOutputLen;
          cache.tailCompleted = tailCompleted;
          cache.streamingId = streamingId;
          return EMPTY_HINTS;
        }
        if (tail.role === "assistant" && tailTextLen !== cache.tailTextLen) {
          const text = typeof tail.text === "string" ? tail.text : "";
          const searchFrom =
            text.length >= cache.tailTextLen ? Math.max(0, cache.tailTextLen - 8) : 0;
          if (text.indexOf(ASSISTANT_PREVIEW_MARKER, searchFrom) === -1) {
            cache.rowsRef = rows;
            cache.tailRef = tail;
            cache.tailTextLen = tailTextLen;
            cache.tailOutputLen = tailOutputLen;
            cache.tailCompleted = tailCompleted;
            cache.streamingId = streamingId;
            return EMPTY_HINTS;
          }
        }
      } else if (
        rows.length === cache.rowsLen + 1 &&
        rows[rows.length - 2]?.id === cache.tailId &&
        !hasRowPreviewMarker(tail)
      ) {
        cache.rowsRef = rows;
        cache.rowsLen = rows.length;
        cache.tailRef = tail;
        cache.tailId = tail.id;
        cache.tailTextLen = tailTextLen;
        cache.tailOutputLen = tailOutputLen;
        cache.tailCompleted = tailCompleted;
        cache.streamingId = streamingId;
        return EMPTY_HINTS;
      }
    }

    if (!tailHasPreviewMarker(rows, initial)) {
      cacheRef.current = {
        sid,
        rowsRef: rows,
        rowsLen: rows.length,
        tailRef: tail,
        tailId: tail.id,
        tailTextLen,
        tailOutputLen,
        tailCompleted,
        streamingId,
        hasCandidate: false,
        sig: "",
        hints: EMPTY_HINTS,
      };
      return EMPTY_HINTS;
    }

    // Allow finalized server-synced timeline rows created *after* this session's watermark so
    // switching to another session during a 1-2 minute build never drops the preview popup.
    const nextHints = deviceRequests(rows, initial, streamingId, {
      includeTimeline: true,
    });
    const sig = nextHints.map(receiptKey).join("|");
    const stableHints =
      nextHints.length === 0
        ? EMPTY_HINTS
        : cache && cache.sid === sid && cache.sig === sig
          ? cache.hints
          : nextHints;

    cacheRef.current = {
      sid,
      rowsRef: rows,
      rowsLen: rows.length,
      tailRef: tail,
      tailId: tail.id,
      tailTextLen,
      tailOutputLen,
      tailCompleted,
      streamingId,
      hasCandidate: true,
      sig,
      hints: stableHints,
    };
    return stableHints;
  };

  const hints = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { sid: enabled ? sid : undefined, hints };
}

function receiptKey(hint: DeviceRequest): string {
  return `${hint.id}:${hint.platform}:${hint.projectDigest ?? ""}`;
}

function Preview({ onDraft, paneShown = false }: Props) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [platform, select] = useState<Platform>("harmony");
  const [projects, setProjects] = useState<Projects>({});
  const [active, setActive] = useState<DeviceRequest>();
  const [demoRequest, setDemoRequest] = useState<string>();
  const [openNonce, setOpenNonce] = useState(0);
  const [phoneModels, setPhoneModels] =
    useState<Partial<Record<Platform, PhoneModelId>>>(loadPhoneModelMap);

  const { sid, hints } = useDeviceRequests();
  const seen = useRef(new Set<string>());
  const openedKeysRef = useRef(new Set<string>());
  const viewportClass = useViewportClass();

  // Auto-open on new live build / demo receipt (including builds that finished while switched away).
  useEffect(() => {
    if (!sid) return;
    const next = hints.filter((hint) => {
      const key = receiptKey(hint);
      if (seen.current.has(key) || isReceiptDismissed(sid, key)) return false;
      seen.current.add(key);
      // A CLI receipt and the assistant's final message can describe the same build.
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
    setDemoRequest(first.projectDigest || projects[first.platform] ? undefined : first.id);
    select(first.platform);
    setOpenNonce((n) => n + 1);
    setOpen(true);
  }, [sid, hints, active, projects]);

  // Manual one-click reopen from chat message preview pills (works after refresh, close, or switch).
  useEffect(() => {
    return subscribeAppDevicePreviewOpen((req) => {
      if (req.sessionId && sid && req.sessionId !== sid) return;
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
      if (active && active.platform !== req.platform) {
        setActive(undefined);
      }
      select(req.platform);
      setOpenNonce((n) => n + 1);
      setOpen(true);
    });
  }, [sid, active]);

  // Esc exits expanded zoom without closing the running emulator.
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  if (!open) return null;

  // Freeze both the digest and component identity for the life of the lease.
  // A rebuild can update either tab, but cannot interrupt the running device.
  const selected = active ?? projects[platform];
  const pending = active && projects[platform]?.projectDigest !== active.projectDigest;
  const currentPhoneModel = phoneModels[platform] ?? defaultPhoneModelForPlatform(platform);
  const currentPhoneSpec = getPhoneModel(currentPhoneModel);

  const choosePhoneModel = (modelId: PhoneModelId) => {
    setPhoneModels((prev) => {
      const next = { ...prev, [platform]: modelId };
      savePhoneModelMap(next);
      return next;
    });
  };

  const close = () => {
    if (sid) {
      for (const key of openedKeysRef.current) {
        markReceiptDismissed(sid, key);
      }
    }
    setExpanded(false);
    setOpen(false);
    setDemoRequest(undefined);
    setActive(undefined);
  };

  const inline = (viewportClass === "wide" || viewportClass === "expanded") && !paneShown;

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
              onClick={() => {
                if (platform === id) return;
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
            title="关闭预览"
            onClick={close}
          >
            <X size={15} strokeWidth={1.75} aria-hidden />
          </IconButton>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 overflow-y-auto px-3 py-3">
        {pending && (
          <p className="text-caption text-muted" role="status">
            {platforms[platform]} 有新构建，释放当前实例后自动切换。
          </p>
        )}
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
              projectDigest={selected?.projectDigest}
              requestId={selected?.projectDigest ? undefined : demoRequest}
              onActive={(value) => {
                setActive(value ? selected ?? { platform, id: "" } : undefined);
                if (value) setDemoRequest(undefined);
              }}
              onBuildCurrent={
                platform !== "ios" && onDraft ? () => onDraft(buildBrief(platform)) : undefined
              }
              onReturnDemo={
                platform !== "ios" && selected?.projectDigest
                  ? () => {
                      setProjects((prev) => ({ ...prev, [platform]: undefined }));
                      setDemoRequest(undefined);
                    }
                  : undefined
              }
            />
          </LazyBoundary>
        </section>
      </div>
    </div>
  );

  // Keep a stable wrapper tree per viewport mode so toggling 放大 NEVER unmounts the running emulator.
  if (inline) {
    return (
      <div
        className={
          expanded ? "fixed inset-0 z-50 flex items-center justify-center p-4" : "contents"
        }
      >
        {expanded && (
          <button
            type="button"
            tabIndex={-1}
            aria-label="退出放大预览"
            className="absolute inset-0 cursor-default bg-black/60 backdrop-blur-sm"
            onClick={() => setExpanded(false)}
          />
        )}
        <aside
          className={
            expanded
              ? "relative z-10 flex max-h-[94dvh] w-[min(560px,96vw)] min-h-0 flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-pop"
              : "flex min-h-0 w-[340px] shrink-0 flex-col border-l border-border bg-surface xl:w-[392px]"
          }
          aria-label="应用开发右侧预览工作台"
          data-testid="composer-app-preview-rail"
          data-expanded={expanded ? "true" : "false"}
        >
          {content}
        </aside>
      </div>
    );
  }

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
      side={viewportClass === "compact" ? "bottom" : "right"}
      srTitle="应用开发预览"
      swipeToDismiss={false}
      className={
        viewportClass === "compact"
          ? "max-h-[88dvh] bg-surface p-0"
          : expanded
            ? "w-[min(560px,96vw)] max-w-full bg-surface p-0"
            : "w-[380px] max-w-full bg-surface p-0"
      }
    >
      <div
        className="flex min-h-0 flex-1 flex-col"
        data-testid="composer-app-preview-rail"
        data-expanded={expanded ? "true" : "false"}
      >
        {content}
      </div>
    </Sheet>
  );
}

export function AppModePreviewRail(props: Props) {
  const live = useChatLiveContext();
  return <Preview key={live?.activeId ?? "draft"} {...props} />;
}
