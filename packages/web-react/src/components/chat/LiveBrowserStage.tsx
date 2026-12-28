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
import type { LiveBrowserMouseButton } from "@openclaude/protocol/browser";
import * as RD from "@radix-ui/react-dialog";
import { Maximize2, Minimize2, ShieldAlert, X } from "lucide-react";
import { type FormEvent, useCallback, useImperativeHandle, useEffect, useRef, useState } from "react";
import {
  type LiveBrowserActionPayload,
  type LiveBrowserState,
  type LiveBrowserTabInfo,
  fetchLiveBrowserState,
  normalizeBrowserUrlInput,
  sendLiveBrowserAction,
} from "../../lib/liveBrowserApi";
import { LiveBrowserStreamClient } from "../../lib/liveBrowserStreamClient";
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
  LiveBrowserAutoResumeController,
  evaluateClientResumeWhenUrl,
  hasClientOnlyUrlResumeWhen,
  sanitizeHandoffContinuePrompt,
} from "../../lib/chat/liveBrowserAutoResume";
import { notifyLiveBrowserHandback, registerLiveBrowserHandbackHandler } from "../../lib/chat/inspectorState";
import { isBrowserInstruction, safeBrowserLink } from "../../lib/chat/browserIntent";
import { LiveBrowserPoint } from "../ui/LiveBrowserPoint";
import "../ui/liveBrowser.css";
import {
  type Handback,
  type LiveBrowserStageProps,
  sensitiveStep,
  parseOriginAndHost,
  isAbortError,
  errorMessageOf,
  isTakeoverRequiredError,
  isTakeoverConflictError,
  isBusinessError,
  mergeStreamState,
  formatPlaywrightKey,
} from "../../lib/chat/liveBrowserState";
import { useLiveBrowserControl } from "../../hooks/useLiveBrowserControl";
import { LiveBrowserAutoResumeStrip } from "../../lib/chat/LiveBrowserAutoResumeStrip";
export { formatPlaywrightKey, type LiveBrowserStageProps } from "../../lib/chat/liveBrowserState";

const MAX_POLL_BACKOFF_MS = 30_000;
const UNAVAILABLE_BASE_BACKOFF_MS = 3_000;
const SAFE_HANDBACK_CONTINUE_MESSAGE = AUTO_RESUME_SAFE_CONTINUE_MESSAGE;

