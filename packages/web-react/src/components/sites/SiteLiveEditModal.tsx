import {
  CONTAINER_PREVIEW_DESKTOP_VIEWPORT,
  CONTAINER_PREVIEW_MOBILE_VIEWPORT,
  type ContainerPreviewElementTarget,
  type ContainerPreviewViewport,
} from "@openclaude/protocol/containerPreview";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronUp,
  CircleAlert,
  ExternalLink,
  Globe2,
  Hand,
  Keyboard,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  Monitor,
  MoreHorizontal,
  RefreshCw,
  RotateCw,
  Send,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import type { ContainerWebAnnotation } from "../../lib/containerPreview";
import { type SiteItem, type SitePreviewSession, sitesApi } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Modal, useConfirm } from "../ui";
import {
  type AccessProfile,
  type PreviewDevice,
  buildSiteLiveEditPrompt,
  describeElementTarget,
  isRecord,
  parseElementTarget,
  readAccessProfile,
  targetOverlayStyle,
} from "./siteLiveEditPrompt";

export { buildSiteLiveEditPrompt } from "./siteLiveEditPrompt";

const SITE_PREVIEW_MESSAGE_SOURCE = "oc-site-preview-v1";
const MAX_ANNOTATIONS = 20;
const READY_TIMEOUT_MS = 12_000;
const TOUCH_DRAG_SLOP = 8;
const TOUCH_SCROLL_GAIN = 2;
const HOVER_THROTTLE_MS = 60;

type ToolMode = "interact" | "comment";
type PreviewSurface = "none" | "textComposer" | "commentsDrawer" | "draftEditor";
type PreviewPhase = "ticket" | "loading" | "ready" | "error";

type CommentDraft = {
  target: ContainerPreviewElementTarget;
  comment: string;
  editingId: string | null;
  targetMissing: boolean;
};

type PointerGesture = {
  id: number;
  x: number;
  y: number;
  type: string;
  lastX: number;
  lastY: number;
  dragging: boolean;
};

