import { Check, ChevronDown, RotateCcw, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
} from "../../components/ui";
import { cn } from "../../lib/utils";

/** 微凹筛选工具条容器：把 SearchInput / SelectFilter / RangePreset 横向组合，窄屏自动换行；支持一键重置激活筛选。 */
export function FilterBar({
  children,
  activeCount,
  onReset,
  resetLabel = "重置筛选",
  className,
}: {
  children: ReactNode;
  /** 当前生效的筛选条件数；传入且 `> 0` 时展示「重置筛选（N）」，为 `0` 时自动隐藏重置按钮。 */
  activeCount?: number;
  /** 一键重置所有筛选条件回调。 */
  onReset?: () => void;
  /** 重置按钮文案（默认「重置筛选」）。 */
  resetLabel?: string;
  className?: string;
}) {
  const showReset = Boolean(onReset) && (activeCount === undefined || activeCount > 0);
  const label = activeCount !== undefined && activeCount > 0 ? `${resetLabel}（${activeCount}）` : resetLabel;

  return (
    <div
      className={cn(
        "oc-surface-recessed flex flex-wrap items-center gap-2 rounded-xl p-2",
        className,
      )}
    >
      {children}
      {showReset && (
        <button
          type="button"
          onClick={onReset}
          className="oc-btn-tactile ml-auto inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-meta font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11"
        >
          <RotateCcw size={13} aria-hidden="true" className="shrink-0" />
          <span>{label}</span>
        </button>
      )}
    </div>
  );
}

/**
 * 防抖搜索框。受控 value，用户停止输入 debounceMs 后才回调 onChange（省去每键一次请求）。
 * 支持 `/` 全局快搜自动聚焦（`data-admin-search="true"`）、`Enter` 立即触发回调、`Esc` 一键清空。
 */
export function SearchInput({
  value,
  onChange,
  placeholder = "搜索…",
  debounceMs = 300,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  debounceMs?: number;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const lastEmittedRef = useRef(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 外部权威值变化（重置/深链）→ 同步草稿，避免草稿盖过外部。
  useEffect(() => {
    setDraft(value);
    lastEmittedRef.current = value;
  }, [value]);

  const flush = (next: string) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (next === lastEmittedRef.current) return;
    lastEmittedRef.current = next;
    onChangeRef.current(next);
  };

  // 草稿防抖回传；draft === lastEmittedRef 时不重复回调。
  useEffect(() => {
    if (draft === lastEmittedRef.current) return;
    const t = setTimeout(() => {
      timerRef.current = null;
      lastEmittedRef.current = draft;
      onChangeRef.current(draft);
    }, debounceMs);
    timerRef.current = t;
    return () => {
      clearTimeout(t);
      if (timerRef.current === t) timerRef.current = null;
    };
  }, [draft, debounceMs]);

  return (
    <div className={cn("group relative", className)}>
      <Search
        size={15}
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint transition-colors group-focus-within:text-accent"
      />
      <Input
        data-admin-search="true"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            flush(draft);
          } else if (e.key === "Escape" && draft) {
            e.preventDefault();
            setDraft("");
            flush("");
          }
        }}
        placeholder={placeholder}
        // 两处刻意不写:
        // 1. 字号 —— Input 自带 `text-base md:text-sm`(移动端 ≥16px 防 iOS 聚焦缩放),
        //    这里原先硬写 text-sm 会把这道防线击穿;
        // 2. 触控靶 —— Input 的 controlSurfaceClass 已带 `[@media(hover:none)]:min-h-11`,
        //    min-height 会盖过这里的 h-9,调用方不必再补。
        className={cn("oc-field-control h-9 w-full pl-9 sm:w-60", draft && "pr-8 max-sm:pr-11")}
      />
      {draft && (
        <button
          type="button"
          onClick={() => {
            setDraft("");
            flush("");
          }}
          aria-label="清空搜索"
          title="清空搜索"
          className="oc-icon-btn-tactile absolute right-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-faint hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:right-0 max-sm:size-11"
        >
          <X size={12.5} />
        </button>
      )}
    </div>
  );
}

export type SelectOption<V extends string = string> = { label: ReactNode; value: V };

/** 单选下拉过滤（DropdownMenu 风格，与全仓菜单一致；非空/非 all 激活时给予克制主色轻高亮）。 */
export function SelectFilter<V extends string = string>({
  label,
  value,
  options,
  onChange,
  active,
  className,
}: {
  /** 前缀标签（如「状态」），显示为「状态：<当前项>」。 */
  label?: string;
  value: V;
  options: SelectOption<V>[];
  onChange: (v: V) => void;
  /** 显式覆盖激活态判定；默认当 `value !== "" && value !== "all"` 时高亮。 */
  active?: boolean;
  className?: string;
}) {
  const current = options.find((o) => o.value === value);
  const isActive = active ?? (value !== "" && value !== "all");

  return (
    <DropdownMenu>
      {/* 触发器触控靶不在这里补:Button 的 sm 档已带 `[@media(hover:none)]:min-h-11`。
          注意 asChild 走 Children.only,槽位里只能有这一个元素。 */}
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          data-active={isActive ? "true" : undefined}
          className={cn(
            "h-9 gap-1.5 rounded-lg px-3",
            isActive && "border-accent/40 bg-accent-soft/60",
            className,
          )}
        >
          {label && (
            <span className={cn("text-caption font-medium", isActive ? "text-accent" : "text-faint")}>
              {label}
              <span className="ml-1 text-border-strong">·</span>
            </span>
          )}
          <span className="max-w-[10rem] truncate font-medium text-fg">
            {current?.label ?? "全部"}
          </span>
          <ChevronDown size={14} className={isActive ? "text-accent" : "text-faint"} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {options.map((o) => (
          <DropdownMenuItem
            key={o.value}
            onSelect={() => onChange(o.value)}
            className="justify-between gap-3"
          >
            <span className={cn("truncate", o.value === value && "font-medium text-accent")}>
              {o.label}
            </span>
            {o.value === value && <Check size={15} className="shrink-0 text-accent" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type RangeOption = { label: string; value: number };
const DEFAULT_RANGES: RangeOption[] = [
  { label: "7 天", value: 7 },
  { label: "30 天", value: 30 },
];

/** 时间档位分段控件（默认 7d / 30d）。value=天数。 */
export function RangePreset({
  value,
  onChange,
  options = DEFAULT_RANGES,
  className,
}: {
  value: number;
  onChange: (days: number) => void;
  options?: RangeOption[];
  className?: string;
}) {
  return (
    <div
      className={cn("oc-surface-recessed inline-flex items-center gap-0.5 rounded-lg p-0.5", className)}
      role="group"
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className={cn(
              "oc-btn-tactile rounded-md px-2.5 py-1 text-meta transition-all",
              "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg",
              "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3",
              active
                ? "oc-segmented-thumb font-semibold text-accent"
                : "font-medium text-muted hover:text-fg",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
