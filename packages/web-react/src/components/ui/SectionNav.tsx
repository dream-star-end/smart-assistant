import { Search, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from "react";
import type { ProductFeatureId } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";

export type SectionNavItem<T extends string> = {
  id: T;
  label: string;
  /** 16px 线框图标（Manus 2.0 统一左导视觉）。 */
  icon?: ReactNode;
  /** 供内置搜索匹配的额外关键词（不展示）。 */
  keywords?: string[];
  featureId?: ProductFeatureId;
};

export type SectionNavActionItem = {
  id: string;
  label: string;
  icon?: ReactNode;
  keywords?: string[];
  onSelect: () => void;
  trailing?: ReactNode;
};

function matchesSearch(
  query: string,
  groupLabel: string,
  item: { label: string; keywords?: string[] },
): boolean {
  if (!query) return true;
  if (item.label.toLowerCase().includes(query)) return true;
  if (groupLabel.toLowerCase().includes(query)) return true;
  if (item.keywords?.some((kw) => kw.toLowerCase().includes(query))) return true;
  return false;
}

/**
 * 大弹窗(设置中心 / 管理中心)桌面左侧的统一分区导航：
 * 支持顶部账号卡(`headerSlot`)、内置实时搜索框(`searchable`)、清晰 11px 分组头 +
 * 16px 线框图标 + `#ECECEB`（暗色走语义 token）选中态，以及底部附加入口(`footer`)。
 *
 * a11y: role=tablist(竖排)+ roving tabindex,↑/↓/Home/End; tab id = `${idBase}-${id}`,
 * 只有选中项落 aria-controls = `${panelIdBase}-${id}`(其余面板未挂载,不留悬空引用)。
 */
export function SectionNav<T extends string>({
  value,
  onChange,
  groups,
  idBase,
  panelIdBase,
  "aria-label": ariaLabel,
  headerSlot,
  searchable = false,
  searchPlaceholder = "搜索",
  showGroupHeaders,
  extraGroups,
  footer,
  className,
}: {
  value: T;
  onChange: (id: T) => void;
  groups: { label: string; items: SectionNavItem<T>[] }[];
  /** tab 的 id 前缀,如 `settings-nav` → `settings-nav-account`。 */
  idBase: string;
  /** 面板 id 前缀,如 `settings-panel`。 */
  panelIdBase: string;
  "aria-label": string;
  /** 左侧顶部插槽（如设置中心账号卡）。 */
  headerSlot?: ReactNode;
  /** 启用内置圆角搜索框，按分组名 / 标签 / keywords 实时过滤导航项。 */
  searchable?: boolean;
  searchPlaceholder?: string;
  /** 是否在仅 1 个分组时仍显示分组标题；默认多组才显示。 */
  showGroupHeaders?: boolean;
  /** 位于 tablist 下方的快捷跳转分组（如设置中心直达管理中心功能），参与同一搜索过滤。 */
  extraGroups?: { label: string; items: SectionNavActionItem[] }[];
  /** 导航底部的附加入口(如管理中心「去市场添加」),在 tablist 之外。 */
  footer?: ReactNode;
  className?: string;
}) {
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();

  const visibleGroups = useMemo(
    () =>
      groups
        .map((group) => ({
          ...group,
          items: group.items.filter((it) => matchesSearch(normalizedQuery, group.label, it)),
        }))
        .filter((group) => group.items.length > 0),
    [groups, normalizedQuery],
  );

  const visibleExtraGroups = useMemo(
    () =>
      (extraGroups ?? [])
        .map((group) => ({
          ...group,
          items: group.items.filter((it) => matchesSearch(normalizedQuery, group.label, it)),
        }))
        .filter((group) => group.items.length > 0),
    [extraGroups, normalizedQuery],
  );

  const ids = visibleGroups.flatMap((g) => g.items.map((s) => s.id));
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const displayGroupHeader =
    showGroupHeaders ?? (groups.length + (extraGroups?.length ?? 0) > 1);
  const hasAnyVisible = visibleGroups.length > 0 || visibleExtraGroups.length > 0;
  const activeVisible = ids.includes(value);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (ids.length === 0) return;
    const index = ids.indexOf(value);
    const current = index >= 0 ? index : 0;
    let next = -1;
    if (event.key === "ArrowDown") next = (current + 1) % ids.length;
    else if (event.key === "ArrowUp") next = (current - 1 + ids.length) % ids.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = ids.length - 1;
    if (next < 0) return;
    event.preventDefault();
    onChange(ids[next]!);
    refs.current[next]?.focus();
  };

  return (
    <div className={cn("flex w-[228px] shrink-0 flex-col border-r border-border bg-bg/70", className)}>
      {headerSlot && <div className="shrink-0 px-3 pt-3 pb-1">{headerSlot}</div>}

      {searchable && (
        <div className="shrink-0 px-3 pt-2 pb-1.5">
          <div className="relative flex items-center">
            <Search
              size={14}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 text-faint"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="h-8 w-full rounded-lg border border-border bg-surface/90 pl-8 pr-7 text-body text-fg placeholder:text-faint outline-none transition-colors focus:border-border-strong focus:bg-surface focus:ring-2 focus:ring-ring/30 [&::-webkit-search-cancel-button]:hidden"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="清空搜索"
                className="absolute right-1.5 flex size-5 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={12} strokeWidth={2} />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 py-2">
        {!hasAnyVisible ? (
          <div className="px-3 py-8 text-center text-caption text-faint">
            未找到匹配项
          </div>
        ) : (
          <>
            {visibleGroups.length > 0 && (
              <div
                role="tablist"
                aria-label={ariaLabel}
                aria-orientation="vertical"
                onKeyDown={onKeyDown}
                className="flex flex-col gap-0.5"
              >
                {visibleGroups.map((group, groupIdx) => (
                  <div key={group.label} className="flex flex-col gap-0.5">
                    {displayGroupHeader ? (
                      <div
                        className={cn(
                          "px-2.5 pb-1 text-caption font-medium tracking-wide text-faint",
                          groupIdx === 0 ? "pt-1.5" : "pt-3.5",
                        )}
                      >
                        {group.label}
                      </div>
                    ) : (
                      groupIdx === 0 && <div className="pt-0.5" aria-hidden />
                    )}
                    {group.items.map((it) => {
                      const selected = it.id === value;
                      const index = ids.indexOf(it.id);
                      const tabIndex = selected || (!activeVisible && index === 0) ? 0 : -1;
                      return (
                        <button
                          key={it.id}
                          ref={(el) => {
                            refs.current[index] = el;
                          }}
                          type="button"
                          role="tab"
                          id={`${idBase}-${it.id}`}
                          aria-controls={selected ? `${panelIdBase}-${it.id}` : undefined}
                          aria-selected={selected}
                          tabIndex={tabIndex}
                          data-product-feature={it.featureId}
                          onClick={() => onChange(it.id)}
                          className={cn(
                            "flex w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-lg px-2.5 py-[7px] text-left text-body outline-none transition-[background-color,color] duration-150 ease-standard focus-visible:ring-2 focus-visible:ring-ring",
                            selected
                              ? "bg-sidebar-active font-medium text-fg"
                              : "text-muted hover:bg-hover hover:text-fg",
                          )}
                        >
                          {it.icon && (
                            <span
                              className={cn(
                                "flex size-4 shrink-0 items-center justify-center",
                                selected ? "text-fg" : "text-muted",
                              )}
                              aria-hidden="true"
                            >
                              {it.icon}
                            </span>
                          )}
                          <span className="min-w-0 truncate">{it.label}</span>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}

            {visibleExtraGroups.map((group) => (
              <div key={group.label} className="mt-3.5 flex flex-col gap-0.5">
                <div className="px-2.5 pb-1 text-caption font-medium tracking-wide text-faint">
                  {group.label}
                </div>
                {group.items.map((it) => (
                  <button
                    key={it.id}
                    type="button"
                    onClick={it.onSelect}
                    className="group flex w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-lg px-2.5 py-[7px] text-left text-body text-muted outline-none transition-[background-color,color] duration-150 ease-standard hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {it.icon && (
                      <span
                        className="flex size-4 shrink-0 items-center justify-center text-muted group-hover:text-fg"
                        aria-hidden="true"
                      >
                        {it.icon}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate">{it.label}</span>
                    {it.trailing}
                  </button>
                ))}
              </div>
            ))}
          </>
        )}
      </div>

      {footer && <div className="shrink-0 border-t border-border p-3">{footer}</div>}
    </div>
  );
}
