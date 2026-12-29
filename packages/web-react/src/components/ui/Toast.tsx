import { displayErrorText } from "../../lib/ui/errorText";
import { CheckCircle2, Info, TriangleAlert, X } from "lucide-react";
import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { cn } from "../../lib/utils";

/**
 * 极简 toast 原语（web-react 唯一 toast 权威源）。
 *
 * 为什么自滚而非引第三方：只需"短暂提示 + 自隐"，无需队列优先级等重特性；
 * 自滚零依赖、与 Aurora token 对齐。用于 GitHub OAuth 返回提示、仓库绑定错误等
 * 一次性反馈（持久态仍用 Alert/Banner）。
 *
 * 用法：在树顶挂 <ToastProvider>，子树用 const toast = useToast() → toast("已连接", "success")。
 */
export type ToastTone = "success" | "error" | "info";

/**
 * 可选动作。存在的理由:错误 toast 是全仓最常见的失败出口(仅 App.tsx 就有十余处
 * `toast(…, "error")`),而它此前**没有任何出口** —— 用户读完"原始消息加载失败，请重试"
 * 只能自己去找哪里能重试。带 action 的 toast 让失败即可原地重试。
 */
export type ToastOptions = {
  /** 临时操作提示在操作完成或失效时提前收起。 */
  signal?: AbortSignal;
  actionLabel?: string;
  onAction?: () => void;
  /** 追踪号。不进正文,收进「复制追踪号」按钮;message 尾部的「（追踪号 …）」会自动剥出来放这里。 */
  traceId?: string;
};

export type ToastFn = (message: string, tone?: ToastTone, options?: ToastOptions) => void;

type ToastItem = {
  id: number;
  message: string;
  traceId?: string;
  tone: ToastTone;
  actionLabel?: string;
  onAction?: () => void;
  /** 被上限挤掉的 error 条数；有值表示「还有 N 条错误」汇总条。 */
  overflowCount?: number;
  /** 会自隐的提示(success / info 且无动作)。悬停 / 聚焦时暂停计时,离开后重新计满。 */
  autoDismiss: boolean;
  /** 本条提示的自隐停留时长（毫秒），按文案字数自适应延长，长文案至少 5s。 */
  durationMs: number;
  /** 正在播放 160ms 收起退场动画。 */
  exiting?: boolean;
};

const MAX_ERROR_TOASTS = 3;

/**
 * apiErrorMessage / withReqId 给未知错误烙在尾部的「（追踪号 …）」。
 * 跟踪号是给反馈和排障用的,不是给用户读的:正文只留人话,号码收进复制按钮(UI-SPEC §1.1 C6)。
 * 全仓几十处 `toast(apiErrorMessage(e, …, "toast"), "error")` 不必逐个改。
 */
const TRACE_SUFFIX_RE = /\s*[（(]\s*[追跟]踪号[\s:：]*([^）)\s]+)\s*[）)]\s*$/;

export function splitTraceId(message: string): { text: string; traceId?: string } {
  const m = TRACE_SUFFIX_RE.exec(message);
  if (!m || m.index === 0) return { text: message };
  return { text: message.slice(0, m.index), traceId: m[1] };
}

/** 轨道与顶栏下沿之间的间距(px)。 */
const TOAST_GAP_PX = 8;
// Do not force a document layout at header mount just to position an empty
// rail. Isolated headers without a provider retain their existing behavior.
const ToastRailVisible = createContext(true);

/**
 * 顶栏把自己的实测下沿登记成 toast 轨道的顶距(--oc-toast-top),toast 就落在顶栏下面、不压住它。
 * 手机顶栏会折成两行(模型行 basis-full),固定的 4rem 正好压住第二行;高度变化(换行、横竖屏)
 * 由 ResizeObserver 跟上。卸载时撤掉,回落到 styles.css 的默认值。
 */
export function useToastAnchor(ref: RefObject<HTMLElement | null>) {
  const visible = useContext(ToastRailVisible);
  useLayoutEffect(() => {
    if (!visible) return;
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const publish = () => {
      const bottom = Math.ceil(el.getBoundingClientRect().bottom);
      const top = `${bottom + TOAST_GAP_PX}px`;
      if (root.style.getPropertyValue("--oc-toast-top") !== top) root.style.setProperty("--oc-toast-top", top);
    };
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty("--oc-toast-top");
    };
  }, [ref, visible]);
}

