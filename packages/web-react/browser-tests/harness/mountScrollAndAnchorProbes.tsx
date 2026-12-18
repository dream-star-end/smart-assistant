import { StrictMode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MessageList } from "../../src/components/MessageRenderer";
import {
  captureVisibleVirtualRowAnchor,
  correctToVisibleVirtualRowAnchor,
  restoreVisibleVirtualRowAnchor,
} from "../../src/lib/chat/archivePaging";
import type { ChatMessage } from "../../src/lib/chat/model";
import { createStickToBottomController } from "../../src/lib/chat/stickToBottom";
import { mergeTimelineHistoryPage } from "../../src/lib/persist";
import "./windowGlobals";

const initialTail: ChatMessage[] = Array.from({ length: 96 }, (_, index) => ({
  id: `scroll-tail-${index}`,
  role: "user",
  text: `SCROLL_TAIL_${index}`,
  ts: 10 + index,
  _source: "server",
  _orderSeq: 200 + index,
  _timelineRecord: true,
  _timelineUnitKey: `outer:${200 + index}:scroll-tail-${index}`,
}));

function olderPage(cursor: string): ChatMessage[] {
  // The opaque cursor contract is strict prepend: every returned logical
  // ordinal precedes the oldest resident tail record.
  const start = cursor === "cursor-200" ? 134 : 70;
  return Array.from({ length: 64 }, (_, index) => ({
    id: `scroll-old-${cursor}-${index}`,
    role: index % 3 === 0 ? "thinking" : index % 3 === 1 ? "tool" : "assistant",
    text: `SCROLL_OLDER_${cursor}_${index}`,
    ts: start + index,
    _source: "server",
    _orderSeq: start + index,
    _timelineRecord: true,
    _timelineUnitKey: `outer:${start + index}:scroll-old-${cursor}-${index}`,
    _historyPageLoadedFrom: cursor,
    _historyPageKey: `history:${cursor}`,
  } as ChatMessage));
}

function ScrollTimelineProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [cursor, setCursor] = useState<string | null>("cursor-200");
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "scroll-user",
      role: "user",
      text: "SCROLL_USER_QUESTION",
      ts: 1,
      status: "replied",
      _source: "server",
      _orderSeq: 198,
      _timelineRecord: true,
      _timelineUnitKey: "outer:198:scroll-user",
    },
    {
      id: "scroll-thinking",
      role: "thinking",
      text: "SCROLL_REAL_THINKING",
      ts: 2,
      _source: "server",
      _orderSeq: 199,
      _timelineRecord: true,
      _timelineUnitKey: "outer:199:scroll-thinking",
    },
    ...initialTail,
    {
      id: "scroll-answer",
      role: "assistant",
      text: "SCROLL_FINAL_ANSWER",
      ts: 500,
      _source: "server",
      _orderSeq: 500,
      _timelineRecord: true,
      _timelineUnitKey: "outer:500:scroll-answer",
    },
  ]);
  const pendingRestoreRef = useRef<{
    anchor: NonNullable<ReturnType<typeof captureVisibleVirtualRowAnchor>>;
    resolve: () => void;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: restore anchor immediately after messages state updates
  useLayoutEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending || !scroller) return;
    pendingRestoreRef.current = null;
    void restoreVisibleVirtualRowAnchor(scroller, pending.anchor, () => false, undefined, (node, top) => {
      node.scrollTop = top;
    })
      .finally(pending.resolve);
  }, [messages, scroller]);
  const loadOlder = useCallback(async () => {
    if (loading || !cursor) return;
    const requestedCursor = cursor;
    const anchor = scroller ? captureVisibleVirtualRowAnchor(scroller) : null;
    window.__scrollTimeline.anchor = anchor ? {
      key: anchor.key,
      top: anchor.top,
      dataIndex: anchor.dataIndex,
      scrollTop: anchor.scrollTop,
      scrollHeight: anchor.scrollHeight,
    } : null;
    setLoading(true);
    window.__scrollTimeline.calls.push(requestedCursor);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const nextCursor = requestedCursor === "cursor-200" ? "cursor-100" : null;
    const anchored = scroller && anchor
      ? new Promise<void>((resolve) => {
        pendingRestoreRef.current = { anchor, resolve };
      })
      : Promise.resolve();
    setMessages((current) => {
      const merged = mergeTimelineHistoryPage(current, olderPage(requestedCursor));
      if (merged !== current) window.__scrollTimeline.mergedPages += 1;
      return merged;
    });
    setCursor(nextCursor);
    await anchored;
    setLoading(false);
  }, [cursor, loading, scroller]);
  window.__scrollTimeline.messageCount = messages.length;
  window.__scrollTimeline.loading = loading;
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="timeline-scroll-probe"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable probe container needs focus for keyboard/scroll tests
      tabIndex={0}
    >
      <MessageList
        messages={messages}
        sending={false}
        archive={{
          hasMore: cursor !== null,
          loading,
          error: false,
          onLoadOlder: loadOlder,
        }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration={7}
      />
    </div>
  );
}

