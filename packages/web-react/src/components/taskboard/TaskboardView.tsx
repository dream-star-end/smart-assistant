import { TaskboardMenu } from "./TaskboardMenu";
import { ArrowLeft, CircleHelp, Clock, FolderKanban, FolderPlus, Kanban, Plus, Search, X, Zap } from "lucide-react";
import { useCallback } from "react";
import { useDeveloperMode } from "../../lib/developerMode";
import { isImeComposingKeyEvent } from "../../lib/ime";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { TICKET_PRIORITIES, TICKET_TYPES, TICKET_TYPE_LABEL, type TicketType, writeLastProjectId } from "../../lib/taskboard";
import { cn } from "../../lib/utils";
import { Button, EmptyState, Field, IconButton, Input, ListSkeleton, Modal, Switch, Tabs, Tooltip } from "../ui";
import { Select } from "../ui/Select";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";
import { BoardColumns } from "./BoardColumns";
import { BoardSettingsPanel } from "./BoardSettingsPanel";
import { CostStatsView } from "./CostStatsView";
import { EventTasksTab } from "./EventTasksTab";
import { ProjectSettings } from "./ProjectSettings";
import { ScheduledTasksTab } from "./ScheduledTasksTab";
import { StageSettings } from "./StageSettings";
import { TemplateLibrary } from "./TemplateLibrary";
import { TicketDrawer } from "./TicketDrawer";
import { TicketListView } from "./TicketListView";
import { WeeklyReportView } from "./WeeklyReportView";
import { humanizePriority } from "./fourColumnModel";

import { useTaskboardWorkspace, type TaskboardViewProps } from "./useTaskboardWorkspace";
import { taskboardActions } from "./taskboardActions";

type TopSection = "tasks" | "scheduled" | "events";

function TaskboardStateFallback({
  bootstrapReady, bootstrapError, boardLoading, boardHasTickets, boardError,
  activeBoardProjectId, boardProjectId, effectiveTaskView,
  onRetryBootstrap, onRetryBoard, onCreateProject,
}: {
  bootstrapReady: boolean; bootstrapError: string | null; boardLoading: boolean;
  boardHasTickets: boolean; boardError: string | null; activeBoardProjectId: string | null;
  boardProjectId: string | null; effectiveTaskView: "board" | "list";
  onRetryBootstrap: () => void; onRetryBoard: () => void; onCreateProject: () => void;
}) {
  if (!bootstrapReady || (boardLoading && !boardHasTickets) || (activeBoardProjectId && !boardProjectId && boardLoading)) {
    return (
      <div className="px-4 sm:px-6">
        <ListSkeleton rows={6} variant={effectiveTaskView === "board" ? "card" : "row"} />
      </div>
    );
  }
  if (bootstrapError) {
    return (
      <EmptyState
        icon={Kanban}
        title="我的任务加载失败"
        hint={bootstrapError}
        action={<Button type="button" variant="secondary" onClick={onRetryBootstrap}>重试</Button>}
      />
    );
  }
  if (boardError) {
    return (
      <EmptyState
        icon={Kanban}
        title="我的任务加载失败"
        hint={boardError}
        action={<Button type="button" variant="secondary" onClick={onRetryBoard}>重试</Button>}
      />
    );
  }
  if (!activeBoardProjectId || !boardProjectId) {
    return (
      <EmptyState
        icon={Kanban}
        title="还没有工作项目"
        hint="创建一个工作项目后，就可以把待办任务交给专家排队处理。"
        action={
          <Button type="button" variant="primary" data-testid="board-empty-create-project" onClick={onCreateProject}>
            <FolderPlus size={14} aria-hidden="true" />
            新建项目
          </Button>
        }
      />
    );
  }
  return null;
}

