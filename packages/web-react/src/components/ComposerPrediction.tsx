import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../lib/utils";

function readTouchOrNarrowMedia(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(max-width: 767px), (pointer: coarse)").matches;
  } catch {
    return false;
  }
}

function PredictionActionControls({
  value,
  touchStyle,
  badgeAriaLabel,
  onAccept,
  onDismiss,
}: {
  value: string;
  touchStyle: boolean;
  badgeAriaLabel: string;
  onAccept?: () => void;
  onDismiss?: () => void;
}): ReactNode {
  if (!onAccept) {
    if (touchStyle) return null;
    return (
      <kbd className="oc-kbd ml-1.5 hidden align-baseline text-micro font-normal text-faint shadow-none md:inline-flex [@media(pointer:coarse)]:hidden">
        Tab 采纳
      </kbd>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 align-baseline">
      <button
        type="button"
        tabIndex={-1}
        data-testid="composer-prediction-accept"
        aria-label={badgeAriaLabel}
        title={touchStyle ? "填入输入框后再确认发送" : "按 Tab 或右方向键采纳填入"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          onAccept();
        }}
        className={cn(
          "pointer-events-auto relative ml-1.5 inline-flex cursor-pointer select-none items-center justify-center transition-colors active:scale-95",
          touchStyle
            ? "min-h-9 min-w-11 rounded-full border border-border-strong/65 bg-surface/95 px-3 py-1 align-middle font-sans text-xs font-medium text-fg shadow-none before:absolute before:-inset-x-1 before:-inset-y-1 before:content-[''] active:bg-hover"
            : "oc-kbd align-baseline text-micro font-normal text-faint shadow-none hover:border-border-strong hover:bg-hover hover:text-fg max-md:min-h-9 max-md:min-w-11 max-md:rounded-full max-md:border-border-strong/65 max-md:bg-surface/95 max-md:px-3 max-md:py-1 max-md:font-sans max-md:text-xs max-md:font-medium max-md:text-fg max-md:before:absolute max-md:before:-inset-x-1 max-md:before:-inset-y-1 max-md:before:content-[''] [@media(pointer:coarse)]:min-h-9 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:rounded-full [@media(pointer:coarse)]:px-3 [@media(pointer:coarse)]:py-1",
        )}
      >
        {touchStyle ? (
          "填入"
        ) : (
          <>
            <span className="hidden md:inline [@media(pointer:coarse)]:hidden">Tab 采纳</span>
            <span className="inline md:hidden [@media(pointer:coarse)]:inline">填入</span>
          </>
        )}
      </button>
      {onDismiss && value === "" && (
        <button
          type="button"
          tabIndex={-1}
          data-testid="composer-prediction-dismiss"
          aria-label="忽略输入预测"
          title={touchStyle ? "忽略此建议" : "按 Esc 忽略此建议"}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            onDismiss();
          }}
          className={cn(
            "pointer-events-auto relative inline-flex cursor-pointer select-none items-center justify-center transition-colors active:scale-95",
            touchStyle
              ? "min-h-9 rounded-full border border-border/70 bg-surface/90 px-2.5 py-1 align-middle font-sans text-xs text-muted before:absolute before:-inset-x-1 before:-inset-y-1 before:content-[''] active:bg-hover"
              : "rounded px-1 py-0.5 align-baseline font-sans text-micro text-faint hover:bg-hover hover:text-muted max-md:min-h-9 max-md:rounded-full max-md:border max-md:border-border/70 max-md:bg-surface/90 max-md:px-2.5 max-md:text-xs [@media(pointer:coarse)]:min-h-9 [@media(pointer:coarse)]:rounded-full [@media(pointer:coarse)]:px-2.5",
          )}
        >
          {touchStyle ? (
            "忽略"
          ) : (
            <>
              <span className="hidden md:inline [@media(pointer:coarse)]:hidden">· Esc 忽略</span>
              <span className="inline md:hidden [@media(pointer:coarse)]:inline">忽略</span>
            </>
          )}
        </button>
      )}
    </span>
  );
}