const archiveTail: ChatMessage[] = Array.from({ length: 120 }, (_, index) => ({
  id: `archive-tail-${index}`,
  role: "user",
  text: `ARCHIVE_TAIL_${index}`,
  ts: 300 + index,
  _seq: 300 + index,
  _source: "server",
  _timelineRecord: true,
  _timelineUnitKey: `outer:${300 + index}:archive-tail-${index}`,
}));
const archiveOlder: ChatMessage[] = Array.from({ length: 80 }, (_, index) => ({
  id: `archive-older-${index}`,
  role: "user",
  text: `ARCHIVE_OLDER_${index}`,
  ts: 121 + index,
  _seq: 121 + index,
  _source: "server",
  _timelineRecord: true,
  _timelineUnitKey: `outer:${121 + index}:archive-older-${index}`,
  _historyPageLoadedFrom: "archive-cursor",
  _historyPageKey: "history:archive-cursor",
}));

function ArchiveTimelineProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>(archiveTail);
  const pendingRestoreRef = useRef<{
    anchor: NonNullable<ReturnType<typeof captureVisibleVirtualRowAnchor>>;
    resolve: () => void;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: restore anchor immediately after messages state updates
  useLayoutEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending || !scroller) return;
    pendingRestoreRef.current = null;
    void restoreVisibleVirtualRowAnchor(scroller, pending.anchor, () => false, undefined, (node, top) => {
      node.scrollTop = top;
    })
      .finally(pending.resolve);
  }, [messages, scroller]);
  const loadOlder = useCallback(async () => {
    const anchor = scroller ? captureVisibleVirtualRowAnchor(scroller) : null;
    window.__archiveTimeline.anchor = anchor ? { key: anchor.key, top: anchor.top } : null;
    window.__archiveTimeline.calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const anchored = scroller && anchor
      ? new Promise<void>((resolve) => {
        pendingRestoreRef.current = { anchor, resolve };
      })
      : Promise.resolve();
    setMessages((current) => {
      if (current[0]?.id === archiveOlder[0]?.id) return current;
      window.__archiveTimeline.mergedPages += 1;
      return mergeTimelineHistoryPage(current, archiveOlder);
    });
    await anchored;
  }, [scroller]);
  window.__archiveTimeline.messageCount = messages.length;
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="archive-timeline-scroll-probe"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable probe container needs focus for keyboard/scroll tests
      tabIndex={0}
    >
      <MessageList
        messages={messages}
        sending={false}
        archive={{
          hasMore: messages.length < 200,
          loading: false,
          error: false,
          onLoadOlder: loadOlder,
        }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="archive-one-page"
      />
    </div>
  );
}

type TimelineAnchorSnapshot = {
  following: boolean;
  key: string | null;
  top: number | null;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  paintCount: number;
  windowCount: number;
  spacerTop: number;
};

