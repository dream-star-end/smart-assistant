/** Near-bottom sticky follow for the ordinary-DOM transcript scroller. */

export const STICK_TO_BOTTOM_PX = 80;
/** Wheel fence safety release: no wheel/scroll event for this long ends the
 * gesture when `scrollend` did not fire (edge wheel, Safari). Longer than one
 * smooth-scroll / trackpad-inertia frame gap, shorter than a perceptible pause. */
export const WHEEL_FENCE_QUIET_MS = 200;
const WRITE_TOLERANCE_PX = 1;

export type StickScroller = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

function distanceFromBottomValues(scrollTop: number, scrollHeight: number, clientHeight: number): number {
  return scrollHeight - scrollTop - clientHeight;
}

function maxScrollTopValues(scrollHeight: number, clientHeight: number): number {
  return Math.max(0, scrollHeight - clientHeight);
}

function distanceFromBottom(el: StickScroller): number {
  return distanceFromBottomValues(el.scrollTop, el.scrollHeight, el.clientHeight);
}

function maxScrollTop(el: StickScroller): number {
  return maxScrollTopValues(el.scrollHeight, el.clientHeight);
}

export function isNearBottom(el: StickScroller, px: number = STICK_TO_BOTTOM_PX): boolean {
  return distanceFromBottom(el) < px;
}

/**
 * Single-writer stick-to-bottom.
 *
 * The controller is the only programmatic writer of `scrollTop`. Correctness
 * comes from check-before-write against the last value we wrote (clamped when
 * `scrollHeight` shrinks). Wheel/touch marks only suspend writes to hide jitter;
 * they are not the leave/re-follow source, and there is no gesture timer.
 *
 * Re-follow only when a scroll event shows `scrollTop` increased relative to the
 * last observation and the viewport is within 80px of the bottom. A shrink-clamp
 * that lands near the bottom is not re-follow.
 *
 * A transient input mark guards the next scroll event. A direct manipulation
 * (touch drag or a held scrollbar thumb) survives every intermediate scroll
 * event until release and blocks both bottom pinning and viewport corrections.
 * A marked user scroll leaves as soon as `current < expected`; the 1px write
 * tolerance is only for unmarked clamp / subpixel noise.
 *
 * Wheel / trackpad scrolling and touch momentum have no press-and-release
 * pair, so they get their own fence: `beginWheelFence` on input, released by
 * the host once the user has been idle and the scroller is at rest (see
 * wheelFence.ts). The compositor owns `scrollTop` while such a sequence is in
 * flight; a main-thread `correctTo` there overwrites progress the compositor
 * already made and reads as a stutter-snap toward the bottom.
 *
 * Corrections blocked by either fence are dropped, not deferred. The user has
 * already scrolled with any layout shift; re-aligning to a stale anchor after
 * the gesture would be a second, visible jump. Anchors are recaptured on every
 * scroll, so nothing stale accumulates.
 */
