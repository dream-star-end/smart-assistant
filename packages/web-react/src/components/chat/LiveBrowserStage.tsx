/**
 * Live cloud browser viewport & human takeover orchestrator (OCV5-813 / OCV5-857).
 *
 * Strictly lazily loaded inside BrowserView so zero bytes enter the initial bundle.
 * Orchestrates:
 * - Real-time WebSocket binary frame stream (`LiveBrowserStreamClient`) with automatic
 *   graceful fallback to adaptive HTTP polling (`liveBrowserApi`).
 * - Clarvy Atelier browser chrome (`LiveBrowserToolbar`) & interactive canvas (`LiveBrowserCanvas`).
 * - Exclusive human/assistant takeover arbitration, cross-origin handoff guard,
 *   one-click "交还并继续" + session-level `BrowserHandoffBlock` sync.
 */
import type {
  BrowserHandoffResumeWhen,
  LiveBrowserDecodedFrame,
  LiveBrowserHandoffReadyMessage,
  LiveBrowserMouseButton,
  LiveBrowserStatePayload,
} from "@openclaude/protocol/browser";
import * as RD from "@radix-ui/react-dialog";
import {
  Check,
  Maximize2,
  Minimize2,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useImperativeHandle,
  type Ref,
  useEffect,
  useRef,
  useState,
} from "react";
import { apiErrorMessage } from "../../lib/api";
import {
  type LiveBrowserActionPayload,
  type LiveBrowserState,
  type LiveBrowserTabInfo,
  fetchLiveBrowserState,
  normalizeBrowserUrlInput,
  sendLiveBrowserAction,
} from "../../lib/liveBrowserApi";
import {
  type LiveBrowserConnectionStatus,
  LiveBrowserStreamClient,
  type LiveBrowserStreamStats,
} from "../../lib/liveBrowserStreamClient";
import type { AuthSession } from "../../lib/types";
import { useChatInteraction } from "../tool/context";
import { useToast } from "../ui";
import {
  LiveBrowserCanvas,
  type LiveBrowserCanvasHandle,
  type LiveBrowserZoomMode,
} from "./LiveBrowserCanvas";
import {
  LiveBrowserConnectErrorView,
  LiveBrowserErrorBanner,
  LiveBrowserIdleView,
  LiveBrowserLoadingView,
  LiveBrowserTakeoverDock,
  LiveBrowserToolbar,
  LiveBrowserUnavailableView,
} from "./LiveBrowserToolbar";
import {
  AUTO_RESUME_SAFE_CONTINUE_MESSAGE,
  type AutoResumeBindingContext,
  type AutoResumeSnapshot,
  LiveBrowserAutoResumeController,
  evaluateClientResumeWhenUrl,
  formatAutoResumeUiFilename,
  hasClientOnlyUrlResumeWhen,
  sanitizeHandoffContinuePrompt,
} from "./liveBrowserAutoResume";
import {
  type LiveBrowserHandoffPhase,
  type LiveBrowserHandoffRequest,
  notifyLiveBrowserHandback,
  notifyLiveBrowserHandoffPhase,
  registerLiveBrowserHandbackHandler,
  useInspectorStopTurn,
} from "../../lib/chat/inspectorState";
import { isBrowserInstruction, safeBrowserLink } from "./browserIntent";
import { LiveBrowserPoint } from "./LiveBrowserPoint";
import "./liveBrowser.css";

