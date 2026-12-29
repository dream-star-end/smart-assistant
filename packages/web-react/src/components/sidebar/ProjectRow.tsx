import {
  Archive,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Folder,
  FolderOpen,
  Inbox,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings2,
  Trash2,
} from "lucide-react";
import type { DragEvent } from "react";
import { PROJECT_COLORS } from "../../lib/projectColors";
import type { ChatProject } from "../../lib/types";
import { cn } from "../../lib/utils";
import { SessionStatusDot } from "../SessionStatusDot";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  StatusPill,
} from "../ui";
import { PROJECT_DRAG_TYPE, SESSION_DRAG_TYPE } from "./constants";

export function ProjectRow({
  project: p,
  count,
  collapsed,
  runningCount = 0,
  unreadDoneCount = 0,
  dropActive,
  allowDrag,
  showMoveInMenu,
  canMoveUp,
  canMoveDown,
  immutable,
  active = false,
  onToggle,
  onOpen,
  onRename,
  onDelete,
  onOpenSettings,
  onOpenAssets,
  /** 在该项目下直接新建会话（非 default 组才由 Sidebar 传入）。 */
  onNewSession,
  onMoveUp,
  onMoveDown,
  onTogglePin,
  onArchive,
  onDragOverSession,
  onDragLeave,
  onDropSessionId,
  onProjectDragStart,
  onProjectDragOver,
  onProjectDrop,
}: {
  project: ChatProject;
  count: number;
  collapsed: boolean;
  /** 折叠时组内运行中数量；展开不展示，避免与会话行蓝点重复。 */
  runningCount?: number;
  /** 折叠时组内刚完成未查看数量；与运行中胶囊并排展示翠绿轻量提示。 */
  unreadDoneCount?: number;
  dropActive: boolean;
  allowDrag: boolean;
  showMoveInMenu: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  /** 虚拟 default 分组：可折叠、可接收会话，不可改名/删除/改色/拖拽排序。 */
  immutable?: boolean;
  /** 该项目主页正在主区打开（行高亮 + aria-current）。 */
  active?: boolean;
  onToggle?: (id: string) => void;
  /**
   * 打开项目主页。传入时行拆成两个按钮：名字打开主页、箭头只负责展开/折叠；
   * 不传（含 default 未分类组）保持整行切换展开的旧行为。
   */
  onOpen?: (id: string) => void;
  onRename?: (p: ChatProject) => void;
  onDelete?: (p: ChatProject) => void;
  onOpenSettings?: (p: ChatProject) => void;
  /** 虚拟 default 组专用：菜单只含「未分类的文件」。 */
  onOpenAssets?: (p: ChatProject) => void;
  /** 在该项目下直接新建会话；default 组不传（顶部「新建会话」已覆盖未分类）。 */
  onNewSession?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  /** 置顶/取消置顶(置顶项目排在最前)。 */
  onTogglePin?: (p: ChatProject) => void;
  /** 归档:从列表收起,定时任务随之停跑;在「已归档的项目」里可恢复。 */
  onArchive?: (p: ChatProject) => void;
  onDragOverSession: (e: DragEvent) => void;
  onDragLeave: () => void;
  onDropSessionId: (sessionId: string) => void;
  onProjectDragStart?: (e: DragEvent) => void;
  onProjectDragOver?: (e: DragEvent) => void;
  onProjectDrop?: (e: DragEvent) => void;
}) {
  const canMutate = !immutable;
  const showMutateMenu =
    canMutate && Boolean(onRename || onDelete || onOpenSettings || showMoveInMenu || onTogglePin || onArchive);
  const showAssetsOnlyMenu = Boolean(immutable && onOpenAssets);
  const showMenu = showMutateMenu || showAssetsOnlyMenu;
  const swatch = !immutable && PROJECT_COLORS.find((c) => c.key === p.color);
  // 图标列与一级导航、归档开关同一 16px 中轴，标题与下方会话左边缘整齐对齐。
  const icon = (
    <span className="flex size-4 shrink-0 items-center justify-center text-faint">
      {swatch ? (
        <span aria-hidden className={cn("size-2.5 rounded-full ring-1 ring-inset ring-black/10", swatch.dotClass)} />
      ) : immutable ? (
        <Inbox size={14} strokeWidth={1.65} aria-hidden />
      ) : collapsed ? (
        <Folder size={14} strokeWidth={1.65} aria-hidden />
      ) : (
        <FolderOpen size={14} strokeWidth={1.65} aria-hidden />
      )}
    </span>
  );
  const chevron = (
    <ChevronRight
      size={12}
      strokeWidth={1.65}
      aria-hidden
      className={cn(
        "shrink-0 text-faint transition-transform duration-200 ease-spring",
        !collapsed && "rotate-90",
      )}
    />
  );
  const trailing = (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1",
        // 桌面悬停 / 聚焦 / 菜单打开时把位置让给右侧操作钮：两者在同一条 flex 流里互换，
        // 名字按剩余宽度截断。以前操作钮绝对定位叠在行上，只淡出计数，长项目名会钻到「+」「⋯」底下（OCV5-364）。
        (onNewSession || showMenu) &&
          "[@media(hover:hover)]:group-hover:hidden [@media(hover:hover)]:group-focus-within:hidden [@media(hover:hover)]:group-has-[[data-state=open]]:hidden",
      )}
    >
      {collapsed && runningCount > 0 && (
        // 运行中数做成独立轻量提示，与右侧总数分开，不再被读成「12」（PR-01）。
        <span
          data-project-running={runningCount}
          title={`${runningCount} 个运行中`}
          aria-label={`${runningCount} 个运行中`}
          className="flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-1.5 py-px"
        >
          <SessionStatusDot running />
          <span className="tabular-nums text-caption font-medium text-status-running">{runningCount}</span>
        </span>
      )}
      {collapsed && unreadDoneCount > 0 && (
        <span
          data-project-unread-done={unreadDoneCount}
          title={`${unreadDoneCount} 个刚完成未查看`}
          aria-label={`${unreadDoneCount} 个刚完成未查看`}
          className="flex shrink-0 items-center gap-1 rounded-full bg-success-soft px-1.5 py-px text-success"
        >
          <StatusPill tone="done" decorative />
          <span className="tabular-nums text-caption font-medium">{unreadDoneCount}</span>
        </span>
      )}
      <span className="tabular-nums text-caption text-faint">{count}</span>
    </span>
  );
  return (
    <div
      draggable={canMutate && allowDrag}
      onDragStart={canMutate ? onProjectDragStart : undefined}
      onDragOver={(e) => {
        const types = [...e.dataTransfer.types];
        if (types.includes(SESSION_DRAG_TYPE)) {
          e.preventDefault();
          onDragOverSession(e);
          return;
        }
        if (canMutate && allowDrag && types.includes(PROJECT_DRAG_TYPE)) {
          e.preventDefault();
          onProjectDragOver?.(e);
        }
      }}
      onDragLeave={onDragLeave}
      onDrop={(e) => {
        e.preventDefault();
        const sid = e.dataTransfer.getData(SESSION_DRAG_TYPE);
        if (sid) {
          onDropSessionId(sid);
          return;
        }
        if (canMutate) onProjectDrop?.(e);
      }}
      style={{ height: "100%" }}
      data-project-row
      className="relative w-full min-w-0 sm:[@media(hover:hover)]:py-px"
    >
      <div
        className={cn(
          "group relative flex h-full w-full min-w-0 items-center overflow-hidden rounded-lg text-section transition-colors duration-150 ease-standard",
          dropActive
            ? "bg-accent-soft text-fg ring-1 ring-accent/40"
            : active
              ? "bg-sidebar-active font-medium text-fg shadow-sidebar-active"
              : "text-fg hover:bg-hover/75",
        )}
      >
        {onOpen && canMutate ? (
          <>
            <button
              type="button"
              data-project-open
              onClick={() => onOpen(p.id)}
              aria-current={active ? "page" : undefined}
              title={`${p.name} · 打开项目主页`}
              className="flex h-full min-w-0 shrink items-center gap-2 rounded-lg pl-2.5 pr-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {icon}
              <span className="min-w-0 truncate font-medium">{p.name}</span>
            </button>
            <button
              type="button"
              data-project-toggle
              onClick={() => onToggle?.(p.id)}
              aria-expanded={!collapsed}
              aria-label={collapsed ? `展开 ${p.name} 的会话` : `收起 ${p.name} 的会话`}
              className="oc-mobile-target flex h-full shrink-0 items-center justify-center rounded-md px-1 text-faint outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-w-8"
            >
              {chevron}
            </button>
            {/* 右侧留白 + 计数：grow shrink-0 保留 trailing 固有宽度防止与右侧「…」重叠溢出，项目名按钮负责截断。 */}
            <span
              data-project-trailing-area
              onClick={() => onOpen(p.id)}
              className="flex h-full grow shrink-0 cursor-pointer items-center justify-end pr-2.5 [@media(hover:none)]:pr-0.5"
            >
              {trailing}
            </span>
          </>
        ) : (
          <button
            type="button"
            onClick={() => onToggle?.(p.id)}
            aria-expanded={!collapsed}
            className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {icon}
            <span className="min-w-0 truncate font-medium">{p.name}</span>
            {/* 展开/折叠指示跟在名字后面、随状态旋转，左侧图标列留给项目身份（颜色 / 文件夹）。 */}
            {chevron}
            <span className="min-w-0 flex-1" />
            {trailing}
          </button>
        )}
        <div
          className={cn(
            "flex h-full shrink-0 items-center gap-0.5 pr-1",
            // 桌面：平时不占宽，悬停 / 聚焦 / 菜单打开时进入 flex 流（与上面 trailing 互换）。
            // 触屏没有悬停：「…」常显（「+」在触屏隐藏，菜单第一项就是新建会话）。
            "[@media(hover:hover)]:hidden [@media(hover:hover)]:group-hover:flex [@media(hover:hover)]:group-focus-within:flex [@media(hover:hover)]:has-[[data-state=open]]:flex",
          )}
        >
          {onNewSession && (
            // 触屏下「+」「…」两个 44px 常显按钮会把 268px 抽屉里的项目名挤到只剩 4 个字（PR-02）：
            // 触屏只留「…」菜单（菜单第一项就是「新建会话」），桌面 hover 仍直达。
            <IconButton
              aria-label={`在 ${p.name} 新建会话`}
              title="新建会话"
              variant="muted"
              size="xs"
              shape="square"
              className="oc-btn-tactile shrink-0 rounded-md [@media(hover:none)]:hidden"
              onClick={onNewSession}
            >
              <Plus size={14} strokeWidth={1.65} />
            </IconButton>
          )}
          {showMenu && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  aria-label={`项目 ${p.name} 更多`}
                  variant="muted"
                  size="xs"
                  shape="square"
                  className="oc-btn-tactile rounded-md [@media(hover:none)]:h-11 [@media(hover:none)]:w-9"
                >
                  <MoreHorizontal size={14} strokeWidth={1.65} />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44 rounded-xl">
                {onNewSession && (
                  <DropdownMenuItem
                    className="[@media(hover:none)]:min-h-11"
                    onSelect={() => onNewSession()}
                  >
                    <Plus size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                    新建会话
                  </DropdownMenuItem>
                )}
                {onNewSession && (onOpenSettings || onRename || showMoveInMenu || onDelete) && (
                  <DropdownMenuSeparator />
                )}
                {showAssetsOnlyMenu && (
                  <DropdownMenuItem
                    className="[@media(hover:none)]:min-h-11"
                    onSelect={() => onOpenAssets?.(p)}
                  >
                    <Paperclip size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                    未分类的文件
                  </DropdownMenuItem>
                )}
                {onOpenSettings && (
                  <DropdownMenuItem onSelect={() => onOpenSettings(p)}>
                    <Settings2 size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                    项目设置
                  </DropdownMenuItem>
                )}
                {onRename && (
                  <DropdownMenuItem onSelect={() => onRename(p)}>
                    <Pencil size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                    重命名
                  </DropdownMenuItem>
                )}
                {showMoveInMenu && (
                  <>
                    <DropdownMenuItem disabled={!canMoveUp} onSelect={() => onMoveUp?.()}>
                      <ArrowUp size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                      上移
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={!canMoveDown} onSelect={() => onMoveDown?.()}>
                      <ArrowDown size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                      下移
                    </DropdownMenuItem>
                  </>
                )}
                {onTogglePin && (
                  <DropdownMenuItem onSelect={() => onTogglePin(p)}>
                    {p.pinnedAt ? (
                      <PinOff size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                    ) : (
                      <Pin size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                    )}
                    {p.pinnedAt ? "取消置顶" : "置顶"}
                  </DropdownMenuItem>
                )}
                {onArchive && (
                  <DropdownMenuItem onSelect={() => onArchive(p)}>
                    <Archive size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                    归档
                  </DropdownMenuItem>
                )}
                {(onRename || onOpenSettings || showMoveInMenu || onTogglePin || onArchive) && onDelete && (
                  <DropdownMenuSeparator />
                )}
                {onDelete && (
                  <DropdownMenuItem destructive onSelect={() => onDelete(p)}>
                    <Trash2 size={14} strokeWidth={1.65} className="shrink-0" />
                    删除
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
    </div>
  );
}
