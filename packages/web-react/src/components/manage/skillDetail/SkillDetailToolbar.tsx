import {
  Archive,
  Check,
  Copy,
  Download,
  FileText,
  FlaskConical,
  History,
  Lock,
  MoreHorizontal,
  Pencil,
  Share2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { SkillSummary } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Spinner,
  Switch,
  Tooltip,
} from "../../ui";
import type { WorkbenchTab } from "../SkillEditor";

export interface SkillDetailToolbarProps {
  skill: SkillSummary;
  title: string;
  installedState: boolean;
  isHub: boolean;
  isWritable: boolean;
  canToggleEnable: boolean;
  isEnabled: boolean;
  toggling: boolean;
  canFork: boolean;
  showEvalEntry: boolean;
  copiedShare: boolean;
  downloading: boolean;
  archiving: boolean;
  uninstalling: boolean;
  onToggleEnable: (checked: boolean) => void;
  onShareCopy: () => void;
  onDownload: () => void;
  onOpenFiles: () => void;
  onOpenFork: () => void;
  onPublishToCommunity?: (skill: SkillSummary) => void;
  onOpenWorkbench?: (tab: WorkbenchTab) => void;
  onArchive?: () => void;
  onUninstall: () => void;
  onDelete?: () => void;
  onClose: () => void;
}

