import type { BrowserHandoffResumeWhen, LiveBrowserDecodedFrame, LiveBrowserHandoffReadyMessage } from "@openclaude/protocol/browser";
import { useCallback, useRef, useState } from "react";
import { type LiveBrowserActionPayload, type LiveBrowserState, sendLiveBrowserAction } from "../lib/liveBrowserApi";
import type {
  LiveBrowserConnectionStatus,
  LiveBrowserStreamClient,
  LiveBrowserStreamStats,
} from "../lib/liveBrowserStreamClient";
import { useChatInteraction } from "../lib/chat/tool/context";
import { useToast } from "../components/ui";
import {
  type AutoResumeBindingContext,
  type AutoResumeSnapshot,
  type LiveBrowserAutoResumeController,
  sanitizeHandoffContinuePrompt,
} from "../lib/chat/liveBrowserAutoResume";
import {
  type LiveBrowserHandoffPhase,
  type LiveBrowserHandoffRequest,
  notifyLiveBrowserHandoffPhase,
  useInspectorStopTurn,
} from "../lib/chat/inspectorState";
import {
  type Handback,
  type LiveBrowserStageProps,
  type LiveBrowserErrorState,
  type HandoffOriginMismatch,
  sensitiveStep,
  parseOriginAndHost,
  errorMessageOf,
  isTakeoverConflictError,
} from "../lib/chat/liveBrowserState";

const HTTP_TAKEOVER_RENEW_MS = 30_000;

/** Own the stage's takeover lease, handoff identity and input fences together.
 * The canvas stays in the workbench; control only needs focus and scroll cancellation. */
export function useLiveBrowserControl(
  { agentId, auth, running = false, hidden = false, onStopTurn, onHandoffSettled }: LiveBrowserStageProps,
  canvasHandleRef: React.RefObject<{ cancelScroll(): void; focusCapture(): void } | null>,
) {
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
  const stateRef = useRef(state);
  stateRef.current = state;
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
  const canAutoResume = useCallback(() => !hiddenRef.current && !blurred.current && !document.hidden &&
    !manualOnly.current && !pendingRelease.current && !chatBusyRef.current, []);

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

  const clearPendingInputBuffers = useCallback((opts?: { keepUnsentDraft?: boolean }) => {
    canvasHandleRef.current?.cancelScroll();
    if (!opts?.keepUnsentDraft) setTypeDraft("");
    setPointImage(null);
    setManualReady(false);
    keyBufferRef.current.text = "";
    if (keyBufferRef.current.timer !== null) {
      window.clearTimeout(keyBufferRef.current.timer);
      keyBufferRef.current.timer = null;
    }
    inputQueueRef.current.length = 0;
  }, [canvasHandleRef]);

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
  }, [canvasHandleRef]);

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

  // React guarantees the identity of ref objects and state setters. Collect only
  // those handles once so effects can depend on io without reconnecting the
  // stream (or releasing a lease) on each frame. Keep reactive values separate.
  const [io] = useState(() => ({
    setState, setInitialLoading, setBusy, setTakeover, setTakeoverLeaseMode, setExpanded, stateRef,
    setErrorState, setOriginMismatch, setOriginMismatchDismissed, setPollEpoch, setStreamStatus,
    hiddenFrame, setStreamFrame, setStreamStats, setRemoteCursor, setCaptureFocused, setLaunchUrl,
    setAddressDraft, setAddressEditing, setTypeDraft, setAutoResumeState, setResumeWatchEpoch, stageRef,
    expandBtnRef, streamClientRef, mountedRef, authRef, chatSessionIdRef, sendUserTextRef, chatBusyRef,
    handbackInFlightRef, pendingRelease, setReleasePhase, setPointImage, setSendingTask,
    setSyncingFrame, setWsGranted, setManualReady, manualOnly, ownerEpoch, taskPending, hiddenRef,
    blurred, reqSeqRef, appliedSeqRef, lastPollEpochRef, pollAbortRef, pollInFlightRef,
    pollErrorStreakRef, unavailableStreakRef, actionInFlightRef, userClosingRef,
    pendingTakeoverAfterStopRef, prevActiveRef, prevTakeoverRef, keyBufferRef, inputQueueRef,
    wsConnectedRef, httpLeaseHeldRef, takeoverActiveRef, runningRef, stateUrlRef, renderedOriginRef,
    httpTakeoverTokenRef, httpLeaseAcquiringRef, wsTakeoverRequestedRef, wsReleaseWaitersRef,
    navGenMetaRef, paintedNavGenRef, paintedOriginRef, paintedTargetIdRef, lastHandoffNonceRef,
    pendingHandoffRef, pendingPostOpenHandoffRef, handoffContinuePromptRef, handoffResumeWhenRef,
    activeHandoffIdRef, activeHandoffNonceRef, clientSawUrlLeaveRef, clientResumeMatchedRef,
    autoResumeRef, handleAutoHandBackRef, onHandoffSettledRef,
  }));

  return {
    io, toast, effectiveStopTurn, state, initialLoading, busy, takeover, takeoverLeaseMode, expanded,
    error, errorRetryable, originMismatch, originMismatchDismissed, pollEpoch, setConnectionError,
    setBusinessError, clearError, clearConnectionError, streamStatus, streamFrame, streamStats,
    remoteCursor, captureFocused, launchUrl, addressDraft, addressEditing, typeDraft, autoResumeState,
    resumeWatchEpoch, releasePhase, pointImage, sendingTask, syncingFrame, wsGranted, manualReady,
    canAutoResume, reportHandoffPhase, wsConnected, lockedByAssistant, effectiveTakeover, leaseReady,
    canInteract, flushWsReleaseWaiters, clearPendingInputBuffers, handleFramePainted, getWsInputFence,
    syncTakeoverToStream, revokeTakeoverOnLeaseLost, releaseHttpTakeoverLease, acquireHttpTakeoverLease,
    focusCanvasSoon, activateHandoffOnActivePage, chatSessionId, chatBusy, sendUserText,
  };
}
