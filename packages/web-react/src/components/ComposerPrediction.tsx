import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { cn } from "../lib/utils";

/**
 * 输入预测(OCV5-375)的浅色字浮层,由 Composer 按需加载(不进首屏包)。
 * 与 textarea 同字号、同行高、同内边距地叠在它上面:已输入部分透明占位,预测接在后面。
 * 空输入框时直接点发送就发出这句(Composer 的 submit);
 * 桌面端可按 Tab / → 或点击行尾 Tab 填入后再改,触屏端(coarsePointer)行尾展示可点「填入」按钮,
 * Esc 收起都在 Composer 的 onKeyDown 里处理。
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
}: {
  value: string;
  /** 接在正文后面显示的部分。 */
  rest: string;
  large: boolean;
  /** textarea 和发送按钮的 aria-describedby 指向这里的读屏提示。 */
  hintId: string;
  /** 与 textarea 滚动偏移同步，防止超过 max-h-[240px] 长草稿时预测文字错位。 */
  scrollTop?: number;
  /** 触屏/粗指针设备：行尾展示可点「填入」按钮并扩大触控热区，解决移动端无实体 Tab 键无法编辑预测的问题。 */
  coarsePointer?: boolean;
  /**
   * 报告正在显示的预测和浮层高度:Composer 按高度撑开输入框(整句预测比空输入框长时会折行),
   * 并且只有真的显示出来的整句预测才允许被发送 —— 浮层加载失败时用户看不到的字不会被发出去。
   */
  onShown: (rest: string, px: number) => void;
  /** 点击行尾 Tab / 填入 按钮时将预测文字填入输入框并保持聚焦。 */
  onAccept?: () => void;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  // 只在内容变化时同步量一次;宽度、字体等变化交给 ResizeObserver(异步回调)。不能每次渲染都报:
  // 回答结束后页面空闲时也会被计时器反复重渲,每次都在 commit 里给 Composer 排同步更新,
  // React 把它们算作嵌套更新,累计 50 次就抛 #185 整页白屏(round 2 线上事故)。
  // biome-ignore lint/correctness/useExhaustiveDependencies: value / large / coarsePointer 是重新量高的触发器(改变浮层里的字、字号或行尾按钮文案);ResizeObserver 只看盒子尺寸,看不到内容溢出。
  useLayoutEffect(() => {
    onShown(rest, ref.current?.scrollHeight ?? 0);
  }, [rest, value, large, coarsePointer, onShown]);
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

  const badgeLabel = coarsePointer ? "填入" : "Tab";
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
        {onAccept ? (
          <button
            type="button"
            tabIndex={-1}
            data-testid="composer-prediction-accept"
            aria-label={badgeAriaLabel}
            title={coarsePointer ? "填入输入框以便修改" : "点击或按 Tab 填入输入框以便修改"}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onAccept();
            }}
            className={cn(
              "oc-kbd pointer-events-auto relative ml-1.5 inline-flex cursor-pointer select-none align-baseline text-micro shadow-none transition-colors active:scale-95",
              coarsePointer
                ? "font-sans font-medium text-muted before:absolute before:-inset-x-2 before:-inset-y-1 before:content-[''] active:bg-hover active:text-fg"
                : "font-normal text-faint hover:border-border-strong hover:bg-hover hover:text-fg",
            )}
          >
            {badgeLabel}
          </button>
        ) : (
          <kbd className="oc-kbd ml-1.5 inline-flex align-baseline text-micro font-normal text-faint shadow-none">
            {badgeLabel}
          </kbd>
        )}
      </div>
      <span id={hintId} className="sr-only">
        {value === ""
          ? coarsePointer
            ? `输入预测：${rest}。直接发送就发出这句；点「填入」后可以修改。`
            : `输入预测：${rest}。直接发送就发出这句；按 Tab 填入后可以修改。`
          : coarsePointer
            ? `输入预测：${value}${rest}。点「填入」补全。`
            : `输入预测：${value}${rest}。按 Tab 补全。`}
      </span>
    </div>
  );
}
