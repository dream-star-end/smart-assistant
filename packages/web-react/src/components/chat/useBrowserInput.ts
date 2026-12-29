/** Preserve input order across buffered typing, pointer events and browser commands. */
import type { LiveBrowserMouseButton } from "@openclaude/protocol/browser";
import { type FormEvent, useCallback } from "react";
import { type LiveBrowserActionPayload, type LiveBrowserTabInfo, normalizeBrowserUrlInput } from "../../lib/liveBrowserApi";
import { formatPlaywrightKey, sensitiveStep } from "../../lib/chat/liveBrowserState";
import type { RunAction } from "./useBrowserTransport";

import type { useLiveBrowserControl } from "../../hooks/useLiveBrowserControl";

type Control = ReturnType<typeof useLiveBrowserControl>;

function useInputQueue(control: Control, runAction: RunAction) {
  const { io, setBusinessError, getWsInputFence } = control;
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
  return { enqueueCanvasInput, flushKeyBufferToQueue };
}

function useBrowserNavigation(control: Control, runAction: RunAction) {
  const {
    io, toast, busy, setBusinessError, launchUrl, addressDraft, lockedByAssistant, canInteract,
  } = control;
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
  return { handleLaunch, handleAddressSubmit, handleHistory, handleTabSelect, handleTabClose, handleTabNew };
}

function useBrowserControls(control: Control, runAction: RunAction) {
  const {
    io, originMismatch, lockedByAssistant, clearPendingInputBuffers, syncTakeoverToStream,
    focusCanvasSoon,
  } = control;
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
  return { handleCloseBrowser, handleEnterTakeover };
}

function sendCanvasText(
  io: Control["io"],
  getWsInputFence: Control["getWsInputFence"],
  enqueueCanvasInput: ReturnType<typeof useInputQueue>["enqueueCanvasInput"],
  text: string,
  action: "type" | "paste",
) {
  if (!text || !io.takeoverActiveRef.current) return;
  io.autoResumeRef.current?.recordUserActivity();
  if (io.streamClientRef.current?.isConnected()) {
    const fence = getWsInputFence();
    if (fence) io.streamClientRef.current.send({ type: "insert_text", text, ...fence });
    return;
  }
  enqueueCanvasInput(action === "type" ? { action, text, submit: false } : { action, text });
}

function useCanvasInput(control: Control, { enqueueCanvasInput, flushKeyBufferToQueue }: ReturnType<typeof useInputQueue>) {
  const { io, getWsInputFence } = control;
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
    (text: string) => sendCanvasText(io, getWsInputFence, enqueueCanvasInput, text, "type"),
    [io, enqueueCanvasInput, getWsInputFence],
  );
  const handlePasteText = useCallback(
    (text: string) => sendCanvasText(io, getWsInputFence, enqueueCanvasInput, text, "paste"),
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
  return { handlePointerEvent, handleDragFallback, handleWheelEvent, handleKeyEvent, handleInsertText, handlePasteText, handleStagePrintableKey };
}

function useFormInput(control: Control, runAction: RunAction) {
  const { io, busy, setBusinessError, typeDraft, lockedByAssistant, canInteract, getWsInputFence } = control;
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
  return { handleRespondDialog, handleSendText };
}

export function useBrowserInput(control: Control, runAction: RunAction) {
  const queue = useInputQueue(control, runAction);
  const navigation = useBrowserNavigation(control, runAction);
  const browser = useBrowserControls(control, runAction);
  const canvas = useCanvasInput(control, queue);
  const form = useFormInput(control, runAction);
  return { queue, navigation, browser, canvas, form };
}
