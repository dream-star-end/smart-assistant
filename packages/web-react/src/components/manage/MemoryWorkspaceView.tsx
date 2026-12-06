import {
  BarChart3,
  Bot,
  Brain,
  CircleHelp,
  MoreHorizontal,
  Plus,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  InlineSelect,
  Modal,
  StatusDot,
  type TabItem,
  Tabs,
  Tooltip,
  WorkspacePageShell,
} from "../ui";
import { MemoryAboutMeTab } from "./MemoryAboutMeTab";
import { MemoryAutomationModal } from "./MemoryAutomationModal";
import { useAutoDreamRunning } from "./MemoryContextHealthCard";
import { MemoryListTab } from "./MemoryListTab";
import { MemoryProjectTab } from "./MemoryProjectTab";
import {
  type MemoryFileMetaExt,
  MemoryUsageSection,
} from "./MemoryShared";

export type MemoryWorkspaceTab = "long-term" | "about-me" | "projects";

export interface MemoryWorkspaceViewProps {
  auth: AuthSession | null;
  agentId: string;
  agents: { id: string; name: string }[];
  /** 内嵌于设置中心弹窗时去掉 WorkspacePageShell 外框与重复顶栏，改用紧凑嵌入式顶栏。 */
  embedded?: boolean;
  /** 可选默认展示的一级 Tab（默认 long-term）。 */
  initialTab?: MemoryWorkspaceTab;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

const TAB_HINT: Record<MemoryWorkspaceTab, string> = {
  "long-term": "按需在对话中自动召回的长期记忆",
  "about-me": "关于你的背景与偏好，所有智能体共享",
  projects: "各项目中沉淀的规则与待确认记忆",
};

/**
 * 「记忆」全屏工作区（OCV5-1007 全面重构）：
 * - 顶层 3 个清晰互斥的一级 Tab：长期记忆（默认）| 关于我 | 项目记忆；
 * - 顶栏右侧：多智能体切换（仅长期记忆）+ 「● 自动学习已开启 / 已关闭」状态胶囊 + ⋯（命中统计与诊断）+ 「+ 记住」主按钮；
 * - 彻底移除首屏运维卡片与非记忆域能力（技能清理、运行手册）。
 */
export function MemoryWorkspaceView(props: MemoryWorkspaceViewProps) {
  if (!props.auth) {
    const emptyCard = (
      <div className="mx-auto mt-4 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
        <EmptyState
          icon={Brain}
          title="登录后即可管理长期记忆"
          hint="查看与编辑智能体的长期记忆、关于我偏好与项目记忆，都需要登录后才能访问。"
          action={
            props.onRequireLogin ? (
              <Button variant="primary" size="sm" onClick={props.onRequireLogin}>
                去登录
              </Button>
            ) : undefined
          }
        />
      </div>
    );
    if (props.embedded) {
      return (
        <div
          data-testid="memory-workspace"
          data-product-feature={PRODUCT_CAPABILITIES.memory.id}
          className="px-5 py-6 md:px-7"
        >
          {emptyCard}
        </div>
      );
    }
    return (
      <WorkspacePageShell
        data-testid="memory-workspace"
        data-product-feature={PRODUCT_CAPABILITIES.memory.id}
        title="记忆"
        maxWidth="reading"
        onOpenMobileNav={props.onOpenMobileNav}
        sidebarCollapsed={props.sidebarCollapsed}
        onExpandSidebar={props.onExpandSidebar}
        sessionUnreadCount={props.sessionUnreadCount}
        headerRight={
          props.onOpenHelp ? (
            <Tooltip content="怎么用" side="bottom">
              <IconButton
                size="sm"
                shape="square"
                aria-label="怎么用"
                onClick={() => props.onOpenHelp?.(PRODUCT_CAPABILITIES.memory.id)}
                className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
              >
                <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          ) : undefined
        }
      >
        {emptyCard}
      </WorkspacePageShell>
    );
  }

  return <AuthenticatedMemoryWorkspace {...props} auth={props.auth} />;
}

function AuthenticatedMemoryWorkspace({
  auth,
  agentId,
  agents,
  embedded = false,
  initialTab,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onOpenHelp,
}: Omit<MemoryWorkspaceViewProps, "auth"> & { auth: AuthSession }) {
  const mobileAgentSelectId = useId();
  const [activeTab, setActiveTab] = useState<MemoryWorkspaceTab>(initialTab ?? "long-term");
  const [selectedAgentId, setSelectedAgentId] = useState(agentId);
  const [automationOpen, setAutomationOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [createSignal, setCreateSignal] = useState(0);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [openFileSignal, setOpenFileSignal] = useState<{ file: string; seq: number } | null>(null);
  const [loadedFiles, setLoadedFiles] = useState<MemoryFileMetaExt[] | null>(null);

  useEffect(() => {
    if (initialTab) setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setSelectedAgentId(agentId);
  }, [agentId]);

  const effectiveAgentId = agents.some((a) => a.id === selectedAgentId)
    ? selectedAgentId
    : agentId;
  const activeAgentName =
    agents.find((a) => a.id === effectiveAgentId)?.name ?? effectiveAgentId;
  const showAgentPicker = agents.length > 1 && activeTab === "long-term";

  // 切换智能体时清空旧计数
  useEffect(() => {
    setLoadedFiles(null);
  }, [effectiveAgentId]);

  const autoDreamRunning = useAutoDreamRunning(auth);

  const tabs: TabItem[] = useMemo(
    () => [
      {
        value: "long-term",
        label: loadedFiles !== null ? `长期记忆 (${loadedFiles.length})` : "长期记忆",
      },
      { value: "about-me", label: "关于我" },
      { value: "projects", label: "项目记忆" },
    ],
    [loadedFiles],
  );

  const handleQuickAdd = useCallback(() => {
    setActiveTab("long-term");
    setCreateSignal((n) => n + 1);
  }, []);

  const handleOpenMemoryFromReport = useCallback((file: MemoryFileMetaExt) => {
    setActiveTab("long-term");
    setOpenFileSignal((prev) => ({ file: file.file, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const handleAutomationChanged = useCallback(() => {
    setRefreshSignal((n) => n + 1);
  }, []);

  const headerControls = (
    <>
      {showAgentPicker && (
        <InlineSelect
          icon={Bot}
          aria-label="选择智能体"
          value={effectiveAgentId}
          onValueChange={setSelectedAgentId}
          options={agents.map((a) => ({ value: a.id, label: a.name }))}
          className="hidden sm:flex"
        />
      )}

      {/* 轻量自动学习状态胶囊：桌面端直出，窄屏（<sm）收敛至 ⋯ 菜单保留状态指示 */}
      <button
        type="button"
        data-testid="memory-automation-pill"
        onClick={() => setAutomationOpen(true)}
        className={cn(
          "hidden h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex [@media(hover:none)]:min-h-11",
          autoDreamRunning === true
            ? "border-success/30 bg-success/10 text-fg hover:bg-success/15"
            : "border-border bg-surface text-muted hover:bg-hover hover:text-fg",
        )}
        title="管理自动学习与已收纳记忆回收站"
      >
        <StatusDot
          tone={autoDreamRunning === true ? "success" : "neutral"}
          className="shrink-0"
        />
        <span>
          {autoDreamRunning === true ? "自动学习已开启" : "自动学习已关闭"}
        </span>
      </button>

      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton
            size="sm"
            shape="square"
            aria-label="更多记忆功能"
            title="更多"
            data-testid="memory-more-trigger"
            className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:size-11"
          >
            <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[13rem]">
          <DropdownMenuItem onSelect={() => setUsageOpen(true)}>
            <BarChart3 size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>命中统计与诊断</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="memory-more-automation-item"
            onSelect={() => setAutomationOpen(true)}
            className="justify-between"
          >
            <span className="inline-flex items-center gap-2.5">
              <Sparkles size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>自动学习与回收站</span>
            </span>
            <span
              data-testid="memory-more-automation-status"
              className={cn(
                "ml-3 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-micro font-medium sm:hidden",
                autoDreamRunning === true
                  ? "bg-success/12 text-success"
                  : "bg-hover text-muted",
              )}
            >
              <StatusDot
                tone={autoDreamRunning === true ? "success" : "neutral"}
                className="shrink-0"
              />
              <span>{autoDreamRunning === true ? "已开启" : "已关闭"}</span>
            </span>
          </DropdownMenuItem>
          {onOpenHelp && (
            <>
              <DropdownMenuSeparator className="sm:hidden" />
              <DropdownMenuItem
                data-testid="memory-more-help-item"
                onSelect={() => onOpenHelp(PRODUCT_CAPABILITIES.memory.id)}
                className="sm:hidden"
              >
                <CircleHelp size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>怎么用</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Button
        type="button"
        variant="primary"
        size="sm"
        data-testid="memory-quick-add"
        onClick={handleQuickAdd}
        className="oc-btn-tactile oc-btn-primary-craft h-8 shrink-0 gap-1 px-3 [@media(hover:none)]:min-h-11"
      >
        <Plus size={14} strokeWidth={2} aria-hidden="true" />
        <span>记住</span>
      </Button>

      {onOpenHelp && (
        <Tooltip content="怎么用" side="bottom">
          <IconButton
            size="sm"
            shape="square"
            aria-label="怎么用"
            onClick={() => onOpenHelp(PRODUCT_CAPABILITIES.memory.id)}
            className="hidden size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg sm:inline-flex [@media(hover:none)]:size-11"
          >
            <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
          </IconButton>
        </Tooltip>
      )}
    </>
  );

  const mobileAgentBar = showAgentPicker ? (
    <div
      data-testid="memory-mobile-agent-bar"
      className={cn(
        "flex min-w-0 items-center justify-between gap-2 rounded-xl border border-border/75 bg-surface px-3 py-0.5 sm:hidden",
        embedded ? "mt-3" : "-mb-2",
      )}
    >
      <InlineSelect
        id={mobileAgentSelectId}
        icon={Bot}
        label="当前智能体"
        value={effectiveAgentId}
        onValueChange={setSelectedAgentId}
        options={agents.map((a) => ({ value: a.id, label: a.name }))}
        className="min-w-0 flex-1"
      />
    </div>
  ) : null;

  const tabPanel = (
    <div
      role="tabpanel"
      id={`memory-ws-panel-${activeTab}`}
      aria-labelledby={`memory-ws-tab-${activeTab}`}
    >
      {activeTab === "long-term" ? (
        <MemoryListTab
          key={`long-term:${effectiveAgentId}`}
          auth={auth}
          agentId={effectiveAgentId}
          createSignal={createSignal}
          openFileSignal={openFileSignal}
          refreshSignal={refreshSignal}
          onFilesLoaded={setLoadedFiles}
        />
      ) : activeTab === "about-me" ? (
        <MemoryAboutMeTab
          key="shared:about-me"
          auth={auth}
          agentId={agentId}
        />
      ) : (
        <MemoryProjectTab
          key="shared:projects"
          auth={auth}
        />
      )}
    </div>
  );

  const modals = (
    <>
      {/* 顶栏状态胶囊打开：自动学习开关 + 最近整理回执 + 记忆回收站 */}
      <MemoryAutomationModal
        open={automationOpen}
        onOpenChange={setAutomationOpen}
        auth={auth}
        agentId={effectiveAgentId}
        agentName={agents.length > 1 ? activeAgentName : undefined}
        files={loadedFiles ?? []}
        onChanged={handleAutomationChanged}
        onOpenMemory={handleOpenMemoryFromReport}
      />

      {/* ⋯ 菜单收纳：命中统计与开发者诊断弹窗 */}
      <Modal
        open={usageOpen}
        onOpenChange={setUsageOpen}
        title="命中统计与诊断"
        description={
          agents.length > 1
            ? `当前智能体：${activeAgentName}`
            : "按记忆被检索、写入和注入的真实记录统计，以及高级索引诊断。"
        }
        size="lg"
        mobile="fullscreen"
        bodyClassName="p-0"
      >
        <MemoryUsageSection
          key={`usage:${effectiveAgentId}`}
          auth={auth}
          agentId={effectiveAgentId}
          showDiagnostics
          className="px-5 pb-6 pt-4"
        />
      </Modal>
    </>
  );

  if (embedded) {
    return (
      <div
        data-testid="memory-workspace"
        data-product-feature={PRODUCT_CAPABILITIES.memory.id}
        className="flex min-w-0 flex-col px-5 pt-2 pb-6 md:px-7"
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border/75">
          <Tabs
            variant="underline"
            size="md"
            bordered={false}
            idBase="memory-ws"
            aria-label="记忆视图切换"
            value={activeTab}
            onValueChange={(next) => setActiveTab(next as MemoryWorkspaceTab)}
            items={tabs}
            className="-mb-px"
          />
          <div className="flex flex-wrap items-center gap-1.5 py-2">
            {headerControls}
          </div>
        </div>
        {mobileAgentBar}
        {tabPanel}
        {modals}
      </div>
    );
  }

  return (
    <WorkspacePageShell
      data-testid="memory-workspace"
      data-product-feature={PRODUCT_CAPABILITIES.memory.id}
      title="记忆"
      maxWidth="reading"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      headerRight={headerControls}
    >
      {/* 顶层 3 个清晰互斥的一级 Tab：长期记忆 | 关于我 | 项目记忆 */}
      <div className="flex items-end justify-between gap-4 border-b border-border/75">
        <Tabs
          variant="underline"
          size="md"
          bordered={false}
          idBase="memory-ws"
          aria-label="记忆视图切换"
          value={activeTab}
          onValueChange={(next) => setActiveTab(next as MemoryWorkspaceTab)}
          items={tabs}
          className="-mb-px"
        />
        <span className="hidden pb-2.5 text-caption text-faint sm:inline">
          {TAB_HINT[activeTab]}
        </span>
      </div>

      {mobileAgentBar}
      {tabPanel}
      {modals}
    </WorkspacePageShell>
  );
}
