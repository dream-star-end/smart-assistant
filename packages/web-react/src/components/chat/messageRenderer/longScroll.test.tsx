import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStickToBottomController } from "../../../lib/chat/stickToBottom";
import { UserUpwardPagingController } from "../../../lib/chat/tapePaging";
import type { ChatMessage } from "../../../lib/chat/model";
import { useScrollToBottomVisibility } from "../ScrollToBottomButton";
import { createPaintGeometry } from "./paintGeometry";
import { computeTimelinePaintWindow } from "./useTimelinePagingAndWindow";
import { useScrollerPagingAndExpandEffect, useScrollPaintRangeEffect } from "./viewportScrollEffects";
import { isStreamingAppend, subscribeWhileReading } from "../../../lib/chat/readingSubscription";

afterEach(() => { vi.useRealTimers(); });

it("derives each visible key once and reads only the geometry needed for the current paint mode", () => {
  const scrollParent = document.createElement("div");
  const height = vi.fn(() => 725);
  const top = vi.fn(() => 0);
  Object.defineProperties(scrollParent, { clientHeight: { get: height }, scrollTop: { get: top } });
  const cache = new Map<string, number>();
  let keyReads = 0;
  const renderItems = Array.from({ length: 100 }, (_, idx) => ({
    kind: "single" as const, idx, isLast: idx === 99,
    m: {
      id: String(idx), role: "user" as const, text: "hi", ts: idx,
      get _timelineUnitKey() { keyReads++; return `row:${idx}`; },
    },
  }));
  const followBottomRef = { current: true };
  const params = {
    scrollParent, renderItems, paintGeometry: createPaintGeometry(cache),
    sending: false, archiveLoading: false, archiveQueued: false, expandSnapshot: null,
    findPin: null, paintRange: { start: 0, end: 80 }, followBottomRef,
    itemCountRef: { current: 0 }, visibleCountRef: { current: 0 }, visibleKeysRef: { current: [] },
    startOverrideRef: { current: null }, eagerPayloadKeysRef: { current: null },
    eagerMediaKeysRef: { current: null }, pinStartRef: { current: undefined },
    rowHeightCacheRef: { current: cache },
  };
  const tail = computeTimelinePaintWindow(params);
  expect(keyReads).toBe(80);
  expect(height).toHaveBeenCalledTimes(1);
  expect(top).not.toHaveBeenCalled();
  expect(tail.paintedItems.at(-1)).toBe(renderItems.at(-1));
  expect(tail.topSpacerPx).toBeGreaterThan(0);
  expect(params.eagerMediaKeysRef.current).toEqual(new Set(["row:98", "row:99"]));

  const { unmount } = renderHook(() => useScrollPaintRangeEffect({
    ...params, sessionId: "tail", windowVersion: 0, messagesLength: renderItems.length,
    listRootRef: { current: document.createElement("div") }, followBottomRefBox: { current: followBottomRef },
    lastViewportAnchorRef: { current: null }, forcedPaintRangeRef: { current: null },
    syncPaintRangeRef: { current: null }, setPaintRange: vi.fn(),
  }));
  expect(top).not.toHaveBeenCalled();
  unmount();

  followBottomRef.current = false;
  const reading = computeTimelinePaintWindow(params);
  expect(top).toHaveBeenCalledTimes(1);
  expect(reading.paintedItems[0]).toBe(renderItems[20]);
  expect(reading.bottomSpacerPx).toBeGreaterThan(0);
  height.mockClear();
  expect(computeTimelinePaintWindow({ ...params, archiveLoading: true }).paintedItems).toHaveLength(80);
  expect(height).not.toHaveBeenCalled();
});

it("the jump button skips layout when following or empty, and measures again when reading", () => {
  const scrollParent = document.createElement("div");
  const height = vi.fn(() => 1500);
  Object.defineProperties(scrollParent, { scrollHeight: { get: height }, clientHeight: { value: 600 } });
  const followBottomRef = { current: true };
  const listRootRef = { current: null };
  const { result, rerender, unmount } = renderHook(
    (messageCount: number) => useScrollToBottomVisibility({
      scrollParent, listRootRef, followBottomRef, sessionId: "jump", messageCount,
    }),
    { initialProps: 20 },
  );
  expect(result.current[0]).toBe(false);
  expect(height).not.toHaveBeenCalled();
  followBottomRef.current = false;
  rerender(21);
  expect(result.current[0]).toBe(true);
  expect(height).toHaveBeenCalled();
  height.mockClear();
  rerender(0);
  expect(result.current[0]).toBe(false);
  expect(height).not.toHaveBeenCalled();
  unmount();
});

