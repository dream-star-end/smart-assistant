import {
  Archive,
  FolderInput,
  Monitor,
  MoreHorizontal,
  Pencil,
  Pin,
  SquareCheck,
  Trash2,
} from "lucide-react";
import { type PointerEvent as ReactPointerEvent, memo, useRef, useState } from "react";
import {
  type SessionNeedsYouKind,
  resolveSidebarDot,
  resolveSidebarDotLabel,
} from "../../lib/sessionStatus";
import type { ChatProject, Session } from "../../lib/types";
import { SIDEBAR_DOT_STATUS } from "../../lib/ui/statusTone";
import { cn } from "../../lib/utils";
import { SessionStatusDot } from "../SessionStatusDot";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  IconButton,
  StatusPill,
} from "../ui";
import { formatDate } from "../ui/TimeAgo";
import { formatCompactDuration, sessionDurationWindow } from "./compactDuration";
import { SESSION_DRAG_TYPE } from "./constants";
import { HighlightedText } from "./highlight";

export type SessionRowDeviceStatus = "online" | "offline" | "local_only";

/** 触屏长按呼出行菜单的阈值（与 iOS 系统长按手感接近）。 */
const LONG_PRESS_MS = 450;
/** 长按期间手指位移超过此值视为滚动，取消长按。 */
const LONG_PRESS_SLOP_PX = 8;

