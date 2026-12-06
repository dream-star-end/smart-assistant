import type { LucideIcon } from "lucide-react";
import { Search, X } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { cn } from "../../lib/utils";
import { DropdownMenuItem } from "../ui";

export interface WorkspaceSearchInputProps {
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
export function WorkspaceSearchInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearAriaLabel = "清空搜索",
  variant = "desktop",
  className,
  inputRef,
}: WorkspaceSearchInputProps) {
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
          "w-full rounded-full border border-border bg-surface text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring",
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

export interface WorkspaceActionMenuItemProps {
  icon: LucideIcon;
  title: string;
  description: string;
  recommended?: boolean;
  accent?: boolean;
  badge?: ReactNode;
  testId?: string;
  onSelect: () => void;
}

/**
 * 专家 / 技能 / 插件三页顶栏「+ 添加…」菜单统一的双行卡片式菜单项。
 */
export function WorkspaceActionMenuItem({
  icon: Icon,
  title,
  description,
  recommended = false,
  accent = false,
  badge,
  testId,
  onSelect,
}: WorkspaceActionMenuItemProps) {
  return (
    <DropdownMenuItem
      data-testid={testId}
      className={cn("items-start", accent ? "py-2.5" : "py-2")}
      onSelect={onSelect}
    >
      <Icon
        size={15}
        strokeWidth={accent ? 1.85 : 1.8}
        aria-hidden="true"
        className={cn("mt-0.5 shrink-0", accent && "text-accent")}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1.5 font-medium text-fg">
          <span className="truncate">{title}</span>
          {recommended && (
            <span className="shrink-0 rounded-md bg-accent/12 px-1.5 py-0.5 text-micro font-semibold text-accent">
              推荐
            </span>
          )}
          {badge}
        </span>
        <span className="text-caption font-normal text-muted">{description}</span>
      </span>
    </DropdownMenuItem>
  );
}