/** 技能详情顶部右侧统一轻工具栏（启停/只读标识、分享、导出、更多操作菜单、关闭）。 */
export function SkillDetailToolbar({
  skill,
  title,
  installedState,
  isHub,
  isWritable,
  canToggleEnable,
  isEnabled,
  toggling,
  canFork,
  showEvalEntry,
  copiedShare,
  downloading,
  archiving,
  uninstalling,
  onToggleEnable,
  onShareCopy,
  onDownload,
  onOpenFiles,
  onOpenFork,
  onPublishToCommunity,
  onOpenWorkbench,
  onArchive,
  onUninstall,
  onDelete,
  onClose,
}: SkillDetailToolbarProps) {
  const hasDesktopMoreActions = installedState || canFork;

  const switchControl = canToggleEnable ? (
    <Tooltip content={isEnabled ? "停用此技能" : "启用此技能"} side="bottom">
      <span className="inline-flex items-center">
        <Switch
          checked={isEnabled}
          disabled={toggling}
          onCheckedChange={onToggleEnable}
          aria-label={isEnabled ? `停用技能 ${title}` : `启用技能 ${title}`}
          className="oc-skill-emerald-switch h-5 w-9 [&>span]:size-4 [&>span]:data-[state=checked]:translate-x-4"
        />
      </span>
    </Tooltip>
  ) : installedState ? (
    <Tooltip
      content={
        isHub
          ? "市场安装技能（可在下方高级设置中调整适用专家或卸载）"
          : "系统只读技能，不支持修改启用状态"
      }
      side="bottom"
    >
      <span
        className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-hover/70 px-2 py-0.5 text-caption text-muted"
        aria-label="只读技能状态"
      >
        <Lock size={11} strokeWidth={1.8} aria-hidden="true" />
        <span>只读</span>
      </span>
    </Tooltip>
  ) : null;

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {switchControl}
      {/* 桌面端直接展示分享与导出按钮；移动端（<640px）收敛进「更多操作」菜单避免顶栏拥挤 */}
      <Tooltip content="复制技能调用指令" side="bottom">
        <IconButton
          size="sm"
          shape="square"
          aria-label="复制技能调用指令"
          onClick={onShareCopy}
          className="oc-icon-btn-tactile hidden text-muted hover:text-fg sm:inline-flex"
        >
          {copiedShare ? (
            <Check size={15} className="text-success" />
          ) : (
            <Share2 size={15} strokeWidth={1.75} />
          )}
        </IconButton>
      </Tooltip>
      {installedState && (
        <Tooltip content="导出技能 Markdown 文件" side="bottom">
          <IconButton
            size="sm"
            shape="square"
            aria-label="下载技能文件"
            disabled={downloading}
            onClick={onDownload}
            className="oc-icon-btn-tactile hidden text-muted hover:text-fg sm:inline-flex"
          >
            {downloading ? <Spinner size={14} /> : <Download size={15} strokeWidth={1.75} />}
          </IconButton>
        </Tooltip>
      )}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton
            size="sm"
            shape="square"
            aria-label="更多操作"
            className={cn(
              "oc-icon-btn-tactile text-muted hover:text-fg",
              !hasDesktopMoreActions && "sm:hidden",
            )}
          >
            <MoreHorizontal size={16} strokeWidth={1.75} />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[12.5rem]">
          <DropdownMenuItem
            data-testid="skill-detail-mobile-share-item"
            onSelect={onShareCopy}
            className="sm:hidden"
          >
            {copiedShare ? (
              <Check size={14} className="text-success" aria-hidden="true" />
            ) : (
              <Share2 size={14} aria-hidden="true" />
            )}
            <span>复制技能调用指令</span>
          </DropdownMenuItem>
          {installedState && (
            <DropdownMenuItem
              data-testid="skill-detail-mobile-download-item"
              disabled={downloading}
              onSelect={onDownload}
              className="sm:hidden"
            >
              {downloading ? <Spinner size={13} /> : <Download size={14} aria-hidden="true" />}
              <span>导出技能 Markdown</span>
            </DropdownMenuItem>
          )}
          {hasDesktopMoreActions && <DropdownMenuSeparator className="sm:hidden" />}
          {hasDesktopMoreActions && (
            <DropdownMenuItem onSelect={onOpenFiles}>
              <FileText size={14} aria-hidden="true" />
              <span>查看技能文件与源码</span>
            </DropdownMenuItem>
          )}
          {canFork && (
            <DropdownMenuItem data-testid="skill-detail-fork-menu-item" onSelect={onOpenFork}>
              <Copy size={14} aria-hidden="true" />
              <span>复制为自建技能</span>
            </DropdownMenuItem>
          )}
          {canToggleEnable && onPublishToCommunity && (
            <DropdownMenuItem
              data-testid="skill-detail-publish-menu-item"
              onSelect={() => onPublishToCommunity(skill)}
            >
              <Upload size={14} aria-hidden="true" />
              <span>发布到社区</span>
            </DropdownMenuItem>
          )}
          {installedState && onOpenWorkbench && (
            <>
              <DropdownMenuItem onSelect={() => onOpenWorkbench("body")}>
                <Pencil size={14} aria-hidden="true" />
                <span>{isWritable ? "进入编辑工作台" : "在工作台中查看"}</span>
              </DropdownMenuItem>
              {showEvalEntry && (
                <DropdownMenuItem onSelect={() => onOpenWorkbench("evals")}>
                  <FlaskConical size={14} aria-hidden="true" />
                  <span>{isWritable ? "评测与训练优化" : "查看评测"}</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => onOpenWorkbench("history")}>
                <History size={14} aria-hidden="true" />
                <span>历史版本</span>
              </DropdownMenuItem>
            </>
          )}
          {(isWritable && (onArchive || onDelete)) || (isHub && installedState) ? (
            <DropdownMenuSeparator />
          ) : null}
          {isWritable && onArchive && (
            <DropdownMenuItem
              disabled={archiving}
              onSelect={() => {
                onClose();
                onArchive();
              }}
            >
              <Archive size={14} aria-hidden="true" />
              <span>移入已收纳记录</span>
            </DropdownMenuItem>
          )}
          {isHub && installedState && (
            <DropdownMenuItem destructive disabled={uninstalling} onSelect={onUninstall}>
              <Trash2 size={14} aria-hidden="true" />
              <span>卸载此市场技能</span>
            </DropdownMenuItem>
          )}
          {isWritable && onDelete && (
            <DropdownMenuItem destructive onSelect={onDelete}>
              <Trash2 size={14} aria-hidden="true" />
              <span>删除技能</span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <IconButton
        size="sm"
        shape="square"
        aria-label="关闭"
        onClick={onClose}
        className="oc-icon-btn-tactile text-muted hover:text-fg"
      >
        <X size={16} strokeWidth={1.75} />
      </IconButton>
    </div>
  );
}
