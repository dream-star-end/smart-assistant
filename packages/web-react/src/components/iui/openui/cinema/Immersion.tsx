import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

// Utility aliases normally resolve on the document root. Rebind just the
// immersive subtree so the palette remains legible over a night scene.
const night = {
  "--color-bg": "var(--bg)", "--color-surface": "var(--surface)", "--color-fg": "var(--fg)",
  "--color-border": "var(--border)", "--color-muted": "var(--muted)",
  "--color-accent-soft": "var(--accent-soft)", "--color-accent-strong": "var(--accent-strong)",
} as CSSProperties;

// Use the browser top layer, never the chat scroll container or an unbounded
// z-index. When element fullscreen isn't available the dialog still fills the
// viewport. Only close fullscreen if it belongs to this particular stage.
export function Immersion({ title, open, close, children }: {
  title: string; open: boolean; close: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const modal = dialog.current, surface = pane.current;
    if (!modal || !surface) return;
    let live = true, entered = false;
    const release = () => {
      if (document.fullscreenElement === surface) void document.exitFullscreen?.().catch(() => {});
    };
    const sync = () => {
      if (document.fullscreenElement === surface) entered = true;
      else if (entered && live) close();
    };
    try { modal.showModal(); }
    catch { close(); return; }
    document.addEventListener("fullscreenchange", sync);
    window.addEventListener("pagehide", close);
    if (document.fullscreenEnabled && !document.fullscreenElement && surface.requestFullscreen) {
      try {
        void surface.requestFullscreen().then(() => {
          if (!live) release();
          else sync();
        }).catch(() => {});
      } catch { /* Native modal fallback remains interactive. */ }
    }
    return () => {
      live = false;
      document.removeEventListener("fullscreenchange", sync);
      window.removeEventListener("pagehide", close);
      release();
      if (modal.open) modal.close();
    };
  }, [open, close]);
  if (!open) return <>{children}</>;
  return <>
    <div aria-hidden="true" style={{ aspectRatio: "16 / 9" }} />
    {createPortal(
      <dialog ref={dialog} aria-label={title} className="dark m-0 border-0 bg-bg p-0 text-fg"
        style={{ width: "100%", maxWidth: "100%", height: "100dvh", maxHeight: "100dvh", overscrollBehavior: "contain" }}
        onCancel={e => { e.preventDefault(); close(); }} onClose={close}>
        <div ref={pane} style={night} className="h-full w-full overflow-auto bg-bg text-fg">
          {children}
        </div>
      </dialog>, document.body)}
  </>;
}
