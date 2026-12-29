/** Only a confirmed release may continue a pending task. A release ACK
 * and chat acceptance remain separate operations on the same request. */
import { useCallback, useEffect, useImperativeHandle } from "react";
import { fetchLiveBrowserState, normalizeBrowserUrlInput } from "../../lib/liveBrowserApi";
import { AUTO_RESUME_SAFE_CONTINUE_MESSAGE, sanitizeHandoffContinuePrompt } from "../../lib/chat/liveBrowserAutoResume";
import { notifyLiveBrowserHandback, registerLiveBrowserHandbackHandler } from "../../lib/chat/inspectorState";
import { isBrowserInstruction, safeBrowserLink } from "../../lib/chat/browserIntent";
import type { Handback, LiveBrowserStageProps } from "../../lib/chat/liveBrowserState";
import type { LiveBrowserCanvasHandle } from "./LiveBrowserCanvas";
import type { RunAction } from "./useBrowserTransport";

import type { useLiveBrowserControl } from "../../hooks/useLiveBrowserControl";

type Control = ReturnType<typeof useLiveBrowserControl>;

type StageCanvas = React.RefObject<LiveBrowserCanvasHandle | null>;
type FinishTakeover = (request: Handback) => Promise<boolean>;
type DispatchTask = (message: string) => Promise<boolean>;

function useReleaseConfirmation(control: Control, agentId: string) {
  const { io, takeoverLeaseMode, syncTakeoverToStream, releaseHttpTakeoverLease } = control;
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
  return { confirmRelease, emitHandback };
}

function useBrowserTask(control: Control, onHandBackToComposer: LiveBrowserStageProps["onHandBackToComposer"]) {
  const { io, toast } = control;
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
  return dispatchBrowserTask;
}

function clearReleasedTakeover(io: Control["io"]) {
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
}

function shouldContinueAfterRelease(io: Control["io"], action: Handback) {
  return action.kind !== "only" && !(action.kind === "auto" && (io.hiddenRef.current || io.blurred.current || document.hidden));
}

// A model-authored continue_prompt can be reviewed in Composer but never silently sent as user speech.
function handbackMessage(io: Control["io"], action: Handback, prefill: string | null | undefined) {
  return action.message || ((!io.sendUserTextRef.current || io.chatBusyRef.current) && prefill) ||
    AUTO_RESUME_SAFE_CONTINUE_MESSAGE;
}

function useFinishTakeover(control: Control, { confirmRelease, emitHandback }: ReturnType<typeof useReleaseConfirmation>, dispatchBrowserTask: DispatchTask) {
  const {
    io, toast, setBusinessError, clearError, reportHandoffPhase, leaseReady,
    clearPendingInputBuffers,
  } = control;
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
      clearReleasedTakeover(io);
      if (!shouldContinueAfterRelease(io, action)) {
        emitHandback(handoffId, false, sessionId, false);
        toast("已交还，未发送继续请求", "info");
        return true;
      }
      const message = handbackMessage(io, action, prefill);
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
  return finishTakeover;
}

function useHandbackControls(control: Control, releaseOnlyRef: LiveBrowserStageProps["releaseOnlyRef"], finishTakeover: FinishTakeover) {
  const {
    io, toast, state, originMismatch, pointImage, canAutoResume, wsConnected, lockedByAssistant,
    leaseReady, canInteract,
  } = control;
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
  return { handleHandBackAndContinue, handleHandBackOnly };
}

function useToolbarActions(control: Control, canvasHandleRef: StageCanvas, dispatchBrowserTask: DispatchTask) {
  const { io, toast, effectiveStopTurn, state, setBusinessError, clearError } = control;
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
  }, [toast, canvasHandleRef]);
  return { handleAskAgent, handlePauseAndTakeover, handleCopyUrl, handleScreenshot };
}

function useHandoffRequest(control: Control, handoffRequest: LiveBrowserStageProps["handoffRequest"], runAction: RunAction) {
  const {
    io, state, initialLoading, busy, error, releasePhase, sendingTask, reportHandoffPhase,
    lockedByAssistant, activateHandoffOnActivePage,
  } = control;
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
}

export function useBrowserHandoff(
  control: Control,
  { agentId, onHandBackToComposer, releaseOnlyRef, handoffRequest = null }: LiveBrowserStageProps,
  canvasHandleRef: StageCanvas,
  runAction: RunAction,
) {
  const release = useReleaseConfirmation(control, agentId);
  const dispatchBrowserTask = useBrowserTask(control, onHandBackToComposer);
  const finishTakeover = useFinishTakeover(control, release, dispatchBrowserTask);
  const handback = useHandbackControls(control, releaseOnlyRef, finishTakeover);
  const toolbar = useToolbarActions(control, canvasHandleRef, dispatchBrowserTask);
  useHandoffRequest(control, handoffRequest, runAction);
  return { finishTakeover, dispatchBrowserTask, handback, toolbar };
}