it("prepaints enough compact rows above a prepend anchor without changing spacer estimates", () => {
  const scrollParent = document.createElement("div");
  Object.defineProperty(scrollParent, "clientHeight", { value: 725 });
  const heights = new Map<string, number>();
  const paintGeometry = createPaintGeometry(heights);
  const renderItems = Array.from({ length: 160 }, (_, idx) => ({
    kind: "single" as const, idx, isLast: idx === 159,
    m: { id: String(idx), role: "user" as const, text: "hi", ts: idx, _timelineUnitKey: String(idx) },
  }));
  const measure = (height: number) => {
    for (let i = 80; i < 100; i++) heights.set(String(i), height);
    return computeTimelinePaintWindow({
      scrollParent, renderItems, paintGeometry, sending: false, archiveLoading: false, archiveQueued: false,
      findPin: null, paintRange: { start: 0, end: 20 }, followBottomRef: undefined,
      expandSnapshot: { height: 8000, top: 65, anchor: {
        key: "80", top: 57, scrollTop: 65, scrollHeight: 8000, dataIndex: null,
      } },
      itemCountRef: { current: 160 }, visibleCountRef: { current: 80 }, visibleKeysRef: { current: [] },
      startOverrideRef: { current: 0 }, eagerPayloadKeysRef: { current: null },
      eagerMediaKeysRef: { current: null }, pinStartRef: { current: undefined },
      rowHeightCacheRef: { current: heights },
    });
  };
  const compact = measure(60);
  expect((80 - compact.paintStart) * (60 + 16)).toBeGreaterThanOrEqual(725 * 1.5 + 57);
  expect(compact.estimatePx).toBe(200);
  expect(measure(200).paintStart).toBe(68);
  expect(measure(1).paintedItems.length).toBeLessThan(80);
});

