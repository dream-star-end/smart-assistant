import * as Dialog from "@radix-ui/react-dialog";
import { Check, Code2, Copy, Eye, Maximize2, X } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useToast } from "../ui";

const COPY_FAILED_TOAST = "复制失败，请手动选中文本复制";

/** 模块级共享暗色主题订阅器：全页多个 MermaidBlock/ChartBlock 共用单一 MutationObserver 观察 <html> class。 */
const darkThemeListeners = new Set<() => void>();
let darkThemeObserver: MutationObserver | null = null;

function getIsDarkSnapshot(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark");
}

function subscribeDarkTheme(listener: () => void): () => void {
  darkThemeListeners.add(listener);
  if (
    !darkThemeObserver &&
    typeof document !== "undefined" &&
    typeof MutationObserver !== "undefined"
  ) {
    darkThemeObserver = new MutationObserver(() => {
      for (const cb of darkThemeListeners) cb();
    });
    darkThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }
  return () => {
    darkThemeListeners.delete(listener);
    if (darkThemeListeners.size === 0 && darkThemeObserver) {
      darkThemeObserver.disconnect();
      darkThemeObserver = null;
    }
  };
}

export function useIsDark(): boolean {
  return useSyncExternalStore(subscribeDarkTheme, getIsDarkSnapshot, () => false);
}

export function readCssToken(name: string, fallback: string): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export const toolbarBtnCls =
  "oc-spring-press inline-flex items-center justify-center rounded-md p-1.5 text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11";

export function RichBlockToolbar({
  code,
  showSource,
  onToggleSource,
  onExpand,
  canExpand = true,
}: {
  code: string;
  showSource: boolean;
  onToggleSource: () => void;
  onExpand: () => void;
  canExpand?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const toast = useToast();

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      toast(COPY_FAILED_TOAST, "error");
    }
  }, [code, toast]);

  return (
    <div
      data-testid="rich-block-toolbar"
      className="oc-surface-glass absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg p-0.5 opacity-0 transition-opacity duration-150 group-hover/rich:opacity-100 group-focus-within/rich:opacity-100 [@media(hover:none)]:opacity-100"
    >
      <button
        type="button"
        aria-label={showSource ? "查看图表" : "查看源码"}
        title={showSource ? "查看图表" : "查看源码"}
        onClick={onToggleSource}
        className={toolbarBtnCls}
      >
        {showSource ? <Eye size={14} /> : <Code2 size={14} />}
      </button>
      <button
        type="button"
        aria-label={copied ? "已复制源码" : "复制源码"}
        title={copied ? "已复制" : "复制源码"}
        onClick={() => void handleCopy()}
        className={toolbarBtnCls}
      >
        {copied ? <Check size={14} className="oc-check-pop text-success" /> : <Copy size={14} />}
      </button>
      {canExpand && (
        <button
          type="button"
          aria-label="全屏放大预览"
          title="全屏放大预览"
          onClick={onExpand}
          className={toolbarBtnCls}
        >
          <Maximize2 size={14} />
        </button>
      )}
    </div>
  );
}

export function RichFullscreenModal({
  open,
  onOpenChange,
  title,
  headerActions,
  bodyClassName,
  onKeyDown,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  headerActions?: ReactNode;
  bodyClassName?: string;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[var(--z-viewer)] bg-black/45 backdrop-blur-xs data-[state=open]:animate-fade dark:bg-black/65" />
        <Dialog.Content
          aria-describedby={undefined}
          onKeyDown={onKeyDown}
          className="oc-surface-popover oc-dialog-in fixed inset-3 z-[var(--z-viewer)] flex flex-col overflow-hidden rounded-2xl outline-none sm:inset-6"
        >
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/80 px-4 py-2.5">
            <Dialog.Title className="truncate text-section font-semibold text-fg">{title}</Dialog.Title>
            <div className="flex shrink-0 items-center gap-1.5">
              {headerActions}
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭全屏预览"
                  className="oc-spring-press inline-flex size-9 items-center justify-center rounded-lg text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11"
                >
                  <X size={18} />
                </button>
              </Dialog.Close>
            </div>
          </div>
          <div
            className={
              bodyClassName ?? "flex min-h-0 flex-1 items-center justify-center overflow-auto p-4 sm:p-6"
            }
          >
            {children}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
