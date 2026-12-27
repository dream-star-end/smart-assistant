import { useEffect, useRef } from "react";
import { useToast } from "../components/ui/Toast";
import { isDialogLayerOpen, resolveGlobalHotkey } from "../lib/hotkeys";

function hasBlockingEscapeLayer(): boolean {
  if (isDialogLayerOpen()) return true;
  return typeof document !== "undefined" && Boolean(document.querySelector("[data-oc-escape-layer]"));
}

/** The first Esc captures the exact turn; a second Esc can only stop that turn. */
export function useStopShortcut({ enabled, turnKey, getStopAction }: {
  enabled: boolean;
  turnKey: string;
  /** Capture an action bound to the live socket identity, not a render snapshot. */
  getStopAction: () => (() => void) | null;
}) {
  const toast = useToast();
  const current = useRef({ enabled, turnKey, getStopAction });
  current.current = { enabled, turnKey, getStopAction };

  useEffect(() => {
    if (!enabled) return;
    let armed: { stop: () => void; expires: number; hint: AbortController; timer: number } | null = null;
    const reset = () => {
      if (!armed) return;
      window.clearTimeout(armed.timer);
      armed.hint.abort();
      armed = null;
    };
    const onKey = (event: KeyboardEvent) => {
      if (!current.current.enabled || current.current.turnKey !== turnKey || resolveGlobalHotkey(event, {
        sending: enabled, dialogOpen: hasBlockingEscapeLayer(),
      }) !== "stop") return;
      event.preventDefault();
      if (armed && performance.now() < armed.expires) {
        const { stop } = armed;
        reset();
        stop();
        return;
      }
      reset();
      const stop = current.current.getStopAction();
      if (!stop) return;
      const hint = new AbortController();
      armed = { stop, expires: performance.now() + 2000, hint, timer: window.setTimeout(reset, 2000) };
      toast("再按一次 Esc 停止生成", "info", { signal: hint.signal });
    };
    window.addEventListener("keydown", onKey);
    return () => {
      reset();
      window.removeEventListener("keydown", onKey);
    };
  }, [enabled, turnKey, toast]);
  return null;
}