export function createStickToBottomController() {
  const following = { current: true };
  const writeSuspended = { current: false };
  const directManipulation = { current: false };
  const wheelFence = { current: false };
  const lastWrittenTop = { current: null as number | null };
  const lastObservedTop = { current: null as number | null };

  const fenced = () => directManipulation.current || wheelFence.current;

  const idleListeners = new Set<() => void>();
  const onInputIdle = (listener: () => void) => {
    idleListeners.add(listener);
    return () => { idleListeners.delete(listener); };
  };
  const notifyIdle = () => {
    if (!fenced()) for (const listener of idleListeners) listener();
  };

  const expectedWrittenTopFromMax = (maxTop: number): number | null => {
    if (lastWrittenTop.current === null) return null;
    return Math.min(lastWrittenTop.current, maxTop);
  };

  const recordWrite = (el: StickScroller) => {
    const writtenTop = el.scrollTop;
    lastWrittenTop.current = writtenTop;
    lastObservedTop.current = writtenTop;
  };

  const userMovedAboveWriteFromSnapshot = (scrollTop: number, maxTop: number): boolean => {
    const expected = expectedWrittenTopFromMax(maxTop);
    if (expected === null) return false;
    return scrollTop < expected - WRITE_TOLERANCE_PX;
  };

  const reset = () => {
    following.current = true;
    writeSuspended.current = false;
    directManipulation.current = false;
    wheelFence.current = false;
    lastWrittenTop.current = null;
    lastObservedTop.current = null;
  };

  const markUserIntent = () => {
    writeSuspended.current = true;
  };

  const releaseUserIntent = () => {
    writeSuspended.current = false;
  };

  const beginDirectManipulation = () => {
    directManipulation.current = true;
  };

  const endDirectManipulation = () => {
    if (!directManipulation.current) return;
    directManipulation.current = false;
    notifyIdle();
  };

  const beginWheelFence = () => {
    wheelFence.current = true;
  };

  const endWheelFence = () => {
    wheelFence.current = false;
    // The fence releases only once the user has been idle for the quiet window
    // and the scroller is at rest. A transient input mark still standing here
    // was never consumed by a scroll event — a wheel tick delivered at the
    // bottom boundary, or a key that did not scroll — and would otherwise keep
    // bottom pinning suspended until some unrelated scroll event clears it
    // (stream stops following right after the user wheels back to the bottom).
    writeSuspended.current = false;
    notifyIdle();
  };

  const scrollToBottom = (el: StickScroller) => {
    if (!following.current || writeSuspended.current || fenced()) return;
    const scrollTop = el.scrollTop;
    const scrollHeight = el.scrollHeight;
    const clientHeight = el.clientHeight;
    const maxTop = maxScrollTopValues(scrollHeight, clientHeight);
    if (userMovedAboveWriteFromSnapshot(scrollTop, maxTop)) {
      following.current = false;
      return;
    }
    if (scrollTop !== maxTop) {
      el.scrollTop = maxTop;
      recordWrite(el);
    } else {
      lastWrittenTop.current = scrollTop;
      lastObservedTop.current = scrollTop;
    }
  };

  // An explicit user command is not an automatic pin. It supersedes the old
  // upward gesture (including touchend's momentum fence) and its write baseline.
  // Keep scrollToBottom/correctTo guarded; only this command may reset intent.
  const jumpToBottom = (el: StickScroller) => {
    const interrupted = fenced();
    reset();
    const scrollTop = el.scrollTop;
    const maxTop = maxScrollTopValues(el.scrollHeight, el.clientHeight);
    if (scrollTop !== maxTop) {
      el.scrollTop = maxTop;
      recordWrite(el);
    } else {
      lastWrittenTop.current = scrollTop;
      lastObservedTop.current = scrollTop;
    }
    if (interrupted) notifyIdle();
  };

  const correctTo = (el: StickScroller, nextTop: number) => {
    // The user owns scrollTop right now; the anchor is recaptured on the next
    // scroll event, so this correction is simply not needed. A transient input
    // mark (keyboard / first wheel tick before the fence attaches) counts too:
    // a correction there would overwrite the user's move and, through
    // recordWrite, also erase the baseline that lets onScroll detect the leave.
    if (fenced() || writeSuspended.current) return;
    el.scrollTop = nextTop;
    recordWrite(el);
  };

  const onScroll = (el: StickScroller) => {
    const hadUserIntent = writeSuspended.current || fenced();
    writeSuspended.current = false;
    const current = el.scrollTop;
    const scrollHeight = el.scrollHeight;
    const clientHeight = el.clientHeight;
    const maxTop = maxScrollTopValues(scrollHeight, clientHeight);
    const nearBottom = distanceFromBottomValues(current, scrollHeight, clientHeight) < STICK_TO_BOTTOM_PX;
    const prevObserved = lastObservedTop.current;
    const expected = expectedWrittenTopFromMax(maxTop);
    const leaveTolerance = hadUserIntent ? 0 : WRITE_TOLERANCE_PX;

    // Browser clamped our last position after maxScrollTop dropped (content
    // shrank, or a bottom HUD / banner / soft keyboard collapsed and the
    // viewport grew). That is not a user leave, and landing near the new
    // bottom is not a re-follow.
    //
    // A marked user gesture must never be mistaken for that clamp. The user's
    // scroll-up and the viewport growth can land in the same scroll event; the
    // clamp shape (scrollTop == new max) is then a coincidence, and swallowing
    // it here leaves `following` true so the next stream pin snaps the viewport
    // back to the bottom. With intent present the user owns the position and
    // the zero-tolerance leave check below decides.
    if (
      !hadUserIntent &&
      prevObserved !== null &&
      maxTop < prevObserved - WRITE_TOLERANCE_PX &&
      Math.abs(current - maxTop) <= WRITE_TOLERANCE_PX
    ) {
      lastObservedTop.current = current;
      if (lastWrittenTop.current !== null) {
        lastWrittenTop.current = Math.min(lastWrittenTop.current, current);
      }
      return;
    }

    if (expected !== null && current < expected - leaveTolerance) {
      following.current = false;
    } else if (prevObserved !== null && current < prevObserved - leaveTolerance) {
      following.current = false;
    } else if (
      prevObserved !== null &&
      current > prevObserved + WRITE_TOLERANCE_PX &&
      nearBottom
    ) {
      following.current = true;
    } else if (expected === null && prevObserved === null && !nearBottom) {
      following.current = false;
    }

    lastObservedTop.current = current;
  };

  const canRestick = {
    isInteracting: fenced,
    onInputIdle,
    get current() {
      return following.current &&
        !writeSuspended.current &&
        !fenced();
    },
    set current(value: boolean) {
      following.current = value;
    },
    scrollToBottom,
    jumpToBottom,
    correctTo,
  };

  return {
    following,
    canRestick,
    gesture: writeSuspended,
    reset,
    markUserIntent,
    releaseUserIntent,
    directManipulation,
    beginDirectManipulation,
    endDirectManipulation,
    wheelFence,
    beginWheelFence,
    endWheelFence,
    scrollToBottom,
    jumpToBottom,
    correctTo,
    onScroll,
  };
}

export type StickToBottomController = ReturnType<typeof createStickToBottomController>;

/**
 * Controlled one-shot bottom snap for isolated or read-only scrollers outside
 * the main chat `StickToBottomController`, keeping all programmatic `scrollTop`
 * writes centralized in this single-writer module.
 */
export function snapScrollToBottomOnce(el: HTMLElement | null): void {
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

/**
 * Controlled programmatic scroll offset write for isolated sub-scrollers
 * (e.g. delegate process list, swarm board drawer, quick-ask window).
 */
export function scrollContainerTo(el: HTMLElement | null, top: number): void {
  if (!el) return;
  el.scrollTop = Number.isFinite(top) ? Math.max(0, top) : 0;
}
