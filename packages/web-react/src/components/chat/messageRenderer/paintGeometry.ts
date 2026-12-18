import {
  captureVisibleVirtualRowAnchor,
  correctToVisibleVirtualRowAnchor,
  type VisibleVirtualRowAnchor,
} from "../../../lib/chat/archivePaging";
import { rowHeightEstimatePx } from "../../../lib/chat/timelinePaint";
import type { FollowBottomControllerRef } from "./types";

export type ExpandSnapshot = {
  height: number;
  top: number;
  anchor: VisibleVirtualRowAnchor | null;
};

export type PaintGeometry = ReturnType<typeof createPaintGeometry>;

/** One coordinate system for the render path and the rAF range selector.
 * Learning a row's height must not reprice every unknown row above it. */
export function createPaintGeometry(cache: Map<string, number>) {
  const estimatePx = rowHeightEstimatePx(cache);
  let offset = 0;
  let list: HTMLElement | null = null;
  const logicalTop = (el: HTMLElement) => el.scrollTop - (list?.isConnected ? offset : 0);

  // A long uninterrupted gesture can reach the very first row before
  // rebasing. Don't expose unused space above the start of the transcript.
  const clampStart = (el: HTMLElement) => {
    if (!list || offset <= 0 || el.scrollTop >= offset) return;
    offset = Math.max(0, el.scrollTop);
    list.style.marginBlockStart = `${offset}px`;
  };

  const preserve = (el: HTMLElement, anchor: VisibleVirtualRowAnchor, follow: FollowBottomControllerRef) => {
    if (!follow.isInteracting?.()) {
      if (follow.correctTo) correctToVisibleVirtualRowAnchor(el, anchor, follow.correctTo);
      return;
    }
    // The compositor owns scrollTop. Absorb only layout displacement in
    // the unpainted prefix; subtract any native motion since capture.
    const root = el.querySelector<HTMLElement>('[data-testid="timeline-short-list"]');
    if (!root) return;
    const row = Array.from(el.querySelectorAll<HTMLElement>("[data-chat-virtual-key]"))
      .find((item) => item.dataset.chatVirtualKey === anchor.key);
    if (!row) return;
    const target = el.getBoundingClientRect().top + anchor.scrollTop + anchor.top;
    const displacement = () => row.getBoundingClientRect().top + el.scrollTop - target;
    const delta = displacement();
    if (Math.abs(delta) <= 0.5) return;
    // The origin belongs to the list, not its first spacer: the spacer
    // unmounts as soon as the virtual range includes index zero.
    const previous = list === root ? offset : 0;
    offset = previous - delta;
    list = root;
    root.style.marginBlockStart = `${offset}px`;
    // Crossing zero can collapse a margin with the sticky top fade.
    if (Math.sign(previous) !== Math.sign(offset)) {
      offset -= displacement();
      root.style.marginBlockStart = `${offset}px`;
    }
  };

  const clear = () => {
    list?.style.removeProperty("margin-block-start");
    list = null;
    offset = 0;
  };

  const settle = (el: HTMLElement, follow: FollowBottomControllerRef) => {
    if (!list) return;
    // Rebase around what is on screen NOW, never a pre-gesture anchor.
    const anchor = el.contains(list) ? captureVisibleVirtualRowAnchor(el) : null;
    clear();
    if (follow.current) follow.scrollToBottom?.(el);
    else if (anchor && follow.correctTo) correctToVisibleVirtualRowAnchor(el, anchor, follow.correctTo);
  };

  return { estimatePx, logicalTop, clampStart, preserve, settle, clear };
}
