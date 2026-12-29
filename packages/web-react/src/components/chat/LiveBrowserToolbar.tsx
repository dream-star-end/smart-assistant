export {
  LiveBrowserLoadingView, LiveBrowserUnavailableView, LiveBrowserConnectErrorView, LiveBrowserErrorBanner,
  LiveBrowserIdleView, LiveBrowserTakeoverDock, type LiveBrowserIdleViewProps,
} from "../../lib/chat/LiveBrowserStatusViews";
/**
 * Clarvy Atelier browser chrome toolbar, tab strip & integrated telemetry ribbon (OCV5-857).
 *
 * Uses CSS Container Queries (`@container lb-shell`) to adapt cleanly across 320–440px sidebars
 * and fullscreen theater mode without squishing the address bar or stacking duplicate headers.
 */
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Copy,
  Ellipsis,
  Globe,
  Hand,
  Lock,
  Maximize2,
  Minimize2,
  Plus,
  Power,
  RotateCw,
  ShieldAlert,
  Square,
  Target,
  X,
} from "lucide-react";
import { type FormEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LiveBrowserTabInfo } from "../../lib/liveBrowserApi";
import type {
  LiveBrowserConnectionStatus,
  LiveBrowserStreamStats,
} from "../../lib/liveBrowserStreamClient";
import { Popover, PopoverContent, PopoverTrigger, Spinner } from "../ui";
import type { LiveBrowserZoomMode } from "./LiveBrowserCanvas";

export type LiveBrowserControlPhase = "acquiring" | "releasing" | "uncertain" | "syncing";

export interface LiveBrowserToolbarProps {
  url?: string;
  title?: string;
  loading?: boolean;
  capturedAt?: number;
  tabs: readonly LiveBrowserTabInfo[];
  addressDraft: string;
  onAddressDraftChange: (value: string) => void;
  onAddressEditingChange: (editing: boolean) => void;
  onAddressSubmit: (e: FormEvent) => void;
  effectiveTakeover: boolean;
  controlPhase?: LiveBrowserControlPhase;
  syncingFrame?: boolean;
  takeoverLeaseMode?: "none" | "exclusive" | "compat";
  lockedByAssistant: boolean;
  running: boolean;
  canPauseAndTakeover: boolean;
  canAutoSendContinue: boolean;
  originMismatchLocked: boolean;
  originMismatchDismissed: boolean;
  onReopenOriginMismatch: () => void;
  busy: boolean;
  expanded: boolean;
  expandBtnRef?: RefObject<HTMLButtonElement | null>;
  zoomMode: LiveBrowserZoomMode;
  onToggleZoom: () => void;
  captureFocused: boolean;
  onReleaseCaptureFocus: () => void;
  connectionStatus: LiveBrowserConnectionStatus;
  hasConnectionError: boolean;
  streamStats: LiveBrowserStreamStats;
  onHistory: (action: "back" | "forward" | "reload" | "stop") => void;
  onTabSelect: (tab: LiveBrowserTabInfo) => void;
  onTabClose: (tab: LiveBrowserTabInfo) => void;
  onTabNew: () => void;
  onEnterTakeover: () => void;
  onPauseAndTakeover: () => void;
  onHandBackAndContinue: () => void;
  onHandBackOnly: () => void;
  onPoint?: () => void;
  onToggleExpand: () => void;
  onCloseBrowser: () => void;
  onCopyUrl: () => void | Promise<boolean | void>;
  onScreenshot: () => void;
}

