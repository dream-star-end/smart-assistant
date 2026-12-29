/** The browser session owns lifecycle, takeover and identity. All effects stay
 * on the same owner, independent of which shell the stage currently paints. */
import { useEffect, useRef, useState } from "react";
import { useLiveBrowserControl } from "../../hooks/useLiveBrowserControl";
import {
  LiveBrowserAutoResumeController,
  evaluateClientResumeWhenUrl,
  hasClientOnlyUrlResumeWhen,
} from "../../lib/chat/liveBrowserAutoResume";
import type { LiveBrowserStageProps } from "../../lib/chat/liveBrowserState";
import type { LiveBrowserCanvasHandle, LiveBrowserZoomMode } from "./LiveBrowserCanvas";
import { type BrowserPollPolicy, useBrowserTransport } from "./useBrowserTransport";
import { useBrowserInput } from "./useBrowserInput";
import { useBrowserHandoff } from "./useBrowserHandoff";

type Control = ReturnType<typeof useLiveBrowserControl>;

type StageCanvas = React.RefObject<LiveBrowserCanvasHandle | null>;

function useStageVisibility(control: Control, canvasHandleRef: StageCanvas, hidden: boolean) {
  const { io, flushWsReleaseWaiters, clearPendingInputBuffers, releaseHttpTakeoverLease } = control;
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
  }, [io, hidden, canvasHandleRef]);
}

function useTakeoverConfirmation(control: Control) {
  const {
    io, releasePhase, reportHandoffPhase, effectiveTakeover, leaseReady, syncTakeoverToStream,
    revokeTakeoverOnLeaseLost, focusCanvasSoon,
  } = control;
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
}

function useAutoResume(control: Control) {
  const {
    io, state, addressEditing, typeDraft, resumeWatchEpoch, releasePhase, pointImage, wsConnected,
    effectiveTakeover,
  } = control;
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
  return prevAutoResumeTakeoverRef;
}

function useExclusiveLease(control: Control, running: boolean) {
  const {
    io, toast, state, wsGranted, wsConnected, lockedByAssistant, effectiveTakeover,
    clearPendingInputBuffers, syncTakeoverToStream, releaseHttpTakeoverLease,
    acquireHttpTakeoverLease, focusCanvasSoon,
  } = control;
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
}

function resetHandoff(io: Control["io"], prevAutoResumeTakeoverRef: React.RefObject<boolean>) {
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
}

function useBrowserOwner(
  control: Control,
  agentId: string,
  setZoomMode: React.Dispatch<React.SetStateAction<LiveBrowserZoomMode>>,
  prevAutoResumeTakeoverRef: React.RefObject<boolean>,
) {
  const {
    io, pollEpoch, clearPendingInputBuffers, syncTakeoverToStream,
    releaseHttpTakeoverLease, chatSessionId,
  } = control;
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
    resetHandoff(io, prevAutoResumeTakeoverRef);
    io.reqSeqRef.current += 1;
    io.appliedSeqRef.current = io.reqSeqRef.current;
    io.lastPollEpochRef.current = currentPollEpoch.current;
    io.pollAbortRef.current?.abort();
  }, [io, agentId, clearPendingInputBuffers, releaseHttpTakeoverLease, setZoomMode, prevAutoResumeTakeoverRef]);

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
      resetHandoff(io, prevAutoResumeTakeoverRef);
      if (io.stateRef.current === null) {
        io.pollErrorStreakRef.current = 0;
        io.setInitialLoading(true);
        io.setPollEpoch((n) => n + 1);
      }
    }
  }, [io, chatSessionId, syncTakeoverToStream, releaseHttpTakeoverLease, clearPendingInputBuffers, prevAutoResumeTakeoverRef]);
  return currentPollEpoch;
}

export function useLiveBrowserSession(props: LiveBrowserStageProps, policy: BrowserPollPolicy) {
  const { agentId, running = false, hidden = false, suggestedUrl, onHandBackToComposer } = props;
  const [zoomMode, setZoomMode] = useState<LiveBrowserZoomMode>("fit");
  const canvasHandleRef = useRef<LiveBrowserCanvasHandle | null>(null);
  const control = useLiveBrowserControl(props, canvasHandleRef);
  useStageVisibility(control, canvasHandleRef, hidden);
  useTakeoverConfirmation(control);
  const prevAutoResumeTakeoverRef = useAutoResume(control);
  useExclusiveLease(control, running);
  const currentPollEpoch = useBrowserOwner(control, agentId, setZoomMode, prevAutoResumeTakeoverRef);
  const { runAction, handleRetryConnection } = useBrowserTransport(control, props, currentPollEpoch, policy);
  const input = useBrowserInput(control, runAction);
  const handoff = useBrowserHandoff(control, props, canvasHandleRef, runAction);

  return {
    control, running, suggestedUrl, onHandBackToComposer, zoomMode, setZoomMode, canvasHandleRef,
    runAction, handleRetryConnection, input, handoff,
  };
}
