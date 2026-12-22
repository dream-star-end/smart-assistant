import { useEffect, useRef } from "react";

let activeVisualViewportMounts = 0;

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return !["button", "checkbox", "radio", "submit", "reset", "file", "range", "color"].includes(type);
  }
  return el.isContentEditable;
}

/**
 * 同步浏览器 visualViewport 到根元素 CSS 变量（--oc-visual-height / --oc-visual-height-85 /
 * --oc-visual-offset-top），供全局壳层、登录页、弹层、底部抽屉与工作台避让 iOS 软键盘。
 * 仅当软键盘确实弹起（输入控件聚焦且可视高度相对布局视口收缩 ≥100px，非双指缩放）时才跟踪
 * visualViewport.offsetTop；非键盘态强制归零并复位残留 window.scrollY（OCV5-1063）。
 */
export function syncVisualViewportVars(options?: { resetWindowScroll?: boolean }): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  const vv = window.visualViewport;
  const h = vv?.height || window.innerHeight;
  if (Number.isFinite(h) && h > 0) {
    document.documentElement.style.setProperty("--oc-visual-height", `${Math.round(h)}px`);
    document.documentElement.style.setProperty("--oc-visual-height-85", `${Math.round(h * 0.85)}px`);
  }
  const scale = vv?.scale ?? 1;
  const rawTop = vv?.offsetTop ?? 0;
  const keyboardInset = vv ? window.innerHeight - vv.height : 0;
  const trackVisualOffset =
    scale <= 1.01 && isEditableElement(document.activeElement) && keyboardInset >= 100;
  const top =
    trackVisualOffset && Number.isFinite(rawTop) ? Math.max(0, Math.round(rawTop)) : 0;
  document.documentElement.style.setProperty("--oc-visual-offset-top", `${top}px`);
  if (
    options?.resetWindowScroll &&
    !trackVisualOffset &&
    scale <= 1.01 &&
    (window.scrollY !== 0 || window.scrollX !== 0)
  ) {
    window.scrollTo(0, 0);
  }
  return trackVisualOffset;
}

export function useVisualViewportVars(options?: {
  enabled?: boolean;
  resetWindowScroll?: boolean;
  onSync?: () => void;
}): void {
  const enabled = options?.enabled ?? true;
  const resetWindowScrollRef = useRef(options?.resetWindowScroll ?? false);
  resetWindowScrollRef.current = options?.resetWindowScroll ?? false;
  const onSyncRef = useRef(options?.onSync);
  onSyncRef.current = options?.onSync;
  const wasTrackingKeyboardRef = useRef(false);

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof document === "undefined") return;
    activeVisualViewportMounts += 1;
    let blurTimer: ReturnType<typeof setTimeout> | null = null;

    const realign = () => {
      const tracking = syncVisualViewportVars({
        resetWindowScroll: resetWindowScrollRef.current || wasTrackingKeyboardRef.current,
      });
      wasTrackingKeyboardRef.current = tracking;
      onSyncRef.current?.();
    };
    const onFocusOut = () => {
      realign();
      if (blurTimer !== null) clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        blurTimer = null;
        realign();
      }, 150);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") realign();
    };

    realign();
    window.visualViewport?.addEventListener("resize", realign);
    window.visualViewport?.addEventListener("scroll", realign);
    window.addEventListener("resize", realign);
    window.addEventListener("scroll", realign, { passive: true });
    window.addEventListener("pageshow", realign);
    window.addEventListener("focus", realign);
    document.addEventListener("focusin", realign);
    document.addEventListener("focusout", onFocusOut);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      if (blurTimer !== null) clearTimeout(blurTimer);
      window.visualViewport?.removeEventListener("resize", realign);
      window.visualViewport?.removeEventListener("scroll", realign);
      window.removeEventListener("resize", realign);
      window.removeEventListener("scroll", realign);
      window.removeEventListener("pageshow", realign);
      window.removeEventListener("focus", realign);
      document.removeEventListener("focusin", realign);
      document.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("visibilitychange", onVisible);
      activeVisualViewportMounts = Math.max(0, activeVisualViewportMounts - 1);
      if (activeVisualViewportMounts === 0) {
        document.documentElement.style.removeProperty("--oc-visual-height");
        document.documentElement.style.removeProperty("--oc-visual-height-85");
        document.documentElement.style.removeProperty("--oc-visual-offset-top");
      }
    };
  }, [enabled]);
}