function formatSyncTime(ts?: number): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function LiveBrowserToolbar({
  url,
  title,
  loading = false,
  capturedAt,
  tabs,
  addressDraft,
  onAddressDraftChange,
  onAddressEditingChange,
  onAddressSubmit,
  effectiveTakeover,
  controlPhase,
  syncingFrame = false,
  takeoverLeaseMode = "none",
  lockedByAssistant,
  running,
  canPauseAndTakeover,
  canAutoSendContinue,
  originMismatchLocked,
  originMismatchDismissed,
  onReopenOriginMismatch,
  busy,
  expanded,
  expandBtnRef,
  zoomMode,
  onToggleZoom,
  captureFocused,
  onReleaseCaptureFocus,
  connectionStatus,
  hasConnectionError,
  streamStats,
  onHistory,
  onTabSelect,
  onTabClose,
  onTabNew,
  onEnterTakeover,
  onPauseAndTakeover,
  onHandBackAndContinue,
  onHandBackOnly,
  onPoint,
  onToggleExpand,
  onCloseBrowser,
  onCopyUrl,
  onScreenshot,
}: LiveBrowserToolbarProps) {
  const [closePopoverOpen, setClosePopoverOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [compact, setCompact] = useState(false);
  const toolbar = useRef<HTMLDivElement>(null);

  // Use the actual column width, including when the inspector is resized without a window resize.
  useLayoutEffect(() => {
    const el = toolbar.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const width = el.clientWidth;
      if (width) setCompact(width < 510);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setClosePopoverOpen(false);
    setToolsOpen(false);
  }, [compact, expanded, effectiveTakeover]);
  const [urlCopied, setUrlCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);

  const hasControlPhase = Boolean(controlPhase);
  const showTakeover = effectiveTakeover && !hasControlPhase;
  const writeLocked = lockedByAssistant || !effectiveTakeover || hasControlPhase || syncingFrame;

  useEffect(() => {
    if (writeLocked) setClosePopoverOpen(false);
  }, [writeLocked]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const isHttps = (url ?? "").startsWith("https://");
  const writeDisabledTitle = (() => {
    if (controlPhase === "acquiring") return "正在申请控制权，当前只读";
    if (controlPhase === "releasing") return "正在交还控制权，当前只读";
    if (controlPhase === "uncertain") return "控制权状态待核对，请先点击「重新核对」";
    if (controlPhase === "syncing" || syncingFrame) return "正在同步浏览器状态，当前只读";
    if (lockedByAssistant) {
      return running ? "助手执行中，暂不可操作" : "助手正在执行浏览器步骤，稍候即可接管";
    }
    if (!effectiveTakeover) return "观看模式下只读，请先点击「接管」";
    return null;
  })();
  const isReconnecting = connectionStatus === "reconnecting";
  const isReplaced = connectionStatus === "replaced";
  const isDisconnected = isReconnecting || isReplaced || hasConnectionError;

  const dotState = isDisconnected
    ? isReconnecting || isReplaced
      ? "reconnecting"
      : "error"
    : controlPhase === "uncertain"
      ? "uncertain"
      : hasControlPhase
        ? "busy"
        : lockedByAssistant
          ? "busy"
          : showTakeover
            ? "takeover"
            : "live";

  const telemetryText = (() => {
    if (isReplaced) return "已被替换";
    if (isReconnecting) return "重连中";
    if (hasConnectionError) return "连接异常";
    if (controlPhase === "uncertain") return "待核对";
    if (controlPhase === "acquiring") return "接管中";
    if (controlPhase === "releasing") return "交还中";
    if (controlPhase === "syncing") return "同步中";
    if (showTakeover) return connectionStatus === "connected" ? "实时流" : "自动同步";
    return "实时同步中";
  })();

  const telemetryTitle = (() => {
    if (isReplaced) return "当前浏览器画面已在其他标签页接管";
    if (isReconnecting) return "实时连接中断，正在自动重连";
    if (hasConnectionError) return "云端浏览器连接异常，请稍候或点击重试";
    if (controlPhase === "uncertain") return "控制权状态未确认，当前只读；请点击「重新核对」";
    if (controlPhase === "acquiring") return "正在向云端浏览器申请控制权";
    if (controlPhase === "releasing") return "正在将控制权交还给助手";
    if (controlPhase === "syncing") return "正在同步浏览器控制权与页面状态";
    if (connectionStatus === "connected" && streamStats.mode === "ws") {
      const parts = ["实时流"];
      if (streamStats.fps > 0) parts.push(`${streamStats.fps} fps`);
      if (streamStats.rttMs !== null) parts.push(`${streamStats.rttMs}ms`);
      return parts.join(" · ");
    }
    const ts = formatSyncTime(capturedAt);
    return ts ? `自动轮询同步 · ${ts}` : "自动轮询同步";
  })();

  const handleCopyClick = async () => {
    if (!url) return;
    const ok = await onCopyUrl();
    if (ok === false) return;
    setUrlCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setUrlCopied(false);
    }, 1500);
  };

  const tools = (
    <>
      {tabs.length <= 1 && (
        <button
          type="button"
          className="lb-icon-btn oc-btn-tactile"
          aria-label="新建标签页"
          title={writeDisabledTitle ?? "新建标签页"}
          disabled={busy || writeLocked}
          data-testid="live-browser-new-tab-btn"
          onClick={() => { setToolsOpen(false); onTabNew(); }}
        >
          <Plus size={15} aria-hidden />
          {compact && "新建标签页"}
        </button>
      )}
      <button
        type="button"
        className="lb-zoom-btn inline-flex items-center justify-center font-mono tabular-nums whitespace-nowrap oc-btn-tactile"
        data-active={zoomMode === "1:1" ? "true" : "false"}
        aria-label={zoomMode === "fit" ? "切换为 1:1 原始比例" : "切换为适应视口"}
        title={zoomMode === "fit" ? "切换为 1:1 原始像素比例" : "切换为自适应缩放"}
        data-testid="live-browser-zoom-btn"
        onClick={() => { setToolsOpen(false); onToggleZoom(); }}
      >
        {compact ? (
          <><Maximize2 size={15} aria-hidden />{zoomMode === "1:1" ? "适应窗口" : "原始大小 (1:1)"}</>
        ) : zoomMode === "1:1" ? "1:1" : "适应"}
      </button>
      <button
        type="button"
        className="lb-icon-btn oc-btn-tactile"
        aria-label="保存当前画面截图"
        title="保存当前画面截图"
        data-testid="live-browser-screenshot-btn"
        onClick={() => { setToolsOpen(false); onScreenshot(); }}
      >
        <Camera size={15} aria-hidden />
        {compact && "保存截图"}
      </button>
      <Popover open={closePopoverOpen && !writeLocked} onOpenChange={(next) => {
        if (!writeLocked) setClosePopoverOpen(next);
      }}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="lb-icon-btn lb-icon-btn-danger oc-btn-tactile"
            aria-label="关闭云端浏览器"
            title={writeDisabledTitle ?? "关闭云端浏览器"}
            disabled={busy || writeLocked}
            data-testid="live-browser-close-btn"
          >
            <Power size={15} aria-hidden />
            {compact && "关闭浏览器"}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={8} className="w-64 p-3">
          <p className="text-section font-semibold text-fg">关闭云端浏览器？</p>
          <p className="mt-1 text-caption leading-relaxed text-muted">
            将关闭所有标签页。已保存的登录状态会保留。
          </p>
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              className="lb-overlay-btn oc-btn-tactile oc-btn-secondary-craft"
              onClick={() => setClosePopoverOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy || writeLocked}
              className="lb-overlay-btn lb-overlay-btn-danger oc-btn-tactile"
              data-testid="live-browser-close-confirm"
              onClick={() => {
                if (writeLocked) return;
                setClosePopoverOpen(false);
                setToolsOpen(false);
                onCloseBrowser();
              }}
            >
              确认关闭
            </button>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );

  return (
    <>
      {/* Unified Clarvy Atelier Browser Chrome */}
      <div ref={toolbar} className="lb-toolbar flex items-center" data-expanded={expanded ? "true" : "false"}>
        {expanded && (
          <span className="lb-chrome-dots inline-flex items-center shrink-0" aria-hidden>
            <span />
            <span />
            <span />
          </span>
        )}

        <div className="lb-nav-group">
          <button
            type="button"
            className="lb-icon-btn oc-btn-tactile"
            aria-label="后退"
            title={writeDisabledTitle ?? "后退"}
            disabled={busy || writeLocked}
            onClick={() => onHistory("back")}
          >
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            className="lb-icon-btn oc-btn-tactile"
            aria-label="前进"
            title={writeDisabledTitle ?? "前进"}
            disabled={busy || writeLocked}
            onClick={() => onHistory("forward")}
          >
            <ArrowRight size={14} />
          </button>
          {loading ? (
            <button
              type="button"
              className="lb-icon-btn oc-btn-tactile"
              aria-label="停止加载"
              title={writeDisabledTitle ?? "停止加载"}
              disabled={writeLocked}
              data-testid="live-browser-stop-btn"
              onClick={() => onHistory("stop")}
            >
              <X size={13} />
            </button>
          ) : (
            <button
              type="button"
              className="lb-icon-btn oc-btn-tactile"
              aria-label="刷新页面"
              title={writeDisabledTitle ?? "刷新页面"}
              disabled={busy || writeLocked}
              onClick={() => onHistory("reload")}
            >
              <RotateCw size={13} className={busy ? "lb-spin" : undefined} />
            </button>
          )}
        </div>

        <form
          className="lb-address-form flex items-center gap-1.5 rounded-md"
          onSubmit={(e) => {
            if (writeLocked) {
              e.preventDefault();
              return;
            }
            onAddressSubmit(e);
          }}
        >
          <span className="lb-address-icon inline-flex items-center justify-center shrink-0" data-secure={isHttps ? "true" : "false"} aria-hidden>
            {isHttps ? <Lock size={11} /> : <Globe size={11} />}
          </span>
          <input
            type="text"
            value={addressDraft}
            readOnly={writeLocked}
            title={writeDisabledTitle ?? undefined}
            onFocus={() => {
              if (!writeLocked) onAddressEditingChange(true);
            }}
            onBlur={() => onAddressEditingChange(false)}
            onChange={(e) => {
              if (!writeLocked) onAddressDraftChange(e.target.value);
            }}
            placeholder="输入网址并回车…"
            aria-label="浏览器地址栏"
            className="lb-address-input flex-auto min-w-0"
            data-testid="live-browser-address"
          />
          {url && (
            <button
              type="button"
              className="lb-address-copy inline-flex items-center justify-center rounded-full shrink-0"
              aria-label="复制当前网址"
              title="复制当前网址"
              data-testid="live-browser-copy-url"
              onClick={() => void handleCopyClick()}
            >
              {urlCopied ? <Check size={11} className="text-success" /> : <Copy size={11} />}
            </button>
          )}
        </form>

        <div className="lb-toolbar-actions inline-flex items-center shrink-0">
          {hasControlPhase ? (
            controlPhase === "uncertain" ? (
              <>
              <button
                type="button"
                className="lb-cta-btn oc-btn-tactile"
                data-variant="uncertain"
                disabled={busy}
                title="重新核对浏览器控制权并同步状态"
                data-testid="live-browser-recheck-btn"
                onClick={onHandBackAndContinue}
              >
                <RotateCw size={13} className={busy ? "lb-spin" : undefined} aria-hidden />
                重新核对
              </button>
              <button type="button" className="lb-cta-btn oc-btn-tactile" disabled={busy}
                data-testid="live-browser-release-only-retry" onClick={onHandBackOnly}
                title="核对并仅交还浏览器，不通知助手继续">仅交还</button>
              </>
            ) : (
              <button
                type="button"
                className="lb-cta-btn oc-btn-tactile"
                data-variant="phase"
                disabled
                title={writeDisabledTitle ?? undefined}
                data-testid="live-browser-control-phase-btn"
              >
                <Spinner size={12} />
                {controlPhase === "acquiring"
                  ? "正在接管…"
                  : controlPhase === "releasing"
                    ? "正在交还…"
                    : "状态同步中…"}
              </button>
            )
          ) : showTakeover ? (
            <>
              <button
                type="button"
                className="lb-cta-btn oc-btn-tactile oc-btn-primary-craft"
                data-variant="takeover"
                data-testid="live-browser-handback-btn"
                title={
                  canAutoSendContinue
                    ? "交还控制权并立即通知助手继续当前任务"
                    : "交还控制权并将续跑指令填入输入框"
                }
                onClick={onHandBackAndContinue}
              >
                <Check size={13} />
                {canAutoSendContinue ? "交还并继续" : "交还并填入"}
              </button>
              <button
                type="button"
                className="lb-cta-btn lb-cta-secondary oc-btn-tactile"
                data-variant="secondary"
                data-testid="live-browser-handback-only-btn"
                title="仅交还控制权给助手，不发送对话消息"
                onClick={onHandBackOnly}
              >
                仅交还
              </button>
            </>
          ) : lockedByAssistant && running && canPauseAndTakeover ? (
            <button
              type="button"
              className="lb-cta-btn oc-btn-tactile"
              data-variant="watch"
              title="停止当前助手回合，并在停止后进入人工接管"
              data-testid="live-browser-pause-takeover-btn"
              onClick={onPauseAndTakeover}
            >
              <Square size={11} className="fill-current" aria-hidden />
              停止本轮并接管
            </button>
          ) : (
            <button
              type="button"
              className="lb-cta-btn oc-btn-tactile"
              data-variant="watch"
              disabled={lockedByAssistant || originMismatchLocked}
              title={
                lockedByAssistant
                  ? running
                    ? "助手正在操作浏览器，本轮结束或停止后即可接管"
                    : "助手正在执行浏览器步骤，稍候即可接管"
                  : originMismatchLocked
                    ? "请先核对域名提示并确认后再接管"
                    : "接管云端浏览器"
              }
              data-testid="live-browser-takeover-btn"
              onClick={onEnterTakeover}
            >
              <Hand size={13} />
              {lockedByAssistant ? "助手操作中" : "接管"}
            </button>
          )}

          {onPoint && (
            <button
              type="button"
              className="lb-cta-btn lb-cta-point oc-btn-tactile"
              data-variant="point"
              aria-label="指给助手" title="指给助手：点选或框选网页内容"
              data-testid="live-browser-point-btn"
              onClick={onPoint}
            >
              <Target size={15} aria-hidden />
              <span>指给助手</span>
            </button>
          )}

          <div className="lb-util-group">
            <button
              ref={expanded ? undefined : expandBtnRef}
              type="button"
              className="lb-icon-btn oc-btn-tactile"
              aria-label={expanded ? "退出放大视图" : "放大浏览器视图"}
              title={expanded ? "缩小回侧栏 (Esc)" : "放大为沉浸全屏视口"}
              data-testid="live-browser-expand-btn"
              onClick={onToggleExpand}
            >
              {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
            {compact ? (
              <Popover open={toolsOpen} onOpenChange={(open) => {
                setToolsOpen(open);
                if (!open) setClosePopoverOpen(false);
              }}>
                <PopoverTrigger asChild>
                  <button type="button" className="lb-icon-btn oc-btn-tactile"
                    aria-label="更多浏览器工具" title="更多浏览器工具" data-testid="live-browser-more">
                    <Ellipsis size={17} aria-hidden />
                  </button>
                </PopoverTrigger>
                <PopoverContent align="end" sideOffset={6} className="lb-tools w-48 p-1.5" aria-label="浏览器工具">
                  {tools}
                </PopoverContent>
              </Popover>
            ) : tools}
          </div>
        </div>
      </div>

      {/* Multi-tab strip (rendered when >1 tab; single-tab + button stays in toolbar) */}
      {tabs.length > 1 && (
        <div className="lb-tabs flex items-center gap-1" role="tablist" aria-label="浏览器标签页" data-testid="live-browser-tabs">
          {tabs.map((t) => (
            <div key={t.id ?? t.index} className="lb-tab inline-flex items-center gap-1 shrink-0" data-active={t.active ? "true" : "false"}>
              <button
                type="button"
                role="tab"
                aria-selected={t.active}
                disabled={busy || writeLocked}
                className="lb-tab-select truncate"
                title={writeDisabledTitle ?? (t.title || t.url)}
                onClick={() => onTabSelect(t)}
              >
                {t.title || t.url || `标签页 ${t.index + 1}`}
              </button>
              <button
                type="button"
                disabled={busy || writeLocked}
                className="lb-tab-close inline-flex items-center justify-center"
                aria-label={`关闭标签页 ${t.title || t.index + 1}`}
                title={writeDisabledTitle ?? undefined}
                onClick={() => onTabClose(t)}
              >
                <X size={11} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="lb-icon-btn oc-btn-tactile"
            aria-label="新建标签页"
            title={writeDisabledTitle ?? "新建标签页"}
            disabled={busy || writeLocked}
            data-testid="live-browser-new-tab-btn"
            onClick={onTabNew}
          >
            <Plus size={12} />
          </button>
        </div>
      )}

      {/* Integrated Status & Telemetry Ribbon */}
      <div
        className="lb-status-ribbon flex items-center justify-between gap-2 min-w-0 max-w-full"
        data-takeover={showTakeover ? "true" : "false"}
        data-connection={dotState}
        data-control-phase={controlPhase ?? undefined}
        data-testid="live-browser-status"
      >
        <div className="lb-status-left flex items-center min-w-0 flex-auto">
          <span
            className="lb-live-dot rounded-full shrink-0"
            data-state={dotState}
            data-takeover={showTakeover ? "true" : "false"}
            data-busy={lockedByAssistant || hasControlPhase ? "true" : "false"}
            aria-hidden
          />
          <span className="lb-status-text truncate" title={title}>
            {isReplaced
              ? "已在其他标签页接管实时画面 · 可点击画布上方「重新连接」切回本页"
              : isReconnecting
                ? "实时连接已中断，正在自动重连…"
                : hasConnectionError
                  ? "云端浏览器连接异常 · 画面可能未及时更新"
                  : controlPhase === "uncertain"
                    ? "控制权状态待核对（只读）· 请点击「重新核对」确认控制权"
                    : controlPhase === "acquiring"
                      ? "正在申请浏览器控制权（只读）…"
                      : controlPhase === "releasing"
                        ? "正在将控制权交还给助手（只读）…"
                        : controlPhase === "syncing"
                          ? "正在同步浏览器控制权与画面（只读）…"
                          : lockedByAssistant
                            ? running
                              ? "助手正在浏览 · 可停止本轮并接管"
                              : "助手正在执行浏览器步骤，稍候即可接管"
                            : showTakeover
                              ? (() => {
                                  const prefix =
                                    takeoverLeaseMode === "exclusive"
                                      ? "独占接管中"
                                      : takeoverLeaseMode === "compat"
                                        ? "已接管（多人同时操作时可能互相覆盖）"
                                        : "已接管";
                                  const actionHint = canAutoSendContinue ? "交还并继续" : "交还并填入";
                                  return title
                                    ? `${prefix} · ${title}`
                                    : `${prefix} · 可直接键鼠操作或粘贴文本，完成后点击「${actionHint}」`;
                                })()
                              : originMismatchLocked
                                ? "请先核对网页域名"
                                : title
                                ? `点击接管 · ${title}`
                                : "实时画面 · 点击网页即可接管"}
          </span>
        </div>

        <div className="lb-status-right inline-flex items-center gap-1.5 shrink-0">
          {originMismatchLocked && originMismatchDismissed && !showTakeover && (
            <button
              type="button"
              className="lb-status-action inline-flex items-center gap-1 rounded-full whitespace-nowrap oc-btn-tactile"
              data-testid="live-browser-reopen-mismatch"
              onClick={onReopenOriginMismatch}
            >
              <ShieldAlert size={11} aria-hidden />
              核对网页域名
            </button>
          )}
          {showTakeover && captureFocused && (
            <button
              type="button"
              className="lb-status-kbd-hint inline-flex items-center gap-1 whitespace-nowrap lb-status-kbd-btn"
              title="按 Shift+Esc 或点击此处退出键盘捕获"
              onClick={onReleaseCaptureFocus}
            >
              <kbd className="oc-kbd">Shift</kbd>
              <span>+</span>
              <kbd className="oc-kbd">Esc</kbd>
              <span>释放键盘</span>
            </button>
          )}
          {expanded && !captureFocused && (
            <span className="lb-status-kbd-hint inline-flex items-center gap-1 whitespace-nowrap">
              <kbd className="oc-kbd">Esc</kbd>
              <span>返回侧栏</span>
            </span>
          )}
          <span
            className="lb-status-meta shrink-0 tabular-nums"
            data-mode={
              isDisconnected || controlPhase === "uncertain"
                ? "warn"
                : hasControlPhase
                  ? "sync"
                  : connectionStatus === "connected"
                    ? "ws"
                    : "polling"
            }
            data-testid="live-browser-telemetry"
            title={telemetryTitle}
          >
            {telemetryText}
          </span>
        </div>
      </div>
    </>
  );
}