function CreateTicketModal({
  open, onClose, hasCreateDraft, onClearDraft, draftTitle, setDraftTitle, draftBody, setDraftBody,
  draftPriority, setDraftPriority, draftType, setDraftType, draftQueueImmediately,
  setDraftQueueImmediately, developerMode, createBusy, onSubmit,
}: {
  open: boolean; onClose: () => void; hasCreateDraft: boolean; onClearDraft: () => void;
  draftTitle: string; setDraftTitle: (v: string) => void;
  draftBody: string; setDraftBody: (v: string) => void;
  draftPriority: (typeof TICKET_PRIORITIES)[number]; setDraftPriority: (v: (typeof TICKET_PRIORITIES)[number]) => void;
  draftType: TicketType; setDraftType: (v: TicketType) => void;
  draftQueueImmediately: boolean; setDraftQueueImmediately: (v: boolean) => void;
  developerMode: boolean; createBusy: boolean; onSubmit: () => void;
}) {
  return (
    <Modal open={open} onOpenChange={(next) => { if (!next) onClose(); }} title="新建任务" description="写下你想交给专家处理的事项，默认先放入「待开始」。" size="md">
      <div data-testid="ticket-create-form" className="flex flex-col gap-4">
        {hasCreateDraft && (
          <div data-testid="ticket-create-draft-banner" className="oc-surface-recessed flex items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-caption text-muted">
            <span>已保留当前未提交草稿</span>
            <button type="button" data-testid="ticket-create-clear-draft" onClick={onClearDraft} className="font-medium text-accent hover:underline">清空草稿</button>
          </div>
        )}
        <Field label="任务名称" required>
          <Input aria-label="任务名称" placeholder="例如：整理本周竞品更新并输出要点摘要" value={draftTitle} onChange={(e) => setDraftTitle(e.target.value)} onKeyDown={(e) => { if (isImeComposingKeyEvent(e)) return; if (e.key === "Enter" && !createBusy) onSubmit(); }} />
        </Field>
        <Field label="补充说明（选填）" hint="支持 Markdown：背景资料、具体要求或期望格式">
          <textarea aria-label="补充说明" data-testid="ticket-create-body" placeholder="补充上下文、具体目标或验收标准…" className="oc-field-control min-h-24 w-full rounded-lg border border-border-control/30 px-3.5 py-2.5 text-base leading-relaxed text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-sm" value={draftBody} onChange={(e) => setDraftBody(e.target.value)} />
        </Field>
        <div className="flex flex-col gap-1.5">
          <span className="text-caption font-medium text-muted">优先级</span>
          <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="任务优先级">
            {TICKET_PRIORITIES.map((p) => (
              <button
                key={p}
                type="button"
                // biome-ignore lint/a11y/useSemanticElements: tactile card radio button group
                role="radio"
                aria-checked={draftPriority === p}
                data-testid={`ticket-create-priority-${p}`}
                onClick={() => setDraftPriority(p)}
                className={cn(
                  "rounded-lg border px-2.5 py-1.5 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                  draftPriority === p ? "border-accent/40 bg-accent-soft text-accent" : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg",
                )}
              >
                {humanizePriority(p)}
              </button>
            ))}
          </div>
        </div>
        {developerMode && (
          <Field label="任务类型（开发者模式）" hint="不同类型可绑定独立的执行阶段流程。">
            <Select aria-label="任务类型" data-testid="ticket-create-type" inputSize="sm" value={draftType} onValueChange={(v) => setDraftType(v as TicketType)} options={TICKET_TYPES.map((t) => ({ value: t, label: TICKET_TYPE_LABEL[t] }))} />
          </Field>
        )}
        <div className="oc-surface-recessed flex items-center justify-between gap-3 rounded-xl px-3.5 py-3">
          <div className="min-w-0">
            <div className="text-body font-medium text-fg">创建后立即加入排队执行</div>
            <p className="mt-0.5 text-caption text-muted">
              {draftQueueImmediately ? "将直接进入「排队中」，等待专家自动开始处理。" : "默认落在「待开始」，等你准备好再加入排队。"}
            </p>
          </div>
          <Switch checked={draftQueueImmediately} onCheckedChange={setDraftQueueImmediately} aria-label="创建后立即加入排队执行" />
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border/60 pt-3">
          <Button type="button" size="sm" variant="ghost" onClick={() => { onClearDraft(); onClose(); }}>取消</Button>
          <Button type="button" size="sm" variant="accent" aria-label="创建任务" data-testid="ticket-create-submit" loading={createBusy} disabled={createBusy} onClick={onSubmit}>
            {createBusy ? "创建中…" : "创建任务"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function TaskboardView(props: TaskboardViewProps) {
  const { auth, view, ticketId, onViewChange, onOpenTicket, onOpenMobileNav, onOpenSession, sessionIds = [], sidebarCollapsed, onExpandSidebar, sessionUnreadCount, updateAvailable, onReloadForUpdate, onAskInChat, onOpenHelp, onOpenPlugins } = props;
  const [developerMode] = useDeveloperMode();
  const workspace = useTaskboardWorkspace(props);
  const {
    setBootstrapProjects, bootstrapReady, bootstrapError, setBootstrapReloadTick, activeBoardProjectId,
    setActiveBoardProjectId, scheduledActiveCount, setScheduledActiveCount, eventsActiveCount,
    setEventsActiveCount, scheduledCreateNonce, setScheduledCreateNonce, eventsCreateNonce,
    setEventsCreateNonce, board, activeProjects, confirmEl, promptEl, desktop, creating, setCreating,
    draftTitle, setDraftTitle, draftBody, setDraftBody, draftPriority, setDraftPriority, draftType,
    setDraftType, draftQueueImmediately, setDraftQueueImmediately, boardSearch, setBoardSearch,
    reviseOpen, setReviseOpen, lastTaskView, projectMode, setProjectMode, stageSettingsOpen,
    setStageSettingsOpen, boardSettingsOpen, setBoardSettingsOpen, templateLibraryOpen,
    setTemplateLibraryOpen, batchBusy, setDetailTicket, filteredBoardTickets, activeBoardCount,
    webhookTickets, selected, actionTicket, openTicket, currentProject, boardStages,
    latestRunByTicketId, latestRunStatusByTicketId, handleExecutionObserved,
  } = workspace;
  const {
    handleMoveColumn, handleBatchListAction, renderCardActions, submitCreate, openCreate,
  } = taskboardActions(workspace, ticketId, developerMode);
  const hasCreateDraft = Boolean(draftTitle.trim() || draftBody.trim());
  const clearCreateDraft = () => {
    setDraftTitle("");
    setDraftBody("");
    setDraftPriority("P2");
    setDraftType("feature");
    setDraftQueueImmediately(false);
  };
  // 分区路由：scheduled → 定时任务，events → 事件触发任务，cost/weekly → 深链兼容视图，其余 → 任务看板
  const isLegacyReportView = view === "cost" || view === "weekly";
  const topSection: TopSection =
    view === "scheduled" ? "scheduled" : view === "events" ? "events" : "tasks";
  const effectiveTaskView: "board" | "list" = view === "list" ? "list" : "board";

  const switchTopSection = (next: string) => {
    if (next === "scheduled") {
      onViewChange("scheduled");
    } else if (next === "events") {
      onViewChange("events");
    } else {
      onViewChange(lastTaskView);
    }
  };

  const moreMenu = (
    <TaskboardMenu workspace={workspace} effectiveTaskView={effectiveTaskView} onViewChange={onViewChange} />
  );

  const renderTaskBoardContent = () => {
    const fallback = (
      <TaskboardStateFallback
        bootstrapReady={bootstrapReady}
        bootstrapError={bootstrapError}
        boardLoading={board.loading}
        boardHasTickets={Boolean(board.tickets)}
        boardError={board.error}
        activeBoardProjectId={activeBoardProjectId}
        boardProjectId={board.projectId}
        effectiveTaskView={effectiveTaskView}
        onRetryBootstrap={() => setBootstrapReloadTick((n) => n + 1)}
        onRetryBoard={() => void board.refresh()}
        onCreateProject={() => setProjectMode("create")}
      />
    );
    if (
      !bootstrapReady ||
      (board.loading && !board.tickets) ||
      bootstrapError ||
      board.error ||
      !activeBoardProjectId ||
      !board.projectId
    ) {
      return fallback;
    }
    if (effectiveTaskView === "board") {
      return (
        <BoardColumns
          tickets={filteredBoardTickets}
          searchQuery={boardSearch}
          onClearSearch={() => setBoardSearch("")}
          onOpenTicket={openTicket}
          renderActions={(ticket) => renderCardActions(ticket, "board")}
          onMoveColumn={(ticket, col) => void handleMoveColumn(ticket, col)}
          onCreateTicket={openCreate}
          latestRunByTicketId={latestRunByTicketId}
          latestRunStatusByTicketId={latestRunStatusByTicketId}
          agents={board.agents}
          stages={boardStages}
          stoppingTargets={board.stoppingTargets}
        />
      );
    }
    return (
      <TicketListView
        tickets={board.tickets ?? []}
        scopeKey={board.projectId}
        query={board.listQuery}
        agents={board.agents}
        onQueryChange={(q) => void board.applyListQuery(q)}
        onOpenTicket={openTicket}
        renderActions={(ticket) => renderCardActions(ticket, "list")}
        total={board.listTotal}
        onLoadMore={() => void board.loadMoreTickets()}
        loadingMore={board.listLoadingMore}
        onCreateTicket={openCreate}
        onBatchAction={handleBatchListAction}
        batchBusy={batchBusy}
      />
    );
  };

  const createButtonDisabled =
    !bootstrapReady ||
    Boolean(bootstrapError) ||
    (Boolean(activeBoardProjectId) && !board.projectId);

  const handleSelectProject = useCallback((nextId: string) => {
    setBoardSearch("");
    setActiveBoardProjectId(nextId || null);
    if (nextId) writeLastProjectId(nextId);
  }, [setBoardSearch, setActiveBoardProjectId]);

  const panelId = `taskboard-section-panel-${topSection}`;

  return (
    <div data-testid="taskboard-root" className="flex h-full min-h-0 flex-col bg-bg">
      <WorkspaceShellHeader
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        updateAvailable={updateAvailable}
        onReloadForUpdate={onReloadForUpdate}
        contentClassName="gap-x-3"
      >
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-title font-semibold tracking-tight text-fg">我的任务</h1>
        </div>

        <div
          data-testid="taskboard-responsive-toolbar"
          className="ml-auto flex min-w-0 items-center gap-1.5 sm:gap-2"
        >
          {topSection === "tasks" && activeProjects.length >= 2 && (
            <span className="oc-inline-select flex min-w-0 max-w-[9.5rem] items-center gap-1 sm:max-w-[14rem] md:max-w-[16rem]">
              <FolderKanban
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="shrink-0 text-faint"
              />
              <Select
                id="taskboard-project-select"
                data-testid="taskboard-project-select"
                aria-label="切换项目"
                title={
                  currentProject?.name
                    ? `${currentProject.name} (${currentProject.key})`
                    : currentProject?.key
                }
                variant="ghost"
                inputSize="sm"
                value={activeBoardProjectId ?? ""}
                onValueChange={handleSelectProject}
                options={activeProjects.map((p) => {
                  const baseLabel = p.name || p.key;
                  const duplicated =
                    Boolean(p.name) &&
                    activeProjects.some((other) => other.id !== p.id && other.name === p.name);
                  return {
                    value: p.id,
                    label: duplicated ? `${baseLabel} (${p.key})` : baseLabel,
                  };
                })}
                className="w-auto min-w-0 max-w-full"
              />
            </span>
          )}

          {topSection === "tasks" && !isLegacyReportView && (
            <>
              {effectiveTaskView === "board" && board.projectId && (
                <div className="relative hidden w-44 md:block xl:w-52">
                  <Search
                    size={14}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
                  />
                  <input
                    type="search"
                    value={boardSearch}
                    onChange={(e) => setBoardSearch(e.target.value)}
                    placeholder="搜索任务"
                    aria-label="搜索任务"
                    data-testid="taskboard-search-input"
                    className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-7 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-body"
                  />
                  {boardSearch && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => setBoardSearch("")}
                      className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}

              <Button
                type="button"
                size="sm"
                variant="primary"
                className="shrink-0 max-md:min-h-11 [@media(hover:none)]:min-h-11"
                data-testid="ticket-create-toggle"
                disabled={createButtonDisabled}
                title={
                  !board.projectId && !createButtonDisabled
                    ? "当前还没有工作项目，点击将先创建工作项目"
                    : undefined
                }
                aria-expanded={creating}
                onClick={openCreate}
              >
                <Plus size={14} strokeWidth={2} aria-hidden="true" />
                <span>新建任务</span>
              </Button>

              {moreMenu}
            </>
          )}

          {topSection === "scheduled" && (
            <Button
              type="button"
              size="sm"
              variant="primary"
              className="shrink-0 max-md:min-h-11 [@media(hover:none)]:min-h-11"
              data-testid="scheduled-create-toggle"
              onClick={() => setScheduledCreateNonce((n) => n + 1)}
            >
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>新建定时任务</span>
            </Button>
          )}

          {topSection === "events" && (
            <Button
              type="button"
              size="sm"
              variant="primary"
              className="shrink-0 max-md:min-h-11 [@media(hover:none)]:min-h-11"
              data-testid="events-create-toggle"
              onClick={() => setEventsCreateNonce((n) => n + 1)}
            >
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>新建触发任务</span>
            </Button>
          )}

          {onOpenHelp && (
            <Tooltip content="怎么用" side="bottom">
              <IconButton
                size="sm"
                shape="square"
                aria-label="怎么用"
                onClick={() =>
                  onOpenHelp(
                    view === "scheduled" || view === "events"
                      ? PRODUCT_CAPABILITIES.schedules.id
                      : PRODUCT_CAPABILITIES.taskboard.id,
                  )
                }
                className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:size-11"
              >
                <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          )}
        </div>
      </WorkspaceShellHeader>

      {/* 顶层 3 分区导航：任务看板 / 定时任务 / 事件触发任务 */}
      {isLegacyReportView ? (
        <div className="flex items-center gap-2 border-b border-border/75 px-4 py-2 sm:px-6">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="taskboard-report-back"
            onClick={() => onViewChange(lastTaskView)}
            className="gap-1.5 text-muted hover:text-fg"
          >
            <ArrowLeft size={14} aria-hidden="true" />
            返回我的任务
          </Button>
          <span className="text-section font-semibold text-fg">
            {view === "cost" ? "费用统计" : "每周汇总"}
          </span>
        </div>
      ) : (
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-border/75 px-4 pt-2 sm:px-6">
          <Tabs
            variant="underline"
            size="md"
            bordered={false}
            value={topSection}
            onValueChange={switchTopSection}
            layout="scroll"
            idBase="taskboard-section"
            mountedPanels={[topSection]}
            aria-label="我的任务分区"
            items={[
              {
                value: "tasks",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Kanban size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>任务看板</span>
                    {activeBoardCount > 0 && (
                      <span className="rounded-full bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                        {activeBoardCount}
                      </span>
                    )}
                  </span>
                ),
              },
              {
                value: "scheduled",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Clock size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>定时任务</span>
                    {scheduledActiveCount > 0 && (
                      <span className="rounded-full bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                        {scheduledActiveCount}
                      </span>
                    )}
                  </span>
                ),
              },
              {
                value: "events",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Zap size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>事件触发任务</span>
                    {eventsActiveCount > 0 && (
                      <span className="rounded-full bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                        {eventsActiveCount}
                      </span>
                    )}
                  </span>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* 移动端看板搜索栏（<md 展示） */}
      {topSection === "tasks" && !isLegacyReportView && effectiveTaskView === "board" && board.projectId && (
        <div className="px-4 pt-2.5 md:hidden">
          <div className="relative w-full">
            <Search
              size={14}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              type="search"
              value={boardSearch}
              onChange={(e) => setBoardSearch(e.target.value)}
              placeholder="搜索任务名称或说明"
              aria-label="移动端搜索任务"
              className="oc-field-control h-11 w-full rounded-xl border border-border-control/30 pl-9 pr-9 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
            />
            {boardSearch && (
              <button
                type="button"
                aria-label="清空移动端搜索"
                onClick={() => setBoardSearch("")}
                className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 主内容面板 */}
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={isLegacyReportView ? undefined : `taskboard-section-tab-${topSection}`}
        className={
          topSection === "tasks" && !isLegacyReportView
            ? "flex min-h-0 flex-1 flex-col pt-3"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        {view === "cost" ? (
          <CostStatsView
            auth={auth}
            projectId={activeBoardProjectId}
            projects={activeProjects}
            onProjectChange={handleSelectProject}
          />
        ) : view === "weekly" ? (
          <WeeklyReportView
            auth={auth}
            projectId={activeBoardProjectId}
            projects={activeProjects}
            onProjectChange={handleSelectProject}
            onOpenTicket={(ident) => onOpenTicket(ident)}
          />
        ) : view === "scheduled" ? (
          <ScheduledTasksTab
            auth={auth}
            projects={activeProjects}
            defaultBoardProjectId={activeBoardProjectId}
            createNonce={scheduledCreateNonce}
            onAskInChat={onAskInChat}
            onActiveCountChange={setScheduledActiveCount}
          />
        ) : view === "events" ? (
          <EventTasksTab
            auth={auth}
            webhookTickets={webhookTickets}
            createNonce={eventsCreateNonce}
            onOpenTicket={openTicket}
            onOpenSession={onOpenSession}
            onAskInChat={onAskInChat}
            onOpenPlugins={onOpenPlugins}
            onActiveCountChange={setEventsActiveCount}
          />
        ) : (
          renderTaskBoardContent()
        )}
      </div>

      {/* 极简新建任务弹窗：名称 + 补充说明 + 优先级 + 创建后立即加入排队开关 */}
      {creating && (
        <CreateTicketModal
          open={creating}
          onClose={() => setCreating(false)}
          hasCreateDraft={hasCreateDraft}
          onClearDraft={clearCreateDraft}
          draftTitle={draftTitle}
          setDraftTitle={setDraftTitle}
          draftBody={draftBody}
          setDraftBody={setDraftBody}
          draftPriority={draftPriority}
          setDraftPriority={setDraftPriority}
          draftType={draftType}
          setDraftType={setDraftType}
          draftQueueImmediately={draftQueueImmediately}
          setDraftQueueImmediately={setDraftQueueImmediately}
          developerMode={developerMode}
          createBusy={board.createBusy}
          onSubmit={() => void submitCreate()}
        />
      )}

      {/* 项目管理弹窗（仅从 ··· 菜单进入） */}
      <ProjectSettings
        auth={auth}
        agents={board.agents}
        current={currentProject}
        mode={projectMode}
        onModeChange={setProjectMode}
        hideTrigger
        onCreate={async (input) => {
          const created = await board.createProject(input);
          if (created) {
            setBootstrapProjects((prev) => {
              const list = prev ?? [];
              return list.some((p) => p.id === created.id) ? list : [...list, created];
            });
            setActiveBoardProjectId(created.id);
            writeLastProjectId(created.id);
          }
          return created;
        }}
        onPatch={async (id, input) => {
          const updated = await board.patchProject(id, input);
          if (updated) {
            setBootstrapProjects((prev) =>
              prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev,
            );
          }
          return updated;
        }}
        onArchive={async (id) => {
          const archived = await board.archiveProject(id);
          if (archived) {
            setBootstrapProjects((prev) =>
              prev ? prev.map((p) => (p.id === id ? { ...p, archivedAt: Date.now() } : p)) : prev,
            );
            if (activeBoardProjectId === id) {
              const next = activeProjects.find((p) => p.id !== id);
              setActiveBoardProjectId(next?.id ?? null);
              if (next) writeLastProjectId(next.id);
            }
          }
          return archived;
        }}
        onUnarchive={async (id) => {
          const restored = await board.unarchiveProject(id);
          if (restored) {
            setBootstrapProjects((prev) => {
              const list = prev ?? [];
              const exists = list.some((p) => p.id === restored.id);
              return exists
                ? list.map((p) => (p.id === restored.id ? restored : p))
                : [...list, restored];
            });
          }
          return Boolean(restored);
        }}
      />

      {/* 高级设置抽屉（仅从 ··· 菜单或任务详情抽屉引导进入） */}
      <StageSettings
        auth={auth}
        projectId={board.projectId}
        open={stageSettingsOpen}
        onOpenChange={setStageSettingsOpen}
        hideTrigger
        onChanged={() => void board.reconcile()}
      />
      <BoardSettingsPanel
        auth={auth}
        projectId={board.projectId === activeBoardProjectId ? board.projectId : null}
        onChanged={() => void board.reconcile()}
        open={boardSettingsOpen}
        onOpenChange={setBoardSettingsOpen}
        hideTrigger
      />
      <TemplateLibrary
        auth={auth}
        agents={board.agents}
        projectId={board.projectId}
        open={templateLibraryOpen}
        onOpenChange={setTemplateLibraryOpen}
        hideTrigger
        onChanged={() => void board.reconcile()}
      />

      <TicketDrawer
        auth={auth}
        ticket={selected}
        ticketRef={ticketId}
        open={!!ticketId}
        desktop={desktop}
        agents={board.agents}
        stages={(board.board?.columns ?? []).map((c) => c.stage).filter(Boolean)}
        sessionIds={sessionIds}
        startEditing={reviseOpen}
        actions={actionTicket ? renderCardActions(actionTicket, "drawer") : null}
        onClose={() => {
          setReviseOpen(false);
          onOpenTicket(null);
        }}
        onReconcile={() => void board.reconcile()}
        onTicketUpdated={board.replaceTicket}
        onDetailLoaded={setDetailTicket}
        onExecutionObserved={handleExecutionObserved}
        onOpenSession={onOpenSession}
        onConfigureStage={() => {
          setReviseOpen(false);
          onOpenTicket(null);
          setStageSettingsOpen(true);
        }}
        onMoveColumn={(ticket, col) => void handleMoveColumn(ticket, col)}
      />

      {confirmEl}
      {promptEl}
    </div>
  );
}