function bindTimelineAnchorApi(
  target: Window["__paintAnchor"] | Window["__estimateAnchor"],
  scroller: HTMLDivElement | null,
  stick: ReturnType<typeof createStickToBottomController>,
  onArmSticky?: () => void,
) {
  const snapshot = (): TimelineAnchorSnapshot => {
    if (!scroller) {
      return {
        following: stick.following.current,
        key: null,
        top: null,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        paintCount: 0,
        windowCount: 0,
        spacerTop: 0,
      };
    }
    const anchor = captureVisibleVirtualRowAnchor(scroller);
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>("[data-chat-virtual-key]"));
    const fallback = rows.at(-1);
    const fallbackKey = fallback?.getAttribute("data-chat-virtual-key") ?? null;
    const fallbackTop = fallback
      ? fallback.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      : null;
    const list = scroller.querySelector("[data-testid='timeline-short-list']");
    const spacer = scroller.querySelector("[data-testid='timeline-paint-spacer-top']");
    return {
      following: stick.following.current,
      key: anchor?.key ?? fallbackKey,
      top: anchor?.top ?? fallbackTop,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      paintCount: Number(list?.getAttribute("data-timeline-paint-count") ?? 0),
      windowCount: Number(list?.getAttribute("data-timeline-window-count") ?? 0),
      spacerTop: spacer instanceof HTMLElement ? spacer.getBoundingClientRect().height : 0,
    };
  };
  target.following = stick.following.current;
  target.armSticky = () => {
    if (!scroller) return;
    stick.reset();
    stick.scrollToBottom(scroller);
    stick.onScroll(scroller);
    target.following = stick.following.current;
    onArmSticky?.();
  };
  target.mark = () => stick.markUserIntent();
  target.userScrollBy = (delta: number) => {
    if (!scroller) return;
    stick.markUserIntent();
    scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
    // 真实用户滚动时主线程看到的 scrollTop 与 scroll 事件在同一渲染步同步更新;程序化写
    // scrollTop 则要等下一帧才派发 scroll 事件。若上一步画窗 setPaintRange 的 React commit
    // 恰好落在这个窗口(高负载下常见),MessageRenderer 的 span 校正会拿 scroll 事件里捕获的
    // 旧锚点把本步滚动整段回拨(T53 间歇 500px「跳动」)。同步派发一次 scroll 事件,让
    // 监听器立刻在新位置重捕锚点,与真实滚动的可观测顺序一致;随后浏览器原生事件在同位置
    // 重复捕获一次,无副作用。
    scroller.dispatchEvent(new Event("scroll"));
    stick.onScroll(scroller);
    target.following = stick.following.current;
  };
  target.snapshot = snapshot;
  target.rowTop = (key: string) => {
    if (!scroller) return null;
    const row = scroller.querySelector(`[data-chat-virtual-key="${key}"]`);
    if (!(row instanceof HTMLElement)) return null;
    return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  };
  if (typeof target.appendUserRow !== "function") {
    target.appendUserRow = () => "";
  }
  target.growAboveViewport = (deltaPx: number) => {
    if (!scroller) return false;
    const viewport = scroller.getBoundingClientRect();
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>("[data-chat-virtual-key]"));
    const above = rows.find((row) => row.getBoundingClientRect().bottom < viewport.top - 8);
    if (!above) return false;
    const anchor = captureVisibleVirtualRowAnchor(scroller);
    const current = above.getBoundingClientRect().height;
    above.style.minHeight = `${Math.max(current, 0) + deltaPx}px`;
    if (anchor) {
      correctToVisibleVirtualRowAnchor(scroller, anchor, (node, top) => stick.correctTo(node, top));
    }
    return true;
  };
}

function PaintWindowAnchorProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [, bumpPaint] = useState(0);
  const stick = useRef(createStickToBottomController()).current;
  const followBottomRef = useMemo(() => ({
    get current() {
      return stick.following.current;
    },
    set current(value: boolean) {
      stick.following.current = value;
    },
    scrollToBottom: stick.scrollToBottom,
    correctTo: stick.correctTo,
  }), [stick]);
  const [messages, setMessages] = useState<ChatMessage[]>(() => Array.from({ length: 180 }, (_, index) => ({
    id: `paint-row-${index}`,
    role: "user" as const,
    text: index % 2 === 0 ? "PAINT_SHORT" : "PAINT_TALL",
    ts: index,
    status: "sent" as const,
    _source: "server" as const,
    _timelineRecord: true,
    _timelineUnitKey: `outer:${index}:paint-${index % 2 === 0 ? "short" : "tall"}-${index}`,
  })));
  // T60:离底(unfollow)后模拟用户新发送 —— 与 App 乐观追加同形(local、sending)。修复前
  // selectPaintRange 的 hysteresis 保住旧 end,这条行只落到底部 spacer 里,滚动前不渲染。
  window.__paintAnchor.appendUserRow = (text: string) => {
    const index = messages.length;
    const key = `outer:${index}:paint-append-${index}`;
    setMessages((prev) => [
      ...prev,
      {
        id: `paint-append-${index}`,
        role: "user" as const,
        text,
        ts: index,
        status: "sending" as const,
        _source: "local" as const,
        _timelineRecord: true,
        _timelineUnitKey: key,
      },
    ]);
    return key;
  };
  bindTimelineAnchorApi(window.__paintAnchor, scroller, stick, () => {
    bumpPaint((value) => value + 1);
  });
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="paint-anchor-scroll-probe"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable probe container needs focus for keyboard/scroll tests
      tabIndex={0}
      onScroll={(event) => {
        stick.onScroll(event.currentTarget);
        window.__paintAnchor.following = stick.following.current;
      }}
      onWheel={() => stick.markUserIntent()}
      onTouchStart={() => stick.markUserIntent()}
      onPointerDown={() => stick.markUserIntent()}
    >
      <MessageList
        messages={messages}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="paint-anchor"
        followBottomRef={followBottomRef}
      />
    </div>
  );
}

function EstimateAnchorProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const stick = useRef(createStickToBottomController()).current;
  const followBottomRef = useMemo(() => ({
    get current() {
      return stick.following.current;
    },
    set current(value: boolean) {
      stick.following.current = value;
    },
    scrollToBottom: stick.scrollToBottom,
    correctTo: stick.correctTo,
  }), [stick]);
  const messages = useMemo<ChatMessage[]>(() => Array.from({ length: 40 }, (_, index) => ({
    id: `estimate-row-${index}`,
    role: "user" as const,
    text: "ESTIMATE_ROW",
    ts: index,
    status: "sent" as const,
    _source: "server" as const,
    _timelineRecord: true,
    _timelineUnitKey: `outer:${index}:estimate-${index}`,
  })), []);
  bindTimelineAnchorApi(window.__estimateAnchor, scroller, stick);
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="estimate-anchor-scroll-probe"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable probe container needs focus for keyboard/scroll tests
      tabIndex={0}
      onScroll={(event) => {
        stick.onScroll(event.currentTarget);
        window.__estimateAnchor.following = stick.following.current;
      }}
      onWheel={() => stick.markUserIntent()}
      onTouchStart={() => stick.markUserIntent()}
      onPointerDown={() => stick.markUserIntent()}
    >
      <MessageList
        messages={messages}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration="estimate-anchor"
        followBottomRef={followBottomRef}
      />
    </div>
  );
}

export function mountScrollAndAnchorProbes(): void {
  createRoot(document.getElementById("timeline-scroll-root")!).render(
    <StrictMode><ScrollTimelineProbe /></StrictMode>,
  );

  createRoot(document.getElementById("timeline-archive-root")!).render(
    <StrictMode><ArchiveTimelineProbe /></StrictMode>,
  );


  let paintProbesMounted = false;
  window.__mountPaintProbes = () => {
    if (paintProbesMounted) return;
    paintProbesMounted = true;
    createRoot(document.getElementById("timeline-paint-anchor-root")!).render(
      <StrictMode><PaintWindowAnchorProbe /></StrictMode>,
    );
    createRoot(document.getElementById("timeline-estimate-anchor-root")!).render(
      <StrictMode><EstimateAnchorProbe /></StrictMode>,
    );
  };

}