export function LiveBrowserStage(props: LiveBrowserStageProps) {
  const {
    releaseOnlyRef, agentId, running = false, hidden = false, suggestedUrl,
    handoffRequest = null, onHandBackToComposer, onActiveStateChange,
  } = props;
  const [zoomMode, setZoomMode] = useState<LiveBrowserZoomMode>("fit");
  const canvasHandleRef = useRef<LiveBrowserCanvasHandle | null>(null);
  const {
    io, toast, effectiveStopTurn, state, initialLoading, busy, takeover, takeoverLeaseMode, expanded,
    error, errorRetryable, originMismatch, originMismatchDismissed, pollEpoch, setConnectionError,
    setBusinessError, clearError, clearConnectionError, streamStatus, streamFrame, streamStats,
    remoteCursor, captureFocused, launchUrl, addressDraft, addressEditing, typeDraft, autoResumeState,
    resumeWatchEpoch, releasePhase, pointImage, sendingTask, syncingFrame, wsGranted, manualReady,
    canAutoResume, reportHandoffPhase, wsConnected, lockedByAssistant, effectiveTakeover, leaseReady,
    canInteract, flushWsReleaseWaiters, clearPendingInputBuffers, handleFramePainted, getWsInputFence,
    syncTakeoverToStream, revokeTakeoverOnLeaseLost, releaseHttpTakeoverLease, acquireHttpTakeoverLease,
    focusCanvasSoon, activateHandoffOnActivePage, chatSessionId, chatBusy, sendUserText,
  } = useLiveBrowserControl(props, canvasHandleRef);

  useEffect(() => {
    io.mountedRef.current = true;
    const ctrl = new LiveBrowserAutoResumeController({
      onChange: (snap) => {
        if (io.mountedRef.current) io.setAutoResumeState(snap);
      },
      onAutoHandBack: (evt, ctx) => {
        if (io.mountedRef.current) io.handleAutoHandBackRef.current(evt, ctx);
      },
    });
    io.autoResumeRef.current = ctrl;
    return () => {
      io.mountedRef.current = false;
      io.ownerEpoch.current++;
      flushWsReleaseWaiters();
      ctrl.dispose();
      if (io.autoResumeRef.current === ctrl) io.autoResumeRef.current = null;
      io.pollAbortRef.current?.abort();
      clearPendingInputBuffers();
      releaseHttpTakeoverLease(true);
    };
  }, [io, flushWsReleaseWaiters, clearPendingInputBuffers, releaseHttpTakeoverLease]);

  // Invalidate, never defer, an unattended countdown.
  useEffect(() => {
    const suspend = () => {
      canvasHandleRef.current?.cancelScroll();
      io.autoResumeRef.current?.invalidatePending();
      io.setPointImage(null);
      io.setManualReady(false);
    };
    const onBlur = () => { io.blurred.current = true; suspend(); };
    const onFocus = () => { io.blurred.current = false; };
    const showLatestFrame = () => {
      if (!hidden && !document.hidden && io.hiddenFrame.current) {
        io.setStreamFrame(io.hiddenFrame.current);
        io.hiddenFrame.current = null;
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
  }, [io, hidden]);

  useEffect(() => {
    if (!effectiveTakeover) {
      io.setWsGranted(false);
      io.setManualReady(false);
      io.setTypeDraft("");
      io.pendingRelease.current = null;
      io.setReleasePhase(null);
      return;
    }
    if (releasePhase) return;
    if (leaseReady) {
      reportHandoffPhase(io.activeHandoffIdRef.current, "active");
      focusCanvasSoon();
      return;
    }
    const timer = window.setTimeout(() => {
      syncTakeoverToStream(false);
      revokeTakeoverOnLeaseLost("未能确认控制权，已切回只读。请重试。");
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [io, effectiveTakeover, leaseReady, releasePhase, reportHandoffPhase, focusCanvasSoon, syncTakeoverToStream, revokeTakeoverOnLeaseLost]);

  // Synchronize effectiveTakeover, typing state, page loading, and HTTP-fallback URL resumeWhen with auto-resume controller.
  const prevAutoResumeTakeoverRef = useRef(false);
  useEffect(() => {
    if (effectiveTakeover && !prevAutoResumeTakeoverRef.current) {
      prevAutoResumeTakeoverRef.current = true;
      io.autoResumeRef.current?.onTakeoverEntered(io.handoffResumeWhenRef.current, {
        handoffNonce: io.activeHandoffNonceRef.current,
        handoffId: io.activeHandoffIdRef.current,
      });
    } else if (!effectiveTakeover && prevAutoResumeTakeoverRef.current) {
      prevAutoResumeTakeoverRef.current = false;
      io.clientSawUrlLeaveRef.current = false;
      io.clientResumeMatchedRef.current = false;
      io.autoResumeRef.current?.onTakeoverExited();
    }
  }, [io, effectiveTakeover]);

  useEffect(() => {
    io.autoResumeRef.current?.setTyping(addressEditing || typeDraft.length > 0 || !!pointImage || !!releasePhase);
  }, [io, addressEditing, typeDraft, pointImage, releasePhase]);

  useEffect(() => {
    if (state?.loading || state?.dialog) {
      io.setManualReady(false);
      io.setPointImage(null);
      io.autoResumeRef.current?.onPageLoading();
    }
  }, [io, state?.loading, state?.dialog]);

  // Client-side fallback evaluation for URL-only resumeWhen rules when WS gateway stream is not connected.
  useEffect(() => {
    if (resumeWatchEpoch < 0) return;
    if (wsConnected || !effectiveTakeover || !state?.active || state.loading || state.dialog) {
      return;
    }
    const rw = io.handoffResumeWhenRef.current;
    if (!rw || !hasClientOnlyUrlResumeWhen(rw)) return;
    const res = evaluateClientResumeWhenUrl(rw, state.url, io.clientSawUrlLeaveRef.current);
    io.clientSawUrlLeaveRef.current = res.sawUrlLeaveMatch;
    if (res.matched && state.url) {
      io.clientResumeMatchedRef.current = true;
      // A URL change alone does not prove an OTP or consent screen was cleared.
      io.setManualReady(true);
    } else if (io.clientResumeMatchedRef.current) {
      io.clientResumeMatchedRef.current = false;
      io.setManualReady(false);
      io.autoResumeRef.current?.onHandoffVetoed();
    }
  }, [
    io,
    wsConnected,
    effectiveTakeover,
    state?.active,
    state?.loading,
    state?.dialog,
    state?.url,
    resumeWatchEpoch,
  ]);

  // Synchronize HTTP fallback human-takeover lease & honest WS lease confirmation.
  const serverConfirmedHumanTakeover = wsGranted;
  useEffect(() => {
    if (!effectiveTakeover) {
      io.wsTakeoverRequestedRef.current = false;
      releaseHttpTakeoverLease(false);
      return;
    }
    if (io.pendingRelease.current) return;
    if (wsConnected) {
      if (io.httpLeaseHeldRef.current || io.httpTakeoverTokenRef.current) {
        releaseHttpTakeoverLease(false);
      }
      // Only show "独占接管中" once server confirms this connection holds humanTakeover=true.
      io.setTakeoverLeaseMode(
        serverConfirmedHumanTakeover && io.wsTakeoverRequestedRef.current ? "exclusive" : "none",
      );
      return;
    }
    // HTTP fallback mode: acquire & 30s-renew a real server-side human-takeover lease once per takeover.
    if (io.httpLeaseHeldRef.current || io.httpLeaseAcquiringRef.current) return;
    acquireHttpTakeoverLease();
  }, [
    io,
    effectiveTakeover,
    wsConnected,
    serverConfirmedHumanTakeover,
    acquireHttpTakeoverLease,
    releaseHttpTakeoverLease,
  ]);

  // Honest exclusive control: whenever assistant runs, exit takeover and notify user.
  useEffect(() => {
    if (lockedByAssistant) {
      const wasInTakeover = io.prevTakeoverRef.current;
      io.prevTakeoverRef.current = false;
      io.setTakeover(false);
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
    if (io.pendingTakeoverAfterStopRef.current && state?.active) {
      io.pendingTakeoverAfterStopRef.current = false;
      io.setTakeover(true);
      syncTakeoverToStream(true);
      focusCanvasSoon();
      toast("本轮已停止，正在接管网页…", "info");
    }
  }, [
    io,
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
    io.prevTakeoverRef.current = effectiveTakeover;
  }, [io, effectiveTakeover]);

  // Retrying a poll must not tear down an active lease; only an agent switch resets it.
  const currentPollEpoch = useRef(pollEpoch);
  currentPollEpoch.current = pollEpoch;
  useEffect(() => {
    void agentId; // The new agent owns a different remote browser.
    io.ownerEpoch.current++;
    releaseHttpTakeoverLease(false);
    io.setTakeover(false);
    io.setTakeoverLeaseMode("none");
    io.setExpanded(false);
    setZoomMode("fit");
    io.setAddressEditing(false);
    io.setAddressDraft("");
    io.setLaunchUrl("");
    io.setErrorState(null);
    io.setOriginMismatch(null);
    io.setOriginMismatchDismissed(false);
    io.setState(null);
    io.hiddenFrame.current = null;
    io.setStreamFrame(null);
    io.paintedNavGenRef.current = null;
    io.paintedOriginRef.current = undefined;
    io.paintedTargetIdRef.current = undefined;
    io.navGenMetaRef.current.clear();
    io.setStreamStatus("idle");
    io.setStreamStats({ fps: 0, rttMs: null, lastFrameAt: null, mode: "polling" });
    io.setRemoteCursor("default");
    io.setInitialLoading(true);
    io.pollErrorStreakRef.current = 0;
    io.unavailableStreakRef.current = 0;
    io.pendingTakeoverAfterStopRef.current = false;
    io.prevActiveRef.current = false;
    io.prevTakeoverRef.current = false;
    clearPendingInputBuffers();
    io.pendingHandoffRef.current = null;
    io.pendingPostOpenHandoffRef.current = null;
    io.handoffContinuePromptRef.current = null;
    io.handoffResumeWhenRef.current = null;
    io.activeHandoffIdRef.current = null;
    io.activeHandoffNonceRef.current = null;
    io.clientSawUrlLeaveRef.current = false;
    io.clientResumeMatchedRef.current = false;
    prevAutoResumeTakeoverRef.current = false;
    io.autoResumeRef.current?.resetSession();
    io.reqSeqRef.current += 1;
    io.appliedSeqRef.current = io.reqSeqRef.current;
    io.lastPollEpochRef.current = currentPollEpoch.current;
    io.pollAbortRef.current?.abort();
  }, [io, agentId, clearPendingInputBuffers, releaseHttpTakeoverLease]);

  // Release takeover lease & transient session errors cleanly on session switch.
  const prevSessionIdRef = useRef<string | null | undefined>(chatSessionId);
  useEffect(() => {
    if (prevSessionIdRef.current !== chatSessionId) {
      prevSessionIdRef.current = chatSessionId;
      io.setLaunchUrl("");
      io.setAddressEditing(false);
      io.setAddressDraft(io.stateRef.current?.url ?? "");
      io.ownerEpoch.current++;
      clearPendingInputBuffers();
      if (io.takeoverActiveRef.current) {
        io.takeoverActiveRef.current = false;
        io.setTakeover(false);
        syncTakeoverToStream(false);
        releaseHttpTakeoverLease(false);
        clearPendingInputBuffers();
      }
      io.setErrorState(null);
      io.setOriginMismatch(null);
      io.setOriginMismatchDismissed(false);
      io.pendingTakeoverAfterStopRef.current = false;
      io.pendingHandoffRef.current = null;
      io.pendingPostOpenHandoffRef.current = null;
      io.handoffContinuePromptRef.current = null;
      io.handoffResumeWhenRef.current = null;
      io.activeHandoffIdRef.current = null;
      io.activeHandoffNonceRef.current = null;
      io.clientSawUrlLeaveRef.current = false;
      io.clientResumeMatchedRef.current = false;
      prevAutoResumeTakeoverRef.current = false;
      io.autoResumeRef.current?.resetSession();
      if (io.stateRef.current === null) {
        io.pollErrorStreakRef.current = 0;
        io.setInitialLoading(true);
        io.setPollEpoch((n) => n + 1);
      }
    }
  }, [io, chatSessionId, syncTakeoverToStream, releaseHttpTakeoverLease, clearPendingInputBuffers]);

  const applyState = useCallback(
    (seq: number, next: LiveBrowserState) => {
      if (!io.mountedRef.current || seq < io.appliedSeqRef.current) return;
      io.appliedSeqRef.current = seq;
      io.pollErrorStreakRef.current = 0;
      if (next.available) {
        io.unavailableStreakRef.current = 0;
      }
      const wasActive = io.prevActiveRef.current;
      io.prevActiveRef.current = next.active;
      io.setState(next);
      const prior = io.stateRef.current;
      if (prior && (prior.targetId !== next.targetId || prior.url !== next.url || prior.navGen !== next.navGen ||
          prior.tabs?.find((t) => t.active)?.index !== next.tabs?.find((t) => t.active)?.index)) {
        clearPendingInputBuffers();
        io.autoResumeRef.current?.invalidatePending();
      }
      if (io.takeoverActiveRef.current && sensitiveStep(next.url)) io.manualOnly.current = true;
      io.setInitialLoading(false);
      io.setErrorState((prev) => {
        if (!prev) return null;
        if (prev.kind === "connection") return null;
        if (!next.agentBusy && /助手正在操作浏览器|AGENT_RUNNING/.test(prev.message)) return null;
        return prev;
      });
      onActiveStateChange?.(next.active);

      // Clear origin-mismatch lock automatically if the browser navigated back to expected origin.
      const nextOrigin = parseOriginAndHost(next.url)?.origin;
      if (nextOrigin) {
        io.setOriginMismatch((prev) =>
          prev && prev.expectedOrigin === nextOrigin ? null : prev,
        );
      }

      if (!next.active) {
        if (wasActive) {
          io.setLaunchUrl("");
          io.setAddressDraft("");
          io.setAddressEditing(false);
        }
        io.pendingPostOpenHandoffRef.current = null;
        io.setOriginMismatch(null);
        io.setOriginMismatchDismissed(false);
        io.hiddenFrame.current = null;
        io.setStreamFrame(null);
        const unexpectedClose = wasActive && !io.userClosingRef.current;
        io.userClosingRef.current = false;
        io.pendingTakeoverAfterStopRef.current = false;
        io.prevTakeoverRef.current = false;
        io.setTakeover(false);
        io.setExpanded(false);
        clearPendingInputBuffers();
        if (unexpectedClose) {
          toast(
            next.reason ? `云端浏览器已关闭（${next.reason}）` : "云端浏览器连接已结束，可重新启动。",
            "info",
          );
        }
      } else if (next.agentBusy) {
        io.setTakeover(false);
        clearPendingInputBuffers();
      } else if (io.pendingPostOpenHandoffRef.current) {
        const post = io.pendingPostOpenHandoffRef.current;
        io.pendingPostOpenHandoffRef.current = null;
        activateHandoffOnActivePage(post, next.url, Boolean(io.runningRef.current || next.agentBusy));
        io.onHandoffSettledRef.current?.(post.nonce);
      }
    },
    [io, onActiveStateChange, clearPendingInputBuffers, activateHandoffOnActivePage, toast],
  );

  // Sync address bar with live URL unless user is currently editing it.
  useEffect(() => {
    if (!addressEditing && typeof state?.url === "string") {
      io.setAddressDraft(state.url);
    }
  }, [io, state?.url, addressEditing]);

  // WebSocket real-time stream client lifecycle (with silent graceful fallback to HTTP polling).
  const applyStateRef = useRef(applyState);
  applyStateRef.current = applyState;
  // A background WS probe can fail while the same HTTP takeover remains
  // usable. Losing a real stream, changing owner or navigating still resets
  // everything. Keep this out of the connection effect's dependencies.
  const httpDraftActive = useRef(false);
  httpDraftActive.current = streamStatus !== "connected" && effectiveTakeover && leaseReady && !releasePhase;

  useEffect(() => {
    const client = new LiveBrowserStreamClient({
      agentId,
      getAuth: () => io.authRef.current,
      callbacks: {
        onStatus: (nextStatus) => {
          if (!io.mountedRef.current) return;
          io.setStreamStatus(nextStatus);
          io.setWsGranted(false);
          io.setSyncingFrame(false);
          if (nextStatus === "connected") {
            httpDraftActive.current = false;
            clearConnectionError();
            if (io.takeoverActiveRef.current && !io.pendingRelease.current) {
              io.wsTakeoverRequestedRef.current = true;
              const rw = io.handoffResumeWhenRef.current;
              const watchId =
                io.activeHandoffNonceRef.current !== null
                  ? `handoff-${io.activeHandoffNonceRef.current}`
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
            io.autoResumeRef.current?.invalidatePending();
            if (nextStatus !== "connecting") {
              const keepUnsentDraft = (nextStatus === "reconnecting" || nextStatus === "fallback") &&
                httpDraftActive.current && io.takeoverActiveRef.current && !io.pendingRelease.current;
              clearPendingInputBuffers({ keepUnsentDraft });
            }
            // Immediately clear stale canvas frame so HTTP polling <img> renders cleanly without overlap.
            io.hiddenFrame.current = null;
            io.setStreamFrame(null);
            io.paintedNavGenRef.current = null;
            io.paintedOriginRef.current = undefined;
            io.paintedTargetIdRef.current = undefined;
            if (nextStatus === "replaced") {
              io.takeoverActiveRef.current = false;
              io.setTakeover(false);
              clearPendingInputBuffers();
            }
          }
        },
        onState: (payload) => {
          if (!io.mountedRef.current) return;
          io.setWsGranted(payload.active && payload.humanTakeover === true && payload.cdpAvailable !== false);
          if (payload.humanTakeover === false && io.pendingRelease.current && payload.active && !payload.agentBusy) flushWsReleaseWaiters();
          if (typeof payload.navGen === "number") {
            const key = payload.navGen & 0xffff;
            io.setSyncingFrame(payload.cdpAvailable !== false && payload.navGen > 0 && key !== io.paintedNavGenRef.current);
            if (io.navGenMetaRef.current.size > 32) {
              const firstKey = io.navGenMetaRef.current.keys().next().value;
              if (firstKey !== undefined) io.navGenMetaRef.current.delete(firstKey);
            }
            io.navGenMetaRef.current.set(key, {
              origin: payload.origin ?? parseOriginAndHost(payload.url)?.origin,
              targetId: payload.targetId,
            });
          }
          if (payload.cdpAvailable === false) {
            io.autoResumeRef.current?.invalidatePending();
            io.hiddenFrame.current = null;
            io.setStreamFrame(null);
            io.paintedNavGenRef.current = null;
          }
          const seq = ++io.reqSeqRef.current;
          const merged = mergeStreamState(io.stateRef.current, payload);
          applyStateRef.current(seq, merged);
        },
        onFrame: (frame) => {
          if (!io.mountedRef.current) return;
          // Hidden panes retain only the newest frame without decoding/rendering the entire stream.
          if (io.hiddenRef.current || document.hidden) { io.hiddenFrame.current = frame; return; }
          clearConnectionError();
          io.setStreamFrame(frame);
        },
        onCursor: (cursor) => {
          if (!io.mountedRef.current) return;
          io.setRemoteCursor(cursor || "default");
        },
        onHandoffReady: (evt) => {
          if (!io.mountedRef.current || !io.handoffResumeWhenRef.current) return;
          if (!io.takeoverActiveRef.current || io.hiddenRef.current || document.hidden || io.blurred.current ||
            io.pendingRelease.current || io.stateRef.current?.dialog || io.stateRef.current?.loading) return;
          if (evt.watchId && evt.watchId !== `handoff-${io.activeHandoffNonceRef.current}`) return;
          if (evt.signal === "login_completed" || evt.signal === "captcha_cleared" || !canAutoResume()) {
            io.autoResumeRef.current?.invalidatePending();
            io.setManualReady(true);
            return;
          }
          io.autoResumeRef.current?.onHandoffReady(evt);
        },
        onHandoffVetoed: () => {
          if (!io.mountedRef.current) return;
          io.setManualReady(false);
          io.autoResumeRef.current?.onHandoffVetoed();
        },
        onStats: (stats) => {
          if (!io.mountedRef.current) return;
          io.setStreamStats(stats);
        },
        onError: (msg, code, retryable) => {
          if (!io.mountedRef.current) return;
          if (code === "CDP_UNAVAILABLE") {
            // Silently fall back to HTTP polling preserving active HTTP screenshot.
            io.autoResumeRef.current?.invalidatePending();
            io.hiddenFrame.current = null;
            io.setStreamFrame(null);
            io.setSyncingFrame(false);
            io.setWsGranted(false);
            io.setState((prev) => (prev ? { ...prev, cdpAvailable: false } : prev));
            io.setPollEpoch((n) => n + 1);
            return;
          }
          if (code === "TAKEOVER_ALREADY_HELD" || code === "TAKEOVER_TOKEN_MISMATCH") {
            revokeTakeoverOnLeaseLost("当前由另一标签页独占接管");
            return;
          }
          if (code === "TAKEOVER_REQUIRED") {
            if (io.takeoverActiveRef.current) {
              revokeTakeoverOnLeaseLost(msg);
            } else {
              setBusinessError(msg);
            }
            return;
          }
          if (code === "ORIGIN_MISMATCH" || code === "TARGET_MISMATCH") {
            // Pause takeover immediately and demand explicit user confirmation on the new page/origin.
            io.autoResumeRef.current?.invalidatePending();
            io.takeoverActiveRef.current = false;
            io.setTakeover(false);
            client.send({ type: "takeover", active: false });
            clearPendingInputBuffers();
            const expected = parseOriginAndHost(io.renderedOriginRef.current ?? io.stateUrlRef.current);
            const actual = parseOriginAndHost(io.stateUrlRef.current);
            io.setOriginMismatch({
              expectedOrigin: expected?.origin ?? io.renderedOriginRef.current ?? "",
              expectedHost: expected?.host ?? "原页面",
              actualOrigin: actual?.origin ?? "",
              actualHost: actual?.host ?? "当前新页面",
              continuePrompt: io.handoffContinuePromptRef.current,
              handoffId: io.activeHandoffIdRef.current,
              nonce: io.activeHandoffNonceRef.current,
              ...(io.handoffResumeWhenRef.current ? { resumeWhen: io.handoffResumeWhenRef.current } : {}),
            });
            io.setOriginMismatchDismissed(false);
            toast("页面来源或标签页已变化，已暂停输入，请核对地址栏后重新确认接管", "info");
            return;
          }
          if (code === "AGENT_RUNNING" || /助手正在操作浏览器|AGENT_RUNNING/.test(msg)) {
            io.setState((prev) => (prev ? { ...prev, agentBusy: true } : prev));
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
          if (!io.mountedRef.current) return;
          io.autoResumeRef.current?.invalidatePending();
          io.hiddenFrame.current = null;
          io.setStreamFrame(null);
        },
      },
    });
    io.streamClientRef.current = client;
    client.start();

    return () => {
      client.dispose();
      if (io.streamClientRef.current === client) {
        io.streamClientRef.current = null;
      }
    };
  }, [
    io,
    agentId, canAutoResume, clearConnectionError, clearPendingInputBuffers, flushWsReleaseWaiters,
    revokeTakeoverOnLeaseLost, setBusinessError, setConnectionError, toast,
  ]);

  const pollOnce = useCallback(async (): Promise<boolean> => {
    if (!io.mountedRef.current || io.actionInFlightRef.current || io.pollInFlightRef.current) return true;
    if (typeof document !== "undefined" && document.hidden) return true;
    const ctrl = new AbortController();
    io.pollAbortRef.current = ctrl;
    io.pollInFlightRef.current = true;
    const mySeq = ++io.reqSeqRef.current;
    try {
      const next = await fetchLiveBrowserState(io.authRef.current, agentId, {
        includeFrame: true,
        // Retain the lightweight profile on heavy pages. The daemon's PNG path is unchanged.
        quality: (io.stateRef.current?.imageBase64?.length ?? 0) > 256 * 1024 ? 70 : 84,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return true;
      if (!next.available) {
        io.unavailableStreakRef.current += 1;
      }
      applyState(mySeq, next);
      return true;
    } catch (err) {
      if (isAbortError(err) || !io.mountedRef.current) return true;
      io.pollErrorStreakRef.current += 1;
      const msg = errorMessageOf(err);
      io.setInitialLoading(false);
      io.setErrorState((prev) => prev ?? { message: msg, kind: "connection" });
      if (io.stateRef.current === null && io.pendingHandoffRef.current) {
        const failedReq = io.pendingHandoffRef.current;
        io.pendingHandoffRef.current = null;
        reportHandoffPhase(failedReq.handoffId, "error", msg);
        io.onHandoffSettledRef.current?.(failedReq.nonce);
      }
      return false;
    } finally {
      if (io.pollAbortRef.current === ctrl) {
        io.pollAbortRef.current = null;
        io.pollInFlightRef.current = false;
      }
    }
  }, [io, agentId, applyState, reportHandoffPhase]);

  const handleRetryConnection = useCallback(() => {
    io.pollErrorStreakRef.current = 0;
    io.unavailableStreakRef.current = 0;
    clearError();
    if (!state || !state.available) {
      io.setState(null);
      io.setInitialLoading(true);
    }
    io.streamClientRef.current?.retryNow();
    io.setPollEpoch((n) => n + 1);
  }, [io, state, clearError]);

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
        const streak = Math.max(0, io.unavailableStreakRef.current - 1);
        return Math.min(MAX_POLL_BACKOFF_MS, UNAVAILABLE_BASE_BACKOFF_MS * 2 ** Math.min(streak, 4));
      }
      const streak = io.pollErrorStreakRef.current;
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
    const epochChanged = pollEpoch !== io.lastPollEpochRef.current;
    if (epochChanged) {
      io.lastPollEpochRef.current = currentPollEpoch.current;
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
        io.pollAbortRef.current?.abort();
      } else if (!cancelled) {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        io.pollErrorStreakRef.current = 0;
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
    io,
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
      if (!io.mountedRef.current) return;
      io.pollAbortRef.current?.abort();
      io.actionInFlightRef.current = true;
      io.setBusy(true);
      clearError();
      const mySeq = ++io.reqSeqRef.current;
      let succeeded = false;
      try {
        const liveOrigin = parseOriginAndHost(io.stateUrlRef.current)?.origin;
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
        const activeToken = payload.action !== "takeover" ? io.httpTakeoverTokenRef.current : null;
        const enrichedPayload = (
          activeToken ? { ...withOrigin, takeoverToken: activeToken } : withOrigin
        ) as LiveBrowserActionPayload;
        const next = await sendLiveBrowserAction(io.authRef.current, agentId, enrichedPayload);
        succeeded = true;
        applyState(mySeq, next);
      } catch (err) {
        const post = io.pendingPostOpenHandoffRef.current;
        io.pendingPostOpenHandoffRef.current = null;
        // Pause/clear pending input queue on failure so errors never cascade-spam.
        clearPendingInputBuffers();
        if (!isAbortError(err) && io.mountedRef.current) {
          const msg = errorMessageOf(err);
          const isAgentBusyConflict =
            !isTakeoverRequiredError(err) &&
            (/助手正在操作浏览器|AGENT_RUNNING/.test(msg) ||
              ((err as { status?: number })?.status === 409 && !isTakeoverConflictError(err)));
          if (isAgentBusyConflict) {
            io.setState((prev) => (prev ? { ...prev, agentBusy: true } : prev));
            if (post) {
              io.pendingHandoffRef.current = {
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
              io.onHandoffSettledRef.current?.(post.nonce);
            }
            revokeTakeoverOnLeaseLost("当前由另一标签页独占接管");
          } else if (isTakeoverRequiredError(err)) {
            if (post) {
              reportHandoffPhase(post.handoffId, "error", msg);
              io.onHandoffSettledRef.current?.(post.nonce);
            }
            if (io.takeoverActiveRef.current) {
              revokeTakeoverOnLeaseLost(msg);
            } else {
              setBusinessError(msg);
            }
          } else {
            if (post) {
              reportHandoffPhase(post.handoffId, "error", msg);
              io.onHandoffSettledRef.current?.(post.nonce);
            }
            if (isBusinessError(err, msg)) {
              setBusinessError(msg);
            } else {
              setConnectionError(msg);
            }
          }
        }
      } finally {
        io.actionInFlightRef.current = false;
        if (io.mountedRef.current) io.setBusy(false);
        // Drain next queued canvas input strictly FIFO ONLY when the previous action succeeded.
        if (succeeded && io.mountedRef.current && io.takeoverActiveRef.current) {
          const nextQueued = io.inputQueueRef.current.shift();
          if (nextQueued) {
            void runAction(nextQueued);
          } else if (io.keyBufferRef.current.text && io.keyBufferRef.current.timer === null) {
            const pending = io.keyBufferRef.current.text;
            io.keyBufferRef.current.text = "";
            void runAction({ action: "type", text: pending, submit: false });
          }
        }
      }
    },
    [
      io,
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
      if (!io.takeoverActiveRef.current) return false;
      // The HTTP fallback is serial. Combine only the unsent tail of a same-direction
      // gesture at the same point, never a click/key boundary or the in-flight request.
      const tail = io.inputQueueRef.current.at(-1);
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
      if (io.inputQueueRef.current.length >= 12) {
        setBusinessError("操作队列已满，请等待当前操作完成后再试");
        return false;
      }
      io.inputQueueRef.current.push(payload);
      if (!io.actionInFlightRef.current) {
        const next = io.inputQueueRef.current.shift();
        if (next) void runAction(next);
      }
      return true;
    },
    [io, runAction, setBusinessError],
  );

  const flushKeyBufferToQueue = useCallback(() => {
    const buf = io.keyBufferRef.current;
    if (buf.timer !== null) {
      window.clearTimeout(buf.timer);
      buf.timer = null;
    }
    if (!buf.text || !io.takeoverActiveRef.current) {
      buf.text = "";
      return;
    }
    const pending = buf.text;
    buf.text = "";
    if (io.streamClientRef.current?.isConnected()) {
      const fence = getWsInputFence();
      if (!fence) return;
      io.streamClientRef.current.send({ type: "insert_text", text: pending, ...fence });
      return;
    }
    enqueueCanvasInput({ action: "type", text: pending, submit: false });
  }, [io, enqueueCanvasInput, getWsInputFence]);

  // Unified action dispatchers: WS first when connected, HTTP fallback otherwise.
  const handleLaunch = (e: FormEvent) => {
    e.preventDefault();
    if (lockedByAssistant || busy) return;
    const url = normalizeBrowserUrlInput(launchUrl);
    if (!url) {
      setBusinessError("请输入有效的 http:// 或 https:// 网址");
      return;
    }
    if (io.streamClientRef.current?.send({ type: "open", url })) return;
    void runAction({ action: "open", url });
  };

  const handleAddressSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (lockedByAssistant || busy || !canInteract || !io.takeoverActiveRef.current) return;
    const url = normalizeBrowserUrlInput(addressDraft);
    if (!url) {
      setBusinessError("仅支持打开 http:// 或 https:// 网址");
      return;
    }
    io.setAddressEditing(false);
    if (io.streamClientRef.current?.send({ type: "navigate", url })) return;
    void runAction({ action: "goto", url });
  };

  const handleHistory = useCallback(
    (action: "back" | "forward" | "reload" | "stop") => {
      if (lockedByAssistant || !io.takeoverActiveRef.current) return;
      if (io.streamClientRef.current?.send({ type: "history", action })) return;
      void runAction({ action });
    },
    [io, lockedByAssistant, runAction],
  );

  const handleTabSelect = useCallback(
    (tab: LiveBrowserTabInfo) => {
      if (lockedByAssistant || !io.takeoverActiveRef.current) return;
      if (
        io.streamClientRef.current?.send({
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
    [io, lockedByAssistant, runAction],
  );

  const handleTabClose = useCallback(
    (tab: LiveBrowserTabInfo) => {
      if (lockedByAssistant || !io.takeoverActiveRef.current) return;
      if (tab.id) {
        const sent = io.streamClientRef.current?.send({
          type: "tab",
          action: "close",
          targetId: tab.id,
          id: tab.id,
        });
        if (sent) return;
        // Never downgrade a stable targetId close to a mutable HTTP index close (avoids closing wrong tab).
        io.setPollEpoch((n) => n + 1);
        toast("实时连接波动，未能关闭标签页，已刷新标签列表请重试", "info");
        return;
      }
      if (io.streamClientRef.current?.send({ type: "tab", action: "close", index: tab.index })) return;
      void runAction({ action: "tab_close", index: tab.index });
    },
    [io, lockedByAssistant, runAction, toast],
  );

  const handleTabNew = useCallback(() => {
    if (lockedByAssistant || !io.takeoverActiveRef.current) return;
    if (io.streamClientRef.current?.send({ type: "tab", action: "new" })) return;
    void runAction({ action: "tab_new" });
  }, [io, lockedByAssistant, runAction]);

  const handleCloseBrowser = useCallback(() => {
    if (lockedByAssistant || !io.takeoverActiveRef.current) return;
    io.userClosingRef.current = true;
    io.pendingTakeoverAfterStopRef.current = false;
    clearPendingInputBuffers();
    const sentViaWs = Boolean(io.streamClientRef.current?.send({ type: "close_browser" }));
    if (sentViaWs) {
      io.setExpanded(false);
      return;
    }
    // Wait for HTTP close to finish WHILE io.httpTakeoverTokenRef is still held so backend verifies lease ownership.
    void runAction({ action: "close" }).finally(() => {
      if (!io.mountedRef.current) return;
      io.takeoverActiveRef.current = false;
      io.prevTakeoverRef.current = false;
      io.setTakeover(false);
      io.setExpanded(false);
    });
  }, [io, lockedByAssistant, clearPendingInputBuffers, runAction]);

  const handleEnterTakeover = useCallback(() => {
    if (lockedByAssistant || originMismatch || io.takeoverActiveRef.current || io.pendingRelease.current) return;
    io.manualOnly.current = sensitiveStep(io.stateUrlRef.current);
    io.activeHandoffIdRef.current = null;
    io.activeHandoffNonceRef.current = null;
    io.handoffContinuePromptRef.current = null;
    io.handoffResumeWhenRef.current = null;
    io.clientSawUrlLeaveRef.current = false;
    io.clientResumeMatchedRef.current = false;
    io.setTakeover(true);
    syncTakeoverToStream(true);
    focusCanvasSoon();
  }, [io, lockedByAssistant, originMismatch, syncTakeoverToStream, focusCanvasSoon]);

  const handlePointerEvent = useCallback(
    (evt: { action: "move" | "down" | "up" | "click" | "dblclick"; x: number; y: number; button?: LiveBrowserMouseButton; clickCount?: number; modifiers?: number }): boolean => {
      if (!io.takeoverActiveRef.current) return false;
      io.autoResumeRef.current?.recordUserActivity();
      if (io.streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        return fence ? io.streamClientRef.current.send({ type: "pointer", ...evt, ...fence }) : false;
      }
      if (evt.action === "dblclick") return enqueueCanvasInput({ action: "dblclick", x: evt.x, y: evt.y, normalized: true });
      if (evt.action === "click") return enqueueCanvasInput({ action: "click", x: evt.x, y: evt.y, normalized: true, button: evt.button ?? "left" });
      return false;
    },
    [io, enqueueCanvasInput, getWsInputFence],
  );

  const handleDragFallback = useCallback(
    (evt: { fromX: number; fromY: number; toX: number; toY: number }) => {
      io.autoResumeRef.current?.recordUserActivity();
      enqueueCanvasInput({ action: "drag", ...evt, normalized: true });
    },
    [io, enqueueCanvasInput],
  );

  const handleWheelEvent = useCallback(
    (evt: { x?: number; y?: number; deltaX: number; deltaY: number; modifiers?: number }) => {
      if (!io.takeoverActiveRef.current) return;
      io.autoResumeRef.current?.recordUserActivity();
      if (io.streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) io.streamClientRef.current.send({ type: "wheel", ...evt, ...fence });
        return;
      }
      enqueueCanvasInput({ action: "wheel", x: evt.x, y: evt.y, normalized: true, deltaX: evt.deltaX, deltaY: evt.deltaY });
    },
    [io, enqueueCanvasInput, getWsInputFence],
  );

  const handleKeyEvent = useCallback(
    (evt: { action: "down" | "up" | "press"; key: string; code?: string; modifiers?: number }) => {
      if (!io.takeoverActiveRef.current) return;
      io.autoResumeRef.current?.recordUserActivity();
      if (io.streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) io.streamClientRef.current.send({ type: "key", ...evt, ...fence });
        return;
      }
      enqueueCanvasInput({ action: "press", key: formatPlaywrightKey(evt.key, evt.modifiers) });
    },
    [io, enqueueCanvasInput, getWsInputFence],
  );

  const handleInsertText = useCallback(
    (text: string) => {
      if (!text || !io.takeoverActiveRef.current) return;
      io.autoResumeRef.current?.recordUserActivity();
      if (io.streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) io.streamClientRef.current.send({ type: "insert_text", text, ...fence });
        return;
      }
      enqueueCanvasInput({ action: "type", text, submit: false });
    },
    [io, enqueueCanvasInput, getWsInputFence],
  );

  const handlePasteText = useCallback(
    (text: string) => {
      if (!text || !io.takeoverActiveRef.current) return;
      io.autoResumeRef.current?.recordUserActivity();
      if (io.streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) io.streamClientRef.current.send({ type: "insert_text", text, ...fence });
        return;
      }
      enqueueCanvasInput({ action: "paste", text });
    },
    [io, enqueueCanvasInput, getWsInputFence],
  );

  const handleStagePrintableKey = useCallback(
    (char: string) => {
      io.autoResumeRef.current?.recordUserActivity();
      if (io.streamClientRef.current?.isConnected()) {
        const fence = getWsInputFence();
        if (fence) io.streamClientRef.current.send({ type: "insert_text", text: char, ...fence });
        return;
      }
      const buf = io.keyBufferRef.current;
      buf.text += char;
      // A fixed window, not an endlessly reset debounce, keeps feedback visible during continuous typing.
      if (buf.timer === null) buf.timer = window.setTimeout(() => {
        buf.timer = null;
        flushKeyBufferToQueue();
      }, 80);
    },
    [io, flushKeyBufferToQueue, getWsInputFence],
  );

  const handleRespondDialog = useCallback(
    (accept: boolean, promptText?: string) => {
      if (lockedByAssistant || !io.takeoverActiveRef.current) return;
      if (io.streamClientRef.current?.send({ type: "dialog", accept, promptText })) return;
      void runAction({ action: "dialog", accept, promptText });
    },
    [io, lockedByAssistant, runAction],
  );

  const handleSendText = (submit: boolean) => {
    if (!typeDraft || busy || !canInteract || !io.takeoverActiveRef.current) return;
    io.autoResumeRef.current?.recordUserActivity();
    const text = typeDraft;
    if (io.streamClientRef.current?.isConnected()) {
      const fence = getWsInputFence();
      if (!fence || !io.streamClientRef.current.send({ type: "insert_text", text, ...fence })) {
        setBusinessError("画面正在更新，文字尚未发送。请核对页面后再试。");
        return;
      }
      io.setTypeDraft("");
      if (submit && !io.streamClientRef.current.send({ type: "key", action: "press", key: "Enter", code: "Enter", ...fence })) {
        setBusinessError("已发送文字，但未发送回车。请核对网页。");
      }
      return;
    }
    io.setTypeDraft("");
    void runAction({ action: "type", text, submit });
  };

  // WS and HTTP both describe control, not message delivery. Never use elapsed time as an ACK.
  const confirmRelease = useCallback(async (retry: boolean) => {
    const epoch = io.ownerEpoch.current;
    const pending = io.pendingRelease.current;
    const recheck = async () => {
      const status = await fetchLiveBrowserState(io.authRef.current, agentId, {
        includeFrame: false, signal: AbortSignal.timeout(5000),
      });
      if (!io.mountedRef.current || epoch !== io.ownerEpoch.current || io.pendingRelease.current !== pending ||
          !io.takeoverActiveRef.current) throw new Error("stale_release");
      return status.active && status.humanTakeover === false && !status.agentBusy;
    };
    if (retry && await recheck()) {
      io.httpLeaseHeldRef.current = false;
      io.httpTakeoverTokenRef.current = null;
      return;
    }
    if (io.httpLeaseHeldRef.current) {
      try {
        await releaseHttpTakeoverLease(false, true);
      } catch {
        // A lost response must not force a person to redo a web action that already succeeded.
        if (!await recheck()) throw new Error("release_not_confirmed");
        io.httpLeaseHeldRef.current = false;
        io.httpTakeoverTokenRef.current = null;
      }
      return;
    }
    if (!io.wsConnectedRef.current) {
      // Older HTTP servers have no persistent human lease or release RPC.
      if (takeoverLeaseMode === "compat" && !retry) return;
      if (!await recheck()) throw new Error("unknown_owner");
      return;
    }
    const ack = await new Promise<boolean>((resolve) => {
      const finish = (ok: boolean) => {
        window.clearTimeout(timer);
        io.wsReleaseWaitersRef.current.delete(onRelease);
        resolve(ok);
      };
      const onRelease = () => finish(true);
      const timer = window.setTimeout(() => finish(false), 1600);
      io.wsReleaseWaitersRef.current.add(onRelease);
      if (!syncTakeoverToStream(false)) finish(false);
    });
    if (!ack && !await recheck()) throw new Error("release_not_confirmed");
  }, [io, agentId, releaseHttpTakeoverLease, syncTakeoverToStream, takeoverLeaseMode]);

  const emitHandback = useCallback(
    (
      handoffId: string | null,
      autoSent: boolean,
      sessionId = io.chatSessionIdRef.current ?? null,
      completed = true,
    ) => {
      notifyLiveBrowserHandback({ sessionId, handoffId, agentId, autoSent, completed });
    },
    [io, agentId],
  );

  const dispatchBrowserTask = useCallback(async (message: string) => {
    if (io.taskPending.current) return false;
    const epoch = io.ownerEpoch.current;
    const current = () => io.mountedRef.current && epoch === io.ownerEpoch.current;
    const send = io.sendUserTextRef.current;
    if (!send || io.chatBusyRef.current) {
      if (onHandBackToComposer) {
        onHandBackToComposer(message);
        toast("已填入对话框，尚未发送", "info");
      } else toast("助手暂忙，尚未发出请求", "info");
      return false;
    }
    io.taskPending.current = true;
    io.setSendingTask(true);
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
      io.taskPending.current = false;
      if (io.mountedRef.current) io.setSendingTask(false);
    }
  }, [io, onHandBackToComposer, toast]);

  // The toolbar, chat card and automatic handback share one in-flight operation and owner fence.
  const finishTakeover = useCallback(async (request: Handback): Promise<boolean> => {
    if (io.handbackInFlightRef.current) return true;
    const action = request.kind === "only" ? request : io.pendingRelease.current ?? request;
    if (!io.takeoverActiveRef.current || (!leaseReady && !io.pendingRelease.current)) return false;
    const retry = io.pendingRelease.current !== null;
    const handoffId = io.activeHandoffIdRef.current;
    const nonce = io.activeHandoffNonceRef.current;
    const sessionId = io.chatSessionIdRef.current ?? null;
    const epoch = io.ownerEpoch.current;
    const current = () => io.mountedRef.current && epoch === io.ownerEpoch.current &&
      sessionId === (io.chatSessionIdRef.current ?? null);
    io.handbackInFlightRef.current = true;
    io.pendingRelease.current = action;
    io.setReleasePhase("releasing");
    io.autoResumeRef.current?.invalidatePending();
    clearPendingInputBuffers();
    clearError();
    reportHandoffPhase(handoffId, "blocked", "正在核对交还状态，请勿重复提交。");
    try {
      await confirmRelease(retry);
      if (!current() || !io.takeoverActiveRef.current || io.pendingRelease.current !== action ||
          nonce !== io.activeHandoffNonceRef.current || handoffId !== io.activeHandoffIdRef.current) return false;
      const prefill = sanitizeHandoffContinuePrompt(io.handoffContinuePromptRef.current);
      io.takeoverActiveRef.current = false;
      io.wsTakeoverRequestedRef.current = false;
      io.pendingTakeoverAfterStopRef.current = false;
      io.autoResumeRef.current?.onTakeoverExited();
      io.handoffContinuePromptRef.current = null;
      io.handoffResumeWhenRef.current = null;
      io.activeHandoffIdRef.current = null;
      io.activeHandoffNonceRef.current = null;
      io.pendingRelease.current = null;
      io.setReleasePhase(null);
      io.setTakeoverLeaseMode("none");
      io.setTakeover(false);
      io.setExpanded(false);
      if (action.kind === "only" || (action.kind === "auto" && (io.hiddenRef.current || io.blurred.current || document.hidden))) {
        emitHandback(handoffId, false, sessionId, false);
        toast("已交还，未发送继续请求", "info");
        return true;
      }
      // A model-authored continue_prompt can be reviewed in Composer but never silently sent as user speech.
      const message = action.message || ((!io.sendUserTextRef.current || io.chatBusyRef.current) && prefill) ||
        SAFE_HANDBACK_CONTINUE_MESSAGE;
      const sent = await dispatchBrowserTask(message);
      // Asking about a spot on the page does not confirm the original sign-in or approval task.
      if (current()) emitHandback(handoffId, sent, sessionId, action.kind !== "point");
      return true;
    } catch {
      if (current() && io.pendingRelease.current === action) {
        io.setReleasePhase("uncertain");
        const notice = "交还尚未确认，助手未继续。请重新核对，无需重做网页操作。";
        reportHandoffPhase(handoffId, "error", notice);
        setBusinessError(notice);
      }
      return false;
    } finally {
      io.handbackInFlightRef.current = false;
    }
  }, [io, leaseReady, clearPendingInputBuffers, clearError, reportHandoffPhase, confirmRelease,
      emitHandback, toast, dispatchBrowserTask, setBusinessError]);

  useEffect(() => registerLiveBrowserHandbackHandler(async (req) => {
    if (req.sessionId !== (io.chatSessionIdRef.current ?? null)) return { handled: false };
    if (io.handbackInFlightRef.current) return { handled: true };
    if (!io.takeoverActiveRef.current && !io.httpLeaseHeldRef.current && !io.wsTakeoverRequestedRef.current) {
      if (originMismatch || io.pendingHandoffRef.current || io.pendingPostOpenHandoffRef.current || lockedByAssistant) {
        return { handled: false, blocked: true };
      }
      return { handled: false };
    }
    if (io.activeHandoffIdRef.current !== req.handoffId || !leaseReady || io.pendingRelease.current) {
      toast("请先在浏览器顶栏核对当前接管状态", "info");
      return { handled: false, blocked: true };
    }
    return await finishTakeover({ kind: "continue", message: sanitizeHandoffContinuePrompt(req.continueMessage) ?? undefined })
      ? { handled: true } : { handled: false, failed: true };
  }), [io, finishTakeover, originMismatch, lockedByAssistant, leaseReady, toast]);

  useImperativeHandle(releaseOnlyRef, () => async () => {
    if (io.handbackInFlightRef.current || lockedByAssistant || io.pendingHandoffRef.current || io.pendingPostOpenHandoffRef.current) return false;
    if (!io.takeoverActiveRef.current) return !io.httpLeaseHeldRef.current && !io.wsTakeoverRequestedRef.current;
    return finishTakeover({ kind: "only" });
  }, [io, finishTakeover, lockedByAssistant]);

  const handleHandBackAndContinue = () => void finishTakeover({ kind: "continue" });
  const handleHandBackOnly = () => void finishTakeover({ kind: "only" });
  io.handleAutoHandBackRef.current = (_evt, ctx) => {
    if (!canAutoResume() || !canInteract || !wsConnected || pointImage || state?.loading || state?.dialog ||
        ctx.handoffId !== io.activeHandoffIdRef.current || ctx.handoffNonce !== io.activeHandoffNonceRef.current) return;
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
      void dispatchBrowserTask(`请用云端浏览器处理：${value}`);
      return;
    }
    const url = value && normalizeBrowserUrlInput(value);
    if (value && !url) return setBusinessError("请输入有效的 http:// 或 https:// 网址");
    if (url && !safeBrowserLink(new URL(url))) {
      return setBusinessError("网址可能含登录凭据，请移除敏感参数或自行打开。");
    }
    clearError();
    void dispatchBrowserTask(url ? `请使用云端浏览器打开 ${url} 并结合当前任务查阅，概括重点，保留来源。`
      : "请使用云端浏览器继续本轮网页任务，优先自动查阅；仅在需要本人验证或确认时请我接管。");
  };

  const handlePauseAndTakeover = () => {
    if (!effectiveStopTurn) return;
    io.pendingTakeoverAfterStopRef.current = true;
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
    if (!handoffRequest || handoffRequest.nonce === io.lastHandoffNonceRef.current) return;
    io.lastHandoffNonceRef.current = handoffRequest.nonce;
    io.pendingHandoffRef.current = handoffRequest;
  }, [io, handoffRequest]);

  const stateLoaded = state !== null;
  const stateActive = state?.active === true;
  const stateAvailable = state?.available !== false;
  const stateUrl = state?.url;
  const stateReason = state?.reason;
  useEffect(() => {
    // Retry pending work when the request or a release/send transition settles.
    void handoffRequest;
    void releasePhase;
    void sendingTask;
    const req = io.pendingHandoffRef.current;
    if (!req) return;
    if (!stateLoaded) {
      if (!initialLoading && error) {
        io.pendingHandoffRef.current = null;
        reportHandoffPhase(req.handoffId, "error", error);
        io.onHandoffSettledRef.current?.(req.nonce);
      }
      return;
    }
    if (!stateAvailable) {
      io.pendingHandoffRef.current = null;
      reportHandoffPhase(
        req.handoffId,
        "error",
        stateReason && stateReason !== "unavailable" ? stateReason : "当前环境未启用云端浏览器",
      );
      io.onHandoffSettledRef.current?.(req.nonce);
      return;
    }
    if (io.pendingRelease.current || io.handbackInFlightRef.current) {
      reportHandoffPhase(req.handoffId, "blocked", "正在核对上一次交还状态，请稍候。");
      return;
    }
    if (lockedByAssistant || busy || io.actionInFlightRef.current) {
      reportHandoffPhase(req.handoffId, "blocked", "助手正在执行浏览器步骤，稍候即可在右侧接管操作。");
      return;
    }
    io.pendingHandoffRef.current = null;
    if (stateActive) {
      activateHandoffOnActivePage(req, stateUrl, false);
      io.onHandoffSettledRef.current?.(req.nonce);
      return;
    }
    if (req.url) {
      const normalized = normalizeBrowserUrlInput(req.url);
      if (normalized) {
        io.setLaunchUrl(normalized);
        io.pendingPostOpenHandoffRef.current = {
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
      io.onHandoffSettledRef.current?.(req.nonce);
      return;
    }
    reportHandoffPhase(req.handoffId, "error", "云端浏览器尚未启动，请先在右侧启动浏览器");
    io.onHandoffSettledRef.current?.(req.nonce);
  }, [
    io,
    handoffRequest,
    releasePhase,
    initialLoading,
    error,
    stateLoaded,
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
        onLaunchUrlChange={io.setLaunchUrl}
        onLaunchSubmit={handleLaunch}
        onSelectPreset={(presetUrl) => {
          io.setLaunchUrl(presetUrl);
          if (!io.streamClientRef.current?.send({ type: "open", url: presetUrl })) {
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
    io.autoResumeRef.current?.invalidatePending();
    io.setPointImage(img);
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
                  io.setOriginMismatch({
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
                io.setOriginMismatch(null);
                io.setOriginMismatchDismissed(false);
                io.handoffContinuePromptRef.current = prompt;
                io.handoffResumeWhenRef.current = nextResumeWhen;
                io.activeHandoffIdRef.current = nextHandoffId;
                io.activeHandoffNonceRef.current = nextNonce;
                io.clientSawUrlLeaveRef.current = false;
                io.clientResumeMatchedRef.current = false;
                io.setResumeWatchEpoch((n) => n + 1);
                io.setTakeover(true);
                syncTakeoverToStream(true);
                focusCanvasSoon();
                io.manualOnly.current = true;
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
              onClick={() => io.setOriginMismatchDismissed(true)}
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
          onAddressDraftChange={io.setAddressDraft}
          onAddressEditingChange={io.setAddressEditing}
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
          onReopenOriginMismatch={() => io.setOriginMismatchDismissed(false)}
          busy={busy}
          expanded={expanded}
          expandBtnRef={io.expandBtnRef}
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
          onToggleExpand={() => io.setExpanded((prev) => !prev)}
          onCloseBrowser={handleCloseBrowser}
          onCopyUrl={handleCopyUrl}
          onScreenshot={handleScreenshot}
        />

        {canPoint && pointImage && (
          <LiveBrowserPoint image={pointImage} onClose={() => io.setPointImage(null)}
            action={!canAutoSendContinue ? (effectiveTakeover ? "交还并填入对话框" : "填入对话框") :
              effectiveTakeover ? "交还并发送" : "发送给助手"}
            onSubmit={(message) => {
              io.setPointImage(null);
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
            onContinueNow={() => io.autoResumeRef.current?.triggerNow(false)}
            onWait={() => io.autoResumeRef.current?.cancelByUser()}
            onManualHandBack={() => void handleHandBackAndContinue()}
          />
        )}

        <LiveBrowserCanvas
          canvasHandleRef={canvasHandleRef}
          stageRef={io.stageRef}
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
          onCaptureFocusChange={io.setCaptureFocused}
          onFramePainted={handleFramePainted}
        />

        {effectiveTakeover && leaseReady && !releasePhase && (
          <LiveBrowserTakeoverDock
            typeDraft={typeDraft}
            busy={busy || syncingFrame}
            onTypeDraftChange={io.setTypeDraft}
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
              onClick={() => io.setExpanded(false)}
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

      <RD.Root open={expanded} onOpenChange={io.setExpanded}>
        <RD.Portal>
          <RD.Overlay className="lb-theater-backdrop" data-testid="live-browser-theater-backdrop" />
          <RD.Content
            className="lb-theater-dialog flex flex-col gap-2"
            data-testid="live-browser-theater-dialog"
            aria-describedby={undefined}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              window.requestAnimationFrame(() => io.expandBtnRef.current?.focus());
            }}
            onEscapeKeyDown={(e) => {
              // If stage itself is focused (not imeSink), first Esc releases stage focus;
              // second Esc collapses ONLY theater dialog (never parent Sheet).
              if (io.stageRef.current && document.activeElement === io.stageRef.current) {
                e.preventDefault();
                io.stageRef.current.blur();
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
