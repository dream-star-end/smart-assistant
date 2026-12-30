/** The WS stream and HTTP fallback share a sequence watermark. A late poll
 * cannot repaint a newer action or a more recent stream frame. */
import { useCallback, useEffect, useRef } from "react";
import {
  type LiveBrowserActionPayload,
  type LiveBrowserState,
  fetchLiveBrowserState,
  sendLiveBrowserAction,
} from "../../lib/liveBrowserApi";
import { LiveBrowserStreamClient, type LiveBrowserStreamCallbacks } from "../../lib/liveBrowserStreamClient";
import {
  type LiveBrowserStageProps,
  sensitiveStep,
  parseOriginAndHost,
  isAbortError,
  errorMessageOf,
  isTakeoverRequiredError,
  isTakeoverConflictError,
  isBusinessError,
  mergeStreamState,
} from "../../lib/chat/liveBrowserState";

import type { useLiveBrowserControl } from "../../hooks/useLiveBrowserControl";

export type BrowserPollPolicy = {
  maxBackoffMs: number;
  unavailableMs: number;
  takeoverMs: number;
  watchMs: number;
  assistantMs: number;
  idleMs: number;
};

type Control = ReturnType<typeof useLiveBrowserControl>;
type ApplyState = (seq: number, next: LiveBrowserState) => void;

function useBrowserState(control: Control, onActiveStateChange: LiveBrowserStageProps["onActiveStateChange"]) {
  const {
    io, toast, state, addressEditing, clearPendingInputBuffers, activateHandoffOnActivePage,
  } = control;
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
  return applyState;
}