type Handback = { kind: "only" | "continue" | "auto" | "point"; message?: string };
const sensitiveStep = (url?: string) =>
  /(?:^|[./_?#&=-])(?:auth|oauth2?|login|log-in|signin|sign-in|password|sso|otp|mfa|2fa|verify|captcha|authorize|consent|checkout|payment|pay|billing|accounts?|challenge)(?:[./_?#&=-]|$)/i.test(url ?? "");

const MAX_POLL_BACKOFF_MS = 30_000;
const UNAVAILABLE_BASE_BACKOFF_MS = 3_000;
const HTTP_TAKEOVER_RENEW_MS = 30_000;
const SAFE_HANDBACK_CONTINUE_MESSAGE = AUTO_RESUME_SAFE_CONTINUE_MESSAGE;

/** Convert native key + CDP modifier bitmask to Playwright `press` expression for HTTP fallback. */
export function formatPlaywrightKey(key: string, modifiers = 0): string {
  const baseKey = key === " " ? "Space" : key;
  const mods: string[] = [];
  if (modifiers & 2 || modifiers & 4) mods.push("Control");
  if (modifiers & 1) mods.push("Alt");
  if (
    (modifiers & 8) &&
    (baseKey === "Tab" || baseKey.startsWith("Arrow") || baseKey === "Home" || baseKey === "End")
  ) {
    mods.push("Shift");
  }
  return mods.length > 0 ? `${mods.join("+")}+${baseKey}` : baseKey;
}

export interface LiveBrowserStageProps {
  /** Embedded service account verification: release this exact stage, never send a chat turn. */
  releaseOnlyRef?: Ref<() => Promise<boolean>>;
  agentId: string;
  auth: AuthSession;
  /** Whether the assistant is currently executing a browser tool step (speeds up idle→active detection). */
  running?: boolean;
  /** Whether this view is currently hidden behind another sub-mode (e.g. 步骤记录 keep-alive). */
  hidden?: boolean;
  suggestedUrl?: string;
  /** Optional one-click handoff request emitted by a chat `browser_handoff` card. */
  handoffRequest?: (LiveBrowserHandoffRequest & { nonce: number }) | null;
  /** Notifies parent once a handoff request has been settled so remounting never replays it. */
  onHandoffSettled?: (nonce: number) => void;
  /** Prefill a continuation prompt into Composer when the user hands control back. */
  onHandBackToComposer?: (draft: string) => void;
  /** Stop the currently running assistant turn so the user can take over immediately. */
  onStopTurn?: () => void;
  /** Reports active status upward so BrowserView can render a live status indicator. */
  onActiveStateChange?: (active: boolean) => void;
}

interface HandoffOriginMismatch {
  expectedOrigin: string;
  expectedHost: string;
  actualOrigin: string;
  actualHost: string;
  continuePrompt: string | null;
  handoffId?: string | null;
  nonce?: number | null;
  resumeWhen?: BrowserHandoffResumeWhen;
}

function LiveBrowserAutoResumeStrip({
  snapshot,
  onContinueNow,
  onWait,
  onManualHandBack,
}: {
  snapshot: AutoResumeSnapshot;
  onContinueNow: () => void;
  onWait: () => void;
  onManualHandBack: () => void;
}) {
  if (snapshot.phase === "countdown") {
    const uiFile = formatAutoResumeUiFilename(snapshot.event?.filename);
    const fileHint = uiFile ? `（已捕获：${uiFile}）` : "";
    return (
      <output
        className="lb-autoresume-bar flex flex-wrap items-center justify-between"
        aria-live="polite"
        data-testid="live-browser-autoresume-banner"
      >
        <span className="lb-autoresume-copy inline-flex items-center min-w-0">
          <Check size={13} className="shrink-0 text-success" aria-hidden />
          <span>
            检测到已完成操作{fileHint}，<strong>{snapshot.remainingSec}</strong> 秒后自动交还助手继续…
          </span>
        </span>
        <div className="lb-autoresume-actions inline-flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            className="lb-autoresume-btn inline-flex items-center justify-center gap-1 rounded-full whitespace-nowrap oc-btn-tactile oc-btn-accent-craft"
            data-testid="live-browser-autoresume-now"
            onClick={onContinueNow}
          >
            立即继续
          </button>
          <button
            type="button"
            className="lb-autoresume-btn inline-flex items-center justify-center gap-1 rounded-full whitespace-nowrap oc-btn-tactile oc-btn-secondary-craft"
            data-testid="live-browser-autoresume-wait"
            onClick={onWait}
          >
            再等等
          </button>
        </div>
      </output>
    );
  }

  if (snapshot.phase === "circuit_open") {
    return (
      <output
        className="lb-autoresume-bar flex flex-wrap items-center justify-between"
        data-mode="manual-lock"
        aria-live="polite"
        data-testid="live-browser-autoresume-manual-lock"
      >
        <span className="lb-autoresume-copy inline-flex items-center min-w-0">
          <ShieldAlert size={13} className="shrink-0 text-warning" aria-hidden />
          <span>检测到已完成操作；连续往返保护已启用，请确认后手动交还助手。</span>
        </span>
        <div className="lb-autoresume-actions inline-flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            className="lb-autoresume-btn inline-flex items-center justify-center gap-1 rounded-full whitespace-nowrap oc-btn-tactile oc-btn-accent-craft"
            data-testid="live-browser-autoresume-manual-btn"
            onClick={onManualHandBack}
          >
            交还并继续
          </button>
        </div>
      </output>
    );
  }

  return null;
}

interface LiveBrowserErrorState {
  message: string;
  kind: "connection" | "business";
}

function parseOriginAndHost(url?: string): { origin: string; host: string } | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return { origin: u.origin, host: u.host };
  } catch {
    return null;
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

function errorMessageOf(err: unknown): string {
  return apiErrorMessage(err, "云端浏览器连接失败，请稍后重试");
}

function isTakeoverRequiredError(err: unknown): boolean {
  const code = (err as { code?: string })?.code ?? "";
  const msg = errorMessageOf(err);
  return code === "TAKEOVER_REQUIRED" || /TAKEOVER_REQUIRED|请先点击「接管」/.test(msg);
}

function isTakeoverConflictError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const code = (err as { code?: string })?.code ?? "";
  const msg = errorMessageOf(err);
  return (
    code === "TAKEOVER_ALREADY_HELD" ||
    code === "TAKEOVER_TOKEN_MISMATCH" ||
    /TAKEOVER_ALREADY_HELD|TAKEOVER_TOKEN_MISMATCH|独占接管|租约/.test(msg) ||
    (status === 409 && !/助手正在操作浏览器|AGENT_RUNNING|TAKEOVER_REQUIRED|请先点击「接管」/.test(msg))
  );
}

const BUSINESS_ERROR_CODES = new Set([
  "AGENT_RUNNING", "TAKEOVER_REQUIRED", "TAKEOVER_ALREADY_HELD",
  "TAKEOVER_TOKEN_MISMATCH", "INVALID_URL", "BAD_REQUEST", "ORIGIN_MISMATCH", "TARGET_MISMATCH",
]);

function isBusinessError(err: unknown, msg: string, code?: string): boolean {
  const status = (err as { status?: number })?.status;
  const errCode = code ?? (err as { code?: string })?.code ?? "";
  if (BUSINESS_ERROR_CODES.has(errCode)) return true;
  if (status === 400 || status === 403 || status === 404 || status === 409 || status === 422) return true;
  return /助手正在操作浏览器|AGENT_RUNNING|TAKEOVER_REQUIRED|请先点击「接管」|独占接管|租约/.test(msg);
}

function mergeStreamState(prev: LiveBrowserState | null, next: LiveBrowserStatePayload): LiveBrowserState {
  // If old container lacks CDP while an active HTTP screenshot is already displayed, preserve it.
  if (next.cdpAvailable === false && prev?.active) {
    return {
      ...prev,
      cdpAvailable: false,
      agentBusy: next.agentBusy ?? prev.agentBusy,
    };
  }
  return {
    available: true,
    active: next.active,
    agentBusy: next.agentBusy,
    humanTakeover: next.humanTakeover,
    takeoverToken: next.takeoverToken ?? prev?.takeoverToken,
    loading: next.loading,
    url: next.url,
    origin: next.origin ?? parseOriginAndHost(next.url)?.origin,
    targetId: next.targetId ?? prev?.targetId,
    navGen: next.navGen ?? prev?.navGen,
    cdpAvailable: next.cdpAvailable,
    title: next.title,
    viewport: next.viewport ?? prev?.viewport,
    tabs: next.tabs ? [...next.tabs] : prev?.tabs,
    dialog: next.dialog ?? null,
    capturedAt: next.capturedAt ?? Date.now(),
    imageBase64: next.active ? prev?.imageBase64 : undefined,
    mimeType: prev?.mimeType,
  };
}

export function LiveBrowserStage({
  releaseOnlyRef,
  agentId,
  auth,
  running = false,
  hidden = false,
  suggestedUrl,
  handoffRequest = null,
  onHandoffSettled,
  onHandBackToComposer,
  onStopTurn,
  onActiveStateChange,
}: LiveBrowserStageProps) {
  const toast = useToast();
  const ctxStopTurn = useInspectorStopTurn();
  const { sendUserText, assistBrowser, busy: chatBusy, sessionId: chatSessionId } = useChatInteraction();
  const effectiveStopTurn = (onStopTurn ?? ctxStopTurn) && (assistBrowser ?? onStopTurn ?? ctxStopTurn);

  const [state, setState] = useState<LiveBrowserState | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [takeover, setTakeover] = useState(false);
  const [takeoverLeaseMode, setTakeoverLeaseMode] = useState<"none" | "exclusive" | "compat">("none");
  const [expanded, setExpanded] = useState(false);
  const [zoomMode, setZoomMode] = useState<LiveBrowserZoomMode>("fit");
  const [errorState, setErrorState] = useState<LiveBrowserErrorState | null>(null);
  const error = errorState?.message ?? null;
  const errorRetryable = errorState?.kind === "connection";
  const [originMismatch, setOriginMismatch] = useState<HandoffOriginMismatch | null>(null);
  const [originMismatchDismissed, setOriginMismatchDismissed] = useState(false);
  const [pollEpoch, setPollEpoch] = useState(0);

  const setConnectionError = useCallback((message: string) => {
    setErrorState({ message, kind: "connection" });
  }, []);
  const setBusinessError = useCallback((message: string) => {
    setErrorState({ message, kind: "business" });
  }, []);
  const clearError = useCallback(() => {
    setErrorState(null);
  }, []);
  const clearConnectionError = useCallback(() => {
    setErrorState((prev) => (prev?.kind === "connection" ? null : prev));
  }, []);

  const [streamStatus, setStreamStatus] = useState<LiveBrowserConnectionStatus>("idle");
  const hiddenFrame = useRef<LiveBrowserDecodedFrame | null>(null);
  const [streamFrame, setStreamFrame] = useState<LiveBrowserDecodedFrame | null>(null);
  const [streamStats, setStreamStats] = useState<LiveBrowserStreamStats>({
    fps: 0,
    rttMs: null,
    lastFrameAt: null,
    mode: "polling",
  });
  const [remoteCursor, setRemoteCursor] = useState<string>("default");
  const [captureFocused, setCaptureFocused] = useState(false);

  const [launchUrl, setLaunchUrl] = useState("");
  const [addressDraft, setAddressDraft] = useState("");
  const [addressEditing, setAddressEditing] = useState(false);
  const [typeDraft, setTypeDraft] = useState("");
  const [autoResumeState, setAutoResumeState] = useState<AutoResumeSnapshot>({
    phase: "idle",
    event: null,
    remainingSec: 0,
    totalSec: 3,
    circuitOpen: false,
  });
  const [resumeWatchEpoch, setResumeWatchEpoch] = useState(0);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasHandleRef = useRef<LiveBrowserCanvasHandle | null>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const streamClientRef = useRef<LiveBrowserStreamClient | null>(null);
  const mountedRef = useRef(true);
  const authRef = useRef(auth);
  authRef.current = auth;
  const chatSessionIdRef = useRef<string | null | undefined>(chatSessionId);
  chatSessionIdRef.current = chatSessionId;
  const sendUserTextRef = useRef(sendUserText);
  sendUserTextRef.current = sendUserText;
  const chatBusyRef = useRef(chatBusy);
  chatBusyRef.current = chatBusy;
  const handbackInFlightRef = useRef(false);
  const pendingRelease = useRef<Handback | null>(null);
  const [releasePhase, setReleasePhase] = useState<"releasing" | "uncertain" | null>(null);
  const [pointImage, setPointImage] = useState<string | null>(null);
  const [sendingTask, setSendingTask] = useState(false);
  const [syncingFrame, setSyncingFrame] = useState(false);
  const [wsGranted, setWsGranted] = useState(false);
  const [manualReady, setManualReady] = useState(false);
  const manualOnly = useRef(false);
  const ownerEpoch = useRef(0);
  const taskPending = useRef(false);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const blurred = useRef(false);
  const canAutoResume = () => !hiddenRef.current && !blurred.current && !document.hidden &&
    !manualOnly.current && !pendingRelease.current && !chatBusyRef.current;

  const reportHandoffPhase = useCallback(
    (handoffId: string | null | undefined, phase: LiveBrowserHandoffPhase, reason?: string) => {
      if (!handoffId) return;
      notifyLiveBrowserHandoffPhase({
        sessionId: chatSessionIdRef.current ?? null,
        handoffId,
        phase,
        reason,
      });
    },
    [],
  );

  // Monotonic sequence fencing: stale GET polls can never overwrite newer POST/WS states.
  const reqSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const lastPollEpochRef = useRef(0);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollInFlightRef = useRef(false);
  const pollErrorStreakRef = useRef(0);
  const unavailableStreakRef = useRef(0);
  const actionInFlightRef = useRef(false);
  const userClosingRef = useRef(false);
  const pendingTakeoverAfterStopRef = useRef(false);
  const prevActiveRef = useRef(false);
  const prevTakeoverRef = useRef(false);
  const keyBufferRef = useRef<{ text: string; timer: number | null }>({ text: "", timer: null });
  const inputQueueRef = useRef<LiveBrowserActionPayload[]>([]);

  const wsConnected = streamStatus === "connected" && state?.cdpAvailable !== false;
  const wsConnectedRef = useRef(false);
  wsConnectedRef.current = wsConnected;
  const lockedByAssistant = running || state?.agentBusy === true;
  const effectiveTakeover = takeover && !lockedByAssistant;
  const httpLeaseHeldRef = useRef(false);
  const leaseReady = wsConnected ? wsGranted : (httpLeaseHeldRef.current || takeoverLeaseMode === "compat");
  const canInteract = effectiveTakeover && leaseReady && !releasePhase && !syncingFrame;
  const takeoverActiveRef = useRef(false);
  takeoverActiveRef.current = effectiveTakeover;
  const runningRef = useRef(running);
  runningRef.current = running;
  const stateUrlRef = useRef<string | undefined>(state?.url);
  stateUrlRef.current = state?.url;
  const renderedOriginRef = useRef<string | undefined>(
    state?.origin ?? parseOriginAndHost(state?.url)?.origin,
  );
  renderedOriginRef.current = state?.origin ?? parseOriginAndHost(state?.url)?.origin;
  const renderedTargetIdRef = useRef<string | undefined>(state?.targetId);
  renderedTargetIdRef.current = state?.targetId;

  const httpTakeoverTokenRef = useRef<string | null>(null);
  const httpLeaseRenewTimerRef = useRef<number | null>(null);
  const httpLeaseAcquiringRef = useRef(false);
  const httpLeaseGenRef = useRef(0);
  const wsTakeoverRequestedRef = useRef(false);
  const wsReleaseWaitersRef = useRef<Set<() => void>>(new Set());
  const flushWsReleaseWaiters = useCallback(() => {
    for (const resolve of wsReleaseWaitersRef.current) resolve();
    wsReleaseWaitersRef.current.clear();
  }, []);

  const navGenMetaRef = useRef<Map<number, { origin?: string; targetId?: string }>>(new Map());
  const paintedNavGenRef = useRef<number | null>(null);
  const paintedOriginRef = useRef<string | undefined>(undefined);
  const paintedTargetIdRef = useRef<string | undefined>(undefined);

  const lastHandoffNonceRef = useRef<number | null>(null);
  const pendingHandoffRef = useRef<(LiveBrowserHandoffRequest & { nonce: number }) | null>(null);
  const pendingPostOpenHandoffRef = useRef<{
    nonce: number;
    takeover?: boolean;
    expand?: boolean;
    url?: string;
    continuePrompt?: string | null;
    handoffId?: string | null;
    resumeWhen?: BrowserHandoffResumeWhen;
  } | null>(null);
  const handoffContinuePromptRef = useRef<string | null>(null);
  const handoffResumeWhenRef = useRef<BrowserHandoffResumeWhen | null>(null);
  const activeHandoffIdRef = useRef<string | null>(null);
  const activeHandoffNonceRef = useRef<number | null>(null);
  const clientSawUrlLeaveRef = useRef(false);
  const clientResumeMatchedRef = useRef(false);
  const autoResumeRef = useRef<LiveBrowserAutoResumeController | null>(null);
  const handleAutoHandBackRef = useRef<
    (evt: LiveBrowserHandoffReadyMessage, ctx: AutoResumeBindingContext) => void
  >(() => {});
  const onHandoffSettledRef = useRef(onHandoffSettled);
  onHandoffSettledRef.current = onHandoffSettled;

  const clearPendingInputBuffers = useCallback(() => {
    canvasHandleRef.current?.cancelScroll();
    setTypeDraft("");
    setPointImage(null);
    setManualReady(false);
    keyBufferRef.current.text = "";
    if (keyBufferRef.current.timer !== null) {
      window.clearTimeout(keyBufferRef.current.timer);
      keyBufferRef.current.timer = null;
    }
    inputQueueRef.current.length = 0;
  }, []);

  const handleFramePainted = useCallback((frame: LiveBrowserDecodedFrame) => {
    const ng = frame.navGen & 0xffff;
    if (stateRef.current?.navGen !== undefined && (stateRef.current.navGen & 0xffff) === ng) setSyncingFrame(false);
    paintedNavGenRef.current = ng;
    const meta = navGenMetaRef.current.get(ng);
    if (meta) {
      paintedOriginRef.current = meta.origin;
      paintedTargetIdRef.current = meta.targetId;
    } else if (
      ng === 0 ||
      (typeof stateRef.current?.navGen === "number" && (stateRef.current.navGen & 0xffff) === ng)
    ) {
      paintedOriginRef.current = renderedOriginRef.current;
      paintedTargetIdRef.current = renderedTargetIdRef.current;
    }
  }, []);

  /**
   * Build origin/target/navGen fence bound to the actually-painted frame.
   * Returns `null` when a newer `state.navGen` arrived before its frame finished painting
   * (pausing WS input so keystrokes/clicks cannot hit an unrendered destination page).
   */
  const getWsInputFence = useCallback(() => {
    const latestNavGen = stateRef.current?.navGen;
    if (typeof latestNavGen === "number" && latestNavGen > 0) {
      const painted = paintedNavGenRef.current;
      if (painted === null || (painted & 0xffff) !== (latestNavGen & 0xffff)) {
        return null;
      }
    }
    return {
      expectedOrigin: paintedOriginRef.current ?? renderedOriginRef.current,
      expectedTargetId: paintedTargetIdRef.current ?? renderedTargetIdRef.current,
      ...(paintedNavGenRef.current !== null ? { expectedNavGen: paintedNavGenRef.current } : {}),
      ...(stateRef.current?.takeoverToken ? { takeoverToken: stateRef.current.takeoverToken } : {}),
    };
  }, []);

  const syncTakeoverToStream = useCallback((active: boolean) => {
    wsTakeoverRequestedRef.current = active;
    const tok = stateRef.current?.takeoverToken;
    const resumeWhen = active ? handoffResumeWhenRef.current : null;
    const watchId =
      active && activeHandoffNonceRef.current !== null
        ? `handoff-${activeHandoffNonceRef.current}`
        : undefined;
    return streamClientRef.current?.send({
      type: "takeover",
      active,
      ...(tok ? { takeoverToken: tok } : {}),
      ...(resumeWhen ? { resumeWhen } : {}),
      ...(watchId ? { watchId } : {}),
    });
  }, []);

  const stopHttpLeaseRenewal = useCallback(() => {
    if (httpLeaseRenewTimerRef.current !== null) {
      window.clearInterval(httpLeaseRenewTimerRef.current);
      httpLeaseRenewTimerRef.current = null;
    }
  }, []);

  const revokeTakeoverOnLeaseLost = useCallback(
    (notice = "当前由另一标签页独占接管") => {
      httpLeaseGenRef.current += 1;
      httpLeaseAcquiringRef.current = false;
      stopHttpLeaseRenewal();
      ownerEpoch.current++;
      setWsGranted(false);
      pendingRelease.current = null;
      setReleasePhase(null);
      httpTakeoverTokenRef.current = null;
      httpLeaseHeldRef.current = false;
      wsTakeoverRequestedRef.current = false;
      takeoverActiveRef.current = false;
      prevTakeoverRef.current = false;
      const lostHandoffId = activeHandoffIdRef.current;
      activeHandoffIdRef.current = null;
      activeHandoffNonceRef.current = null;
      handoffContinuePromptRef.current = null;
      handoffResumeWhenRef.current = null;
      clientSawUrlLeaveRef.current = false;
      clientResumeMatchedRef.current = false;
      autoResumeRef.current?.onTakeoverExited();
      clearPendingInputBuffers();
      setTakeover(false);
      setTakeoverLeaseMode("none");
      setBusinessError(notice);
      reportHandoffPhase(lostHandoffId, "error", notice);
      toast(notice, "info");
    },
    [stopHttpLeaseRenewal, clearPendingInputBuffers, setBusinessError, reportHandoffPhase, toast],
  );

  const releaseHttpTakeoverLease = useCallback(
    (keepalive = false, strict = false): Promise<void> => {
      const generation = ++httpLeaseGenRef.current;
      httpLeaseAcquiringRef.current = false;
      stopHttpLeaseRenewal();
      const token = httpTakeoverTokenRef.current;
      const hadLease = httpLeaseHeldRef.current || Boolean(token);
      if (!strict) {
        httpTakeoverTokenRef.current = null;
        httpLeaseHeldRef.current = false;
        if (mountedRef.current) setTakeoverLeaseMode("none");
      }
      if (!hadLease) return Promise.resolve();
      const payload: LiveBrowserActionPayload = token
        ? { action: "takeover", active: false, token }
        : { action: "takeover", active: false };
      return Promise.resolve(
        sendLiveBrowserAction(
          authRef.current,
          agentId,
          payload,
          keepalive ? { keepalive: true } : undefined,
        ),
      )
        .then((response) => {
          if (strict && (generation !== httpLeaseGenRef.current || response?.humanTakeover !== false || response.agentBusy)) throw new Error("release_not_confirmed");
          if (strict) {
            httpTakeoverTokenRef.current = null;
            httpLeaseHeldRef.current = false;
            if (mountedRef.current) setTakeoverLeaseMode("none");
          }
        })
        .catch((err) => {
          if (strict) throw err;
          /* best-effort release on teardown */
        });
    },
    [agentId, stopHttpLeaseRenewal],
  );

  const acquireHttpTakeoverLease = useCallback(() => {
    const gen = ++httpLeaseGenRef.current;
    httpLeaseAcquiringRef.current = true;
    stopHttpLeaseRenewal();
    void Promise.resolve(
      sendLiveBrowserAction(authRef.current, agentId, { action: "takeover", active: true }),
    )
      .then((res) => {
        if (gen === httpLeaseGenRef.current) httpLeaseAcquiringRef.current = false;
        if (!mountedRef.current || gen !== httpLeaseGenRef.current || !takeoverActiveRef.current) {
          // Released before acquire completed: proactively release returned token.
          if (res?.humanTakeover && res.takeoverToken) {
            void Promise.resolve(
              sendLiveBrowserAction(authRef.current, agentId, {
                action: "takeover",
                active: false,
                token: res.takeoverToken,
              }),
            ).catch(() => {});
          }
          return;
        }
        if (res?.humanTakeover === true) {
          httpTakeoverTokenRef.current = res.takeoverToken ?? null;
          httpLeaseHeldRef.current = true;
          setTakeoverLeaseMode("exclusive");
          httpLeaseRenewTimerRef.current = window.setInterval(() => {
            if (!mountedRef.current || !takeoverActiveRef.current || gen !== httpLeaseGenRef.current) {
              stopHttpLeaseRenewal();
              return;
            }
            const tok = httpTakeoverTokenRef.current;
            void Promise.resolve(
              sendLiveBrowserAction(
                authRef.current,
                agentId,
                tok ? { action: "takeover", active: true, token: tok } : { action: "takeover", active: true },
              ),
            )
              .then((renewed) => {
                if (!mountedRef.current || gen !== httpLeaseGenRef.current) return;
                if (renewed?.takeoverToken) httpTakeoverTokenRef.current = renewed.takeoverToken;
                if (renewed?.humanTakeover === false) {
                  revokeTakeoverOnLeaseLost("当前由另一标签页独占接管");
                }
              })
              .catch((renewErr) => {
                if (!mountedRef.current || gen !== httpLeaseGenRef.current) return;
                if (isTakeoverConflictError(renewErr)) {
                  revokeTakeoverOnLeaseLost("当前由另一标签页独占接管");
                } else if (/助手正在操作浏览器|AGENT_RUNNING/.test(errorMessageOf(renewErr))) {
                  revokeTakeoverOnLeaseLost(errorMessageOf(renewErr));
                }
              });
          }, HTTP_TAKEOVER_RENEW_MS);
        } else if (!res?.active || res.humanTakeover === false) {
          revokeTakeoverOnLeaseLost("未获得控制权，已保持只读。");
        } else {
          // Legacy server without exclusive human-takeover lease support: display honestly.
          httpTakeoverTokenRef.current = null;
          httpLeaseHeldRef.current = false;
          setTakeoverLeaseMode("compat");
        }
      })
      .catch((err) => {
        if (gen === httpLeaseGenRef.current) httpLeaseAcquiringRef.current = false;
        if (!mountedRef.current || gen !== httpLeaseGenRef.current) return;
        const msg = errorMessageOf(err);
        if (isTakeoverConflictError(err)) {
          revokeTakeoverOnLeaseLost("当前由另一标签页独占接管");
          return;
        }
        if ((err as { status?: number })?.status === 409 || /助手正在操作浏览器|AGENT_RUNNING/.test(msg)) {
          revokeTakeoverOnLeaseLost(msg);
          return;
        }
        revokeTakeoverOnLeaseLost("接管未确认，请检查连接后重试。");
      });
  }, [agentId, stopHttpLeaseRenewal, revokeTakeoverOnLeaseLost]);

  const focusCanvasSoon = useCallback(() => {
    window.requestAnimationFrame(() => {
      if (!mountedRef.current || !takeoverActiveRef.current) return;
      if (window.matchMedia?.("(pointer: coarse)").matches) return;
      const activeEl = document.activeElement;
      if (activeEl && activeEl !== document.body && activeEl !== stageRef.current) return;
      canvasHandleRef.current?.focusCapture();
    });
  }, []);

  const activateHandoffOnActivePage = useCallback(
    (
      req: {
        nonce?: number;
        takeover?: boolean;
        expand?: boolean;
        url?: string;
        continuePrompt?: string | null;
        handoffId?: string | null;
        resumeWhen?: BrowserHandoffResumeWhen;
      },
      actualUrl: string | undefined,
      isBusyNow: boolean,
    ) => {
      manualOnly.current = sensitiveStep(req.url) || sensitiveStep(actualUrl) ||
        Boolean(req.resumeWhen?.urlLeave?.some(sensitiveStep));
      setManualReady(false);
      const nextHandoffId = req.handoffId ?? null;
      const nextNonce = req.nonce ?? null;
      const sanitizedPrompt = sanitizeHandoffContinuePrompt(req.continuePrompt);
      const expected = parseOriginAndHost(req.url);
      const actual = parseOriginAndHost(actualUrl);
      if (expected && actual && expected.origin !== actual.origin) {
        takeoverActiveRef.current = false;
        autoResumeRef.current?.invalidatePending();
        clearPendingInputBuffers();
        setTakeover(false);
        syncTakeoverToStream(false);
        releaseHttpTakeoverLease(false);
        handoffContinuePromptRef.current = null;
        handoffResumeWhenRef.current = null;
        activeHandoffIdRef.current = null;
        activeHandoffNonceRef.current = null;
        clientSawUrlLeaveRef.current = false;
        clientResumeMatchedRef.current = false;
        setOriginMismatch({
          expectedOrigin: expected.origin,
          expectedHost: expected.host,
          actualOrigin: actual.origin,
          actualHost: actual.host,
          continuePrompt: sanitizedPrompt,
          handoffId: nextHandoffId,
          nonce: nextNonce,
          ...(req.resumeWhen ? { resumeWhen: req.resumeWhen } : {}),
        });
        setOriginMismatchDismissed(false);
        if (req.expand) setExpanded(true);
        reportHandoffPhase(
          nextHandoffId,
          "blocked",
          `当前页面域名为 ${actual.host}（与卡片 ${expected.host} 不一致），请在右侧浏览器核对后确认接管。`,
        );
        return;
      }
      setOriginMismatch(null);
      setOriginMismatchDismissed(false);
      activeHandoffIdRef.current = nextHandoffId;
      activeHandoffNonceRef.current = nextNonce;
      handoffContinuePromptRef.current = sanitizedPrompt;
      handoffResumeWhenRef.current = req.resumeWhen ?? null;
      clientSawUrlLeaveRef.current = false;
      clientResumeMatchedRef.current = false;
      setResumeWatchEpoch((n) => n + 1);
      if (takeoverActiveRef.current) {
        autoResumeRef.current?.onHandoffContextChanged(req.resumeWhen ?? null, {
          handoffNonce: nextNonce,
          handoffId: nextHandoffId,
        });
        const nextWatchId = nextNonce !== null ? `handoff-${nextNonce}` : undefined;
        streamClientRef.current?.send({
          type: "handoff_watch",
          resumeWhen: req.resumeWhen ?? null,
          ...(nextWatchId ? { watchId: nextWatchId } : {}),
        });
      }
      if (req.takeover && !isBusyNow) {
        setTakeover(true);
        syncTakeoverToStream(true);
        focusCanvasSoon();
      }
      if (req.expand) setExpanded(true);
      if (!req.takeover || takeoverActiveRef.current) reportHandoffPhase(nextHandoffId, "active");
    },
    [clearPendingInputBuffers, syncTakeoverToStream, releaseHttpTakeoverLease, focusCanvasSoon, reportHandoffPhase],
  );

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new LiveBrowserAutoResumeController({
      onChange: (snap) => {
        if (mountedRef.current) setAutoResumeState(snap);
      },
      onAutoHandBack: (evt, ctx) => {
        if (mountedRef.current) handleAutoHandBackRef.current(evt, ctx);
      },
    });
    autoResumeRef.current = ctrl;
    return () => {
      mountedRef.current = false;
      ownerEpoch.current++;
      flushWsReleaseWaiters();
      ctrl.dispose();
      if (autoResumeRef.current === ctrl) autoResumeRef.current = null;
      pollAbortRef.current?.abort();
      clearPendingInputBuffers();
      releaseHttpTakeoverLease(true);
    };
  }, [clearPendingInputBuffers, releaseHttpTakeoverLease]);

  // Invalidate, never defer, an unattended countdown.
  useEffect(() => {
    const suspend = () => {
      canvasHandleRef.current?.cancelScroll();
      autoResumeRef.current?.invalidatePending();
      setPointImage(null);
      setManualReady(false);
    };
    const onBlur = () => { blurred.current = true; suspend(); };
    const onFocus = () => { blurred.current = false; };
    const showLatestFrame = () => {
      if (!hidden && !document.hidden && hiddenFrame.current) {
        setStreamFrame(hiddenFrame.current);
        hiddenFrame.current = null;
      }
    };
    const onVisibility = () => { if (document.hidden) suspend(); else showLatestFrame(); };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    if (hidden) suspend(); else showLatestFrame();
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [hidden]);

  useEffect(() => {
    if (!effectiveTakeover) {
      setWsGranted(false);
      setManualReady(false);
      setTypeDraft("");
      pendingRelease.current = null;
      setReleasePhase(null);
      return;
    }
    if (releasePhase) return;
    if (leaseReady) {
      reportHandoffPhase(activeHandoffIdRef.current, "active");
      focusCanvasSoon();
      return;
    }
    const timer = window.setTimeout(() => {
      syncTakeoverToStream(false);
      revokeTakeoverOnLeaseLost("未能确认控制权，已切回只读。请重试。");
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [effectiveTakeover, leaseReady, releasePhase, reportHandoffPhase, focusCanvasSoon, syncTakeoverToStream, revokeTakeoverOnLeaseLost]);

  // Synchronize effectiveTakeover, typing state, page loading, and HTTP-fallback URL resumeWhen with auto-resume controller.
  const prevAutoResumeTakeoverRef = useRef(false);
  useEffect(() => {
    if (effectiveTakeover && !prevAutoResumeTakeoverRef.current) {
      prevAutoResumeTakeoverRef.current = true;
      autoResumeRef.current?.onTakeoverEntered(handoffResumeWhenRef.current, {
        handoffNonce: activeHandoffNonceRef.current,
        handoffId: activeHandoffIdRef.current,
      });
    } else if (!effectiveTakeover && prevAutoResumeTakeoverRef.current) {
      prevAutoResumeTakeoverRef.current = false;
      clientSawUrlLeaveRef.current = false;
      clientResumeMatchedRef.current = false;
      autoResumeRef.current?.onTakeoverExited();
    }
  }, [effectiveTakeover]);

  useEffect(() => {
    autoResumeRef.current?.setTyping(addressEditing || typeDraft.length > 0 || !!pointImage || !!releasePhase);
  }, [addressEditing, typeDraft, pointImage, releasePhase]);

  useEffect(() => {
    if (state?.loading || state?.dialog) {
      setManualReady(false);
      setPointImage(null);
      autoResumeRef.current?.onPageLoading();
    }
  }, [state?.loading, state?.dialog]);

  // Client-side fallback evaluation for URL-only resumeWhen rules when WS gateway stream is not connected.
  useEffect(() => {
    if (resumeWatchEpoch < 0) return;
    if (wsConnected || !effectiveTakeover || !state?.active || state.loading || state.dialog) {
      return;
    }
    const rw = handoffResumeWhenRef.current;
    if (!rw || !hasClientOnlyUrlResumeWhen(rw)) return;
    const res = evaluateClientResumeWhenUrl(rw, state.url, clientSawUrlLeaveRef.current);
    clientSawUrlLeaveRef.current = res.sawUrlLeaveMatch;
    if (res.matched && state.url) {
      clientResumeMatchedRef.current = true;
      // A URL change alone does not prove an OTP or consent screen was cleared.
      setManualReady(true);
    } else if (clientResumeMatchedRef.current) {
      clientResumeMatchedRef.current = false;
      setManualReady(false);
      autoResumeRef.current?.onHandoffVetoed();
    }
  }, [
    wsConnected,
    effectiveTakeover,
    state?.active,
    state?.loading,
    state?.dialog,
    state?.url,
    state?.title,
    resumeWatchEpoch,
  ]);

  // Synchronize HTTP fallback human-takeover lease & honest WS lease confirmation.
  const serverConfirmedHumanTakeover = wsGranted;
  useEffect(() => {
    if (!effectiveTakeover) {
      wsTakeoverRequestedRef.current = false;
      releaseHttpTakeoverLease(false);
      return;
    }
    if (pendingRelease.current) return;
    if (wsConnected) {
      if (httpLeaseHeldRef.current || httpTakeoverTokenRef.current) {
        releaseHttpTakeoverLease(false);
      }
      // Only show "独占接管中" once server confirms this connection holds humanTakeover=true.
      setTakeoverLeaseMode(
        serverConfirmedHumanTakeover && wsTakeoverRequestedRef.current ? "exclusive" : "none",
      );
      return;
    }
    // HTTP fallback mode: acquire & 30s-renew a real server-side human-takeover lease once per takeover.
    if (httpLeaseHeldRef.current || httpLeaseAcquiringRef.current) return;
    acquireHttpTakeoverLease();
  }, [
    effectiveTakeover,
    wsConnected,
    serverConfirmedHumanTakeover,
    acquireHttpTakeoverLease,
    releaseHttpTakeoverLease,
  ]);

  // Honest exclusive control: whenever assistant runs, exit takeover and notify user.
  useEffect(() => {
    if (lockedByAssistant) {
      const wasInTakeover = prevTakeoverRef.current;
      prevTakeoverRef.current = false;
      setTakeover(false);
      syncTakeoverToStream(false);
      clearPendingInputBuffers();
      if (wasInTakeover) {
        const reasonSuffix = state?.reason ? `（${state.reason}）` : "";
        toast(
          state?.agentBusy && !running
            ? `同专家其他后台任务正在使用浏览器，已自动切回观看模式${reasonSuffix}`
            : `助手已接管浏览器，已自动切回观看模式${reasonSuffix}`,
          "info",
        );
      }
      return;
    }
    if (pendingTakeoverAfterStopRef.current && state?.active) {
      pendingTakeoverAfterStopRef.current = false;
      setTakeover(true);
      syncTakeoverToStream(true);
      focusCanvasSoon();
      toast("本轮已停止，正在接管网页…", "info");
    }
  }, [
    lockedByAssistant,
    clearPendingInputBuffers,
    syncTakeoverToStream,
    focusCanvasSoon,
    running,
    state?.agentBusy,
    state?.active,
    state?.reason,
    toast,
  ]);

  useEffect(() => {
    prevTakeoverRef.current = effectiveTakeover;
  }, [effectiveTakeover]);

  // Reset state cleanly when switching agents or chat sessions.
  useEffect(() => {
    ownerEpoch.current++;
    releaseHttpTakeoverLease(false);
    setTakeover(false);
    setTakeoverLeaseMode("none");
    setExpanded(false);
    setZoomMode("fit");
    setAddressEditing(false);
    setAddressDraft("");
    setLaunchUrl("");
    setErrorState(null);
    setOriginMismatch(null);
    setOriginMismatchDismissed(false);
    setState(null);
    hiddenFrame.current = null;
    setStreamFrame(null);
    paintedNavGenRef.current = null;
    paintedOriginRef.current = undefined;
    paintedTargetIdRef.current = undefined;
    navGenMetaRef.current.clear();
    setStreamStatus("idle");
    setStreamStats({ fps: 0, rttMs: null, lastFrameAt: null, mode: "polling" });
    setRemoteCursor("default");
    setInitialLoading(true);
    pollErrorStreakRef.current = 0;
    unavailableStreakRef.current = 0;
    pendingTakeoverAfterStopRef.current = false;
    prevActiveRef.current = false;
    prevTakeoverRef.current = false;
    clearPendingInputBuffers();
    pendingHandoffRef.current = null;
    pendingPostOpenHandoffRef.current = null;
    handoffContinuePromptRef.current = null;
    handoffResumeWhenRef.current = null;
    activeHandoffIdRef.current = null;
    activeHandoffNonceRef.current = null;
    clientSawUrlLeaveRef.current = false;
    clientResumeMatchedRef.current = false;
    prevAutoResumeTakeoverRef.current = false;
    autoResumeRef.current?.resetSession();
    reqSeqRef.current += 1;
    appliedSeqRef.current = reqSeqRef.current;
    lastPollEpochRef.current = pollEpoch;
    pollAbortRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, clearPendingInputBuffers, releaseHttpTakeoverLease]);

  // Release takeover lease & transient session errors cleanly on session switch.
  const prevSessionIdRef = useRef<string | null | undefined>(chatSessionId);
  useEffect(() => {
    if (prevSessionIdRef.current !== chatSessionId) {
      prevSessionIdRef.current = chatSessionId;
      setLaunchUrl("");
      setAddressEditing(false);
      setAddressDraft(stateRef.current?.url ?? "");
      ownerEpoch.current++;
      clearPendingInputBuffers();
      if (takeoverActiveRef.current) {
        takeoverActiveRef.current = false;
        setTakeover(false);
        syncTakeoverToStream(false);
        releaseHttpTakeoverLease(false);
        clearPendingInputBuffers();
      }
      setErrorState(null);
      setOriginMismatch(null);
      setOriginMismatchDismissed(false);
      pendingTakeoverAfterStopRef.current = false;
      pendingHandoffRef.current = null;
      pendingPostOpenHandoffRef.current = null;
      handoffContinuePromptRef.current = null;
      handoffResumeWhenRef.current = null;
      activeHandoffIdRef.current = null;
      activeHandoffNonceRef.current = null;
      clientSawUrlLeaveRef.current = false;
      clientResumeMatchedRef.current = false;
      prevAutoResumeTakeoverRef.current = false;
      autoResumeRef.current?.resetSession();
      if (stateRef.current === null) {
        pollErrorStreakRef.current = 0;
        setInitialLoading(true);
        setPollEpoch((n) => n + 1);
      }
    }
  }, [chatSessionId, syncTakeoverToStream, releaseHttpTakeoverLease, clearPendingInputBuffers]);

  const applyState = useCallback(
    (seq: number, next: LiveBrowserState) => {
      if (!mountedRef.current || seq < appliedSeqRef.current) return;
      appliedSeqRef.current = seq;
      pollErrorStreakRef.current = 0;
      if (next.available) {
        unavailableStreakRef.current = 0;
      }
      const wasActive = prevActiveRef.current;
      prevActiveRef.current = next.active;
      setState(next);
      const prior = stateRef.current;
      if (prior && (prior.targetId !== next.targetId || prior.url !== next.url || prior.navGen !== next.navGen ||
          prior.tabs?.find((t) => t.active)?.index !== next.tabs?.find((t) => t.active)?.index)) {
        clearPendingInputBuffers();
        autoResumeRef.current?.invalidatePending();
      }
      if (takeoverActiveRef.current && sensitiveStep(next.url)) manualOnly.current = true;
      setInitialLoading(false);
      setErrorState((prev) => {
        if (!prev) return null;
        if (prev.kind === "connection") return null;
        if (!next.agentBusy && /助手正在操作浏览器|AGENT_RUNNING/.test(prev.message)) return null;
        return prev;
      });
      onActiveStateChange?.(next.active);

      // Clear origin-mismatch lock automatically if the browser navigated back to expected origin.
      const nextOrigin = parseOriginAndHost(next.url)?.origin;
      if (nextOrigin) {
        setOriginMismatch((prev) =>
          prev && prev.expectedOrigin === nextOrigin ? null : prev,
        );
      }

      if (!next.active) {
        if (wasActive) {
          setLaunchUrl("");
          setAddressDraft("");
          setAddressEditing(false);
        }
        pendingPostOpenHandoffRef.current = null;
        setOriginMismatch(null);
        setOriginMismatchDismissed(false);
        hiddenFrame.current = null;
        setStreamFrame(null);
        const unexpectedClose = wasActive && !userClosingRef.current;
        userClosingRef.current = false;
        pendingTakeoverAfterStopRef.current = false;
        prevTakeoverRef.current = false;
        setTakeover(false);
        setExpanded(false);
        clearPendingInputBuffers();
        if (unexpectedClose) {
          toast(
            next.reason ? `云端浏览器已关闭（${next.reason}）` : "云端浏览器连接已结束，可重新启动。",
            "info",
          );
        }
      } else if (next.agentBusy) {
        setTakeover(false);
        clearPendingInputBuffers();
      } else if (pendingPostOpenHandoffRef.current) {
        const post = pendingPostOpenHandoffRef.current;
        pendingPostOpenHandoffRef.current = null;
        activateHandoffOnActivePage(post, next.url, Boolean(runningRef.current || next.agentBusy));
        onHandoffSettledRef.current?.(post.nonce);
      }
    },
    [onActiveStateChange, clearPendingInputBuffers, activateHandoffOnActivePage, toast],
  );

  // Sync address bar with live URL unless user is currently editing it.
  useEffect(() => {
    if (!addressEditing && typeof state?.url === "string") {
      setAddressDraft(state.url);
    }
  }, [state?.url, addressEditing]);

  // WebSocket real-time stream client lifecycle (with silent graceful fallback to HTTP polling).
  const applyStateRef = useRef(applyState);
  applyStateRef.current = applyState;
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const client = new LiveBrowserStreamClient({
      agentId,
      getAuth: () => authRef.current,
      callbacks: {
        onStatus: (nextStatus) => {
          if (!mountedRef.current) return;
          setStreamStatus(nextStatus);
          setWsGranted(false);
          setSyncingFrame(false);
          if (nextStatus === "connected") {
            clearConnectionError();
            if (takeoverActiveRef.current && !pendingRelease.current) {
              wsTakeoverRequestedRef.current = true;
              const rw = handoffResumeWhenRef.current;
              const watchId =
                activeHandoffNonceRef.current !== null
                  ? `handoff-${activeHandoffNonceRef.current}`
                  : undefined;
              client.send({
                type: "takeover",
                active: true,
                ...(rw ? { resumeWhen: rw } : {}),
                ...(watchId ? { watchId } : {}),
              });
            }
          } else {
            // B4: Invalidate any running WS auto-resume countdown on WS disconnect/reconnect/fallback.
            autoResumeRef.current?.invalidatePending();
            if (nextStatus !== "connecting") clearPendingInputBuffers();
            // Immediately clear stale canvas frame so HTTP polling <img> renders cleanly without overlap.
            hiddenFrame.current = null;
            setStreamFrame(null);
            paintedNavGenRef.current = null;
            paintedOriginRef.current = undefined;
            paintedTargetIdRef.current = undefined;
            if (nextStatus === "replaced") {
              takeoverActiveRef.current = false;
              setTakeover(false);
              clearPendingInputBuffers();
            }
          }
        },
        onState: (payload) => {
          if (!mountedRef.current) return;
          setWsGranted(payload.active && payload.humanTakeover === true && payload.cdpAvailable !== false);
          if (payload.humanTakeover === false && pendingRelease.current && payload.active && !payload.agentBusy) flushWsReleaseWaiters();
          if (typeof payload.navGen === "number") {
            const key = payload.navGen & 0xffff;
            setSyncingFrame(payload.cdpAvailable !== false && payload.navGen > 0 && key !== paintedNavGenRef.current);
            if (navGenMetaRef.current.size > 32) {
              const firstKey = navGenMetaRef.current.keys().next().value;
              if (firstKey !== undefined) navGenMetaRef.current.delete(firstKey);
            }
            navGenMetaRef.current.set(key, {
              origin: payload.origin ?? parseOriginAndHost(payload.url)?.origin,
              targetId: payload.targetId,
            });
          }
          if (payload.cdpAvailable === false) {
            autoResumeRef.current?.invalidatePending();
            hiddenFrame.current = null;
            setStreamFrame(null);
            paintedNavGenRef.current = null;
          }
          const seq = ++reqSeqRef.current;
          const merged = mergeStreamState(stateRef.current, payload);
          applyStateRef.current(seq, merged);
        },
        onFrame: (frame) => {
          if (!mountedRef.current) return;
          // Hidden panes retain only the newest frame without decoding/rendering the entire stream.
          if (hiddenRef.current || document.hidden) { hiddenFrame.current = frame; return; }
          clearConnectionError();
          setStreamFrame(frame);
        },
        onCursor: (cursor) => {
          if (!mountedRef.current) return;
          setRemoteCursor(cursor || "default");
        },
        onHandoffReady: (evt) => {
          if (!mountedRef.current || !handoffResumeWhenRef.current) return;
          if (!takeoverActiveRef.current || hiddenRef.current || document.hidden || blurred.current ||
            pendingRelease.current || stateRef.current?.dialog || stateRef.current?.loading) return;
          if (evt.watchId && evt.watchId !== "handoff-" + activeHandoffNonceRef.current) return;
          if (evt.signal === "login_completed" || evt.signal === "captcha_cleared" || !canAutoResume()) {
            autoResumeRef.current?.invalidatePending();
            setManualReady(true);
            return;
          }
          autoResumeRef.current?.onHandoffReady(evt);
        },
        onHandoffVetoed: () => {
          if (!mountedRef.current) return;
          setManualReady(false);
          autoResumeRef.current?.onHandoffVetoed();
        },
        onStats: (stats) => {
          if (!mountedRef.current) return;
          setStreamStats(stats);
        },
        onError: (msg, code, retryable) => {
          if (!mountedRef.current) return;
          if (code === "CDP_UNAVAILABLE") {
            // Silently fall back to HTTP polling preserving active HTTP screenshot.
            autoResumeRef.current?.invalidatePending();
            hiddenFrame.current = null;
            setStreamFrame(null);
            setSyncingFrame(false);
            setWsGranted(false);
            setState((prev) => (prev ? { ...prev, cdpAvailable: false } : prev));
            setPollEpoch((n) => n + 1);
            return;
          }
          if (code === "TAKEOVER_ALREADY_HELD" || code === "TAKEOVER_TOKEN_MISMATCH") {
            revokeTakeoverOnLeaseLost("当前由另一标签页独占接管");
            return;
          }
          if (code === "TAKEOVER_REQUIRED") {
            if (takeoverActiveRef.current) {
              revokeTakeoverOnLeaseLost(msg);
            } else {
              setBusinessError(msg);
            }
            return;
          }
          if (code === "ORIGIN_MISMATCH" || code === "TARGET_MISMATCH") {
            // Pause takeover immediately and demand explicit user confirmation on the new page/origin.
            autoResumeRef.current?.invalidatePending();
            takeoverActiveRef.current = false;
            setTakeover(false);
            client.send({ type: "takeover", active: false });
            clearPendingInputBuffers();
            const expected = parseOriginAndHost(renderedOriginRef.current ?? stateUrlRef.current);
            const actual = parseOriginAndHost(stateUrlRef.current);
            setOriginMismatch({
              expectedOrigin: expected?.origin ?? renderedOriginRef.current ?? "",
              expectedHost: expected?.host ?? "原页面",
              actualOrigin: actual?.origin ?? "",
              actualHost: actual?.host ?? "当前新页面",
              continuePrompt: handoffContinuePromptRef.current,
              handoffId: activeHandoffIdRef.current,
              nonce: activeHandoffNonceRef.current,
              ...(handoffResumeWhenRef.current ? { resumeWhen: handoffResumeWhenRef.current } : {}),
            });
            setOriginMismatchDismissed(false);
            toast("页面来源或标签页已变化，已暂停输入，请核对地址栏后重新确认接管", "info");
            return;
          }
          if (code === "AGENT_RUNNING" || /助手正在操作浏览器|AGENT_RUNNING/.test(msg)) {
            setState((prev) => (prev ? { ...prev, agentBusy: true } : prev));
            setBusinessError(msg);
            return;
          }
          if (retryable === false || isBusinessError(undefined, msg, code)) {
            setBusinessError(msg);
          } else {
            setConnectionError(msg);
          }
        },
        onFallback: () => {
          if (!mountedRef.current) return;
          autoResumeRef.current?.invalidatePending();
          hiddenFrame.current = null;
          setStreamFrame(null);
        },
      },
    });
    streamClientRef.current = client;
    client.start();

    return () => {
      client.dispose();
      if (streamClientRef.current === client) {
        streamClientRef.current = null;
      }
    };
  }, [agentId, clearConnectionError, setBusinessError, setConnectionError]);

  const pollOnce = useCallback(async (): Promise<boolean> => {
    if (!mountedRef.current || actionInFlightRef.current || pollInFlightRef.current) return true;
    if (typeof document !== "undefined" && document.hidden) return true;
    const ctrl = new AbortController();
    pollAbortRef.current = ctrl;
    pollInFlightRef.current = true;
    const mySeq = ++reqSeqRef.current;
    try {
      const next = await fetchLiveBrowserState(authRef.current, agentId, {
        includeFrame: true,
        // Retain the lightweight profile on heavy pages. The daemon's PNG path is unchanged.
        quality: (stateRef.current?.imageBase64?.length ?? 0) > 256 * 1024 ? 70 : 84,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return true;
      if (!next.available) {
        unavailableStreakRef.current += 1;
      }
      applyState(mySeq, next);
      return true;
    } catch (err) {
      if (isAbortError(err) || !mountedRef.current) return true;
      pollErrorStreakRef.current += 1;
      const msg = errorMessageOf(err);
      setInitialLoading(false);
      setErrorState((prev) => prev ?? { message: msg, kind: "connection" });
      if (stateRef.current === null && pendingHandoffRef.current) {
        const failedReq = pendingHandoffRef.current;
        pendingHandoffRef.current = null;
        reportHandoffPhase(failedReq.handoffId, "error", msg);
        onHandoffSettledRef.current?.(failedReq.nonce);
      }
      return false;
    } finally {
      if (pollAbortRef.current === ctrl) {
        pollAbortRef.current = null;
        pollInFlightRef.current = false;
      }
    }
  }, [agentId, applyState, reportHandoffPhase]);

  const handleRetryConnection = useCallback(() => {
    pollErrorStreakRef.current = 0;
    unavailableStreakRef.current = 0;
    clearError();
    if (!state || !state.available) {
      setState(null);
      setInitialLoading(true);
    }
    streamClientRef.current?.retryNow();
    setPollEpoch((n) => n + 1);
  }, [state, clearError]);

  // Adaptive HTTP polling: active whenever WS is NOT connected; automatically pauses when WS is live.
  // Also handles exponential backoff re-check when `available: false` (cold-start recovery).
  const wasHiddenRef = useRef(hidden);
  const isActive = state?.active === true;
  const isAvailable = state?.available !== false;
  const stateIsNull = state === null;

  useEffect(() => {
    if (wsConnected) return;
    if (hidden) { wasHiddenRef.current = true; return; }

    let cancelled = false;
    let timer: number | null = null;

    // Takeover polls faster (450ms) than watch mode (900ms); unavailable retries with backoff.
    const baseIntervalMs = !isAvailable && !stateIsNull
      ? UNAVAILABLE_BASE_BACKOFF_MS
      : isActive
        ? effectiveTakeover
          ? 450
          : 900
        : lockedByAssistant
          ? 1800
          : 4000;

    const nextDelayMs = () => {
      if (!isAvailable && !stateIsNull) {
        const streak = Math.max(0, unavailableStreakRef.current - 1);
        return Math.min(MAX_POLL_BACKOFF_MS, UNAVAILABLE_BASE_BACKOFF_MS * 2 ** Math.min(streak, 4));
      }
      const streak = pollErrorStreakRef.current;
      if (streak <= 0) return baseIntervalMs;
      return Math.min(MAX_POLL_BACKOFF_MS, baseIntervalMs * 2 ** Math.min(streak, 4));
    };

    const schedule = (delay: number) => {
      if (cancelled) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void runCycle();
      }, delay);
    };

    const runCycle = async () => {
      if (cancelled) return;
      await pollOnce();
      schedule(nextDelayMs());
    };

    // Only fire an immediate poll on initial mount or when pollEpoch genuinely incremented.
    const epochChanged = pollEpoch !== lastPollEpochRef.current;
    if (epochChanged) {
      lastPollEpochRef.current = pollEpoch;
    }
    if (stateIsNull || epochChanged || wasHiddenRef.current) {
      wasHiddenRef.current = false;
      void runCycle();
    } else {
      schedule(nextDelayMs());
    }

    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        pollAbortRef.current?.abort();
      } else if (!cancelled) {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        pollErrorStreakRef.current = 0;
        void runCycle();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    agentId,
    wsConnected,
    hidden,
    isActive,
    isAvailable,
    lockedByAssistant,
    effectiveTakeover,
    pollOnce,
    stateIsNull,
    pollEpoch,
  ]);

  const runAction = useCallback(
    async (payload: LiveBrowserActionPayload) => {
      if (!mountedRef.current) return;
      pollAbortRef.current?.abort();
      actionInFlightRef.current = true;
      setBusy(true);
      clearError();
      const mySeq = ++reqSeqRef.current;
      let succeeded = false;
      try {
        const liveOrigin = parseOriginAndHost(stateUrlRef.current)?.origin;
        const withOrigin: LiveBrowserActionPayload =
          liveOrigin &&
          (payload.action === "click" ||
            payload.action === "dblclick" ||
            payload.action === "hover" ||
            payload.action === "drag" ||
            payload.action === "wheel" ||
            payload.action === "type" ||
            payload.action === "paste" ||
            payload.action === "press") &&
          !payload.expectedOrigin
            ? { ...payload, expectedOrigin: liveOrigin }
            : payload;
        const activeToken = payload.action !== "takeover" ? httpTakeoverTokenRef.current : null;
        const enrichedPayload = (
          activeToken ? { ...withOrigin, takeoverToken: activeToken } : withOrigin
        ) as LiveBrowserActionPayload;
        const next = await sendLiveBrowserAction(authRef.current, agentId, enrichedPayload);
        succeeded = true;
        applyState(mySeq, next);
      } catch (err) {
        const post = pendingPostOpenHandoffRef.current;
        pendingPostOpenHandoffRef.current = null;
        // Pause/clear pending input queue on failure so errors never cascade-spam.
        clearPendingInputBuffers();
        if (!isAbortError(err) && mountedRef.current) {
          const msg = errorMessageOf(err);
          const isAgentBusyConflict =
            !isTakeoverRequiredError(err) &&
            (/助手正在操作浏览器|AGENT_RUNNING/.test(msg) ||
              ((err as { status?: number })?.status === 409 && !isTakeoverConflictError(err)));
          if (isAgentBusyConflict) {
            setState((prev) => (prev ? { ...prev, agentBusy: true } : prev));
            if (post) {
              pendingHandoffRef.current = {
                nonce: post.nonce,
                takeover: post.takeover,
                expand: post.expand,
                url: post.url,
                continuePrompt: post.continuePrompt ?? undefined,
                handoffId: post.handoffId ?? undefined,
                ...(post.resumeWhen ? { resumeWhen: post.resumeWhen } : {}),
              };
              reportHandoffPhase(post.handoffId, "blocked", "助手正在执行浏览器步骤，稍候即可在右侧接管操作。");
            } else {
              setBusinessError(msg);
            }
          } else if (isTakeoverConflictError(err)) {
            if (post) {
              reportHandoffPhase(post.handoffId, "error", "当前由另一标签页独占接管");
              onHandoffSettledRef.current?.(post.nonce);
            }
            revokeTakeoverOnLeaseLost("当前由另一标签页独占接管");
          } else if (isTakeoverRequiredError(err)) {
            if (post) {
              reportHandoffPhase(post.handoffId, "error", msg);
              onHandoffSettledRef.current?.(post.nonce);
            }
            if (takeoverActiveRef.current) {
              revokeTakeoverOnLeaseLost(msg);
            } else {
              setBusinessError(msg);
            }
          } else {
            if (post) {
              reportHandoffPhase(post.handoffId, "error", msg);
              onHandoffSettledRef.current?.(post.nonce);
            }
            if (isBusinessError(err, msg)) {
              setBusinessError(msg);
            } else {
              setConnectionError(msg);
            }
          }
        }
      } finally {
        actionInFlightRef.current = false;
        if (mountedRef.current) setBusy(false);
        // Drain next queued canvas input strictly FIFO ONLY when the previous action succeeded.
        if (succeeded && mountedRef.current && takeoverActiveRef.current) {
          const nextQueued = inputQueueRef.current.shift();
          if (nextQueued) {
            void runAction(nextQueued);
          } else if (keyBufferRef.current.text && keyBufferRef.current.timer === null) {
            const pending = keyBufferRef.current.text;
            keyBufferRef.current.text = "";
            void runAction({ action: "type", text: pending, submit: false });
          }
        }
      }
    },
    [
      agentId,
      applyState,
      clearError,
      clearPendingInputBuffers,
      reportHandoffPhase,
      revokeTakeoverOnLeaseLost,
      setBusinessError,
      setConnectionError,
    ],
  );

  const enqueueCanvasInput = useCallback(
    (payload: LiveBrowserActionPayload): boolean => {
      if (!takeoverActiveRef.current) return false;
      // The HTTP fallback is serial. Combine only the unsent tail of a same-direction
      // gesture at the same point, never a click/key boundary or the in-flight request.
      const tail = inputQueueRef.current.at(-1);
      if (payload.action === "wheel" && tail?.action === "wheel" &&
          tail.x === payload.x && tail.y === payload.y &&
          Math.sign(tail.deltaX) === Math.sign(payload.deltaX) &&
          Math.sign(tail.deltaY) === Math.sign(payload.deltaY) &&
          Math.abs(tail.deltaX + payload.deltaX) <= 4000 &&
          Math.abs(tail.deltaY + payload.deltaY) <= 4000) {
        tail.deltaX += payload.deltaX;
        tail.deltaY += payload.deltaY;
        return true;
      }
      if (inputQueueRef.current.length >= 12) {
        setBusinessError("操作队列已满，请等待当前操作完成后再试");
        return false;
      }
      inputQueueRef.current.push(payload);
      if (!actionInFlightRef.current) {
        const next = inputQueueRef.current.shift();
        if (next) void runAction(next);
      }
      return true;
    },
    [runAction, setBusinessError],
  );

  const flushKeyBufferToQueue = useCallback(() => {
    const buf = keyBufferRef.current;
    if (buf.timer !== null) {
      window.clearTimeout(buf.timer);
      buf.timer = null;
    }
    if (!buf.text || !takeoverActiveRef.current) {
      buf.text = "";
      return;
    }
    const pending = buf.text;
    buf.text = "";
    if (streamClientRef.current?.isConnected()) {
      const fence = getWsInputFence();
      if (!fence) return;
      streamClientRef.current.send({ type: "insert_text", text: pending, ...fence });
      return;
    }
    enqueueCanvasInput({ action: "type", text: pending, submit: false });
  }, [enqueueCanvasInput]);

  // Unified action dispatchers: WS first when connected, HTTP fallback otherwise.
  const handleLaunch = (e: FormEvent) => {
    e.preventDefault();
    if (lockedByAssistant || busy) return;
    const url = normalizeBrowserUrlInput(launchUrl);
    if (!url) {
      setBusinessError("请输入有效的 http:// 或 https:// 网址");
      return;
    }
    if (streamClientRef.current?.send({ type: "open", url })) return;
    void runAction({ action: "open", url });
  };

  const handleAddressSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (lockedByAssistant || busy || !canInteract || !takeoverActiveRef.current) return;
    const url = normalizeBrowserUrlInput(addressDraft);
    if (!url) {
      setBusinessError("仅支持打开 http:// 或 https:// 网址");
      return;
    }
    setAddressEditing(false);
    if (streamClientRef.current?.send({ type: "navigate", url })) return;
    void runAction({ action: "goto", url });
  };

  const handleHistory = useCallback(
    (action: "back" | "forward" | "reload" | "stop") => {
      if (lockedByAssistant || !takeoverActiveRef.current) return;
      if (streamClientRef.current?.send({ type: "history", action })) return;
      void runAction({ action });
    },
    [lockedByAssistant, runAction],
  );

  const handleTabSelect = useCallback(
    (tab: LiveBrowserTabInfo) => {
      if (lockedByAssistant || !takeoverActiveRef.current) return;
      if (
        streamClientRef.current?.send({
          type: "tab",
          action: "select",
          ...(tab.id ? { targetId: tab.id, id: tab.id } : {}),
          index: tab.index,
        })
      ) {
        return;
      }
      void runAction({ action: "tab_select", index: tab.index });
    },
    [lockedByAssistant, runAction],
  );

  const handleTabClose = useCallback(
    (tab: LiveBrowserTabInfo) => {
      if (lockedByAssistant || !takeoverActiveRef.current) return;
      if (tab.id) {
        const sent = streamClientRef.current?.send({
          type: "tab",
          action: "close",
          targetId: tab.id,
          id: tab.id,
        });
        if (sent) return;
        // Never downgrade a stable targetId close to a mutable HTTP index close (avoids closing wrong tab).
        setPollEpoch((n) => n + 1);
        toast("实时连接波动，未能关闭标签页，已刷新标签列表请重试", "info");
        return;
      }
      if (streamClientRef.current?.send({ type: "tab", action: "close", index: tab.index })) return;
      void runAction({ action: "tab_close", index: tab.index });
    },
    [lockedByAssistant, runAction, toast],
  );

  const handleTabNew = useCallback(() => {
    if (lockedByAssistant || !takeoverActiveRef.current) return;
    if (streamClientRef.current?.send({ type: "tab", action: "new" })) return;
    void runAction({ action: "tab_new" });
  }, [lockedByAssistant, runAction]);

  const handleCloseBrowser = useCallback(() => {
    if (lockedByAssistant || !takeoverActiveRef.current) return;
    userClosingRef.current = true;
    pendingTakeoverAfterStopRef.current = false;
    clearPendingInputBuffers();
    const sentViaWs = Boolean(streamClientRef.current?.send({ type: "close_browser" }));
    if (sentViaWs) {
      setExpanded(false);
      return;
    }
    // Wait for HTTP close to finish WHILE httpTakeoverTokenRef is still held so backend verifies lease ownership.
    void runAction({ action: "close" }).finally(() => {
      if (!mountedRef.current) return;
      takeoverActiveRef.current = false;
      prevTakeoverRef.current = false;
      setTakeover(false);
      setExpanded(false);
    });
  }, [lockedByAssistant, clearPendingInputBuffers, runAction]);

  const handleEnterTakeover = useCallback(() => {
    if (lockedByAssistant || originMismatch || takeoverActiveRef.current || pendingRelease.current) return;
    manualOnly.current = sensitiveStep(stateUrlRef.current);
    activeHandoffIdRef.current = null;
    activeHandoffNonceRef.current = null;
    handoffContinuePromptRef.current = null;
    handoffResumeWhenRef.current = null;
    clientSawUrlLeaveRef.current = false;
    clientResumeMatchedRef.current = false;
    setTakeover(true);
    syncTakeoverToStream(true);
    focusCanvasSoon();
  }, [lockedByAssistant, originMismatch, syncTakeoverToStream, focusCanvasSoon]);

  const handlePointerEvent = useCallback(
    (evt: { action: "move" | "down" | "up" | "click" | "dblclick"; x: number; y: number; button?: LiveBrowserMouseButton; clickCount?: number; modifiers?: number }): boolean => {
      if (!takeoverActiveRef.current) return false;
      autoResumeRef.current?.recordUserActivity();
      if (streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        return fence ? streamClientRef.current.send({ type: "pointer", ...evt, ...fence }) : false;
      }
      if (evt.action === "dblclick") return enqueueCanvasInput({ action: "dblclick", x: evt.x, y: evt.y, normalized: true });
      if (evt.action === "click") return enqueueCanvasInput({ action: "click", x: evt.x, y: evt.y, normalized: true, button: evt.button ?? "left" });
      return false;
    },
    [enqueueCanvasInput, getWsInputFence],
  );

  const handleDragFallback = useCallback(
    (evt: { fromX: number; fromY: number; toX: number; toY: number }) => {
      autoResumeRef.current?.recordUserActivity();
      enqueueCanvasInput({ action: "drag", ...evt, normalized: true });
    },
    [enqueueCanvasInput],
  );

  const handleWheelEvent = useCallback(
    (evt: { x?: number; y?: number; deltaX: number; deltaY: number; modifiers?: number }) => {
      if (!takeoverActiveRef.current) return;
      autoResumeRef.current?.recordUserActivity();
      if (streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) streamClientRef.current.send({ type: "wheel", ...evt, ...fence });
        return;
      }
      enqueueCanvasInput({ action: "wheel", x: evt.x, y: evt.y, normalized: true, deltaX: evt.deltaX, deltaY: evt.deltaY });
    },
    [enqueueCanvasInput, getWsInputFence],
  );

  const handleKeyEvent = useCallback(
    (evt: { action: "down" | "up" | "press"; key: string; code?: string; modifiers?: number }) => {
      if (!takeoverActiveRef.current) return;
      autoResumeRef.current?.recordUserActivity();
      if (streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) streamClientRef.current.send({ type: "key", ...evt, ...fence });
        return;
      }
      enqueueCanvasInput({ action: "press", key: formatPlaywrightKey(evt.key, evt.modifiers) });
    },
    [enqueueCanvasInput, getWsInputFence],
  );

  const handleInsertText = useCallback(
    (text: string) => {
      if (!text || !takeoverActiveRef.current) return;
      autoResumeRef.current?.recordUserActivity();
      if (streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) streamClientRef.current.send({ type: "insert_text", text, ...fence });
        return;
      }
      enqueueCanvasInput({ action: "type", text, submit: false });
    },
    [enqueueCanvasInput, getWsInputFence],
  );

  const handlePasteText = useCallback(
    (text: string) => {
      if (!text || !takeoverActiveRef.current) return;
      autoResumeRef.current?.recordUserActivity();
      if (streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) streamClientRef.current.send({ type: "insert_text", text, ...fence });
        return;
      }
      enqueueCanvasInput({ action: "paste", text });
    },
    [enqueueCanvasInput, getWsInputFence],
  );

  const handleStagePrintableKey = useCallback(
    (char: string) => {
      autoResumeRef.current?.recordUserActivity();
      if (streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) streamClientRef.current.send({ type: "insert_text", text: char, ...fence });
        return;
      }
      const buf = keyBufferRef.current;
      buf.text += char;
      // A fixed window, not an endlessly reset debounce, keeps feedback visible during continuous typing.
      if (buf.timer === null) buf.timer = window.setTimeout(() => {
        buf.timer = null;
        flushKeyBufferToQueue();
      }, 80);
    },
    [flushKeyBufferToQueue, getWsInputFence],
  );

  const handleRespondDialog = useCallback(
    (accept: boolean, promptText?: string) => {
      if (lockedByAssistant || !takeoverActiveRef.current) return;
      if (streamClientRef.current?.send({ type: "dialog", accept, promptText })) return;
      void runAction({ action: "dialog", accept, promptText });
    },
    [lockedByAssistant, runAction],
  );

  const handleSendText = (submit: boolean) => {
    if (!typeDraft || busy || !canInteract || !takeoverActiveRef.current) return;
    autoResumeRef.current?.recordUserActivity();
    const text = typeDraft;
    if (streamClientRef.current?.isConnected()) {
      const fence = getWsInputFence();
      if (!fence || !streamClientRef.current.send({ type: "insert_text", text, ...fence })) {
        setBusinessError("画面正在更新，文字尚未发送。请核对页面后再试。");
        return;
      }
      setTypeDraft("");
      if (submit && !streamClientRef.current.send({ type: "key", action: "press", key: "Enter", code: "Enter", ...fence })) {
        setBusinessError("已发送文字，但未发送回车。请核对网页。");
      }
      return;
    }
    setTypeDraft("");
    void runAction({ action: "type", text, submit });
  };

  // WS and HTTP both describe control, not message delivery. Never use elapsed time as an ACK.
  const confirmRelease = useCallback(async (retry: boolean) => {
    const epoch = ownerEpoch.current;
    const pending = pendingRelease.current;
    const recheck = async () => {
      const status = await fetchLiveBrowserState(authRef.current, agentId, {
        includeFrame: false, signal: AbortSignal.timeout(5000),
      });
      if (!mountedRef.current || epoch !== ownerEpoch.current || pendingRelease.current !== pending ||
          !takeoverActiveRef.current) throw new Error("stale_release");
      return status.active && status.humanTakeover === false && !status.agentBusy;
    };
    if (retry && await recheck()) {
      httpLeaseHeldRef.current = false;
      httpTakeoverTokenRef.current = null;
      return;
    }
    if (httpLeaseHeldRef.current) {
      try {
        await releaseHttpTakeoverLease(false, true);
      } catch {
        // A lost response must not force a person to redo a web action that already succeeded.
        if (!await recheck()) throw new Error("release_not_confirmed");
        httpLeaseHeldRef.current = false;
        httpTakeoverTokenRef.current = null;
      }
      return;
    }
    if (!wsConnectedRef.current) {
      // Older HTTP servers have no persistent human lease or release RPC.
      if (takeoverLeaseMode === "compat" && !retry) return;
      if (!await recheck()) throw new Error("unknown_owner");
      return;
    }
    const ack = await new Promise<boolean>((resolve) => {
      const finish = (ok: boolean) => {
        window.clearTimeout(timer);
        wsReleaseWaitersRef.current.delete(onRelease);
        resolve(ok);
      };
      const onRelease = () => finish(true);
      const timer = window.setTimeout(() => finish(false), 1600);
      wsReleaseWaitersRef.current.add(onRelease);
      if (!syncTakeoverToStream(false)) finish(false);
    });
    if (!ack && !await recheck()) throw new Error("release_not_confirmed");
  }, [agentId, releaseHttpTakeoverLease, syncTakeoverToStream, takeoverLeaseMode]);

  const emitHandback = useCallback(
    (
      handoffId: string | null,
      autoSent: boolean,
      sessionId = chatSessionIdRef.current ?? null,
      completed = true,
    ) => {
      notifyLiveBrowserHandback({ sessionId, handoffId, agentId, autoSent, completed });
    },
    [agentId],
  );

  const dispatchBrowserTask = useCallback(async (message: string) => {
    if (taskPending.current) return false;
    const epoch = ownerEpoch.current;
    const current = () => mountedRef.current && epoch === ownerEpoch.current;
    const send = sendUserTextRef.current;
    if (!send || chatBusyRef.current) {
      if (onHandBackToComposer) {
        onHandBackToComposer(message);
        toast("已填入对话框，尚未发送", "info");
      } else toast("助手暂忙，尚未发出请求", "info");
      return false;
    }
    taskPending.current = true;
    setSendingTask(true);
    try {
      const accepted = await send(message);
      if (!current()) return false;
      if (accepted === false) {
        onHandBackToComposer?.(message);
        toast(onHandBackToComposer ? "消息未受理，已填入对话框" : "消息未受理，请重试", "error");
        return false;
      }
      toast("已向助手发送请求", "success");
      return true;
    } catch {
      if (current()) toast("未确认消息是否送达，请查看对话。", "error");
      return false;
    } finally {
      taskPending.current = false;
      if (mountedRef.current) setSendingTask(false);
    }
  }, [onHandBackToComposer, toast]);

  // The toolbar, chat card and automatic handback share one in-flight operation and owner fence.
  const finishTakeover = useCallback(async (request: Handback): Promise<boolean> => {
    if (handbackInFlightRef.current) return true;
    const action = request.kind === "only" ? request : pendingRelease.current ?? request;
    if (!takeoverActiveRef.current || (!leaseReady && !pendingRelease.current)) return false;
    const retry = pendingRelease.current !== null;
    const handoffId = activeHandoffIdRef.current;
    const nonce = activeHandoffNonceRef.current;
    const sessionId = chatSessionIdRef.current ?? null;
    const epoch = ownerEpoch.current;
    const current = () => mountedRef.current && epoch === ownerEpoch.current &&
      sessionId === (chatSessionIdRef.current ?? null);
    handbackInFlightRef.current = true;
    pendingRelease.current = action;
    setReleasePhase("releasing");
    autoResumeRef.current?.invalidatePending();
    clearPendingInputBuffers();
    clearError();
    reportHandoffPhase(handoffId, "blocked", "正在核对交还状态，请勿重复提交。");
    try {
      await confirmRelease(retry);
      if (!current() || !takeoverActiveRef.current || pendingRelease.current !== action ||
          nonce !== activeHandoffNonceRef.current || handoffId !== activeHandoffIdRef.current) return false;
      const prefill = sanitizeHandoffContinuePrompt(handoffContinuePromptRef.current);
      takeoverActiveRef.current = false;
      wsTakeoverRequestedRef.current = false;
      pendingTakeoverAfterStopRef.current = false;
      autoResumeRef.current?.onTakeoverExited();
      handoffContinuePromptRef.current = null;
      handoffResumeWhenRef.current = null;
      activeHandoffIdRef.current = null;
      activeHandoffNonceRef.current = null;
      pendingRelease.current = null;
      setReleasePhase(null);
      setTakeoverLeaseMode("none");
      setTakeover(false);
      setExpanded(false);
      if (action.kind === "only" || (action.kind === "auto" && (hiddenRef.current || blurred.current || document.hidden))) {
        emitHandback(handoffId, false, sessionId, false);
        toast("已交还，未发送继续请求", "info");
        return true;
      }
      // A model-authored continue_prompt can be reviewed in Composer but never silently sent as user speech.
      const message = action.message || ((!sendUserTextRef.current || chatBusyRef.current) && prefill) ||
        SAFE_HANDBACK_CONTINUE_MESSAGE;
      const sent = await dispatchBrowserTask(message);
      // Asking about a spot on the page does not confirm the original sign-in or approval task.
      if (current()) emitHandback(handoffId, sent, sessionId, action.kind !== "point");
      return true;
    } catch {
      if (current() && pendingRelease.current === action) {
        setReleasePhase("uncertain");
        const notice = "交还尚未确认，助手未继续。请重新核对，无需重做网页操作。";
        reportHandoffPhase(handoffId, "error", notice);
        setBusinessError(notice);
      }
      return false;
    } finally {
      handbackInFlightRef.current = false;
    }
  }, [leaseReady, clearPendingInputBuffers, clearError, reportHandoffPhase, confirmRelease,
      emitHandback, toast, dispatchBrowserTask, setBusinessError]);

  useEffect(() => registerLiveBrowserHandbackHandler(async (req) => {
    if (req.sessionId !== (chatSessionIdRef.current ?? null)) return { handled: false };
    if (handbackInFlightRef.current) return { handled: true };
    if (!takeoverActiveRef.current && !httpLeaseHeldRef.current && !wsTakeoverRequestedRef.current) {
      if (originMismatch || pendingHandoffRef.current || pendingPostOpenHandoffRef.current || lockedByAssistant) {
        return { handled: false, blocked: true };
      }
      return { handled: false };
    }
    if (activeHandoffIdRef.current !== req.handoffId || !leaseReady || pendingRelease.current) {
      toast("请先在浏览器顶栏核对当前接管状态", "info");
      return { handled: false, blocked: true };
    }
    return await finishTakeover({ kind: "continue", message: sanitizeHandoffContinuePrompt(req.continueMessage) ?? undefined })
      ? { handled: true } : { handled: false, failed: true };
  }), [finishTakeover, originMismatch, lockedByAssistant, leaseReady, toast]);

  useImperativeHandle(releaseOnlyRef, () => async () => {
    if (handbackInFlightRef.current || lockedByAssistant || pendingHandoffRef.current || pendingPostOpenHandoffRef.current) return false;
    if (!takeoverActiveRef.current) return !httpLeaseHeldRef.current && !wsTakeoverRequestedRef.current;
    return finishTakeover({ kind: "only" });
  }, [finishTakeover, lockedByAssistant]);

  const handleHandBackAndContinue = () => void finishTakeover({ kind: "continue" });
  const handleHandBackOnly = () => void finishTakeover({ kind: "only" });
  handleAutoHandBackRef.current = (_evt, ctx) => {
    if (!canAutoResume() || !canInteract || !wsConnected || pointImage || state?.loading || state?.dialog ||
        ctx.handoffId !== activeHandoffIdRef.current || ctx.handoffNonce !== activeHandoffNonceRef.current) return;
    void finishTakeover({ kind: "auto" });
  };

  const handleAskAgent = (input: string) => {
    const value = input.trim();
    if (isBrowserInstruction(value)) {
      for (const raw of value.match(/https?:\/\/[^\s<>"‘’“”。，、；！？）】]+/giu) ?? []) {
        const link = normalizeBrowserUrlInput(raw);
        if (!link || !safeBrowserLink(new URL(link))) return setBusinessError("请先移除网址中的登录凭据或敏感参数。");
      }
      clearError();
      void dispatchBrowserTask("请用云端浏览器处理：" + value);
      return;
    }
    const url = value && normalizeBrowserUrlInput(value);
    if (value && !url) return setBusinessError("请输入有效的 http:// 或 https:// 网址");
    if (url && !safeBrowserLink(new URL(url))) {
      return setBusinessError("网址可能含登录凭据，请移除敏感参数或自行打开。");
    }
    clearError();
    void dispatchBrowserTask(url ? "请使用云端浏览器打开 " + url + " 并结合当前任务查阅，概括重点，保留来源。"
      : "请使用云端浏览器继续本轮网页任务，优先自动查阅；仅在需要本人验证或确认时请我接管。");
  };

  const handlePauseAndTakeover = () => {
    if (!effectiveStopTurn) return;
    pendingTakeoverAfterStopRef.current = true;
    effectiveStopTurn();
    toast("正在停止本轮，随后自动申请控制权…", "info");
  };

  const handleCopyUrl = useCallback(async (): Promise<boolean> => {
    if (!state?.url) return false;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(state.url);
      toast("已复制当前页面网址", "success");
      return true;
    } catch {
      toast("复制失败，请手动复制地址栏内容", "error");
      return false;
    }
  }, [state?.url, toast]);

  const handleScreenshot = useCallback(() => {
    const dataUrl = canvasHandleRef.current?.exportScreenshotDataUrl();
    if (!dataUrl) {
      toast("当前暂无可保存的页面画面", "info");
      return;
    }
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const ext = dataUrl.startsWith("data:image/png") ? "png" : "jpg";
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = `live-browser-${ts}.${ext}`;
    link.click();
    toast("已保存当前浏览器画面截图", "success");
  }, [toast]);

  // Fulfill one-click handoff requests emitted from chat `browser_handoff` cards.
  useEffect(() => {
    if (!handoffRequest || handoffRequest.nonce === lastHandoffNonceRef.current) return;
    lastHandoffNonceRef.current = handoffRequest.nonce;
    pendingHandoffRef.current = handoffRequest;
  }, [handoffRequest]);

  const stateLoaded = state !== null;
  const stateActive = state?.active === true;
  const stateAvailable = state?.available !== false;
  const stateUrl = state?.url;
  const stateReason = state?.reason;
  useEffect(() => {
    const req = pendingHandoffRef.current;
    if (!req) return;
    if (!stateLoaded) {
      if (!initialLoading && error) {
        pendingHandoffRef.current = null;
        reportHandoffPhase(req.handoffId, "error", error);
        onHandoffSettledRef.current?.(req.nonce);
      }
      return;
    }
    if (!stateAvailable) {
      pendingHandoffRef.current = null;
      reportHandoffPhase(
        req.handoffId,
        "error",
        stateReason && stateReason !== "unavailable" ? stateReason : "当前环境未启用云端浏览器",
      );
      onHandoffSettledRef.current?.(req.nonce);
      return;
    }
    if (pendingRelease.current || handbackInFlightRef.current) {
      reportHandoffPhase(req.handoffId, "blocked", "正在核对上一次交还状态，请稍候。");
      return;
    }
    if (lockedByAssistant || busy || actionInFlightRef.current) {
      reportHandoffPhase(req.handoffId, "blocked", "助手正在执行浏览器步骤，稍候即可在右侧接管操作。");
      return;
    }
    pendingHandoffRef.current = null;
    if (stateActive) {
      activateHandoffOnActivePage(req, stateUrl, false);
      onHandoffSettledRef.current?.(req.nonce);
      return;
    }
    if (req.url) {
      const normalized = normalizeBrowserUrlInput(req.url);
      if (normalized) {
        setLaunchUrl(normalized);
        pendingPostOpenHandoffRef.current = {
          nonce: req.nonce,
          takeover: req.takeover,
          expand: req.expand,
          url: normalized,
          continuePrompt: sanitizeHandoffContinuePrompt(req.continuePrompt),
          handoffId: req.handoffId ?? null,
          ...(req.resumeWhen ? { resumeWhen: req.resumeWhen } : {}),
        };
        void runAction({ action: "open", url: normalized, ifIdle: true });
        return;
      }
      reportHandoffPhase(req.handoffId, "error", "目标网址格式无效");
      onHandoffSettledRef.current?.(req.nonce);
      return;
    }
    reportHandoffPhase(req.handoffId, "error", "云端浏览器尚未启动，请先在右侧启动浏览器");
    onHandoffSettledRef.current?.(req.nonce);
  }, [
    handoffRequest,
    releasePhase,
    initialLoading,
    error,
    stateLoaded,
    releasePhase,
    sendingTask,
    stateActive,
    stateAvailable,
    stateUrl,
    stateReason,
    lockedByAssistant,
    busy,
    runAction,
    activateHandoffOnActivePage,
    reportHandoffPhase,
  ]);

  if (initialLoading && !state) {
    return <LiveBrowserLoadingView />;
  }

  if (!state && error) {
    return <LiveBrowserConnectErrorView error={error} onRetry={handleRetryConnection} />;
  }

  if (state && !state.available) {
    return <LiveBrowserUnavailableView reason={state.reason} onRetry={handleRetryConnection} />;
  }

  if (!state?.active) {
    return (
      <LiveBrowserIdleView
        error={error}
        errorRetryable={errorRetryable}
        launchUrl={launchUrl}
        suggestedUrl={suggestedUrl}
        onAskAgent={sendUserText || onHandBackToComposer ? handleAskAgent : undefined}
        busy={busy || sendingTask}
        lockedByAssistant={lockedByAssistant}
        onLaunchUrlChange={setLaunchUrl}
        onLaunchSubmit={handleLaunch}
        onSelectPreset={(presetUrl) => {
          setLaunchUrl(presetUrl);
          if (!streamClientRef.current?.send({ type: "open", url: presetUrl })) {
            void runAction({ action: "open", url: presetUrl });
          }
        }}
        onRetry={handleRetryConnection}
        onDismissError={clearError}
      />
    );
  }

  const tabs = state.tabs ?? [];
  const canAutoSendContinue = Boolean(sendUserText && !chatBusy && !sendingTask);

  const controlPhase = releasePhase ?? (effectiveTakeover && !leaseReady ? "acquiring" : undefined);
  const canPoint = Boolean((sendUserText || onHandBackToComposer) && (state.imageBase64 || streamFrame)
    && !state.loading && !state.dialog && !originMismatch && !controlPhase && !syncingFrame && !sensitiveStep(state.url)
    && !sendingTask && !errorRetryable && streamStatus !== "replaced" && streamStatus !== "reconnecting");
  const openPoint = () => {
    const img = canvasHandleRef.current?.exportScreenshotDataUrl();
    if (!img) return toast("等待当前页面画面就绪", "info");
    autoResumeRef.current?.invalidatePending();
    setPointImage(img);
  };

  const browserShell = (
    <>
      {error && (
        <LiveBrowserErrorBanner
          error={error}
          retryable={errorRetryable}
          onRetry={handleRetryConnection}
          onDismiss={clearError}
        />
      )}

      {originMismatch && !originMismatchDismissed && !effectiveTakeover && (
        <div className="lb-handoff-banner flex flex-wrap items-center justify-between oc-callout oc-callout-warning" role="alert" data-testid="live-browser-origin-mismatch">
          <span className="lb-handoff-body flex items-center gap-2 min-w-0">
            <span className="oc-icon-badge oc-icon-badge-warning size-6 rounded-xs" aria-hidden>
              <ShieldAlert size={13} />
            </span>
            <span>
              当前实时页面域名为 <strong>{originMismatch.actualHost}</strong>（卡片指向{" "}
              <strong>{originMismatch.expectedHost}</strong>）。请核对地址栏；如为正常跳转（如第三方 SSO 登录），确认后再开启接管。
            </span>
          </span>
          <div className="lb-handoff-actions flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              className="lb-cta-btn oc-btn-tactile"
              data-variant="watch"
              disabled={lockedByAssistant}
              data-testid="live-browser-confirm-mismatch"
              onClick={() => {
                if (lockedByAssistant) return;
                const currentActual = parseOriginAndHost(state?.url);
                if (currentActual && currentActual.host !== originMismatch.actualHost) {
                  setOriginMismatch({
                    ...originMismatch,
                    actualOrigin: currentActual.origin,
                    actualHost: currentActual.host,
                  });
                  return;
                }
                const prompt = sanitizeHandoffContinuePrompt(originMismatch.continuePrompt);
                const nextHandoffId = originMismatch.handoffId ?? null;
                const nextNonce = originMismatch.nonce ?? null;
                const nextResumeWhen = originMismatch.resumeWhen ?? null;
                setOriginMismatch(null);
                setOriginMismatchDismissed(false);
                handoffContinuePromptRef.current = prompt;
                handoffResumeWhenRef.current = nextResumeWhen;
                activeHandoffIdRef.current = nextHandoffId;
                activeHandoffNonceRef.current = nextNonce;
                clientSawUrlLeaveRef.current = false;
                clientResumeMatchedRef.current = false;
                setResumeWatchEpoch((n) => n + 1);
                setTakeover(true);
                syncTakeoverToStream(true);
                focusCanvasSoon();
                manualOnly.current = true;
              }}
            >
              确认接管当前页
            </button>
            <button
              type="button"
              className="lb-icon-btn oc-btn-tactile"
              aria-label="收起域名核对提示"
              title="收起提示（仍需核对确认后才可接管）"
              data-testid="live-browser-dismiss-mismatch"
              onClick={() => setOriginMismatchDismissed(true)}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      <div className="lb-shell flex flex-col overflow-hidden" data-takeover={effectiveTakeover ? "true" : "false"}>
        <LiveBrowserToolbar
          url={state.url}
          title={state.title}
          loading={state.loading}
          capturedAt={state.capturedAt}
          tabs={tabs}
          addressDraft={addressDraft}
          onAddressDraftChange={setAddressDraft}
          onAddressEditingChange={setAddressEditing}
          onAddressSubmit={handleAddressSubmit}
          effectiveTakeover={effectiveTakeover}
          controlPhase={controlPhase}
          syncingFrame={syncingFrame}
          onPoint={canPoint ? openPoint : undefined}
          takeoverLeaseMode={takeoverLeaseMode}
          lockedByAssistant={lockedByAssistant}
          running={running}
          canPauseAndTakeover={Boolean(effectiveStopTurn)}
          canAutoSendContinue={canAutoSendContinue}
          originMismatchLocked={Boolean(originMismatch)}
          originMismatchDismissed={originMismatchDismissed}
          onReopenOriginMismatch={() => setOriginMismatchDismissed(false)}
          busy={busy}
          expanded={expanded}
          expandBtnRef={expandBtnRef}
          zoomMode={zoomMode}
          onToggleZoom={() => setZoomMode((prev) => (prev === "fit" ? "1:1" : "fit"))}
          captureFocused={captureFocused}
          onReleaseCaptureFocus={() => canvasHandleRef.current?.blurCapture()}
          connectionStatus={streamStatus}
          hasConnectionError={errorRetryable}
          streamStats={streamStats}
          onHistory={handleHistory}
          onTabSelect={handleTabSelect}
          onTabClose={handleTabClose}
          onTabNew={handleTabNew}
          onEnterTakeover={handleEnterTakeover}
          onPauseAndTakeover={handlePauseAndTakeover}
          onHandBackAndContinue={handleHandBackAndContinue}
          onHandBackOnly={handleHandBackOnly}
          onToggleExpand={() => setExpanded((prev) => !prev)}
          onCloseBrowser={handleCloseBrowser}
          onCopyUrl={handleCopyUrl}
          onScreenshot={handleScreenshot}
        />

        {canPoint && pointImage && (
          <LiveBrowserPoint image={pointImage} onClose={() => setPointImage(null)}
            action={!canAutoSendContinue ? (effectiveTakeover ? "交还并填入对话框" : "填入对话框") :
              effectiveTakeover ? "交还并发送" : "发送给助手"}
            onSubmit={(message) => {
              setPointImage(null);
              if (effectiveTakeover) void finishTakeover({ kind: "point", message });
              else void dispatchBrowserTask(message);
            }}
          />
        )}
        {effectiveTakeover && leaseReady && !releasePhase && (manualReady || syncingFrame) && (
          <output className="lb-autoresume-bar flex flex-wrap items-center justify-between" data-testid="live-browser-manual-ready">
            {syncingFrame ? "正在同步新画面，暂不发送输入。" : "页面已变化。请确认操作完成，再交还助手。"}
          </output>
        )}
        {canInteract && (
          <LiveBrowserAutoResumeStrip
            snapshot={autoResumeState}
            onContinueNow={() => autoResumeRef.current?.triggerNow(false)}
            onWait={() => autoResumeRef.current?.cancelByUser()}
            onManualHandBack={() => void handleHandBackAndContinue()}
          />
        )}

        <LiveBrowserCanvas
          canvasHandleRef={canvasHandleRef}
          stageRef={stageRef}
          viewport={state.viewport}
          title={state.title}
          imageBase64={state.imageBase64}
          mimeType={state.mimeType}
          streamFrame={streamFrame}
          effectiveTakeover={canInteract && !pointImage}
          lockedByAssistant={lockedByAssistant || Boolean(controlPhase || syncingFrame || pointImage)}
          originMismatchLocked={Boolean(originMismatch)}
          wsConnected={wsConnected}
          connectionStatus={streamStatus}
          busy={Boolean(state.loading)}
          zoomMode={zoomMode}
          remoteCursor={remoteCursor}
          dialog={state.dialog}
          onRequestTakeover={handleEnterTakeover}
          onRetryConnection={handleRetryConnection}
          onPointerEvent={handlePointerEvent}
          onDragFallback={handleDragFallback}
          onWheelEvent={handleWheelEvent}
          onKeyEvent={handleKeyEvent}
          onInsertText={handleInsertText}
          onPasteText={handlePasteText}
          onStagePrintableKey={handleStagePrintableKey}
          onFlushKeyBuffer={flushKeyBufferToQueue}
          onRespondDialog={handleRespondDialog}
          onCaptureFocusChange={setCaptureFocused}
          onFramePainted={handleFramePainted}
        />

        {effectiveTakeover && leaseReady && !releasePhase && (
          <LiveBrowserTakeoverDock
            typeDraft={typeDraft}
            busy={busy || syncingFrame}
            onTypeDraftChange={setTypeDraft}
            onSendText={handleSendText}
            onPressQuickKey={(key) => {
              flushKeyBufferToQueue();
              handleKeyEvent({ action: "press", key });
            }}
          />
        )}
      </div>
    </>
  );

  return (
    <>
      {expanded ? (
        <div className="lb-root" data-testid="live-browser-docked">
          <div className="lb-docked-placeholder flex flex-col items-center text-center oc-surface-card">
            <span className="lb-idle-icon oc-icon-badge oc-icon-badge-accent" aria-hidden>
              <Maximize2 size={17} />
            </span>
            <p className="lb-idle-desc">云端浏览器正在全屏放大视图中运行</p>
            <button
              type="button"
              className="lb-preset-chip inline-flex items-center rounded-full oc-btn-tactile oc-btn-secondary-craft"
              onClick={() => setExpanded(false)}
            >
              <Minimize2 size={12} />
              恢复到侧栏
            </button>
          </div>
        </div>
      ) : (
        <div className="lb-root" data-testid="live-browser-active">
          {browserShell}
        </div>
      )}

      <RD.Root open={expanded} onOpenChange={setExpanded}>
        <RD.Portal>
          <RD.Overlay className="lb-theater-backdrop" data-testid="live-browser-theater-backdrop" />
          <RD.Content
            className="lb-theater-dialog flex flex-col gap-2"
            data-testid="live-browser-theater-dialog"
            aria-describedby={undefined}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              window.requestAnimationFrame(() => expandBtnRef.current?.focus());
            }}
            onEscapeKeyDown={(e) => {
              // If stage itself is focused (not imeSink), first Esc releases stage focus;
              // second Esc collapses ONLY theater dialog (never parent Sheet).
              if (stageRef.current && document.activeElement === stageRef.current) {
                e.preventDefault();
                stageRef.current.blur();
              }
            }}
          >
            <RD.Title className="sr-only">云端实时浏览器放大视图</RD.Title>
            {expanded ? browserShell : null}
          </RD.Content>
        </RD.Portal>
      </RD.Root>
    </>
  );
}