export function SiteLiveEditModal({
  open,
  site,
  auth,
  onClose,
  onApplyPrompt,
}: {
  open: boolean;
  site: SiteItem;
  auth: AuthSession;
  onClose: () => void;
  onApplyPrompt: (prompt: string, opts?: { autoSend?: boolean }) => void;
}) {
  const [accessProfile, setAccessProfile] = useState<AccessProfile>(() =>
    readAccessProfile(site.slug),
  );
  const [device, setDevice] = useState<PreviewDevice>(accessProfile.device);
  const [mode, setMode] = useState<ToolMode>("comment");
  const [surface, setSurface] = useState<PreviewSurface>("none");
  const [phase, setPhase] = useState<PreviewPhase>("ticket");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [session, setSession] = useState<SitePreviewSession | null>(null);
  const [reconnectKey, setReconnectKey] = useState(0);
  const [navState, setNavState] = useState<{ url: string; title: string }>({
    url: site.url,
    title: site.title,
  });
  const [annotations, setAnnotations] = useState<ContainerWebAnnotation[]>([]);
  const [draft, setDraft] = useState<CommentDraft | null>(null);
  const [hoverTarget, setHoverTarget] = useState<ContainerPreviewElementTarget | null>(null);
  const [selectionHint, setSelectionHint] = useState<string | null>(null);
  const [textInput, setTextInput] = useState("");
  const [controlsVisible, setControlsVisible] = useState(true);
  const [directScale, setDirectScale] = useState({ x: 1, y: 1 });
  const [confirm, confirmEl] = useConfirm();

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const textInputRef = useRef<HTMLInputElement>(null);
  const pointerStartRef = useRef<PointerGesture | null>(null);
  const lastPointerMoveAtRef = useRef(0);
  const lastHoverAtRef = useRef(0);
  const closeConfirmPendingRef = useRef(false);
  const textComposingRef = useRef(false);

  const sessionRef = useRef(session);
  const annotationsRef = useRef(annotations);
  const draftRef = useRef(draft);
  const modeRef = useRef(mode);
  const surfaceRef = useRef(surface);
  sessionRef.current = session;
  annotationsRef.current = annotations;
  draftRef.current = draft;
  modeRef.current = mode;
  surfaceRef.current = surface;

  const viewport = useMemo<ContainerPreviewViewport>(
    () =>
      device === accessProfile.device
        ? accessProfile.viewport
        : device === "mobile"
          ? CONTAINER_PREVIEW_MOBILE_VIEWPORT
          : CONTAINER_PREVIEW_DESKTOP_VIEWPORT,
    [accessProfile, device],
  );
  const fillsClientViewport =
    accessProfile.slug === site.slug && device === accessProfile.device;

  const sendToIframe = useCallback((message: Record<string, unknown>): boolean => {
    const cur = sessionRef.current;
    const frame = iframeRef.current?.contentWindow;
    if (!cur || !frame) return false;
    frame.postMessage({ source: SITE_PREVIEW_MESSAGE_SOURCE, message }, cur.siteOrigin);
    return true;
  }, []);

  const resolveAllTracked = useCallback(() => {
    const selectors = new Set(annotationsRef.current.map((a) => a.target.selector));
    if (draftRef.current) selectors.add(draftRef.current.target.selector);
    for (const selector of selectors) {
      sendToIframe({ type: "preview.resolve", selector });
    }
  }, [sendToIframe]);

  useEffect(() => {
    if (reconnectKey < 0) return;
    if (!open) return;
    let alive = true;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    setPhase("ticket");
    setErrorMsg(null);
    setSession(null);
    setHoverTarget(null);
    setNavState({ url: site.url, title: site.title });
    void sitesApi
      .createSitePreviewSession(auth, site.slug)
      .then((res) => {
        if (!alive) return;
        setSession(res.preview);
        setPhase("loading");
        readyTimer = setTimeout(() => {
          if (!alive) return;
          setPhase((cur) => {
            if (cur === "ready") return cur;
            setErrorMsg(
              "实时预览连接超时。请确认网站可以正常打开；如果使用了无痕模式或隐私拦截插件，请允许当前页面的 Cookie 后重试。",
            );
            return "error";
          });
        }, READY_TIMEOUT_MS);
      })
      .catch((e) => {
        if (!alive) return;
        setErrorMsg(apiErrorMessage(e, "暂时无法打开实时编辑，请稍后重试"));
        setPhase("error");
      });

    const onMessage = (event: MessageEvent) => {
      if (!alive) return;
      const curSession = sessionRef.current;
      if (
        !curSession ||
        event.origin !== curSession.siteOrigin ||
        event.source !== iframeRef.current?.contentWindow
      ) {
        return;
      }
      const data = event.data;
      if (!isRecord(data) || data.source !== SITE_PREVIEW_MESSAGE_SOURCE || typeof data.type !== "string") {
        return;
      }
      switch (data.type) {
        case "preview.ready": {
          if (readyTimer) {
            clearTimeout(readyTimer);
            readyTimer = null;
          }
          const url = typeof data.url === "string" ? data.url : site.url;
          const title = typeof data.title === "string" && data.title ? data.title : site.title;
          setNavState({ url, title });
          setPhase("ready");
          setErrorMsg(null);
          resolveAllTracked();
          return;
        }
        case "preview.navigation": {
          const url = typeof data.url === "string" ? data.url : site.url;
          const title = typeof data.title === "string" && data.title ? data.title : site.title;
          setNavState({ url, title });
          resolveAllTracked();
          return;
        }
        case "preview.scroll": {
          if (modeRef.current === "comment") {
            resolveAllTracked();
          }
          return;
        }
        case "preview.hover": {
          if (modeRef.current !== "comment" || surfaceRef.current === "commentsDrawer") {
            setHoverTarget(null);
            return;
          }
          setHoverTarget(parseElementTarget(data.target));
          return;
        }
        case "preview.selection": {
          if (modeRef.current !== "comment" || surfaceRef.current === "commentsDrawer") return;
          const target = parseElementTarget(data.target);
          if (!target) {
            setSelectionHint("这里没有可选中的页面内容，请换个位置再点一次");
            return;
          }
          const curDraft = draftRef.current;
          if (!curDraft && annotationsRef.current.length >= MAX_ANNOTATIONS) {
            setSelectionHint(`已达到 ${MAX_ANNOTATIONS} 条修改意见上限，请先编辑或删除已有条`);
            return;
          }
          setSelectionHint(null);
          setHoverTarget(null);
          setDraft(
            curDraft
              ? { ...curDraft, target, targetMissing: false }
              : { target, comment: "", editingId: null, targetMissing: false },
          );
          setSurface("draftEditor");
          return;
        }
        case "preview.resolved": {
          if (typeof data.selector !== "string") return;
          const target = parseElementTarget(data.target);
          setAnnotations((items) =>
            items.map((a) =>
              a.target.selector === data.selector
                ? target
                  ? { ...a, target, missing: false }
                  : { ...a, missing: true }
                : a,
            ),
          );
          setDraft((cur) => {
            if (!cur || cur.target.selector !== data.selector) return cur;
            return target
              ? { ...cur, target, targetMissing: false }
              : { ...cur, targetMissing: true };
          });
          return;
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      alive = false;
      if (readyTimer) clearTimeout(readyTimer);
      window.removeEventListener("message", onMessage);
    };
  }, [auth, open, reconnectKey, resolveAllTracked, site.slug, site.title, site.url]);

  useEffect(() => {
    const node = viewportRef.current;
    if (!node) return;
    const update = () => {
      const { width, height } = node.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      const next = { x: width / viewport.width, y: height / viewport.height };
      setDirectScale((cur) => (cur.x === next.x && cur.y === next.y ? cur : next));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [viewport.height, viewport.width]);

  const ready = phase === "ready";
  const siteVisitUrl =
    site.customDomain && site.customDomainStatus === "verified"
      ? `https://${site.customDomain}`
      : site.url;

  useEffect(() => {
    if (!open) return;
    setMode("comment");
    setControlsVisible(true);
    setSurface("none");
  }, [open]);

  useEffect(() => {
    if (surface !== "textComposer") return;
    const frame = requestAnimationFrame(() => textInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [surface]);

  const pointFromPointer = (event: ReactPointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = Math.min(rect.width / viewport.width, rect.height / viewport.height);
    const contentWidth = scale > 0 ? viewport.width * scale : rect.width;
    const contentHeight = scale > 0 ? viewport.height * scale : rect.height;
    const offsetX = rect.left + (rect.width - contentWidth) / 2;
    const offsetY = rect.top + (rect.height - contentHeight) / 2;
    return {
      x: Math.max(0, Math.min(viewport.width, ((event.clientX - offsetX) / contentWidth) * viewport.width)),
      y: Math.max(0, Math.min(viewport.height, ((event.clientY - offsetY) / contentHeight) * viewport.height)),
    };
  };

  const selectAt = (point: { x: number; y: number }) => {
    sendToIframe({ type: "preview.select", ...point });
    setSelectionHint("正在定位选中的内容…");
  };

  const onOverlayPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!ready) return;
    const point = pointFromPointer(event);
    pointerStartRef.current = {
      id: event.pointerId,
      ...point,
      type: event.pointerType,
      lastX: point.x,
      lastY: point.y,
      dragging: false,
    };
  };

  const onOverlayPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!ready) return;
    if (event.pointerType === "touch") {
      const gesture = pointerStartRef.current;
      if (!gesture || gesture.id !== event.pointerId) return;
      const point = pointFromPointer(event);
      if (!gesture.dragging) {
        if (Math.hypot(point.x - gesture.x, point.y - gesture.y) <= TOUCH_DRAG_SLOP) return;
        gesture.dragging = true;
      }
      const now = performance.now();
      if (now - lastPointerMoveAtRef.current < 50) return;
      lastPointerMoveAtRef.current = now;
      const dx = point.x - gesture.lastX;
      const dy = point.y - gesture.lastY;
      gesture.lastX = point.x;
      gesture.lastY = point.y;
      sendToIframe({
        type: "preview.wheel",
        deltaX: -dx * TOUCH_SCROLL_GAIN,
        deltaY: -dy * TOUCH_SCROLL_GAIN,
      });
      return;
    }
    const now = performance.now();
    if (now - lastHoverAtRef.current < HOVER_THROTTLE_MS) return;
    lastHoverAtRef.current = now;
    sendToIframe({ type: "preview.hover", ...pointFromPointer(event) });
  };

  const onOverlayPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    if (!ready) return;
    const point = pointFromPointer(event);
    const start = pointerStartRef.current;
    pointerStartRef.current = null;
    if (event.pointerType === "touch" && start) {
      const moved = start.dragging || Math.hypot(point.x - start.x, point.y - start.y) > TOUCH_DRAG_SLOP;
      if (moved) {
        const dx = point.x - start.lastX;
        const dy = point.y - start.lastY;
        if (dx !== 0 || dy !== 0) {
          sendToIframe({
            type: "preview.wheel",
            deltaX: -dx * TOUCH_SCROLL_GAIN,
            deltaY: -dy * TOUCH_SCROLL_GAIN,
          });
        }
        return;
      }
    }
    selectAt(point);
  };

  const onOverlayWheel = (event: ReactWheelEvent<HTMLElement>) => {
    if (!ready) return;
    event.preventDefault();
    sendToIframe({ type: "preview.wheel", deltaX: event.deltaX, deltaY: event.deltaY });
  };

  const enterCommentMode = () => {
    if (!ready) return;
    setMode("comment");
    setSurface(draftRef.current ? "draftEditor" : "none");
    resolveAllTracked();
  };

  const leaveCommentMode = () => {
    setSurface("none");
    setMode("interact");
    setHoverTarget(null);
    setSelectionHint(null);
  };

  const saveDraft = () => {
    const cur = draftRef.current;
    const comment = cur?.comment.trim() ?? "";
    if (!cur || !comment || cur.targetMissing) return;
    const savedId = cur.editingId ?? crypto.randomUUID();
    if (cur.editingId) {
      setAnnotations((items) =>
        items.map((a) =>
          a.id === cur.editingId
            ? {
                ...a,
                target: cur.target,
                comment,
                pageUrl: navState.url,
                pageTitle: navState.title,
                missing: false,
              }
            : a,
        ),
      );
    } else {
      setAnnotations((items) => [
        ...items,
        {
          id: savedId,
          target: cur.target,
          comment,
          pageUrl: navState.url,
          pageTitle: navState.title,
        },
      ]);
    }
    setDraft(null);
    setSurface("none");
  };

  const editAnnotation = (annotation: ContainerWebAnnotation) => {
    setMode("comment");
    setDraft({
      target: annotation.target,
      comment: annotation.comment,
      editingId: annotation.id,
      targetMissing: Boolean(annotation.missing),
    });
    setSurface("draftEditor");
  };

  const deleteAnnotation = (id: string) => {
    setAnnotations((items) => items.filter((a) => a.id !== id));
    if (draftRef.current?.editingId === id) {
      setDraft(null);
      setSurface("none");
    }
  };

  const submitReview = (autoSend: boolean) => {
    if (annotations.length === 0) return;
    const prompt = buildSiteLiveEditPrompt({
      site,
      currentUrl: navState.url,
      title: navState.title,
      viewport,
      annotations,
    });
    onApplyPrompt(prompt, { autoSend });
    onClose();
  };

  const requestClose = () => {
    const count = annotationsRef.current.length;
    const hasDraft = Boolean(draftRef.current?.comment.trim());
    if (count === 0 && !hasDraft) {
      onClose();
      return;
    }
    if (closeConfirmPendingRef.current) return;
    closeConfirmPendingRef.current = true;
    const what =
      count > 0 ? `已写的 ${count} 条修改意见${hasDraft ? "和未保存的草稿" : ""}` : "未保存的草稿";
    void confirm({
      title: "关闭实时编辑？",
      body: `${what}不会保留。想交给 AI 修改，请先点「直接发送给 AI 修改」或「放入输入框微调」。`,
      confirmText: "仍然关闭",
      cancelText: "继续标注",
      danger: true,
    }).then((choice) => {
      closeConfirmPendingRef.current = false;
      if (choice === true) onClose();
    });
  };

  const switchDevice = (next: PreviewDevice) => {
    if (next === device) return;
    setAccessProfile(readAccessProfile(site.slug));
    setDevice(next);
  };

  const visibleTargets = useMemo(() => {
    if (mode !== "comment") return [];
    const items: Array<{
      key: string;
      target: ContainerPreviewElementTarget;
      label: number;
      active: boolean;
      missing: boolean;
      annotation: ContainerWebAnnotation | null;
    }> = annotations.map((annotation, index) => {
      const activeDraft = draft?.editingId === annotation.id ? draft : null;
      return {
        key: annotation.id,
        target: activeDraft?.target ?? annotation.target,
        label: index + 1,
        active: Boolean(activeDraft),
        missing: activeDraft ? activeDraft.targetMissing : Boolean(annotation.missing),
        annotation,
      };
    });
    if (draft && !draft.editingId) {
      items.push({
        key: "draft",
        target: draft.target,
        label: annotations.length + 1,
        active: true,
        missing: draft.targetMissing,
        annotation: null,
      });
    }
    return items;
  }, [annotations, draft, mode]);

  const aspect = viewport.width / viewport.height;
  const previewWidth = `min(${device === "mobile" ? "430px" : "1280px"}, 100%, calc((100dvh - 168px) * ${aspect}))`;

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && requestClose()}
      onEscapeKeyDown={(event) => {
        if (surfaceRef.current !== "none") {
          event.preventDefault();
          setSurface("none");
          return;
        }
      }}
      srTitle={`站点实时编辑：${site.title}`}
      hideClose
      mobile="none"
      className="left-0 top-[var(--oc-visual-offset-top,0px)] h-[var(--oc-visual-height,100dvh)] max-h-[var(--oc-visual-height,100dvh)] w-screen max-w-none translate-x-0 translate-y-0 rounded-none border-0 bg-bg"
      bodyClassName="overflow-hidden p-0"
    >
      <div
        className="preview-shell relative flex h-full min-h-0 flex-col overflow-hidden"
        data-testid="site-live-edit-modal"
        data-mode={mode}
        data-controls-visible={controlsVisible}
      >
        <div className="preview-ambient pointer-events-none absolute inset-0" />

        {mode === "interact" && controlsVisible && (
          <header className="preview-floating-header preview-controls-enter">
            <div className="preview-header-row mx-auto flex w-full max-w-[1600px] items-center gap-2 px-2 sm:px-4">
              <button
                ref={closeButtonRef}
                type="button"
                onClick={requestClose}
                aria-label="关闭站点实时编辑"
                title="关闭 (Esc)"
                className="preview-icon-button"
              >
                <X size={19} />
              </button>
              <div className="hidden items-center gap-1 sm:flex">
                <button
                  type="button"
                  disabled={!ready}
                  onClick={() => sendToIframe({ type: "preview.navigate", action: "back" })}
                  aria-label="后退"
                  className="preview-icon-button"
                >
                  <ArrowLeft size={18} />
                </button>
                <button
                  type="button"
                  disabled={!ready}
                  onClick={() => sendToIframe({ type: "preview.navigate", action: "forward" })}
                  aria-label="前进"
                  className="preview-icon-button"
                >
                  <ArrowRight size={18} />
                </button>
                <button
                  type="button"
                  disabled={!ready}
                  onClick={() => sendToIframe({ type: "preview.navigate", action: "reload" })}
                  aria-label="刷新网页"
                  className="preview-icon-button"
                >
                  <RotateCw size={17} />
                </button>
              </div>
              <div
                className="preview-address-pill min-w-0 flex-1"
                title={`${navState.title}\n${navState.url}`}
              >
                <Globe2
                  className="preview-accent-text hidden shrink-0 min-[430px]:block"
                  size={16}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-meta font-semibold text-white/95">
                    {navState.title}
                  </span>
                  <span className="block truncate text-micro text-white/70">{navState.url}</span>
                </span>
              </div>
              <a
                href={siteVisitUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="在新标签页打开站点"
                title="在新标签页打开"
                className="preview-icon-button"
              >
                <ExternalLink size={16} />
              </a>
              <div className="preview-device-switch" aria-label="预览设备">
                <DeviceBtn active={device === "desktop"} label="桌面" onClick={() => switchDevice("desktop")}>
                  <Monitor size={17} />
                </DeviceBtn>
                <DeviceBtn active={device === "mobile"} label="移动" onClick={() => switchDevice("mobile")}>
                  <Smartphone size={17} />
                </DeviceBtn>
              </div>
              <button
                type="button"
                onClick={() => setControlsVisible(false)}
                aria-label="收起工具栏"
                title="收起工具栏"
                className="preview-icon-button"
              >
                <ChevronUp size={18} />
              </button>
            </div>
          </header>
        )}

        {mode === "comment" && controlsVisible && (
          <header className="preview-floating-header preview-controls-enter">
            <div className="preview-header-row mx-auto flex w-full max-w-[1200px] items-center justify-between gap-2 px-2 sm:px-4">
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  ref={closeButtonRef}
                  type="button"
                  onClick={requestClose}
                  aria-label="关闭站点实时编辑"
                  title="关闭 (Esc)"
                  className="preview-icon-button"
                >
                  <X size={19} />
                </button>
              </div>
              <button
                type="button"
                onClick={() => setSurface("commentsDrawer")}
                aria-haspopup="dialog"
                aria-expanded={surface === "commentsDrawer"}
                className="preview-comment-count min-w-0 truncate"
              >
                <ListChecks size={16} className="shrink-0" />
                <span className="truncate">{annotations.length} 条修改意见</span>
              </button>
              <div className="flex shrink-0 items-center gap-1.5">
                <div className="preview-device-switch flex" aria-label="预览设备">
                  <DeviceBtn active={device === "desktop"} label="桌面" onClick={() => switchDevice("desktop")}>
                    <Monitor size={17} />
                  </DeviceBtn>
                  <DeviceBtn active={device === "mobile"} label="移动" onClick={() => switchDevice("mobile")}>
                    <Smartphone size={17} />
                  </DeviceBtn>
                </div>
                <button
                  type="button"
                  onClick={() => setControlsVisible(false)}
                  aria-label="收起工具栏"
                  title="收起工具栏"
                  className="preview-icon-button"
                >
                  <ChevronUp size={18} />
                </button>
                <button
                  type="button"
                  disabled={annotations.length === 0}
                  onClick={() => submitReview(false)}
                  data-testid="live-edit-prefill-btn"
                  aria-label="放入输入框微调"
                  title="把修改意见放入对话输入框，发送前可继续补充细节"
                  className="preview-secondary-button shrink-0 border border-white/15 bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <span className="hidden sm:inline">放入输入框微调</span>
                  <span className="sm:hidden">微调</span>
                </button>
                <button
                  type="button"
                  disabled={annotations.length === 0}
                  onClick={() => submitReview(true)}
                  data-testid="live-edit-autosend-btn"
                  aria-label="直接发送给 AI 修改"
                  title="立即发送修改意见给 AI 自动修改并重新发布"
                  className="preview-primary-button shrink-0"
                >
                  <span className="hidden min-[430px]:inline">直接发送给 AI 修改</span>
                  <span className="min-[430px]:hidden">发给 AI</span>
                  <Send size={15} />
                </button>
              </div>
            </div>
          </header>
        )}

        {surface === "none" && !controlsVisible && (
          <div className="preview-controls-reveal flex items-center gap-2">
            {annotations.length > 0 && (
              <button
                type="button"
                data-testid="live-edit-floating-submit"
                onClick={() => submitReview(true)}
                className="preview-primary-button pointer-events-auto"
              >
                <span>{annotations.length} 条待发送 · 直接发送给 AI 修改</span>
                <Send size={14} />
              </button>
            )}
            <button
              type="button"
              aria-label="显示工具栏"
              title="显示工具栏"
              data-testid="site-live-edit-reveal-controls"
              onClick={() => setControlsVisible(true)}
              className="preview-icon-button"
            >
              <MoreHorizontal size={20} />
            </button>
          </div>
        )}

        <main
          className={cn(
            "relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-2 pb-[calc(88px+env(safe-area-inset-bottom))] pt-[calc(76px+env(safe-area-inset-top))] sm:px-6 sm:pb-24 sm:pt-20",
            fillsClientViewport && "absolute inset-0 p-0 sm:p-0",
          )}
        >
          <div
            ref={viewportRef}
            data-testid="site-live-edit-viewport"
            className={cn(
              "preview-viewport relative max-h-full max-w-full overflow-hidden",
              !fillsClientViewport && (device === "mobile" ? "rounded-3xl" : "rounded-xl"),
              fillsClientViewport && "size-full max-h-none max-w-none rounded-none border-0",
              mode === "comment" && ready && "preview-viewport-selecting",
              phase === "error" && "preview-viewport-error",
            )}
            style={
              fillsClientViewport
                ? { width: "100%", height: "100%" }
                : { aspectRatio: `${viewport.width} / ${viewport.height}`, width: previewWidth }
            }
          >
            {session && (
              <iframe
                ref={iframeRef}
                src={session.bootstrapUrl}
                title={`站点实时编辑预览：${site.title}`}
                sandbox="allow-scripts allow-forms allow-same-origin allow-modals allow-popups"
                referrerPolicy="no-referrer"
                className={cn(
                  "absolute left-0 top-0 border-0 bg-white outline-none",
                  mode === "comment" && "pointer-events-none",
                )}
                style={{
                  width: `${viewport.width}px`,
                  height: `${viewport.height}px`,
                  transform: `scale(${directScale.x}, ${directScale.y})`,
                  transformOrigin: "top left",
                }}
              />
            )}

            {mode === "comment" && ready && (
              <div
                role="application"
                aria-label="网页画面，点按选择要修改的元素"
                className="absolute inset-0 z-0 touch-none cursor-crosshair outline-none"
                onPointerDown={onOverlayPointerDown}
                onPointerMove={onOverlayPointerMove}
                onPointerUp={onOverlayPointerUp}
                onPointerLeave={() => setHoverTarget(null)}
                onPointerCancel={() => {
                  pointerStartRef.current = null;
                }}
                onContextMenu={(event) => event.preventDefault()}
                onWheel={onOverlayWheel}
              />
            )}

            {mode === "comment" && hoverTarget && (
              <div
                style={targetOverlayStyle(hoverTarget, viewport)}
                className="pointer-events-none absolute z-0 rounded border border-dashed border-info bg-info-soft"
              />
            )}

            {visibleTargets.map(({ key, target, label, active, missing, annotation }) => (
              <div
                key={key}
                style={targetOverlayStyle(target, viewport)}
                className={cn(
                  "preview-target-box pointer-events-none absolute z-10",
                  active && "preview-target-box-active",
                  missing && "preview-target-box-missing",
                )}
              >
                <button
                  type="button"
                  aria-label={
                    annotation
                      ? `编辑网页评论 ${label}：${annotation.comment.slice(0, 80)}`
                      : "继续编辑未保存的网页评论"
                  }
                  onClick={() => {
                    if (annotation) editAnnotation(annotation);
                    else setSurface("draftEditor");
                  }}
                  className="preview-anchor-hit pointer-events-auto"
                >
                  <span
                    className={cn("preview-anchor-dot", missing && "preview-anchor-dot-missing")}
                  >
                    {label}
                  </span>
                </button>
              </div>
            ))}

            {(phase === "ticket" || phase === "loading") && (
              <output
                aria-live="polite"
                className="preview-loading-state absolute inset-0 flex flex-col items-center justify-center text-center"
              >
                <span className="preview-state-icon">
                  <Loader2 className="animate-spin" size={21} />
                </span>
                <span className="preview-state-title">
                  {phase === "ticket" ? "正在准备实时编辑环境" : "正在加载网站页面"}
                </span>
                <span className="preview-state-copy">
                  加载完成后，直接点按页面任意位置即可写下修改想法，交给 AI 处理
                </span>
              </output>
            )}

            {phase === "error" && (
              <div role="alert" className="preview-error-state absolute inset-0">
                <div className="preview-error-content">
                  <span className="preview-error-icon">
                    <CircleAlert size={21} />
                  </span>
                  <h2 className="preview-error-title">暂时无法连接实时预览</h2>
                  <p className="preview-error-copy">{errorMsg || "网站加载失败，请重试。"}</p>
                  <button
                    type="button"
                    onClick={() => setReconnectKey((v) => v + 1)}
                    className="preview-primary-button mx-auto mt-3.5"
                  >
                    <RefreshCw size={16} />
                    重试
                  </button>
                </div>
              </div>
            )}
          </div>

          {selectionHint && (
            <output
              aria-live="polite"
              className="preview-toast pointer-events-none absolute bottom-[calc(92px+env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2"
            >
              {selectionHint}
            </output>
          )}
        </main>

        {surface === "none" && controlsVisible && (
          <div className="preview-bottom-layer preview-controls-enter flex-col items-center gap-2">
            {mode === "comment" && (
              <div className="preview-comment-hint">
                {draft ? (
                  <>
                    <span>有一条未保存的修改意见</span>
                    <button type="button" onClick={() => setSurface("draftEditor")}>
                      继续编辑
                    </button>
                  </>
                ) : (
                  <>
                    <MessageSquarePlus size={15} className="shrink-0" />
                    <span>点按页面任意位置即可写下修改想法，完成后点右上角「直接发送给 AI 修改」</span>
                  </>
                )}
              </div>
            )}
            {mode === "interact" && annotations.length > 0 && (
              <div
                data-testid="live-edit-interact-pending-bar"
                className="preview-comment-hint flex-wrap"
              >
                <ListChecks size={15} className="shrink-0 text-[var(--preview-accent)]" />
                <span>已标注 {annotations.length} 条待提交修改意见</span>
                <button
                  type="button"
                  onClick={() => {
                    setMode("comment");
                    setSurface("commentsDrawer");
                  }}
                >
                  查看列表
                </button>
                <button type="button" onClick={() => submitReview(true)}>
                  直接发送给 AI
                </button>
              </div>
            )}
            <div className="preview-action-dock" aria-label="站点实时编辑工具">
              <ActionBtn
                active={mode === "comment"}
                disabled={mode !== "comment" && !ready}
                label="标注"
                badge={annotations.length}
                icon={<MessageSquarePlus size={20} />}
                onClick={enterCommentMode}
              />
              <ActionBtn
                active={mode === "interact"}
                label="操作"
                icon={<Hand size={20} />}
                onClick={leaveCommentMode}
              />
              <ActionBtn
                disabled={!ready}
                label="输入"
                icon={<Keyboard size={20} />}
                onClick={() => {
                  if (mode !== "interact") leaveCommentMode();
                  setSurface("textComposer");
                }}
              />
            </div>
          </div>
        )}

        {mode === "interact" && surface === "textComposer" && (
          <form
            className="preview-bottom-layer"
            onSubmit={(event) => {
              event.preventDefault();
              if (textComposingRef.current || !textInput) return;
              if (!sendToIframe({ type: "preview.text", text: textInput })) return;
              setTextInput("");
              setSurface("none");
            }}
          >
            <div className="preview-composer">
              <button
                type="button"
                aria-label="关闭文字输入"
                onClick={() => setSurface("none")}
                className="preview-icon-button"
              >
                <X size={18} />
              </button>
              <input
                ref={textInputRef}
                value={textInput}
                onChange={(event) => setTextInput(event.target.value.slice(0, 2_000))}
                onCompositionStart={() => {
                  textComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  textComposingRef.current = false;
                }}
                aria-label="输入网页文字"
                placeholder="输入到网页当前焦点…"
                className="min-w-0 flex-1 bg-transparent px-1 text-base text-white outline-none placeholder:text-white/70"
              />
              <button
                type="submit"
                disabled={!ready || !textInput}
                aria-label="确认输入网页文字"
                className="preview-composer-submit"
              >
                <Send size={17} />
              </button>
            </div>
          </form>
        )}

        {mode === "comment" && surface === "draftEditor" && draft && (
          <SiteCommentEditor
            key={`${draft.editingId ?? "new"}:${draft.target.selector}`}
            draft={draft}
            annotationIndex={
              draft.editingId
                ? annotations.findIndex((a) => a.id === draft.editingId)
                : annotations.length
            }
            onChange={(comment) => setDraft((cur) => (cur ? { ...cur, comment } : null))}
            onHide={() => setSurface("none")}
            onCancel={() => {
              setDraft(null);
              setSurface("none");
            }}
            onSave={saveDraft}
            onDelete={draft.editingId ? () => deleteAnnotation(draft.editingId!) : undefined}
          />
        )}

        {mode === "comment" && surface === "commentsDrawer" && (
          <Modal
            open
            onOpenChange={(next) => !next && setSurface("none")}
            srTitle="站点修改意见列表"
            hideClose
            mobile="none"
            className="preview-comments-modal"
            bodyClassName="overflow-hidden p-0"
          >
            <SiteCommentsDrawer
              annotations={annotations}
              onClose={() => setSurface("none")}
              onEdit={editAnnotation}
              onDelete={deleteAnnotation}
              onSubmitReview={submitReview}
            />
          </Modal>
        )}
      </div>
      {confirmEl}
    </Modal>
  );
}