function streamStatusHandler(
  { io, clearConnectionError, clearPendingInputBuffers }: Pick<Control, "io" | "clearConnectionError" | "clearPendingInputBuffers">,
  httpDraftActive: React.RefObject<boolean>,
  getClient: () => LiveBrowserStreamClient,
): LiveBrowserStreamCallbacks["onStatus"] {
  return (nextStatus) => {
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
        getClient().send({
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
  };
}

function streamErrorHandler(
  { io, revokeTakeoverOnLeaseLost, clearPendingInputBuffers, toast, setBusinessError, setConnectionError }:
    Pick<Control, "io" | "revokeTakeoverOnLeaseLost" | "clearPendingInputBuffers" | "toast" | "setBusinessError" | "setConnectionError">,
  getClient: () => LiveBrowserStreamClient,
): LiveBrowserStreamCallbacks["onError"] {
  return (msg, code, retryable) => {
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
      getClient().send({ type: "takeover", active: false });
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
  };
}

function streamStateHandler(
  io: Control["io"],
  flushWsReleaseWaiters: Control["flushWsReleaseWaiters"],
  applyStateRef: React.RefObject<ApplyState>,
): LiveBrowserStreamCallbacks["onState"] {
  return (payload) => {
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
  };
}

function useBrowserStream(control: Control, agentId: string, applyState: ApplyState) {
  const {
    io, toast, setConnectionError, setBusinessError, clearConnectionError, streamStatus,
    releasePhase, canAutoResume, effectiveTakeover, leaseReady, flushWsReleaseWaiters,
    clearPendingInputBuffers, revokeTakeoverOnLeaseLost,
  } = control;
  // WebSocket real-time stream client lifecycle (with silent graceful fallback to HTTP polling).
  const applyStateRef = useRef(applyState);
  applyStateRef.current = applyState;
  // A background WS probe can fail while the same HTTP takeover remains
  // usable. Losing a real stream, changing owner or navigating still resets
  // everything. Keep this out of the connection effect's dependencies.
  const httpDraftActive = useRef(false);
  httpDraftActive.current = streamStatus !== "connected" && effectiveTakeover && leaseReady && !releasePhase;

  useEffect(() => {
    const client: LiveBrowserStreamClient = new LiveBrowserStreamClient({
      agentId,
      getAuth: () => io.authRef.current,
      callbacks: {
        onStatus: streamStatusHandler({ io, clearConnectionError, clearPendingInputBuffers }, httpDraftActive, () => client),
        onState: streamStateHandler(io, flushWsReleaseWaiters, applyStateRef),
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
        onError: streamErrorHandler({
          io, revokeTakeoverOnLeaseLost, clearPendingInputBuffers, toast, setBusinessError, setConnectionError,
        }, () => client),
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
}

function useHttpFallback(control: Control, agentId: string, applyState: ApplyState) {
  const { io, state, clearError, reportHandoffPhase } = control;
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
  return { pollOnce, handleRetryConnection };
}

function useAdaptivePolling(
  control: Control,
  hidden: boolean,
  pollOnce: () => Promise<boolean>,
  currentPollEpoch: React.RefObject<number>,
  policy: BrowserPollPolicy,
) {
  const { io, state, pollEpoch, wsConnected, lockedByAssistant, effectiveTakeover } = control;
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

    const unavailable = !isAvailable && !stateIsNull;
    const baseIntervalMs = unavailable
      ? policy.unavailableMs
      : isActive
        ? effectiveTakeover ? policy.takeoverMs : policy.watchMs
        : lockedByAssistant ? policy.assistantMs : policy.idleMs;

    const nextDelayMs = () => {
      const streak = unavailable ? io.unavailableStreakRef.current - 1 : io.pollErrorStreakRef.current;
      if (streak <= 0) return baseIntervalMs;
      return Math.min(policy.maxBackoffMs, baseIntervalMs * 2 ** Math.min(streak, 4));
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
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (document.hidden) {
        io.pollAbortRef.current?.abort();
      } else if (!cancelled) {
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
    currentPollEpoch,
    policy,
  ]);
}

function withInputLease(io: Control["io"], payload: LiveBrowserActionPayload): LiveBrowserActionPayload & { takeoverToken?: string } {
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
  return activeToken ? { ...withOrigin, takeoverToken: activeToken } : withOrigin;
}

function reportActionFailure(
  { io, reportHandoffPhase, revokeTakeoverOnLeaseLost, setBusinessError, setConnectionError }:
    Pick<Control, "io" | "reportHandoffPhase" | "revokeTakeoverOnLeaseLost" | "setBusinessError" | "setConnectionError">,
  err: unknown,
  post: Control["io"]["pendingPostOpenHandoffRef"]["current"],
) {
  const msg = errorMessageOf(err);
  const requiresLease = isTakeoverRequiredError(err);
  const conflict = isTakeoverConflictError(err);
  const isAgentBusyConflict =
    !requiresLease &&
    (/助手正在操作浏览器|AGENT_RUNNING/.test(msg) ||
      ((err as { status?: number })?.status === 409 && !conflict));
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
    return;
  }
  const reason = conflict ? "当前由另一标签页独占接管" : msg;
  if (post) {
    reportHandoffPhase(post.handoffId, "error", reason);
    io.onHandoffSettledRef.current?.(post.nonce);
  }
  if (conflict || (requiresLease && io.takeoverActiveRef.current)) {
    revokeTakeoverOnLeaseLost(reason);
  } else if (requiresLease || isBusinessError(err, msg)) {
    setBusinessError(msg);
  } else {
    setConnectionError(msg);
  }
}

function useHttpAction(control: Control, agentId: string, applyState: ApplyState, pollOnce: () => Promise<boolean>) {
  const {
    io, setConnectionError, setBusinessError, clearError, reportHandoffPhase,
    clearPendingInputBuffers, revokeTakeoverOnLeaseLost,
  } = control;
  const runAction = useCallback(
    async (payload: LiveBrowserActionPayload) => {
      if (!io.mountedRef.current) return;
      io.pollAbortRef.current?.abort();
      io.actionInFlightRef.current = true;
      io.setBusy(true);
      clearError();
      const mySeq = ++io.reqSeqRef.current;
      let succeeded = false;
      let reconcile = false;
      try {
        const enrichedPayload = withInputLease(io, payload);
        const next = await sendLiveBrowserAction(io.authRef.current, agentId, enrichedPayload);
        succeeded = true;
        applyState(mySeq, next);
      } catch (err) {
        const post = io.pendingPostOpenHandoffRef.current;
        io.pendingPostOpenHandoffRef.current = null;
        // Pause/clear pending input queue on failure so errors never cascade-spam.
        clearPendingInputBuffers();
        if (!isAbortError(err) && io.mountedRef.current) {
          reconcile = err instanceof Error && err.name === "BrowserActionTimeout";
          reportActionFailure({
            io, reportHandoffPhase, revokeTakeoverOnLeaseLost, setBusinessError, setConnectionError,
          }, err, post);
        }
      } finally {
        io.actionInFlightRef.current = false;
        if (io.mountedRef.current) io.setBusy(false);
        // Never re-send a timed-out input. Read state only while we still own the request.
        if (reconcile && io.mountedRef.current && io.reqSeqRef.current === mySeq) void pollOnce();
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
      pollOnce,
      reportHandoffPhase,
      revokeTakeoverOnLeaseLost,
      setBusinessError,
      setConnectionError,
    ],
  );
  return runAction;
}

export function useBrowserTransport(
  control: Control,
  { agentId, hidden = false, onActiveStateChange }: LiveBrowserStageProps,
  currentPollEpoch: React.RefObject<number>,
  policy: BrowserPollPolicy,
) {
  const applyState = useBrowserState(control, onActiveStateChange);
  useBrowserStream(control, agentId, applyState);
  const { pollOnce, handleRetryConnection } = useHttpFallback(control, agentId, applyState);
  useAdaptivePolling(control, hidden, pollOnce, currentPollEpoch, policy);
  const runAction = useHttpAction(control, agentId, applyState, pollOnce);
  return { runAction, handleRetryConnection };
}

export type RunAction = ReturnType<typeof useBrowserTransport>["runAction"];
