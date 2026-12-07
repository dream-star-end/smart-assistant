import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";
import { cn } from "../../lib/utils";
import "./steppedLevelSlider.css";

export type SteppedLevelOption<T extends string = string> = {
  value: T;
  /** 刻度下方主标签（如「默认」「低」「中」「高」「Fast」） */
  label: ReactNode;
  /** 纯文本摘要名（用于无障碍描述与拖拽实时预览） */
  summaryLabel?: string;
  /** 刻度下方轻量副标签（如倍率 `2× · x1.0`） */
  subLabel?: ReactNode;
  /** 仅提供给屏幕阅读器与语义检索的完整说明（如 `按 2× 计费`） */
  srNote?: string;
  /** 鼠标悬停提示 */
  title?: string;
  disabled?: boolean;
  /** 透传到档位按钮的 data-* 属性 */
  dataAttrs?: Record<string, string | undefined>;
};

export type SteppedLevelSliderProps<T extends string = string> = {
  options: readonly SteppedLevelOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** 拖拽过程中实时回调当前悬停的档位，松手后回调 null */
  onPreviewChange?: (option: SteppedLevelOption<T> | null) => void;
  ariaLabel: string;
  compact?: boolean;
  disabled?: boolean;
  className?: string;
  testId?: string;
};

function clamp01(n: number): number {
  if (Number.isNaN(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function nearestEnabledIndex<T extends string>(
  options: readonly SteppedLevelOption<T>[],
  ratio: number,
  fallbackIndex: number,
): number {
  if (options.length === 0) return -1;
  if (options.length === 1) return options[0]?.disabled ? -1 : 0;
  const targetFloat = clamp01(ratio) * (options.length - 1);
  let best = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < options.length; i += 1) {
    if (options[i]?.disabled) continue;
    const dist = Math.abs(i - targetFloat);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best >= 0 ? best : fallbackIndex;
}

function nextEnabledIndex<T extends string>(
  options: readonly SteppedLevelOption<T>[],
  from: number,
  step: -1 | 1,
): number {
  for (let i = from + step; i >= 0 && i < options.length; i += step) {
    if (!options[i]?.disabled) return i;
  }
  return from;
}

function edgeAlignOf(index: number, count: number): "start" | "end" | "center" {
  if (count <= 1) return "center";
  if (index === 0) return "start";
  if (index === count - 1) return "end";
  return "center";
}

/**
 * 药丸圆点分段滑块：白色悬浮胶囊轨道 + 主题蓝渐变填充条 + 白色大圆滑块 + 等距圆点刻度。
 * 支持点击轨道/圆点、按住左右拖拽跟手吸附、以及方向键键盘无障碍调节。
 */
export function SteppedLevelSlider<T extends string = string>({
  options,
  value,
  onChange,
  onPreviewChange,
  ariaLabel,
  compact = false,
  disabled = false,
  className,
  testId,
}: SteppedLevelSliderProps<T>) {
  const innerRef = useRef<HTMLDivElement>(null);
  const pointerIdRef = useRef<number | null>(null);
  const dragIndexRef = useRef<number | null>(null);

  const [dragging, setDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  const count = options.length;
  const denom = Math.max(1, count - 1);
  const resolvedActiveIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const displayIndex = dragIndex ?? resolvedActiveIndex;
  const discreteProgress = count <= 1 ? 1 : displayIndex / denom;
  const visualProgress = dragging && dragRatio !== null ? dragRatio : discreteProgress;

  const ratioFromClientX = (clientX: number): number => {
    const el = innerRef.current;
    if (!el) return discreteProgress;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return discreteProgress;
    const thumbSize = rect.height > 0 ? rect.height : compact ? 29 : 32;
    const span = Math.max(1, rect.width - thumbSize);
    return clamp01((clientX - (rect.left + thumbSize / 2)) / span);
  };

  const resetDrag = () => {
    pointerIdRef.current = null;
    dragIndexRef.current = null;
    setDragging(false);
    setDragRatio(null);
    setDragIndex(null);
    onPreviewChange?.(null);
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || count === 0) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    const rawRatio = ratioFromClientX(e.clientX);
    const nextIdx = nearestEnabledIndex(options, rawRatio, resolvedActiveIndex);
    pointerIdRef.current = e.pointerId;
    dragIndexRef.current = nextIdx;
    setDragging(true);
    setDragRatio(rawRatio);
    setDragIndex(nextIdx);
    if (nextIdx >= 0 && options[nextIdx]) {
      onPreviewChange?.(options[nextIdx] ?? null);
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // jsdom / non-capturable pointer fallback
    }
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging || pointerIdRef.current !== e.pointerId) return;
    const rawRatio = ratioFromClientX(e.clientX);
    const nextIdx = nearestEnabledIndex(options, rawRatio, resolvedActiveIndex);
    setDragRatio(rawRatio);
    if (nextIdx !== dragIndexRef.current) {
      dragIndexRef.current = nextIdx;
      setDragIndex(nextIdx);
      onPreviewChange?.(nextIdx >= 0 ? (options[nextIdx] ?? null) : null);
    }
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging || pointerIdRef.current !== e.pointerId) return;
    const rawRatio = ratioFromClientX(e.clientX);
    const targetIdx = nearestEnabledIndex(
      options,
      rawRatio,
      dragIndexRef.current ?? resolvedActiveIndex,
    );
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore release failure
    }
    resetDrag();
    const target = targetIdx >= 0 ? options[targetIdx] : undefined;
    if (target && !target.disabled) {
      onChange(target.value);
    }
  };

  const handlePointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId) return;
    resetDrag();
  };

  const handleTrackKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || count === 0) return;
    let targetIdx = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      targetIdx = nextEnabledIndex(options, resolvedActiveIndex, 1);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      targetIdx = nextEnabledIndex(options, resolvedActiveIndex, -1);
    } else if (e.key === "Home") {
      targetIdx = options.findIndex((o) => !o.disabled);
    } else if (e.key === "End") {
      for (let i = options.length - 1; i >= 0; i -= 1) {
        if (!options[i]?.disabled) {
          targetIdx = i;
          break;
        }
      }
    }
    if (targetIdx >= 0 && targetIdx !== resolvedActiveIndex) {
      e.preventDefault();
      const opt = options[targetIdx];
      if (opt && !opt.disabled) onChange(opt.value);
    }
  };

  const activeOption = options[displayIndex];
  const activeValueText =
    activeOption?.summaryLabel ??
    (typeof activeOption?.label === "string" ? activeOption.label : String(value));

  return (
    // biome-ignore lint/a11y/useSemanticElements: fieldset 在 flex/grid 布局下有跨浏览器 min-width 怪异行为，使用 div role="group" 保持布局与读屏语义一致。
    <div
      role="group"
      aria-label={ariaLabel}
      data-testid={testId}
      data-compact={compact ? "true" : undefined}
      data-slider-count={count}
      data-slider-index={displayIndex}
      className={cn("ms-pill-slider", className)}
    >
      <div
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, count - 1)}
        aria-valuenow={displayIndex}
        aria-valuetext={activeValueText}
        aria-disabled={disabled || undefined}
        data-disabled={disabled ? "true" : undefined}
        data-dragging={dragging ? "true" : undefined}
        data-testid={testId ? `${testId}-track` : undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onKeyDown={handleTrackKeyDown}
        className="ms-pill-track"
      >
        <div ref={innerRef} className="ms-pill-inner">
          <div
            aria-hidden="true"
            className="ms-pill-fill"
            style={{ "--ms-progress": visualProgress } as CSSProperties}
          >
            <span className="ms-pill-thumb" />
          </div>
          <div aria-hidden="true" className="ms-pill-dots">
            {options.map((option, idx) => {
              const dotRatio = count <= 1 ? 0.5 : idx / denom;
              const dist = Math.abs(dotRatio - visualProgress);
              const dotState =
                dist < 0.045 ? "thumb" : dotRatio < visualProgress ? "passed" : "upcoming";
              return (
                <span
                  key={option.value}
                  className="ms-pill-dot"
                  data-dot-index={idx}
                  data-dot-state={dotState}
                  data-disabled={option.disabled || disabled ? "true" : undefined}
                  style={{ "--ms-dot-ratio": dotRatio } as CSSProperties}
                />
              );
            })}
          </div>
        </div>
      </div>

      <div
        className="ms-pill-labels"
        style={{ "--ms-count": Math.max(1, count) } as CSSProperties}
      >
        {options.map((option, idx) => {
          const isActive = idx === displayIndex;
          const isDisabled = Boolean(disabled || option.disabled);
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={isActive}
              disabled={isDisabled}
              title={option.title}
              data-active={isActive ? "true" : "false"}
              data-edge={edgeAlignOf(idx, count)}
              onClick={() => {
                if (!isDisabled) onChange(option.value);
              }}
              className="ms-pill-step-btn oc-spring-press"
              {...option.dataAttrs}
            >
              <span className="inline-flex max-w-full items-center gap-1 truncate">
                {option.label}
              </span>
              {option.srNote && <span className="sr-only">{option.srNote}</span>}
              {option.subLabel && (
                <span className="ms-pill-step-sub inline-flex max-w-full items-center gap-1 truncate tabular-nums">
                  {option.subLabel}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
