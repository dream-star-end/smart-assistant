import { Search, X } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useRef } from "react";
import { useHorizontalScrollFade } from "../../lib/ui/useHorizontalScrollFade";
import { cn } from "../../lib/utils";

export interface WorkspaceSearchBoxProps {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  ariaLabel: string;
  clearAriaLabel?: string;
  variant?: "desktop" | "mobile";
  className?: string;
  inputRef?: Ref<HTMLInputElement>;
}

/**
 * 专家 / 技能 / 插件三页统一的胶囊搜索框：
 * - desktop: h-8 rounded-full w-48 sm:block md:w-60（固定尺寸，切换页面顶栏零跳动）
 * - mobile: h-11 rounded-full text-base（防 iOS Safari 聚焦自动缩放）
 */
export function WorkspaceSearchBox({
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearAriaLabel = "清空搜索",
  variant = "desktop",
  className,
  inputRef,
}: WorkspaceSearchBoxProps) {
  const isMobile = variant === "mobile";

  return (
    <div
      className={cn(
        isMobile ? "relative sm:hidden" : "relative hidden w-48 sm:block md:w-60",
        className,
      )}
    >
      <Search
        size={isMobile ? 15 : 14}
        strokeWidth={1.75}
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute top-1/2 -translate-y-1/2 text-faint",
          isMobile ? "left-3.5" : "left-3",
        )}
      />
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className={cn(
          "oc-field-control w-full rounded-full border border-border-control/30 text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20",
          isMobile ? "h-11 pl-10 pr-10 text-base" : "h-8 pl-8 pr-7 text-body",
        )}
      />
      {value && (
        <button
          type="button"
          aria-label={clearAriaLabel}
          onClick={() => onChange("")}
          className={cn(
            "absolute right-2 top-1/2 flex -translate-y-1/2 items-center justify-center rounded-full text-faint hover:bg-hover hover:text-fg",
            isMobile ? "size-8" : "size-5",
          )}
        >
          <X size={isMobile ? 14 : 12} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export interface WorkspaceMobileSearchToggleProps {
  open: boolean;
  onToggle: () => void;
  showDivider?: boolean;
  ariaLabel?: string;
  className?: string;
}

/**
 * 二级「我的…」顶栏右侧胶囊内的移动端搜索展开按钮（<640px 显示）。
 */
export function WorkspaceMobileSearchToggle({
  open,
  onToggle,
  showDivider = true,
  ariaLabel = "展开搜索",
  className,
}: WorkspaceMobileSearchToggleProps) {
  return (
    <>
      {showDivider && <span className="h-3.5 w-px bg-border sm:hidden" aria-hidden="true" />}
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={onToggle}
        className={cn(
          "inline-flex size-7 items-center justify-center rounded-full text-fg transition-colors hover:bg-hover sm:hidden",
          className,
        )}
      >
        <Search size={15} strokeWidth={1.9} aria-hidden="true" />
      </button>
    </>
  );
}

export interface WorkspaceFilterPill<T extends string = string> {
  id: T;
  label: string;
  count?: number;
  countHighlight?: boolean;
  countTestId?: string;
  testId?: string;
}

export type WorkspaceCategoryPillsVariant = "skill" | "expert" | "plugin";

export interface WorkspaceCategoryPillsProps<T extends string = string> {
  ariaLabel: string;
  items: readonly WorkspaceFilterPill<T>[];
  value: T;
  onChange: (next: T) => void;
  variant?: WorkspaceCategoryPillsVariant;
  testId?: string;
  className?: string;
}

/**
 * 三大工作区统一的横滑分类/筛选胶囊栏。
 */
export function WorkspaceCategoryPills<T extends string = string>({
  ariaLabel,
  items,
  value,
  onChange,
  variant = "skill",
  testId,
  className,
}: WorkspaceCategoryPillsProps<T>) {
  const itemsKey = items.map((pill) => `${pill.id}:${pill.label}:${pill.count ?? ""}`).join("|");
  const activeIndex = items.findIndex((pill) => pill.id === value);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const { ref: scrollRef, edge, syncEdge, maskStyle } =
    useHorizontalScrollFade<HTMLFieldSetElement>(itemsKey);

  // 选中项位于渐隐遮罩或视口外时，仅滚动横向条将其平滑带入清晰视区（避免带动整页纵向跳动）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: itemsKey triggers re-alignment when pills change
  useEffect(() => {
    const container = scrollRef.current;
    if (!container || container.scrollWidth - container.clientWidth <= 1) return;
    const activeBtn = activeIndex >= 0 ? itemRefs.current[activeIndex] : null;
    if (!activeBtn) return;
    const fadePad = 32;
    const btnLeft = activeBtn.offsetLeft;
    const btnRight = btnLeft + activeBtn.offsetWidth;
    const viewLeft = container.scrollLeft;
    const viewRight = viewLeft + container.clientWidth;
    const hiddenOnLeft = viewLeft > 1 && btnLeft < viewLeft + fadePad;
    const hiddenOnRight =
      viewRight < container.scrollWidth - 1 && btnRight > viewRight - fadePad;
    if (!hiddenOnLeft && !hiddenOnRight) return;
    const maxScroll = container.scrollWidth - container.clientWidth;
    const targetLeft = Math.max(
      0,
      Math.min(maxScroll, btnLeft - (container.clientWidth - activeBtn.offsetWidth) / 2),
    );
    if (Math.abs(targetLeft - viewLeft) <= 1) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (typeof container.scrollTo === "function") {
      container.scrollTo({ left: targetLeft, behavior: reduced ? "auto" : "smooth" });
    } else {
      container.scrollLeft = targetLeft;
    }
  }, [activeIndex, itemsKey, scrollRef]);

  const fieldsetClass =
    variant === "expert"
      ? "expert-category-pills relative m-0 min-w-0 overscroll-x-contain border-0 p-0"
      : variant === "plugin"
        ? "no-scrollbar relative -mx-1 m-0 flex items-center gap-1.5 overflow-x-auto overscroll-x-contain border-0 p-0 px-1"
        : "no-scrollbar relative m-0 flex min-w-0 items-center gap-1.5 overflow-x-auto overscroll-x-contain border-0 p-0 pb-0.5";

  return (
    <fieldset
      ref={scrollRef}
      aria-label={ariaLabel}
      data-testid={testId}
      data-scroll-fade={edge}
      onScroll={syncEdge}
      style={maskStyle}
      className={cn(fieldsetClass, className)}
    >
      {items.map((pill, idx) => {
        const active = value === pill.id;
        const buttonClass =
          variant === "expert"
            ? "expert-category-pill"
            : variant === "plugin"
              ? cn(
                  "oc-btn-tactile min-h-8 shrink-0 rounded-full px-3.5 py-1 text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10",
                  active
                    ? "bg-hover font-semibold text-fg ring-1 ring-inset ring-border"
                    : "text-muted hover:bg-hover/60 hover:text-fg",
                )
              : "oc-skill-cat-pill inline-flex items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10";

        return (
          <button
            key={pill.id}
            ref={(el) => {
              itemRefs.current[idx] = el;
            }}
            type="button"
            data-active={variant === "skill" && active ? "true" : undefined}
            data-testid={pill.testId}
            aria-pressed={active}
            onClick={() => onChange(pill.id)}
            className={buttonClass}
          >
            <span>{pill.label}</span>
            {typeof pill.count === "number" && pill.count > 0 && (
              <span
                data-testid={pill.countTestId}
                className={cn(
                  "inline-flex min-w-4 items-center justify-center rounded-full px-1.5 text-micro font-medium tabular-nums",
                  pill.countHighlight ? "bg-accent-soft text-accent" : "bg-hover text-muted",
                )}
              >
                {pill.count}
              </span>
            )}
          </button>
        );
      })}
    </fieldset>
  );
}

export interface WorkspaceModeTab<T extends string = string> {
  id: T;
  label: string;
  testId?: string;
}

export interface WorkspaceFilterBarProps<
  TCategory extends string = string,
  TMode extends string = string,
> {
  /** Optional heading or custom leading slot (e.g. "推荐" heading). */
  leading?: ReactNode;
  /** Optional trailing slot (e.g. search status indicator or clear-search action). */
  trailing?: ReactNode;
  /** Optional mode switcher tabs (e.g. 专家 / 专家团). */
  modeTabs?: {
    ariaLabel: string;
    items: readonly WorkspaceModeTab<TMode>[];
    value: TMode;
    onChange: (next: TMode) => void;
    className?: string;
    tabClassName?: string;
  };
  /** Optional inline mobile search bar rendered inside the filter bar. */
  mobileSearch?: Omit<WorkspaceSearchBoxProps, "variant">;
  /** Optional category / filter pills row. */
  pills?: WorkspaceCategoryPillsProps<TCategory>;
  className?: string;
  headerClassName?: string;
}

/**
 * 三大工作区统一的筛选控制条原语：
 * 组合可选模式切换 Tab / 区块标题 + 状态提示 + 移动端搜索框 + 分类胶囊栏。
 */
export function WorkspaceFilterBar<
  TCategory extends string = string,
  TMode extends string = string,
>({
  leading,
  trailing,
  modeTabs,
  mobileSearch,
  pills,
  className,
  headerClassName,
}: WorkspaceFilterBarProps<TCategory, TMode>) {
  const hasHeaderRow = Boolean(leading || trailing || modeTabs);

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {mobileSearch && <WorkspaceSearchBox {...mobileSearch} variant="mobile" />}

      {hasHeaderRow && (
        <div className={cn("flex flex-wrap items-center justify-between gap-2", headerClassName)}>
          {modeTabs ? (
            <div
              role="tablist"
              aria-label={modeTabs.ariaLabel}
              className={modeTabs.className ?? "expert-mode-tabs"}
            >
              {modeTabs.items.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={modeTabs.value === tab.id}
                  data-testid={tab.testId}
                  onClick={() => modeTabs.onChange(tab.id)}
                  className={modeTabs.tabClassName ?? "expert-mode-tab"}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          ) : (
            leading
          )}
          {trailing}
        </div>
      )}

      {pills && pills.items.length > 0 && <WorkspaceCategoryPills {...pills} />}
    </div>
  );
}