function SessionRowMoveToProjectSub({
  session: s,
  projects,
  onMoveToProject,
  onCreateProjectFromSession,
}: {
  session: Session;
  projects: ChatProject[];
  onMoveToProject: (s: Session, projectId: string | null) => void;
  onCreateProjectFromSession?: (s: Session) => void;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <FolderInput size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
        移动到项目
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-44 rounded-xl">
        {projects.length === 0 && !onCreateProjectFromSession && (
          <DropdownMenuItem disabled>还没有项目</DropdownMenuItem>
        )}
        {projects.map((p) => (
          <DropdownMenuItem
            key={p.id}
            disabled={s.projectId === p.id}
            onSelect={() => onMoveToProject(s, p.id)}
          >
            {p.name}
          </DropdownMenuItem>
        ))}
        {s.projectId && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onMoveToProject(s, null)}>
              移出项目
            </DropdownMenuItem>
          </>
        )}
        {onCreateProjectFromSession && (
          <>
            {(projects.length > 0 || s.projectId) && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => onCreateProjectFromSession(s)}>
              新建项目并移入…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/**
 * 侧栏会话行。memo:流式回合里 App/Sidebar 每帧重渲,行只在自己的数据变了才重渲(#1240)——
 * 所以运行态/终态由 Sidebar 算好以原始值传入，回调须是稳定引用(Sidebar 用 latest-ref 包装)。
 */
export const SessionRow = memo(function SessionRow({
  session: s,
  active,
  projects,
  indent,
  running,
  lastOutcome,
  lastErrorCode,
  needsYou,
  now,
  onSelect,
  onRename,
  onDelete,
  onTogglePin,
  onMoveToProject,
  onCreateProjectFromSession,
  onArchive,
  onMarkRead,
  unread,
  multiSelect,
  selected,
  onToggleSelected,
  onEnterMultiSelect,
  allowDrag,
  noHover,
  highlightQuery,
  projectHint,
  deviceName,
  deviceStatus,
}: {
  session: Session;
  active: boolean;
  projects: ChatProject[];
  indent?: boolean;
  /** 本 tab 发送中或服务端 runState=running(isSidebarSessionRunning)。 */
  running: boolean;
  /** 本 tab 终态优先，否则列表元数据。 */
  lastOutcome?: string | null;
  lastErrorCode?: string | null;
  /** 会话处于待用户回答 / 审批状态（显示 Q 版问号）。 */
  needsYou?: SessionNeedsYouKind | null;
  /** 只有运行中的行用到(用时算到现在);其余行由 Sidebar 传 0,30s 时钟不打穿它们的 memo。 */
  now: number;
  onSelect: (id: string) => void;
  onRename: (s: Session) => void;
  onDelete: (s: Session) => void;
  onTogglePin?: (s: Session) => void;
  onMoveToProject?: (s: Session, projectId: string | null) => void;
  onCreateProjectFromSession?: (s: Session) => void;
  onArchive?: (s: Session) => void;
  onMarkRead?: (id: string) => void;
  unread?: boolean;
  multiSelect: boolean;
  selected: boolean;
  onToggleSelected: (id: string) => void;
  onEnterMultiSelect: (id: string) => void;
  allowDrag: boolean;
  /** Exact (hover: none) media query, not inferred from the viewport width. */
  noHover?: boolean;
  /** 搜索态：标题里的命中词与消息命中一样用 <mark> 标出（S-11）。 */
  highlightQuery?: string;
  /** 「最近」视图与搜索结果中显示会话所在项目微胶囊。 */
  projectHint?: string;
  /** 本机对话所在电脑的名称（session.executionDeviceId 有值时显示电脑小图标）。 */
  deviceName?: string;
  /** 所在电脑的可用性；离线 / 仅限该电脑时图标置灰。undefined = 状态未知。 */
  deviceStatus?: SessionRowDeviceStatus;
}) {
  const title = s.title || "新对话";
  // 「更多」菜单关闭后的焦点归还：鼠标关闭不把焦点拉回 hover 才可见的触发钮（原行为），
  // 键盘关闭则保留 Radix 默认把焦点还给触发钮，Tab 序列不再从 body 重头开始（SR-02）。
  const menuViaKeyboardRef = useRef(false);
  // null: never opened. Keep the trigger mounted, but don't build every
  // project's menu entry on every row until needed. Retain it for exit/focus.
  const [menuOpen, setMenuOpen] = useState<boolean | null>(null);
  // 触屏长按：iOS Safari 不派发 contextmenu，自己计时；长按成功后吞掉随后的那次 click，
  // 避免「呼出菜单 + 顺带切会话」。每次按下先复位，残留标记不会吞掉下一次正常点按。
  const pressRef = useRef<{ timer: number; x: number; y: number } | null>(null);
  const swallowClickRef = useRef(false);
  // On touch, non-active rows render a lightweight visible 「⋯」 button and lazily mount
  // DropdownMenu only when tapped/long-pressed so mobile users don't have to discover hidden long-press.
  const mountMenu = active || !noHover || menuOpen !== null;
  const cancelPress = () => {
    if (!pressRef.current) return;
    window.clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  };
  const onRowPointerDown = (e: ReactPointerEvent) => {
    swallowClickRef.current = false;
    if (e.pointerType !== "touch" || multiSelect) return;
    cancelPress();
    const { clientX: x, clientY: y } = e;
    pressRef.current = {
      x,
      y,
      timer: window.setTimeout(() => {
        pressRef.current = null;
        swallowClickRef.current = true;
        navigator.vibrate?.(8);
        setMenuOpen(true);
      }, LONG_PRESS_MS),
    };
  };
  const onRowPointerMove = (e: ReactPointerEvent) => {
    const p = pressRef.current;
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_SLOP_PX) cancelPress();
  };

  const dot = resolveSidebarDot({ running, lastOutcome, lastErrorCode, needsYou }, unread);
  const duration = sessionDurationWindow(s, running, now);
  const durationText = duration ? formatCompactDuration(duration.endAt - duration.startAt) : "";
  const durationTitle = duration
    ? `${formatDate(duration.startAt, "datetime")} → ${running ? "现在" : formatDate(duration.endAt, "datetime")}`
    : undefined;

  return (
    // 外层负责行高与克制缩进（无突兀长竖线）；内层承载温润微抬升选中面，
    // 前导状态槽固定宽度占位，保证全部会话标题左边缘严格垂直对齐。
    <div
      draggable={allowDrag && Boolean(onMoveToProject)}
      onDragStart={(e) => {
        e.dataTransfer.setData(SESSION_DRAG_TYPE, s.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      style={{ height: "100%" }}
      data-session-row
      data-indented={indent ? "true" : undefined}
      className={cn("relative sm:[@media(hover:hover)]:py-px", indent && "pl-2")}
    >
      <div
        onPointerDown={onRowPointerDown}
        onPointerMove={onRowPointerMove}
        onPointerUp={cancelPress}
        onPointerCancel={cancelPress}
        onPointerLeave={cancelPress}
        onContextMenu={(e) => {
          // 桌面右键 / Android 长按：直接呼出同一份行菜单。多选态下保持系统默认。
          if (multiSelect) return;
          e.preventDefault();
          cancelPress();
          setMenuOpen(true);
        }}
        data-active={active ? "true" : undefined}
        className={cn(
          "group relative flex h-full items-center rounded-sm pl-2 pr-1 text-section transition-colors duration-150 ease-standard",
          "[-webkit-touch-callout:none] [@media(hover:none)]:select-none",
          active
            ? "bg-sidebar-active font-medium text-fg shadow-sidebar-active"
            : selected
              ? "bg-accent-soft text-fg ring-1 ring-inset ring-accent/20"
              : "text-muted hover:bg-hover/75 hover:text-fg",
          menuOpen && !active && "bg-hover/75 text-fg",
        )}
      >
        {/* 多选态复选框放在状态点左侧而不是替换它：勾选时仍能看到运行 / 出错 / 未读（SR-04）。 */}
        {multiSelect && (
          <label className="relative z-[1] -ml-1 mr-1.5 flex h-full min-w-6 shrink-0 items-center justify-center [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11">
            <input
              type="checkbox"
              checked={selected}
              onChange={() => onToggleSelected(s.id)}
              aria-label={`选择 ${title}`}
              className="size-3.5 accent-accent"
            />
          </label>
        )}
        <span
          data-session-lead
          className="relative z-[1] mr-1.5 flex size-3.5 shrink-0 items-center justify-center"
        >
          <SessionStatusDot
            running={running}
            lastOutcome={lastOutcome}
            lastErrorCode={lastErrorCode}
            needsYou={needsYou}
            unread={unread}
          />
        </span>
        <button
          type="button"
          onClick={() => {
            if (swallowClickRef.current) {
              swallowClickRef.current = false;
              return;
            }
            if (!running) onMarkRead?.(s.id);
            onSelect(s.id);
          }}
          aria-current={active ? "true" : undefined}
          aria-label={title}
          title={title}
          // 命中区铺满整行：点状态点 / 用时区也能切会话（原先只有标题文字可点）。
          className="flex h-full min-w-0 flex-1 items-center rounded-sm text-left outline-none after:absolute after:inset-0 after:rounded-sm after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-ring"
        >
          {/* 未读只用行首的点表示，不加粗（UI-SPEC §4.3）。 */}
          <span className={cn("truncate", active && "font-medium")}>
            {highlightQuery?.trim() ? (
              <HighlightedText text={title} query={highlightQuery} />
            ) : (
              title
            )}
          </span>
          {s.executionDeviceId && (
            <span
              data-testid="session-row-local"
              data-device-status={deviceStatus}
              title={deviceStatus === "offline" ? `「${deviceName ?? "这台电脑"}」离线`
                : deviceStatus === "local_only" ? `仅限在「${deviceName ?? "那台电脑"}」上使用`
                : `在「${deviceName ?? "本机"}」上运行`}
              className={cn("ml-1.5 inline-flex shrink-0",
                deviceStatus === "offline" || deviceStatus === "local_only" ? "text-faint/50" : "text-faint")}
            >
              <Monitor size={12} strokeWidth={1.8} aria-hidden />
              <span className="sr-only">{deviceStatus === "offline" ? "本机对话，电脑离线" : "本机对话"}</span>
            </span>
          )}
          {projectHint && (
            <span
              data-testid="session-row-project"
              title={projectHint}
              className="ml-1.5 max-w-[74px] shrink-0 truncate rounded bg-fg/[0.055] px-1.5 py-px text-micro text-faint"
            >
              {projectHint}
            </span>
          )}
        </button>
        {/* 尾部槽：空闲无用时行默认 0 宽不白占 24px，桌面 hover / focus-within / 菜单展开时平滑撑开并显现「更多」；
            有 durationText 时仅按文本自然宽占位；触屏端所有会话行均提供可见「⋯」入口（仍保留长按手势）。 */}
        <div
          data-session-trailing
          className={cn(
            "relative z-[1] flex h-full shrink-0 items-center justify-end transition-[width,margin] duration-150",
            durationText
              ? "ml-1 min-w-0 [@media(hover:hover)]:group-hover:min-w-6 [@media(hover:hover)]:group-focus-within:min-w-6"
              : "w-0 min-w-0 [@media(hover:hover)]:group-hover:ml-1 [@media(hover:hover)]:group-hover:w-6 [@media(hover:hover)]:group-focus-within:ml-1 [@media(hover:hover)]:group-focus-within:w-6",
            menuOpen && (durationText ? "min-w-6" : "ml-1 w-6"),
            menuOpen && "[@media(hover:hover)]:max-sm:min-w-11",
            "[@media(hover:hover)]:max-sm:group-hover:min-w-11 [@media(hover:hover)]:max-sm:group-focus-within:min-w-11",
            "[@media(hover:none)]:ml-1 [@media(hover:none)]:w-auto",
          )}
        >
          {durationText && (
            <span
              title={durationTitle}
              data-session-duration
              className={cn(
                "pointer-events-none pr-0.5 tabular-nums text-caption text-faint transition-opacity duration-150",
                "[@media(hover:hover)]:group-hover:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-0",
                menuOpen && "opacity-0",
                "[@media(hover:none)]:hidden",
              )}
            >
              {durationText}
            </span>
          )}
          {!mountMenu ? (
            <IconButton
              aria-label="更多"
              variant="muted"
              size="xs"
              shape="square"
              onClick={(e) => {
                e.stopPropagation();
                setMenuOpen(true);
              }}
              className="oc-btn-tactile rounded-md text-faint hover:text-fg [@media(hover:none)]:static [@media(hover:none)]:opacity-80"
            >
              <MoreHorizontal size={14} strokeWidth={1.65} />
            </IconButton>
          ) : <DropdownMenu open={menuOpen === true} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <IconButton
                aria-label="更多"
                variant="muted"
                size="xs"
                shape="square"
                className={cn(
                  "oc-btn-tactile absolute right-0 top-1/2 -translate-y-1/2 rounded-md opacity-0 transition-[opacity,background-color,color] duration-150 data-[state=open]:opacity-100",
                  "[@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100",
                  "[@media(hover:none)]:static [@media(hover:none)]:translate-y-0 [@media(hover:none)]:opacity-100",
                )}
              >
                <MoreHorizontal size={14} strokeWidth={1.65} />
              </IconButton>
            </DropdownMenuTrigger>
            {menuOpen !== null && <DropdownMenuContent
              align="end"
              className="w-44 rounded-xl"
              onKeyDown={() => {
                menuViaKeyboardRef.current = true;
              }}
              onPointerDown={() => {
                menuViaKeyboardRef.current = false;
              }}
              onCloseAutoFocus={(e) => {
                if (!menuViaKeyboardRef.current) e.preventDefault();
                menuViaKeyboardRef.current = false;
              }}
            >
              {/* 状态点的说明：桌面悬停有 title，触屏长按呼出的就是这份菜单，第一行写清楚。 */}
              {dot !== "none" && (
                <>
                  <DropdownMenuLabel>
                    <StatusPill
                      status={SIDEBAR_DOT_STATUS[dot]}
                      label={resolveSidebarDotLabel(dot, needsYou)}
                      variant="pill"
                    />
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem onSelect={() => onRename(s)}>
                <Pencil size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                重命名
              </DropdownMenuItem>
              {onTogglePin && (
                <DropdownMenuItem onSelect={() => onTogglePin(s)}>
                  <Pin size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                  {s.pinned ? "取消置顶" : "置顶"}
                </DropdownMenuItem>
              )}
              {onArchive && (
                <DropdownMenuItem onSelect={() => onArchive(s)}>
                  <Archive size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                  {s.archived ? "取消归档" : "归档"}
                </DropdownMenuItem>
              )}
              {onMoveToProject && (
                <SessionRowMoveToProjectSub
                  session={s}
                  projects={projects}
                  onMoveToProject={onMoveToProject}
                  onCreateProjectFromSession={onCreateProjectFromSession}
                />
              )}
              <DropdownMenuItem onSelect={() => onEnterMultiSelect(s.id)}>
                <SquareCheck size={14} strokeWidth={1.65} className="shrink-0 text-muted" />
                多选
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem destructive onSelect={() => onDelete(s)}>
                <Trash2 size={14} strokeWidth={1.65} className="shrink-0" />
                删除
              </DropdownMenuItem>
            </DropdownMenuContent>}
          </DropdownMenu>}
        </div>
      </div>
    </div>
  );
});
