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
import * as RD from "@radix-ui/react-dialog";
import { Maximize2, Minimize2, ShieldAlert, X } from "lucide-react";
import type { LiveBrowserState } from "../../lib/liveBrowserApi";
import { LiveBrowserCanvas } from "./LiveBrowserCanvas";
import {
  LiveBrowserConnectErrorView,
  LiveBrowserErrorBanner,
  LiveBrowserIdleView,
  LiveBrowserLoadingView,
  LiveBrowserTakeoverDock,
  LiveBrowserToolbar,
  LiveBrowserUnavailableView,
} from "./LiveBrowserToolbar";
import { sanitizeHandoffContinuePrompt } from "../../lib/chat/liveBrowserAutoResume";
import { LiveBrowserPoint } from "../ui/LiveBrowserPoint";
import "../ui/liveBrowser.css";
import { type LiveBrowserStageProps, sensitiveStep, parseOriginAndHost } from "../../lib/chat/liveBrowserState";
import { LiveBrowserAutoResumeStrip } from "../../lib/chat/LiveBrowserAutoResumeStrip";
import { useLiveBrowserSession } from "./useLiveBrowserSession";
export { formatPlaywrightKey, type LiveBrowserStageProps } from "../../lib/chat/liveBrowserState";

// HTTP fallback pacing belongs to this surface. Keep the policy stable across frames.
const MAX_POLL_BACKOFF_MS = 30_000;
const POLL_POLICY = {
  maxBackoffMs: MAX_POLL_BACKOFF_MS,
  unavailableMs: 3_000,
  takeoverMs: 450,
  watchMs: 900,
  assistantMs: 1800,
  idleMs: 4000,
} as const;

type Stage = ReturnType<typeof useLiveBrowserSession>;
type ControlPhase = NonNullable<Stage["control"]["releasePhase"]> | "acquiring" | undefined;

function renderOriginMismatch(stage: Stage, state: LiveBrowserState) {
  const {
    io, originMismatch, originMismatchDismissed, lockedByAssistant, effectiveTakeover,
    syncTakeoverToStream, focusCanvasSoon,
  } = stage.control;
  if (!originMismatch || originMismatchDismissed || effectiveTakeover) return null;
  return (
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
  );
}

function renderToolbar(stage: Stage, state: LiveBrowserState, controlPhase: ControlPhase, canAutoSendContinue: boolean, onPoint?: () => void) {
  const {
    io, effectiveStopTurn, busy, takeoverLeaseMode, expanded, errorRetryable, originMismatch,
    originMismatchDismissed, streamStatus, streamStats, captureFocused, addressDraft,
    syncingFrame, lockedByAssistant, effectiveTakeover,
  } = stage.control;
  const { running, zoomMode, setZoomMode, canvasHandleRef } = stage;
  const { handleAddressSubmit, handleHistory, handleTabSelect, handleTabClose, handleTabNew } = stage.input.navigation;
  const { handleCloseBrowser, handleEnterTakeover } = stage.input.browser;
  const { handleHandBackAndContinue, handleHandBackOnly } = stage.handoff.handback;
  const { handlePauseAndTakeover, handleCopyUrl, handleScreenshot } = stage.handoff.toolbar;
  const tabs = state.tabs ?? [];
  return (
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
      onPoint={onPoint}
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
  );
}

function renderCanvas(stage: Stage, state: LiveBrowserState, controlPhase: ControlPhase) {
  const {
    io, originMismatch, streamStatus, streamFrame, remoteCursor, pointImage, syncingFrame,
    wsConnected, lockedByAssistant, canInteract, handleFramePainted,
  } = stage.control;
  const { zoomMode, canvasHandleRef, handleRetryConnection } = stage;
  const { flushKeyBufferToQueue } = stage.input.queue;
  const { handleEnterTakeover } = stage.input.browser;
  const {
    handlePointerEvent, handleDragFallback, handleWheelEvent, handleKeyEvent, handleInsertText,
    handlePasteText, handleStagePrintableKey,
  } = stage.input.canvas;
  const { handleRespondDialog } = stage.input.form;
  return (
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
  );
}