/**
 * 输入预测(OCV5-375)的浅色字浮层,由 Composer 按需加载(不进首屏包)。
 * 与 textarea 同字号、同行高、同内边距地叠在它上面:已输入部分透明占位,预测接在后面。
 * 为防误发与误扣费,空输入框不会直接把未填入的浅灰预测发出:
 * 桌面端按 Tab / → 或点击「Tab 采纳」填入后再由用户确认发送,按 Esc 或点击「Esc 忽略」收起;
 * 触屏/窄屏端彻底隐藏 Tab 键帽并展示可点「填入」与「忽略」胶囊。
 */
export default function ComposerPrediction({
  value,
  rest,
  large,
  hintId,
  scrollTop = 0,
  coarsePointer = false,
  onShown,
  onAccept,
  onDismiss,
}: {
  value: string;
  /** 接在正文后面显示的部分。 */
  rest: string;
  large: boolean;
  /** textarea 的 aria-describedby 指向这里的读屏提示。 */
  hintId: string;
  /** 与 textarea 滚动偏移同步，防止超过 max-h-[240px] 长草稿时预测文字错位。 */
  scrollTop?: number;
  /** 触屏/粗指针设备：行尾展示可点「填入」按钮并扩大触控热区，解决移动端无实体 Tab 键无法编辑预测的问题。 */
  coarsePointer?: boolean;
  /**
   * 报告正在显示的预测和浮层高度:Composer 按高度撑开输入框(整句预测比空输入框长时会折行)。
   */
  onShown: (rest: string, px: number) => void;
  /** 点击行尾 Tab / 填入 按钮时将预测文字填入输入框并保持聚焦。 */
  onAccept?: () => void;
  /** 点击忽略按钮时收起当前预测建议。 */
  onDismiss?: () => void;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const [narrowOrCoarse, setNarrowOrCoarse] = useState(readTouchOrNarrowMedia);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let mq: MediaQueryList;
    try {
      mq = window.matchMedia("(max-width: 767px), (pointer: coarse)");
    } catch {
      return;
    }
    const update = () => setNarrowOrCoarse(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);

  const touchStyle = coarsePointer || narrowOrCoarse;

  // 只在内容变化时同步量一次;宽度、字体等变化交给 ResizeObserver(异步回调)。不能每次渲染都报:
  // 回答结束后页面空闲时也会被计时器反复重渲,每次都在 commit 里给 Composer 排同步更新,
  // React 把它们算作嵌套更新,累计 50 次就抛 #185 整页白屏(round 2 线上事故)。
  // biome-ignore lint/correctness/useExhaustiveDependencies: value / large / touchStyle 是重新量高的触发器(改变浮层里的字、字号或行尾按钮文案);ResizeObserver 只看盒子尺寸,看不到内容溢出。
  useLayoutEffect(() => {
    onShown(rest, ref.current?.scrollHeight ?? 0);
  }, [rest, value, large, touchStyle, onShown]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let rafId: number | null = null;
    const ro = new ResizeObserver(() => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        onShown(rest, el.scrollHeight);
      });
    });
    ro.observe(el);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [rest, onShown]);

  const badgeAriaLabel = value === "" ? "填入预测文字以修改" : "补全预测文字";

  return (
    <div
      ref={ref}
      data-testid="composer-prediction"
      className={cn(
        "pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words py-0.5 leading-relaxed",
        large ? "text-lg" : "text-base md:text-sm",
      )}
    >
      <div style={scrollTop > 0 ? { transform: `translateY(-${scrollTop}px)` } : undefined}>
        <span aria-hidden="true" className="invisible">
          {value}
        </span>
        <span aria-hidden="true" className="text-faint">
          {rest}
        </span>
        <PredictionActionControls
          value={value}
          touchStyle={touchStyle}
          badgeAriaLabel={badgeAriaLabel}
          onAccept={onAccept}
          onDismiss={onDismiss}
        />
      </div>
      <span id={hintId} className="sr-only">
        {value === ""
          ? touchStyle
            ? `输入预测：${rest}。点「填入」后可修改并发送，点「忽略」收起。`
            : `输入预测：${rest}。按 Tab 采纳填入后再确认发送，按 Esc 忽略。`
          : touchStyle
            ? `输入预测：${value}${rest}。点「填入」补全。`
            : `输入预测：${value}${rest}。按 Tab 补全。`}
      </span>
    </div>
  );
}