/** 「复制追踪号」。剪贴板不可用(非安全上下文)时把号码直接亮出来,反馈时仍然拿得到。 */
export function TraceIdButton({ traceId }: { traceId: string }) {
  const [state, setState] = useState<"idle" | "copied" | "shown">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (state === "shown") {
    return <span className="shrink-0 select-all font-mono text-caption opacity-80">{traceId}</span>;
  }
  return (
    <button
      type="button"
      title={`追踪号 ${traceId}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(traceId);
          setState("copied");
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setState("idle"), 1400);
        } catch {
          setState("shown");
        }
      }}
      className="shrink-0 rounded-md px-2 py-1 text-meta font-medium opacity-80 outline-none transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg [@media(hover:none)]:min-h-11"
    >
      {state === "copied" ? "已复制" : "复制追踪号"}
    </button>
  );
}

const ToastContext = createContext<ToastFn | null>(null);

const TONE_STYLE: Record<ToastTone, { icon: ReactNode; badge: string; cls: string }> = {
  success: {
    icon: <CheckCircle2 size={14} strokeWidth={2.1} />,
    badge: "oc-icon-badge oc-icon-badge-success",
    cls: "border-success/35 bg-elevated oc-toast-success text-success",
  },
  error: {
    icon: <TriangleAlert size={14} strokeWidth={2.1} />,
    badge: "oc-icon-badge oc-icon-badge-danger",
    cls: "bg-elevated oc-toast-error text-danger",
  },
  info: {
    icon: <Info size={14} strokeWidth={2.1} />,
    badge: "oc-icon-badge oc-icon-badge-info",
    cls: "border-info/35 bg-elevated oc-toast-info text-info",
  },
};

const AUTO_DISMISS_MS = 3500;
const LONG_TOAST_THRESHOLD_CHARS = 16;
const LONG_TOAST_MIN_MS = 5000;
const LONG_TOAST_MAX_MS = 8000;
const LONG_TOAST_MS_PER_CHAR = 150;
const TOAST_EXIT_MS = 160;

/** 短提示保持 3.5s；超过 16 字的长文案按字数自适应延长至 5s~8s，便于触屏与慢读用户读完。 */
export function computeToastDurationMs(message: string): number {
  const len = message.trim().length;
  if (len <= LONG_TOAST_THRESHOLD_CHARS) return AUTO_DISMISS_MS;
  return Math.min(LONG_TOAST_MAX_MS, Math.max(LONG_TOAST_MIN_MS, len * LONG_TOAST_MS_PER_CHAR));
}

let fullscreenModalCount = 0;
const fullscreenModalListeners = new Set<() => void>();

function emitFullscreenModalChange(): void {
  for (const listener of fullscreenModalListeners) listener();
}

/** 全屏 Modal 打开时登记，移动端 Toast 自动避让顶栏与头部表单，贴合底部安全区展示。 */
export function useFullscreenModalToastOverlay(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    fullscreenModalCount += 1;
    emitFullscreenModalChange();
    return () => {
      fullscreenModalCount = Math.max(0, fullscreenModalCount - 1);
      emitFullscreenModalChange();
    };
  }, [active]);
}

function useHasFullscreenModalOverlay(): boolean {
  const [hasFullscreen, setHasFullscreen] = useState(() => fullscreenModalCount > 0);
  useEffect(() => {
    const sync = () => setHasFullscreen(fullscreenModalCount > 0);
    sync();
    fullscreenModalListeners.add(sync);
    return () => {
      fullscreenModalListeners.delete(sync);
    };
  }, []);
  return hasFullscreen;
}

function ToastItemCard({
  item: t,
  hasFullscreenOverlay,
  touchStartYRef,
  onPause,
  onSchedule,
  onDismiss,
}: {
  item: ToastItem;
  hasFullscreenOverlay: boolean;
  touchStartYRef: React.MutableRefObject<Map<number, number>>;
  onPause: (id: number) => void;
  onSchedule: (id: number, durationMs: number) => void;
  onDismiss: (id: number) => void;
}) {
  const s = TONE_STYLE[t.tone];
  return (
    <div
      // 错误提示用 alert/assertive 立即打断朗读;成功/信息用 status/polite 不打断。
      role={t.tone === "error" ? "alert" : "status"}
      aria-live={t.tone === "error" ? "assertive" : "polite"}
      data-auto-dismiss={t.autoDismiss ? "true" : undefined}
      data-state={t.exiting ? "closing" : "open"}
      onMouseEnter={t.autoDismiss ? () => onPause(t.id) : undefined}
      onMouseLeave={t.autoDismiss ? () => onSchedule(t.id, t.durationMs) : undefined}
      onFocusCapture={t.autoDismiss ? () => onPause(t.id) : undefined}
      onBlurCapture={
        t.autoDismiss
          ? (e) => {
              // 焦点仍在提示内部(关闭键 ↔ 动作按钮之间移动)不算离开。
              if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
              onSchedule(t.id, t.durationMs);
            }
          : undefined
      }
      onTouchStart={(e) => {
        const y = e.touches[0]?.clientY;
        if (typeof y === "number") touchStartYRef.current.set(t.id, y);
      }}
      onTouchEnd={(e) => {
        const startY = touchStartYRef.current.get(t.id);
        touchStartYRef.current.delete(t.id);
        const endY = e.changedTouches[0]?.clientY;
        if (typeof startY === "number" && typeof endY === "number") {
          const delta = hasFullscreenOverlay ? endY - startY : startY - endY;
          if (delta > 28) onDismiss(t.id);
        }
      }}
      className={cn(
        "oc-toast-card pointer-events-auto flex max-w-[92vw] items-center gap-2.5 rounded-xl border px-3 py-2.5 text-body font-medium shadow-pop sm:max-w-md",
        t.exiting ? "oc-toast-out pointer-events-none" : "animate-in",
        s.cls,
      )}
    >
      <span aria-hidden="true" className={cn("size-6 rounded-md", s.badge)}>
        {s.icon}
      </span>
      <span className="min-w-0 flex-1 break-words">{t.message}</span>
      {t.traceId && <TraceIdButton traceId={t.traceId} />}
      {t.actionLabel && (
        <button
          type="button"
          onClick={() => {
            t.onAction?.();
            // 动作触发即收起:提示已经完成使命,留着只会挡住动作的结果。
            onDismiss(t.id);
          }}
          className="shrink-0 rounded-md bg-surface/65 px-2.5 py-1 text-meta font-semibold outline-none transition-[background-color,opacity] hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg [@media(hover:none)]:min-h-11"
        >
          {t.actionLabel}
        </button>
      )}
      <button
        type="button"
        aria-label="关闭提示"
        onClick={() => onDismiss(t.id)}
        // 触控靶:原来 p-0.5 的关闭键只有 ~22px,在触屏上属于"看得见点不中"。
        className="-mr-1 flex shrink-0 items-center justify-center rounded-md p-1 opacity-70 outline-none transition-[background-color,opacity] hover:bg-hover hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg [@media(hover:none)]:size-11"
      >
        <X size={14} />
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const hasFullscreenOverlay = useHasFullscreenModalOverlay();
  const seq = useRef(0);
  const dismissTimers = useRef(new Map<number, number>());
  const exitTimers = useRef(new Map<number, number>());
  const touchStartYRef = useRef(new Map<number, number>());

  const removeNow = useCallback((id: number) => {
    const exitTimer = exitTimers.current.get(id);
    if (exitTimer !== undefined) window.clearTimeout(exitTimer);
    exitTimers.current.delete(id);
    setItems((cur) => cur.filter((t) => t.id !== id));
  }, []);

  const dismiss = useCallback(
    (id: number) => {
      const timer = dismissTimers.current.get(id);
      if (timer !== undefined) window.clearTimeout(timer);
      dismissTimers.current.delete(id);
      if (exitTimers.current.has(id)) return;
      setItems((cur) => cur.map((t) => (t.id === id ? { ...t, exiting: true } : t)));
      exitTimers.current.set(
        id,
        window.setTimeout(() => removeNow(id), TOAST_EXIT_MS),
      );
    },
    [removeNow],
  );

  // 自隐计时的两个开关(a11y 走查 shell#10 / WCAG 2.2.1):鼠标停在提示上、或键盘把焦点移进
  // 提示里(动作按钮 / 关闭键)时暂停;离开再从头计满对应时长(含末尾 160ms 平滑收起退场),读得慢的人不会在读到一半时被收走。
  const schedule = useCallback(
    (id: number, durationMs = AUTO_DISMISS_MS) => {
      const prev = dismissTimers.current.get(id);
      if (prev !== undefined) window.clearTimeout(prev);
      const exitTimer = exitTimers.current.get(id);
      if (exitTimer !== undefined) {
        window.clearTimeout(exitTimer);
        exitTimers.current.delete(id);
        setItems((cur) => cur.map((t) => (t.id === id ? { ...t, exiting: false } : t)));
      }
      dismissTimers.current.set(
        id,
        window.setTimeout(() => dismiss(id), Math.max(TOAST_EXIT_MS, durationMs - TOAST_EXIT_MS)),
      );
    },
    [dismiss],
  );
  const pause = useCallback((id: number) => {
    const timer = dismissTimers.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      dismissTimers.current.delete(id);
    }
    const exitTimer = exitTimers.current.get(id);
    if (exitTimer !== undefined) {
      window.clearTimeout(exitTimer);
      exitTimers.current.delete(id);
      setItems((cur) => cur.map((t) => (t.id === id ? { ...t, exiting: false } : t)));
    }
  }, []);

  useEffect(() => () => {
    for (const timer of dismissTimers.current.values()) window.clearTimeout(timer);
    dismissTimers.current.clear();
    for (const timer of exitTimers.current.values()) window.clearTimeout(timer);
    exitTimers.current.clear();
  }, []);

  const toast = useCallback<ToastFn>(
    // tone 的默认值在体内取(而非默认参数):options 排在它后面,默认参数不能在必填/可选参数之前。
    (message, toneArg, options) => {
      if (!message || options?.signal?.aborted) return;
      const split = splitTraceId(message);
      const traceId = options?.traceId ?? split.traceId;
      const tone = toneArg ?? "info";
      const id = ++seq.current;
      const actionable = Boolean(options?.actionLabel && options?.onAction);
      const autoDismiss = tone !== "error" && !actionable;
      const finalMessage =
        tone === "error" ? displayErrorText(split.text, "操作未完成，请稍后再试。") : split.text;
      const durationMs = computeToastDurationMs(finalMessage);
      setItems((cur) => {
        const item: ToastItem = {
          id,
          message: finalMessage,
          traceId,
          tone,
          actionLabel: actionable ? options?.actionLabel : undefined,
          onAction: actionable ? options?.onAction : undefined,
          autoDismiss,
          durationMs,
        };
        if (tone !== "error") return [...cur, item];
        const overflow = cur.find((t) => t.overflowCount != null);
        const errors = cur.filter((t) => t.tone === "error" && t.overflowCount == null);
        const rest = cur.filter((t) => t.tone !== "error");
        let nextErrors = [...errors, item];
        let dropped = overflow?.overflowCount ?? 0;
        if (nextErrors.length > MAX_ERROR_TOASTS) {
          const extra = nextErrors.length - MAX_ERROR_TOASTS;
          nextErrors = nextErrors.slice(extra);
          dropped += extra;
        }
        const next: ToastItem[] = [...rest, ...nextErrors];
        if (dropped > 0) {
          next.push({
            id: overflow?.id ?? ++seq.current,
            message: `还有 ${dropped} 条错误`,
            tone: "error",
            overflowCount: dropped,
            autoDismiss: false,
            durationMs: AUTO_DISMISS_MS,
          });
        }
        return next;
      });
      // 错误提示不自动消失(可达性:屏幕阅读器/慢读用户不会因自隐而错过失败原因;
      // 用户可点 X 关闭)。带动作的提示同理 —— 等着用户做决定的东西不能自己溜走。
      // 其余成功/信息类按字数自适应停留时长后自隐。
      if (autoDismiss) schedule(id, durationMs);
      options?.signal?.addEventListener("abort", () => dismiss(id), { once: true });
    },
    [schedule, dismiss],
  );

  useEffect(() => {
    const onDownloadBlocked = (event: Event) => {
      toast((event as CustomEvent).detail === "cancelled" ? "已取消下载" : "下载来源不受信任，已拦截下载");
    };
    window.addEventListener("clarvy:download-blocked", onDownloadBlocked);
    return () => window.removeEventListener("clarvy:download-blocked", onDownloadBlocked);
  }, [toast]);

  return (
    <ToastContext.Provider value={toast}>
      <ToastRailVisible.Provider value={items.length > 0}>{children}</ToastRailVisible.Provider>
      {/* 顶部居中堆叠，pointer-events 仅落在卡片上，不挡下层交互。
          顶距走 --oc-toast-top:有顶栏时是顶栏实测下沿(useToastAnchor),否则取 styles.css 的默认值。
          不再写死 top-16(shell 审计 S-20),也不再自带安全区内边距(实测下沿已经包含)。 */}
      <div
        data-toast-rail
        data-fullscreen-overlay={hasFullscreenOverlay ? "true" : undefined}
        className={cn(
          "pointer-events-none fixed inset-x-0 top-[var(--oc-toast-top)] z-[var(--z-toast)] flex flex-col items-center gap-2 px-3",
          hasFullscreenOverlay &&
            "max-md:top-auto max-md:bottom-[calc(1rem+env(safe-area-inset-bottom,0px))]",
        )}
      >
        {items.map((t) => (
          <ToastItemCard
            key={t.id}
            item={t}
            hasFullscreenOverlay={hasFullscreenOverlay}
            touchStartYRef={touchStartYRef}
            onPause={pause}
            onSchedule={schedule}
            onDismiss={dismiss}
          />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/**
 * 取 toast 函数。在 ToastProvider 之外调用返回 no-op（不抛），让无 Provider 的
 * 单元测试 / demo 子树也能安全调用。
 */
export function useToast(): ToastFn {
  const ctx = useContext(ToastContext);
  return useMemo(() => ctx ?? (() => {}), [ctx]);
}
