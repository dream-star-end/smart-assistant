import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { captureVisibleVirtualRowAnchor, type VisibleVirtualRowAnchor } from "../../../lib/chat/archivePaging";
import { cn } from "../../../lib/utils";
import {
  escapeFindSelector,
  FIND_ALIGN_BUDGET_MS,
  FIND_ALIGN_STABLE_FRAMES,
  type FindPinState,
  type FollowBottomControllerRef,
  type RenderItem,
  renderItemKey,
} from "./types";

/** 右缘静默目录导览触发门槛：至少 3 轮（或 3 个章节/消息锚点）。 */
export const OUTLINE_MIN_ANCHORS = 3;
/**
 * 仅当主聊天滚动容器实际宽度 ≥ 880px 时显示右缘刻度导览：
 * 正文列 `max-w-3xl`（768px）居中后左右各留 ≥ 56px 呼吸边距；
 * 窄屏或 1280px/1440px 三栏空间不足时自动隐藏，绝不遮挡正文。
 */
export const OUTLINE_RAIL_MIN_SCROLLER_WIDTH = 880;
const OUTLINE_MAX_VISIBLE_TICKS = 24;
const OUTLINE_JUMP_TOP_OFFSET_PX = 16;

export type OutlineAnchor = {
  id: string;
  renderIndex: number;
  renderKey: string;
  kind: "turn" | "heading";
  /** 1-based display index inside the outline rail. */
  ordinal: number;
  /** Optional 0-based index among h1/h2/h3 inside the target row. */
  headingIndex?: number;
  label: string;
};

export type OutlinePinState = FindPinState & {
  headingIndex?: number;
};

export function hasEnoughRoomForOutlineRail(scrollerWidth: number): boolean {
  return Number.isFinite(scrollerWidth) && scrollerWidth >= OUTLINE_RAIL_MIN_SCROLLER_WIDTH;
}