function canPointAtPage(stage: Stage, state: LiveBrowserState, controlPhase: ControlPhase) {
  const {
    errorRetryable, originMismatch, streamStatus, streamFrame, sendingTask, syncingFrame,
    sendUserText,
  } = stage.control;
  const { onHandBackToComposer } = stage;
  return Boolean((sendUserText || onHandBackToComposer) && (state.imageBase64 || streamFrame)
    && !state.loading && !state.dialog && !originMismatch && !controlPhase && !syncingFrame && !sensitiveStep(state.url)
    && !sendingTask && !errorRetryable && streamStatus !== "replaced" && streamStatus !== "reconnecting");
}

function pointAction(canAutoSendContinue: boolean, effectiveTakeover: boolean) {
  if (!canAutoSendContinue) return effectiveTakeover ? "交还并填入对话框" : "填入对话框";
  return effectiveTakeover ? "交还并发送" : "发送给助手";
}

function renderActiveBrowser(stage: Stage, state: LiveBrowserState) {
  const {
    io, toast, busy, error, errorRetryable, clearError, typeDraft, autoResumeState,
    releasePhase, pointImage, sendingTask, syncingFrame, manualReady, effectiveTakeover,
    leaseReady, canInteract, chatBusy, sendUserText,
  } = stage.control;
  const { canvasHandleRef, handleRetryConnection } = stage;
  const { finishTakeover, dispatchBrowserTask } = stage.handoff;
  const { flushKeyBufferToQueue } = stage.input.queue;
  const { handleKeyEvent } = stage.input.canvas;
  const { handleSendText } = stage.input.form;
  const { handleHandBackAndContinue } = stage.handoff.handback;
  const canAutoSendContinue = Boolean(sendUserText && !chatBusy && !sendingTask);

  const controlPhase = releasePhase ?? (effectiveTakeover && !leaseReady ? "acquiring" : undefined);
  const controlReady = effectiveTakeover && leaseReady && !releasePhase;
  const canPoint = canPointAtPage(stage, state, controlPhase);
  const openPoint = () => {
    const img = canvasHandleRef.current?.exportScreenshotDataUrl();
    if (!img) return toast("等待当前页面画面就绪", "info");
    io.autoResumeRef.current?.invalidatePending();
    io.setPointImage(img);
  };

  return (
    <>
      {error && (
        <LiveBrowserErrorBanner
          error={error}
          retryable={errorRetryable}
          onRetry={handleRetryConnection}
          onDismiss={clearError}
        />
      )}

      {renderOriginMismatch(stage, state)}
      <div className="lb-shell flex flex-col overflow-hidden" data-takeover={effectiveTakeover ? "true" : "false"}>
        {renderToolbar(stage, state, controlPhase, canAutoSendContinue, canPoint ? openPoint : undefined)}

        {canPoint && pointImage && (
          <LiveBrowserPoint image={pointImage} onClose={() => io.setPointImage(null)}
            action={pointAction(canAutoSendContinue, effectiveTakeover)}
            onSubmit={(message) => {
              io.setPointImage(null);
              if (effectiveTakeover) void finishTakeover({ kind: "point", message });
              else void dispatchBrowserTask(message);
            }}
          />
        )}
        {controlReady && (manualReady || syncingFrame) && (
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

        {renderCanvas(stage, state, controlPhase)}

        {controlReady && (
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
}

export function LiveBrowserStage(props: LiveBrowserStageProps) {
  const stage = useLiveBrowserSession(props, POLL_POLICY);
  const {
    io, state, initialLoading, busy, expanded, error, errorRetryable, clearError, launchUrl,
    sendingTask, lockedByAssistant, sendUserText,
  } = stage.control;
  const { suggestedUrl, onHandBackToComposer, runAction, handleRetryConnection } = stage;
  const { handleLaunch } = stage.input.navigation;
  const { handleAskAgent } = stage.handoff.toolbar;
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

  const browserShell = renderActiveBrowser(stage, state);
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