function ActionBtn({
  active = false,
  disabled = false,
  label,
  badge,
  icon,
  onClick,
}: {
  active?: boolean;
  disabled?: boolean;
  label: string;
  badge?: number;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={label === "操作" || label === "标注" ? active : undefined}
      onClick={onClick}
      className={cn("preview-action-button", active && "preview-action-button-active")}
    >
      <span className="preview-action-icon relative">
        {icon}
        {badge !== undefined && badge > 0 && (
          <span
            data-testid="live-edit-comment-badge"
            aria-label={`${badge} 条待提交评论`}
            className="absolute -right-1 -top-1 flex min-w-5 items-center justify-center rounded-full bg-[var(--preview-accent)] px-1 text-micro font-bold leading-4 text-[var(--preview-accent-fg)] tabular-nums"
          >
            {badge}
          </span>
        )}
      </span>
      <span>{label}</span>
    </button>
  );
}

function DeviceBtn({
  active,
  label,
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={`${label}预览`}
      aria-pressed={active}
      onClick={onClick}
      className={cn("preview-device-button", active && "preview-device-button-active")}
    >
      {children}
      <span className="hidden lg:inline">{label}</span>
    </button>
  );
}

function SiteCommentEditorActions({
  editing,
  canSave,
  onCancel,
  onSave,
  onDelete,
}: {
  editing: boolean;
  canSave: boolean;
  onCancel: () => void;
  onSave: () => void;
  onDelete?: () => void;
}) {
  return (
    <div className="mt-2 flex items-center justify-between gap-2 border-t border-white/10 pt-2">
      <div className="flex items-center gap-1">
        {onDelete && (
          <button
            type="button"
            aria-label="删除该评论"
            onClick={onDelete}
            className="preview-secondary-button preview-destructive-button"
          >
            <Trash2 size={15} />
            删除
          </button>
        )}
        <button type="button" onClick={onCancel} className="preview-secondary-button">
          {editing ? "取消修改" : "取消草稿"}
        </button>
      </div>
      <button
        type="button"
        disabled={!canSave}
        onClick={onSave}
        title="⌘/Ctrl + Enter"
        className="preview-primary-button oc-btn-tactile"
      >
        <Check size={15} />
        {editing ? "保存" : "添加评论"}
      </button>
    </div>
  );
}

