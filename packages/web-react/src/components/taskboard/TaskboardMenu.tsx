import {
  BarChart3,
  CalendarRange,
  FolderCog,
  FolderPlus,
  Kanban,
  Library,
  List,
  MoreHorizontal,
  ShieldAlert,
  Workflow,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
} from "../ui";

import type { TaskboardViewProps } from "./useTaskboardWorkspace";

import type { useTaskboardWorkspace } from "./useTaskboardWorkspace";

export function TaskboardMenu({ workspace, effectiveTaskView, onViewChange }: {
  workspace: ReturnType<typeof useTaskboardWorkspace>;
  effectiveTaskView: "list" | "board";
  onViewChange: TaskboardViewProps["onViewChange"];
}) {
  const { board, currentProject, setProjectMode, setStageSettingsOpen, setBoardSettingsOpen, setTemplateLibraryOpen } = workspace;
  const toggleTaskLayout = () => {
    onViewChange(effectiveTaskView === "board" ? "list" : "board");
  };

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <IconButton
          type="button"
          size="sm"
          shape="square"
          data-testid="taskboard-config-menu"
          aria-label="更多选项"
          title="更多"
          className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
        >
          <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[12.5rem]">
        <DropdownMenuItem
          data-testid="taskboard-layout-toggle"
          onSelect={toggleTaskLayout}
        >
          {effectiveTaskView === "board" ? (
            <>
              <List size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>切换为列表视图</span>
            </>
          ) : (
            <>
              <Kanban size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>切换为看板视图</span>
            </>
          )}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {currentProject ? (
          <DropdownMenuItem
            data-testid="project-edit-open"
            onSelect={() => setProjectMode("edit")}
          >
            <FolderCog size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>项目管理</span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          data-testid="project-create-open"
          onSelect={() => setProjectMode("create")}
        >
          <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>新建项目</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>高级设置</DropdownMenuLabel>
        <DropdownMenuItem
          data-testid="taskboard-stage-settings-open"
          disabled={!board.projectId}
          onSelect={() => setStageSettingsOpen(true)}
        >
          <Workflow size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>执行阶段</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="taskboard-board-settings-open"
          onSelect={() => setBoardSettingsOpen(true)}
        >
          <ShieldAlert size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>护栏与限额</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="taskboard-template-library-open"
          disabled={!board.projectId}
          onSelect={() => setTemplateLibraryOpen(true)}
        >
          <Library size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>模板库</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>统计与周报</DropdownMenuLabel>
        <DropdownMenuItem
          data-testid="taskboard-cost-stats-open"
          onSelect={() => onViewChange("cost")}
        >
          <BarChart3 size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>费用统计</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="taskboard-weekly-report-open"
          onSelect={() => onViewChange("weekly")}
        >
          <CalendarRange size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>每周汇总</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

}
