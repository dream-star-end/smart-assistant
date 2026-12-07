import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { DropdownMenuItem } from "../ui";

export {
  WorkspaceMobileSearchToggle,
  WorkspaceSearchBox as WorkspaceSearchInput,
  type WorkspaceMobileSearchToggleProps,
  type WorkspaceSearchBoxProps as WorkspaceSearchInputProps,
} from "../ui/WorkspaceFilterBar";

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