function SiteCommentEditor({
  draft,
  annotationIndex,
  onChange,
  onHide,
  onCancel,
  onSave,
  onDelete,
}: {
  draft: CommentDraft;
  annotationIndex: number;
  onChange: (value: string) => void;
  onHide: () => void;
  onCancel: () => void;
  onSave: () => void;
  onDelete?: () => void;
}) {
  const [developerMode] = useDeveloperMode();
  const textareaRef: RefObject<HTMLTextAreaElement | null> = useRef(null);
  const canSave = Boolean(draft.comment.trim()) && !draft.targetMissing;

  useEffect(() => {
    const frame = requestAnimationFrame(() => textareaRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const { kindLabel, readableText, primaryLabel } = describeElementTarget(draft.target);
  return (
    <div className="preview-bottom-layer">
      <section className="preview-comment-editor" aria-label="编辑站点修改意见">
        <div className="flex min-w-0 items-start gap-3">
          <span className="preview-anchor-dot static mt-0.5 shrink-0 translate-x-0 translate-y-0">
            {annotationIndex + 1}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-meta font-semibold text-white/95">
              {primaryLabel}
            </div>
            <div className="mt-1 flex min-w-0 items-center gap-1.5 text-micro">
              {readableText && (
                <span className="shrink-0 rounded-md bg-white/[0.1] px-1.5 py-0.5 text-white/80">
                  {kindLabel}
                </span>
              )}
              {developerMode && draft.target.selector && (
                <span className="hidden min-w-0 truncate font-mono text-white/40 sm:inline">
                  {draft.target.selector}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            aria-label="收起评论编辑器"
            onClick={onHide}
            className="preview-icon-button -mr-1 -mt-1"
          >
            <X size={17} />
          </button>
        </div>
        <textarea
          ref={textareaRef}
          value={draft.comment}
          maxLength={2_000}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
            if (event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (canSave) onSave();
          }}
          aria-label="描述网页修改"
          placeholder="例如：主标题字号调大一些，按钮改成圆角绿色并居中。"
          className="mt-3 min-h-20 w-full resize-none bg-transparent text-base leading-6 text-white outline-none placeholder:text-white/70 md:text-sm"
        />
        <SiteCommentEditorActions
          editing={Boolean(draft.editingId)}
          canSave={canSave}
          onCancel={onCancel}
          onSave={onSave}
          onDelete={onDelete}
        />
      </section>
    </div>
  );
}

function SiteCommentDrawerItem({
  annotation,
  index,
  developerMode,
  onEdit,
  onDelete,
}: {
  annotation: ContainerWebAnnotation;
  index: number;
  developerMode: boolean;
  onEdit: (annotation: ContainerWebAnnotation) => void;
  onDelete: (id: string) => void;
}) {
  const { kindLabel, readableText, primaryLabel } = describeElementTarget(annotation.target);
  return (
    <div className="flex items-start gap-1 rounded-2xl border border-white/15 bg-white/[0.06] p-2 transition-colors hover:border-white/25 hover:bg-white/[0.08]">
      <button
        type="button"
        onClick={() => onEdit(annotation)}
        className="preview-comment-item flex min-h-11 min-w-0 flex-1 items-start gap-3 rounded-xl p-2 text-left hover:bg-white/[0.05]"
      >
        <span
          className={cn(
            "preview-anchor-dot static shrink-0 translate-x-0 translate-y-0 tabular-nums",
            annotation.missing && "preview-anchor-dot-missing",
          )}
        >
          {index + 1}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            {readableText && (
              <span className="shrink-0 rounded-md bg-white/[0.1] px-1.5 py-0.5 text-micro text-white/80">
                {kindLabel}
              </span>
            )}
            <span className="truncate text-meta font-semibold text-white/95">
              {primaryLabel}
            </span>
          </span>
          <span className="mt-1 line-clamp-3 block text-sm leading-5 text-white/85">
            {annotation.comment}
          </span>
          {developerMode && annotation.target.selector && (
            <span className="mt-1 block truncate font-mono text-micro text-white/40">
              {annotation.target.selector}
            </span>
          )}
        </span>
      </button>
      <button
        type="button"
        aria-label={`删除评论 ${index + 1}`}
        onClick={() => onDelete(annotation.id)}
        className="preview-icon-button preview-delete-button oc-icon-btn-tactile"
      >
        <Trash2 size={15} />
      </button>
    </div>
  );
}

function SiteCommentsDrawer({
  annotations,
  onClose,
  onEdit,
  onDelete,
  onSubmitReview,
}: {
  annotations: ContainerWebAnnotation[];
  onClose: () => void;
  onEdit: (annotation: ContainerWebAnnotation) => void;
  onDelete: (id: string) => void;
  onSubmitReview: (autoSend: boolean) => void;
}) {
  const [developerMode] = useDeveloperMode();
  return (
    <section className="preview-comments-drawer">
      <header className="flex items-center justify-between border-b border-white/10 px-4 py-3.5">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-white/95">修改意见</h2>
          <p className="mt-0.5 text-xs tabular-nums text-white/75">
            {annotations.length}/{MAX_ANNOTATIONS} 条
          </p>
        </div>
        <button
          type="button"
          aria-label="关闭评论列表"
          onClick={onClose}
          className="preview-icon-button oc-icon-btn-tactile"
        >
          <X size={18} />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {annotations.length === 0 ? (
          <div className="flex min-h-48 flex-col items-center justify-center gap-3 px-6 text-center text-white/75">
            <span className="flex size-11 items-center justify-center rounded-2xl border border-white/15 bg-white/[0.06]">
              <MessageSquarePlus size={20} />
            </span>
            <p className="text-sm leading-6">还没有修改意见，关闭列表后点按页面内容即可添加。</p>
          </div>
        ) : (
          <div className="space-y-2">
            {annotations.map((annotation, index) => (
              <SiteCommentDrawerItem
                key={annotation.id}
                annotation={annotation}
                index={index}
                developerMode={developerMode}
                onEdit={onEdit}
                onDelete={onDelete}
              />
            ))}
          </div>
        )}
      </div>
      {annotations.length > 0 ? (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/15 px-4 py-3">
          <button
            type="button"
            onClick={() => onSubmitReview(false)}
            className="preview-secondary-button border border-white/15 bg-white/[0.06]"
          >
            放入输入框微调
          </button>
          <button
            type="button"
            onClick={() => onSubmitReview(true)}
            className="preview-primary-button"
          >
            <span>直接发送给 AI 修改</span>
            <Send size={14} />
          </button>
        </div>
      ) : (
        <p className="border-t border-white/15 px-4 py-3 text-xs leading-5 text-white/70">
          点击任意条目可重新编辑；完成后点右上角「直接发送给 AI 修改」或「放入输入框微调」。
        </p>
      )}
    </section>
  );
}
