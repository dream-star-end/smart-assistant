import {
  type KeyboardEvent,
  type MutableRefObject,
  type PointerEvent,
  type WheelEvent,
  useRef,
  useState,
} from "react";
import type { Platform } from "./harmonyVideo";
import {
  type DeviceKey,
  LONG_PRESS_DELAY_MS,
  type SimulatorSession,
  type TapRipple,
  WHEEL_THROTTLE_MS,
  computeWheelSwipe,
  pointerToDevicePoint,
} from "./simulatorHelpers";

type CommandFn = (
  op: "enable" | "disable" | "tap" | "swipe" | "longpress" | "back" | "text" | "key",
  payload?: { points?: number[]; seq?: number; text?: string; key?: DeviceKey },
) => Promise<boolean>;

type Params = {
  platform: Platform;
  width: number;
  height: number;
  touch: boolean;
  expanded: boolean;
  jobRef: MutableRefObject<SimulatorSession | null>;
  mountedRef: MutableRefObject<boolean>;
  command: CommandFn;
};

export function clearLongPressTimer(s: SimulatorSession | null) {
  if (s?.longPressTimer !== undefined) {
    window.clearTimeout(s.longPressTimer);
    s.longPressTimer = undefined;
  }
}

export function useSimulatorInput({
  platform,
  width,
  height,
  touch,
  expanded,
  jobRef,
  mountedRef,
  command,
}: Params) {
  const [tapRipple, setTapRipple] = useState<TapRipple | null>(null);
  const rippleId = useRef(0);
  const rippleTimerRef = useRef<number | null>(null);
  const lastWheelAtRef = useRef(0);

  function clearRippleTimer() {
    if (rippleTimerRef.current !== null) {
      window.clearTimeout(rippleTimerRef.current);
      rippleTimerRef.current = null;
    }
  }

  function triggerRipple(xPct: number, yPct: number, longPress = false) {
    const id = ++rippleId.current;
    clearRippleTimer();
    setTapRipple({ id, xPct, yPct, longPress });
    rippleTimerRef.current = window.setTimeout(() => {
      rippleTimerRef.current = null;
      if (!mountedRef.current) return;
      setTapRipple((cur) => (cur?.id === id ? null : cur));
    }, 320);
  }

  function down(e: PointerEvent<HTMLElement>) {
    const s = jobRef.current;
    if (!s || !touch || !e.isPrimary || e.button !== 0) return;
    const startPt = pointerToDevicePoint(e, platform);
    if (!startPt) return;
    const b = e.currentTarget.getBoundingClientRect();
    const xPct = b.width > 0 ? Math.max(0, Math.min(100, ((e.clientX - b.left) / b.width) * 100)) : 50;
    const yPct = b.height > 0 ? Math.max(0, Math.min(100, ((e.clientY - b.top) / b.height) * 100)) : 50;
    e.currentTarget.setPointerCapture(e.pointerId);
    clearLongPressTimer(s);
    const seq = s.seq;
    s.gesture = { id: e.pointerId, start: startPt, seq, xPct, yPct, longPressed: false };
    s.longPressTimer = window.setTimeout(() => {
      s.longPressTimer = undefined;
      if (!mountedRef.current || jobRef.current !== s || !s.gesture || s.gesture.id !== e.pointerId) {
        return;
      }
      if (s.gesture.longPressed || s.sent) return;
      s.gesture.longPressed = true;
      triggerRipple(s.gesture.xPct, s.gesture.yPct, true);
      void command("longpress", { points: s.gesture.start, seq: s.gesture.seq });
    }, LONG_PRESS_DELAY_MS);
  }

  function move(e: PointerEvent<HTMLElement>) {
    const s = jobRef.current;
    if (!s?.gesture || s.gesture.id !== e.pointerId || s.gesture.longPressed) return;
    const cur = pointerToDevicePoint(e, platform);
    if (!cur || Math.hypot(s.gesture.start[0] - cur[0], s.gesture.start[1] - cur[1]) >= 12) {
      clearLongPressTimer(s);
    }
  }

  function cancelGesture() {
    const s = jobRef.current;
    if (!s) return;
    clearLongPressTimer(s);
    s.gesture = undefined;
  }

  function up(e: PointerEvent<HTMLElement>) {
    const s = jobRef.current;
    if (!s?.gesture || s.gesture.id !== e.pointerId) return;
    clearLongPressTimer(s);
    const { start: startPt, seq, xPct, yPct, longPressed } = s.gesture;
    s.gesture = undefined;
    if (longPressed) return;
    const end = pointerToDevicePoint(e, platform);
    if (!end || !touch || (!s.stream && seq !== s.seq)) return;
    if (Math.hypot(startPt[0] - end[0], startPt[1] - end[1]) < 12) {
      triggerRipple(xPct, yPct);
      void command("tap", { points: startPt, seq });
    } else {
      void command("swipe", { points: [...startPt, ...end], seq });
    }
  }

  function handleWheel(e: WheelEvent<HTMLElement>) {
    const s = jobRef.current;
    if (!s || !touch || (Math.abs(e.deltaY) < 4 && Math.abs(e.deltaX) < 4)) return;
    const now = performance.now();
    if (now - lastWheelAtRef.current < WHEEL_THROTTLE_MS) return;
    lastWheelAtRef.current = now;
    if (e.cancelable) e.preventDefault();
    void command("swipe", { points: computeWheelSwipe(width, height, e.deltaY) });
  }

  function handleScreenKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (!touch) return;
    if (e.key === "Backspace" || (e.key === "Escape" && !expanded)) {
      e.preventDefault();
      e.stopPropagation();
      void command("back");
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      void command("key", { key: "enter" });
    }
  }

  return {
    tapRipple,
    clearRipple: () => {
      clearRippleTimer();
      setTapRipple(null);
    },
    clearRippleTimer,
    down,
    move,
    up,
    cancelGesture,
    handleWheel,
    handleScreenKeyDown,
  };
}