describe("long chat reading (OCV5-1383)", () => {
  it("waits for direct manipulation AND momentum, then rechecks the current position once", () => {
    const stick = createStickToBottomController();
    const scrollParent = document.createElement("div");
    const expandLocalWindow = vi.fn();
    const params = {
      scrollParent, expandLocalWindow, processPaging: new UserUpwardPagingController(),
      paintGeometry: createPaintGeometry(new Map()), followBottomRef: stick.canRestick,
      liveUnitsHoldRef: { current: null }, viewportPreserveLockRef: { current: false },
    };
    const { unmount } = renderHook(() => useScrollerPagingAndExpandEffect(params));
    const scroll = (top: number) => {
      scrollParent.scrollTop = top;
      scrollParent.dispatchEvent(new Event("scroll"));
    };
    stick.beginDirectManipulation();
    scroll(120);
    scroll(42);
    stick.beginWheelFence();
    stick.endDirectManipulation();
    expect(expandLocalWindow).not.toHaveBeenCalled();
    stick.endWheelFence();
    expect(expandLocalWindow).toHaveBeenCalledTimes(1);
    stick.beginWheelFence();
    scroll(70);
    scroll(300);
    stick.endWheelFence();
    stick.beginWheelFence();
    scroll(0);
    unmount();
    stick.endWheelFence();
    expect(expandLocalWindow).toHaveBeenCalledTimes(1);
  });

  it("keeps estimates stable and compensates only layout, not native scroll motion", () => {
    const stick = createStickToBottomController();
    const cache = new Map<string, number>();
    const paint = createPaintGeometry(cache);
    for (let i = 0; i < 10; ++i) cache.set(String(i), 43);
    expect(paint.estimatePx).toBe(200);
    const el = document.createElement("div");
    el.innerHTML = '<div data-testid="timeline-short-list"></div><div data-chat-virtual-key="row"></div>';
    document.body.appendChild(el);
    try {
      const prefix = el.firstElementChild as HTMLElement;
      const row = el.lastElementChild as HTMLElement;
      const offset = () => Number.parseFloat(prefix.style.marginBlockStart) || 0;
      el.getBoundingClientRect = () => new DOMRect(0, 0, 300, 600);
      prefix.getBoundingClientRect = () => new DOMRect(0, -el.scrollTop, 300, 1030 + offset());
      row.getBoundingClientRect = () => new DOMRect(0, 1030 + offset() - el.scrollTop, 300, 200);
      stick.following.current = false;
      stick.beginWheelFence();
      el.scrollTop = 930;
      paint.preserve(el, { key: "row", top: 0, scrollTop: 1000, scrollHeight: 2000, dataIndex: null }, stick.canRestick);
      expect(offset()).toBe(-30);
      expect(el.scrollTop).toBe(930);
      expect(paint.logicalTop(el)).toBe(960);
      el.scrollTop = 890;
      stick.endWheelFence();
      paint.settle(el, stick.canRestick);
      expect(offset()).toBe(0);
      expect(row.getBoundingClientRect().top).toBe(110);
    } finally {
      el.remove();
    }
  });

  it("does not hold the first visible character behind a whitespace-only prefix", () => {
    vi.useFakeTimers();
    const rows = (text: string): ChatMessage[] => [{ id: "a", role: "assistant", text, ts: 2 }];
    const session = { messages: rows(" \n"), _sendingInFlight: true };
    const snap = { sessions: new Map([["s", session]]), metaVersion: 0 };
    const reader = { id: "s", reading: () => true, onIdle: () => () => {} };
    let emit = () => {};
    const notify = vi.fn();
    const unsubscribe = subscribeWhileReading({
      getSnapshot: () => snap, subscribe(cb) { emit = cb; return () => {}; },
    }, { current: reader }, notify);
    session.messages = rows(" \n ");
    emit();
    expect(notify).not.toHaveBeenCalled();
    session.messages = rows(" \n 你");
    emit();
    expect(notify).toHaveBeenCalledTimes(1);
    session.messages = rows(" \n 你好");
    emit();
    vi.advanceTimersByTime(449);
    expect(notify).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(notify).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("batches only body appends, flushes at idle or the time bound and never delays terminal/permission rows", () => {
    vi.useFakeTimers();
    const stick = createStickToBottomController();
    stick.following.current = false;
    const prompt: ChatMessage = { id: "u", role: "user", text: "Q", ts: 1 };
    const rows = (text: string): ChatMessage[] => [prompt, { id: "a", role: "assistant", text, ts: 2, completedAt: 3 }];
    const session = { messages: rows("a"), _sendingInFlight: true };
    const snap = { sessions: new Map([["session", session]]), metaVersion: 0 };
    const probe = { current: {
      id: "session", reading: stick.canRestick.isInteracting, onIdle: stick.canRestick.onInputIdle,
    } };
    const publish = vi.fn();
    const listener = { current: () => {} };
    const detach = subscribeWhileReading({
      getSnapshot: () => snap,
      subscribe(cb) { listener.current = cb; return () => { listener.current = () => {}; }; },
    }, probe, publish);
    const send = (text: string) => {
      session.messages = rows(text);
      listener.current();
    };
    stick.beginWheelFence();
    send("ab");
    act(() => vi.advanceTimersByTime(300));
    send("abc");
    expect(publish).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(160));
    expect(publish).toHaveBeenCalledTimes(1);
    send("abcd");
    stick.endWheelFence();
    expect(publish).toHaveBeenCalledTimes(2);
    stick.beginWheelFence();
    send("abcde");
    session.messages = [...rows("abcdef"), { id: "p", role: "permission", ts: 3, text: "permission" }];
    listener.current();
    expect(publish).toHaveBeenCalledTimes(3);
    send("abcdefg");
    snap.metaVersion++;
    send("abcdefgh");
    expect(publish).toHaveBeenCalledTimes(5);
    session._sendingInFlight = false;
    send("abcdefghi");
    expect(publish).toHaveBeenCalledTimes(6);
    expect(isStreamingAppend(rows("a"), [{ ...prompt }, ...rows("ab").slice(1)])).toBe(false);
    expect(isStreamingAppend(rows("a"), [prompt, { ...rows("ab")[1]!, _completed: true }])).toBe(false);
    session._sendingInFlight = true;
    send("abcdefghij");
    detach();
    stick.endWheelFence();
    expect(publish).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(0);
  });
});