/** 提取每轮首句 / 标题摘要，剥离围栏代码与常见 Markdown 符号。 */
export function summarizeOutlineSentence(raw: string | undefined, maxLen = 40): string {
  if (!raw) return "";
  const lines = raw.split(/\r?\n/);
  let inFence = false;
  let candidate = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    const cleaned = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/[*_~]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) {
      candidate = cleaned;
      break;
    }
  }
  if (!candidate) return "";
  // 优先截取到首个句末标点，保持目录行短促易扫。
  const sentenceEnd = candidate.search(/[。！？!?]/);
  const firstSentence =
    sentenceEnd >= 4 && sentenceEnd < maxLen ? candidate.slice(0, sentenceEnd + 1) : candidate;
  if (firstSentence.length <= maxLen) return firstSentence;
  return `${firstSentence.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function extractMarkdownHeadings(text: string): string[] {
  const headings: string[] = [];
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,3}\s+(.+)$/.exec(trimmed);
    if (!m) continue;
    const label = summarizeOutlineSentence(m[1], 40);
    if (label) headings.push(label);
  }
  return headings;
}

/**
 * 从时间线渲染项提取目录锚点：
 * - 会话 ≥ 3 轮时，按用户回合提取每轮首句摘要；
 * - 会话 < 3 轮但存在 ≥ 3 个回合 + Markdown 标题锚点时，合并提取章节目录；
 * - 不足 3 个锚点返回空数组（静默隐藏）。
 */
export function extractOutlineAnchors(renderItems: readonly RenderItem[]): OutlineAnchor[] {
  const turns: Omit<OutlineAnchor, "ordinal">[] = [];

  for (let renderIndex = 0; renderIndex < renderItems.length; renderIndex += 1) {
    const item = renderItems[renderIndex];
    if (!item || item.kind !== "single") continue;
    const m = item.m;
    if (m.role !== "user" || m.status === "queued") continue;
    const key = renderItemKey(item);
    const label = summarizeOutlineSentence(m.text) || `第 ${turns.length + 1} 轮`;
    turns.push({
      id: key,
      renderIndex,
      renderKey: key,
      kind: "turn",
      label,
    });
  }

  if (turns.length >= OUTLINE_MIN_ANCHORS) {
    return turns.map((item, idx) => ({ ...item, ordinal: idx + 1 }));
  }

  const combined: Omit<OutlineAnchor, "ordinal">[] = [];
  let turnOrdinal = 0;
  for (let renderIndex = 0; renderIndex < renderItems.length; renderIndex += 1) {
    const item = renderItems[renderIndex];
    if (!item || item.kind !== "single") continue;
    const m = item.m;
    const key = renderItemKey(item);
    if (m.role === "user" && m.status !== "queued") {
      const anchor = turns[turnOrdinal++];
      if (anchor) combined.push(anchor);
    } else if (m.role === "assistant" && typeof m.text === "string" && m.text.includes("#")) {
      const headings = extractMarkdownHeadings(m.text);
      for (let hIdx = 0; hIdx < headings.length; hIdx += 1) {
        combined.push({
          id: `${key}:h:${hIdx}`,
          renderIndex,
          renderKey: key,
          kind: "heading",
          headingIndex: hIdx,
          label: headings[hIdx]!,
        });
      }
    }
  }

  const chosen = combined.length >= OUTLINE_MIN_ANCHORS ? combined : [];
  return chosen.map((item, idx) => ({ ...item, ordinal: idx + 1 }));
}

function outlineAnchorsSignature(anchors: readonly OutlineAnchor[]): string {
  if (anchors.length === 0) return "";
  let sig = `${anchors.length}`;
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i]!;
    sig += `\u001f${a.id}|${a.label}|${a.kind}|${a.renderKey}|${a.renderIndex}|${a.headingIndex ?? ""}`;
  }
  return sig;
}

type OutlineCache = {
  sig: string;
  anchors: OutlineAnchor[];
  turnTexts?: readonly (string | undefined)[];
};

// Once only user turns contribute, assistant deltas cannot change the outline
// unless they shift a turn's position. Compare values, not mutable message refs.
function sameTurnOutline(items: readonly RenderItem[], { turnTexts, anchors }: OutlineCache): boolean {
  if (!turnTexts) return false;
  let turn = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item?.kind !== "single" || item.m.role !== "user" || item.m.status === "queued") continue;
    const anchor = anchors[turn];
    if (anchor?.renderIndex !== i || item.m.text !== turnTexts[turn] || renderItemKey(item) !== anchor.renderKey) {
      return false;
    }
    turn += 1;
  }
  return turn === anchors.length;
}

/** 用轻量签名稳定锚点数组引用：流式正文追加未产生新回合/标题变化时复用上次引用。 */
export function useStableOutlineAnchors(renderItems: readonly RenderItem[]): readonly OutlineAnchor[] {
  const cacheRef = useRef<OutlineCache | null>(null);
  return useMemo(() => {
    const cached = cacheRef.current;
    if (cached && sameTurnOutline(renderItems, cached)) return cached.anchors;
    const next = extractOutlineAnchors(renderItems);
    const sig = outlineAnchorsSignature(next);
    const anchors = cached?.sig === sig ? cached.anchors : next;
    // Refresh even if an edit kept the same first sentence. Short sessions
    // still need the heading scan, including when the last outline was empty.
    const turnTexts = next.length >= OUTLINE_MIN_ANCHORS && next.every((a) => a.kind === "turn")
      ? next.map(({ renderIndex }) => {
          const item = renderItems[renderIndex];
          return item?.kind === "single" ? item.m.text : undefined;
        })
      : undefined;
    cacheRef.current = { sig, anchors, turnTexts };
    return anchors;
  }, [renderItems]);
}

function resolveAnchorElement(
  scroller: HTMLElement,
  pin: Pick<OutlinePinState, "renderKey" | "headingIndex">,
): HTMLElement | null {
  const row = scroller.querySelector(`[data-chat-virtual-key="${escapeFindSelector(pin.renderKey)}"]`);
  return resolveRowTarget(row, pin.headingIndex);
}

function resolveRowTarget(
  row: Element | null | undefined,
  headingIndex: number | undefined,
  frameHeadings?: Map<HTMLElement, NodeListOf<Element>>,
): HTMLElement | null {
  if (!(row instanceof HTMLElement)) return null;
  if (headingIndex !== undefined) {
    let headings = frameHeadings?.get(row);
    if (!headings) {
      headings = row.querySelectorAll("h1, h2, h3");
      frameHeadings?.set(row, headings);
    }
    const target = headings[headingIndex];
    if (target instanceof HTMLElement) return target;
  }
  return row;
}

function targetTopForElement(scroller: HTMLElement, el: HTMLElement): number {
  const viewRect = scroller.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  return Math.max(0, scroller.scrollTop + (elRect.top - viewRect.top) - OUTLINE_JUMP_TOP_OFFSET_PX);
}

function isAnchorAligned(scroller: HTMLElement, el: HTMLElement): boolean {
  const viewRect = scroller.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const desiredTop = viewRect.top + OUTLINE_JUMP_TOP_OFFSET_PX;
  return elRect.height > 0 && Math.abs(elRect.top - desiredTop) <= 8;
}

export type OutlineJumpState = {
  outlinePin: OutlinePinState | null;
  outlinePinRef: MutableRefObject<OutlinePinState | null>;
  cancelOutlineJump: () => void;
  jumpToOutlineAnchor: (
    anchor: OutlineAnchor,
    windowStart: number,
    revealRenderIndex: (targetIndex: number) => void,
  ) => void;
};

/**
 * 严格遵循 UI-SCROLL-SINGLE-WRITER：所有章节跳转仅调用 `followBottomRef.correctTo`，
 * 不直接写入 `.scrollTop` / `.scrollTo` / `.scrollIntoView`。支持已挂载行即时定位与
 * 虚拟窗口外历史行的自动展开对齐，用户滚轮/触控手势立即中止。
 */
export function useOutlineJumpState(params: {
  sessionId: string | undefined;
  scrollParent: HTMLElement | null | undefined;
  followBottomRef: FollowBottomControllerRef | undefined;
  windowVersion: number;
  lastViewportAnchorRef: MutableRefObject<VisibleVirtualRowAnchor | null>;
}): OutlineJumpState {
  const { sessionId, scrollParent, followBottomRef, windowVersion, lastViewportAnchorRef } = params;
  const [outlinePin, setOutlinePin] = useState<OutlinePinState | null>(null);
  const outlinePinRef = useRef<OutlinePinState | null>(null);
  outlinePinRef.current = outlinePin;
  const outlineGenRef = useRef(0);

  const cancelOutlineJump = useCallback(() => {
    outlineGenRef.current += 1;
    outlinePinRef.current = null;
    setOutlinePin((prev) => (prev ? null : prev));
  }, []);

  useLayoutEffect(() => {
    cancelOutlineJump();
  }, [sessionId, cancelOutlineJump]);

  useEffect(() => {
    const scroller = scrollParent;
    if (!scroller) return;
    const onGesture = () => {
      if (outlinePinRef.current) cancelOutlineJump();
    };
    scroller.addEventListener("wheel", onGesture, { passive: true });
    scroller.addEventListener("touchmove", onGesture, { passive: true });
    return () => {
      scroller.removeEventListener("wheel", onGesture);
      scroller.removeEventListener("touchmove", onGesture);
    };
  }, [scrollParent, cancelOutlineJump]);

  useLayoutEffect(() => {
    void windowVersion;
    const pin = outlinePin;
    const scroller = scrollParent;
    const follow = followBottomRef;
    if (!pin || !scroller || !follow) return;
    const gen = pin.gen;
    let frame = 0;
    let stable = 0;
    const started = typeof performance !== "undefined" ? performance.now() : Date.now();
    const clearIfCurrent = () => {
      if (outlineGenRef.current !== gen) return;
      outlinePinRef.current = null;
      setOutlinePin((prev) => (prev && prev.gen === gen ? null : prev));
    };
    const tick = () => {
      frame = 0;
      if (outlineGenRef.current !== gen || outlinePinRef.current?.gen !== gen) return;
      const el = resolveAnchorElement(scroller, pin);
      if (el) {
        follow.correctTo?.(scroller, targetTopForElement(scroller, el));
        if (outlineGenRef.current !== gen) return;
        stable = isAnchorAligned(scroller, el) ? stable + 1 : 0;
        if (stable >= FIND_ALIGN_STABLE_FRAMES) {
          lastViewportAnchorRef.current = captureVisibleVirtualRowAnchor(scroller);
          clearIfCurrent();
          return;
        }
      } else {
        stable = 0;
      }
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (now - started > FIND_ALIGN_BUDGET_MS) {
        clearIfCurrent();
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      if (frame) cancelAnimationFrame(frame);
    };
  }, [outlinePin, scrollParent, followBottomRef, windowVersion, lastViewportAnchorRef]);

  const jumpToOutlineAnchor = useCallback(
    (
      anchor: OutlineAnchor,
      windowStart: number,
      revealRenderIndex: (targetIndex: number) => void,
    ) => {
      if (!scrollParent || !followBottomRef) return;
      const gen = outlineGenRef.current + 1;
      outlineGenRef.current = gen;
      followBottomRef.current = false;
      followBottomRef.releaseUserIntent?.();
      if (anchor.renderIndex < windowStart) {
        revealRenderIndex(anchor.renderIndex);
      }
      const pin: OutlinePinState = {
        gen,
        renderIndex: anchor.renderIndex,
        renderKey: anchor.renderKey,
        headingIndex: anchor.headingIndex,
      };
      outlinePinRef.current = pin;
      setOutlinePin(pin);
      const el = resolveAnchorElement(scrollParent, pin);
      if (el) {
        followBottomRef.correctTo?.(scrollParent, targetTopForElement(scrollParent, el));
        lastViewportAnchorRef.current = captureVisibleVirtualRowAnchor(scrollParent);
      }
    },
    [scrollParent, followBottomRef, lastViewportAnchorRef],
  );

  return { outlinePin, outlinePinRef, cancelOutlineJump, jumpToOutlineAnchor };
}

function useScrollerHasOutlineRoom(scrollParent: HTMLElement | null | undefined): boolean {
  const [hasRoom, setHasRoom] = useState(() =>
    scrollParent ? hasEnoughRoomForOutlineRail(scrollParent.clientWidth) : false,
  );

  useEffect(() => {
    const el = scrollParent;
    if (!el) {
      setHasRoom(false);
      return;
    }
    const measure = () => setHasRoom(hasEnoughRoomForOutlineRail(el.clientWidth));
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener("resize", measure, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [scrollParent]);

  return hasRoom;
}

function useActiveOutlineAnchorId(
  scrollParent: HTMLElement | null | undefined,
  anchors: readonly OutlineAnchor[],
  enabled: boolean,
): [string | null, Dispatch<SetStateAction<string | null>>] {
  const [activeId, setActiveId] = useState<string | null>(() => anchors.at(-1)?.id ?? null);

  useEffect(() => {
    if (!enabled || !scrollParent || anchors.length === 0) return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      const viewTop = scrollParent.getBoundingClientRect().top + 96;
      // A scroll frame can cover hundreds of off-window anchors. Scan the
      // mounted window once and discard the index before the next frame:
      // virtual rows and streaming headings may have changed by then.
      const rows = new Map<string, Element>();
      for (const row of scrollParent.querySelectorAll("[data-chat-virtual-key]")) {
        const key = row.getAttribute("data-chat-virtual-key");
        if (key !== null && !rows.has(key)) rows.set(key, row);
      }
      const headings = new Map<HTMLElement, NodeListOf<Element>>();
      let current: string | null = null;
      for (const anchor of anchors) {
        const el = resolveRowTarget(rows.get(anchor.renderKey), anchor.headingIndex, headings);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= viewTop) {
          current = anchor.id;
        } else if (current === null) {
          current = anchor.id;
          break;
        }
      }
      if (current) setActiveId(current);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(sync);
    };
    schedule();
    scrollParent.addEventListener("scroll", schedule, { passive: true });
    return () => {
      scrollParent.removeEventListener("scroll", schedule);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [scrollParent, anchors, enabled]);

  return [activeId, setActiveId];
}

function sampleTicks(anchors: readonly OutlineAnchor[]): OutlineAnchor[] {
  if (anchors.length <= OUTLINE_MAX_VISIBLE_TICKS) return [...anchors];
  const sampled: OutlineAnchor[] = [];
  const step = (anchors.length - 1) / (OUTLINE_MAX_VISIBLE_TICKS - 1);
  for (let i = 0; i < OUTLINE_MAX_VISIBLE_TICKS; i += 1) {
    const idx = Math.round(i * step);
    const item = anchors[idx];
    if (item) sampled.push(item);
  }
  return sampled;
}

function formatOrdinal(n: number): string {
  return String(n).padStart(2, "0");
}

const NO_OUTLINE_ITEMS: readonly RenderItem[] = [];

export const QuietOutlineRail = memo(function QuietOutlineRail({
  renderItems,
  scrollParent,
  onJumpToAnchor,
}: {
  renderItems: readonly RenderItem[];
  scrollParent: HTMLElement | null | undefined;
  onJumpToAnchor: (anchor: OutlineAnchor) => void;
}) {
  const hasRoom = useScrollerHasOutlineRoom(scrollParent);
  const anchors = useStableOutlineAnchors(hasRoom ? renderItems : NO_OUTLINE_ITEMS);
  return (
    <OutlineControls anchors={anchors} scrollParent={scrollParent} onJumpToAnchor={onJumpToAnchor} />
  );
});

// Body-only stream updates keep the same anchors and callback. In particular,
// an expanded directory need not rebuild every button on each text delta.
const OutlineControls = memo(function OutlineControls({
  anchors, scrollParent, onJumpToAnchor,
}: {
  anchors: readonly OutlineAnchor[];
  scrollParent: HTMLElement | null | undefined;
  onJumpToAnchor: (anchor: OutlineAnchor) => void;
}) {
  const visible = anchors.length >= OUTLINE_MIN_ANCHORS;
  const [activeId, setActiveId] = useActiveOutlineAnchorId(scrollParent, anchors, visible);
  const [expanded, setExpanded] = useState(false);
  const navRef = useRef<HTMLElement>(null);

  if (!visible) return null;

  const ticks = sampleTicks(anchors);
  const resolvedActiveId =
    activeId && anchors.some((a) => a.id === activeId) ? activeId : (anchors.at(-1)?.id ?? null);
  const turnOnly = anchors.every((a) => a.kind === "turn");

  const handleSelect = (anchor: OutlineAnchor) => {
    setActiveId(anchor.id);
    onJumpToAnchor(anchor);
  };

  return (
    <div
      data-testid="quiet-outline-dock"
      className="pointer-events-none sticky top-1/2 z-[var(--z-sticky)] h-0 overflow-visible"
    >
      <nav
        ref={navRef}
        aria-label="对话目录导览"
        data-testid="quiet-outline-rail"
        data-expanded={expanded ? "true" : "false"}
        onMouseEnter={() => setExpanded(true)}
        onMouseLeave={() => setExpanded(false)}
        onFocus={() => setExpanded(true)}
        onBlur={(e) => {
          const next = e.relatedTarget;
          if (!(next instanceof Node) || !navRef.current?.contains(next)) {
            setExpanded(false);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            setExpanded(false);
          }
        }}
        className="pointer-events-auto absolute right-3 top-0 -translate-y-1/2"
      >
        <button
          type="button"
          aria-label="展开对话目录导览"
          aria-expanded={expanded}
          data-testid="quiet-outline-trigger"
          onClick={() => setExpanded((v) => !v)}
          className={cn(
            "flex flex-col items-end gap-1.5 rounded-lg px-2 py-2.5 outline-none transition-opacity duration-150 focus-visible:ring-2 focus-visible:ring-ring",
            expanded ? "opacity-0" : "opacity-75 hover:opacity-100",
          )}
        >
          {ticks.map((tick) => {
            const isActive = tick.id === resolvedActiveId;
            return (
              <span
                key={tick.id}
                aria-hidden="true"
                data-active={isActive ? "true" : undefined}
                className={cn(
                  "block h-0.5 rounded-xs transition-all duration-150",
                  isActive ? "w-4 bg-accent" : "w-2.5 bg-border-strong",
                )}
              />
            );
          })}
        </button>

        {expanded && (
          <div
            data-testid="quiet-outline-popover"
            className="oc-surface-popover absolute right-0 top-1/2 flex max-h-[min(60vh,24rem)] w-60 -translate-y-1/2 flex-col rounded-xl bg-elevated/95 p-1.5 backdrop-blur-md"
          >
            <div className="flex items-center justify-between px-2 py-1 text-micro font-medium text-faint">
              <span>对话目录</span>
              <span className="font-mono tabular-nums">
                {anchors.length} {turnOnly ? "轮" : "节"}
              </span>
            </div>
            <ol className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto [scrollbar-width:thin]">
              {anchors.map((anchor) => {
                const isActive = anchor.id === resolvedActiveId;
                return (
                  <li key={anchor.id}>
                    <button
                      type="button"
                      data-testid="quiet-outline-item"
                      data-anchor-id={anchor.id}
                      aria-current={isActive ? "location" : undefined}
                      onClick={() => handleSelect(anchor)}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                        isActive
                          ? "bg-accent-soft text-fg font-medium"
                          : "text-muted hover:bg-hover hover:text-fg",
                        anchor.kind === "heading" && "pl-4",
                      )}
                    >
                      <span
                        className={cn(
                          "shrink-0 font-mono text-micro tabular-nums",
                          isActive ? "text-accent" : "text-faint",
                        )}
                      >
                        {formatOrdinal(anchor.ordinal)}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{anchor.label}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        )}
      </nav>
    </div>
  );
});
