import {
  BarChart3,
  BookOpen,
  Bot,
  Brain,
  CircleHelp,
  MoreHorizontal,
} from "lucide-react";
import { useEffect, useState } from "react";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession } from "../../lib/types";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  InlineSelect,
  ListSkeleton,
  Modal,
  type TabItem,
  Tabs,
  Tooltip,
  WorkspacePageShell,
} from "../ui";
import { IdentityManual, useIdentityManualAuthority } from "./IdentityManual";
import {
  CoreMemorySection,
  MemoryUsageSection,
  UserProfileSection,
  mergeMemoryAgentResources,
} from "./MemoryPanel";

export type MemoryWorkspaceTab = "core" | "profile";

export interface MemoryWorkspaceViewProps {
  auth: AuthSession | null;
  agentId: string;
  agents: { id: string; name: string }[];
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

const MEMORY_TABS: TabItem[] = [
  { value: "core", label: "核心记忆" },
  { value: "profile", label: "用户画像" },
];

type SecondaryModal = "usage" | "manual" | null;

/**
 * 「记忆」独立全屏工作区（OCV5-1001，对标 Manus 2.0 极简底线页签壳层）：
 * - 顶栏：`WorkspacePageShell`（标题「记忆」+ 移动端抽屉/侧栏展开钮；右侧多智能体 `InlineSelect` + `更多 ⋯` + 帮助钮）；
 * - 主画布：居中阅读画布（960px），仅保留「核心记忆」|「用户画像」2 个一级底线 Tab；
 * - 低频能力（「记忆命中统计」「本实例运行手册」）收进 `更多 ⋯` 弹窗，按需打开不丢能力。
 */
export function MemoryWorkspaceView(props: MemoryWorkspaceViewProps) {
  if (!props.auth) {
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
        <div className="mx-auto mt-4 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
          <EmptyState
            icon={Brain}
            title="登录后即可管理长期记忆"
            hint="查看与编辑智能体的核心记忆、Auto-Dream 梦境报告和个人用户画像，都需要登录后才能访问。"
            action={
              props.onRequireLogin ? (
                <Button variant="primary" size="sm" onClick={props.onRequireLogin}>
                  去登录
                </Button>
              ) : undefined
            }
          />
        </div>
      </WorkspacePageShell>
    );
  }

  return <AuthenticatedMemoryWorkspace {...props} auth={props.auth} />;
}

function AuthenticatedMemoryWorkspace({
  auth,
  agentId,
  agents,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onOpenHelp,
}: Omit<MemoryWorkspaceViewProps, "auth"> & { auth: AuthSession }) {
  const [activeTab, setActiveTab] = useState<MemoryWorkspaceTab>("core");
  const [selectedAgentId, setSelectedAgentId] = useState(agentId);
  const [secondaryModal, setSecondaryModal] = useState<SecondaryModal>(null);

  // 外部切换默认智能体时同步选择态
  useEffect(() => {
    setSelectedAgentId(agentId);
  }, [agentId]);

  const manualAuthority = useIdentityManualAuthority(auth);
  const resources = mergeMemoryAgentResources(agents, manualAuthority.projection?.profiles);
  const effectiveAgentId = resources.some((a) => a.id === selectedAgentId)
    ? selectedAgentId
    : agentId;
  const activeAgentName =
    resources.find((a) => a.id === effectiveAgentId)?.name ?? effectiveAgentId;
  const showAgentPicker = resources.length > 1 && activeTab === "core";
  const hasManualRegistration = Boolean(
    manualAuthority.projection?.profiles.some(
      ({ profile }) => profile.canonicalAgentId === effectiveAgentId,
    ),
  );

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
      headerRight={
        <>
          {showAgentPicker && (
            <InlineSelect
              icon={Bot}
              aria-label="选择智能体"
              value={effectiveAgentId}
              onValueChange={setSelectedAgentId}
              options={resources.map((a) => ({ value: a.id, label: a.name }))}
            />
          )}

          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <IconButton
                size="sm"
                shape="square"
                aria-label="更多记忆功能"
                title="更多"
                data-testid="memory-more-trigger"
                className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
              >
                <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[12.5rem]">
              <DropdownMenuItem onSelect={() => setSecondaryModal("usage")}>
                <BarChart3 size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>记忆命中统计</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setSecondaryModal("manual")}>
                <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>本实例运行手册</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {onOpenHelp && (
            <Tooltip content="怎么用" side="bottom">
              <IconButton
                size="sm"
                shape="square"
                aria-label="怎么用"
                onClick={() => onOpenHelp(PRODUCT_CAPABILITIES.memory.id)}
                className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
              >
                <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          )}
        </>
      }
    >
      {/* 极简 2 个一级底线页签：核心记忆 | 用户画像 */}
      <div className="flex items-end justify-between gap-4 border-b border-border/75">
        <Tabs
          variant="underline"
          size="md"
          bordered={false}
          idBase="memory-ws"
          aria-label="记忆视图切换"
          value={activeTab}
          onValueChange={(next) => setActiveTab(next as MemoryWorkspaceTab)}
          items={MEMORY_TABS}
          className="-mb-px"
        />
        <span className="hidden pb-2.5 text-caption text-faint sm:inline">
          {activeTab === "core"
            ? "长期记忆在每次对话中按需生效"
            : "关于你的背景信息，所有智能体共享"}
        </span>
      </div>

      <div
        role="tabpanel"
        id={`memory-ws-panel-${activeTab}`}
        aria-labelledby={`memory-ws-tab-${activeTab}`}
      >
        {activeTab === "core" ? (
          <CoreMemorySection
            key={`core:${effectiveAgentId}`}
            auth={auth}
            agentId={effectiveAgentId}
            className="px-0 pt-0"
          />
        ) : (
          <UserProfileSection
            key="shared:user"
            auth={auth}
            agentId={agentId}
            className="px-0 pt-0"
          />
        )}
      </div>

      {/* 低频二级能力弹窗：记忆命中统计（原用量） */}
      <Modal
        open={secondaryModal === "usage"}
        onOpenChange={(open) => {
          if (!open) setSecondaryModal(null);
        }}
        title="记忆命中统计"
        description={
          resources.length > 1
            ? `当前智能体：${activeAgentName}`
            : "按记忆被检索、写入和注入的真实记录统计。"
        }
        size="lg"
        mobile="fullscreen"
        bodyClassName="p-0"
      >
        <MemoryUsageSection
          key={`usage:${effectiveAgentId}`}
          auth={auth}
          agentId={effectiveAgentId}
          className="px-5 pb-6 pt-4"
        />
      </Modal>

      {/* 低频二级能力弹窗：本实例运行手册（IdentityManual） */}
      <Modal
        open={secondaryModal === "manual"}
        onOpenChange={(open) => {
          if (!open) setSecondaryModal(null);
        }}
        title="本实例运行手册"
        description={
          resources.length > 1
            ? `当前智能体：${activeAgentName}`
            : "查阅市场底线与本实例补充规则。"
        }
        size="lg"
        mobile="fullscreen"
        bodyClassName={hasManualRegistration || manualAuthority.error ? "p-0" : undefined}
      >
        {manualAuthority.loading ? (
          <ListSkeleton rows={2} />
        ) : !manualAuthority.error && !hasManualRegistration ? (
          <EmptyState
            icon={BookOpen}
            title="当前智能体没有独立的本地运行手册"
            hint="仅当该智能体登记了本实例补充规则时，可在此查阅市场底线与编辑本地手册。"
          />
        ) : (
          <div className="[&>section]:border-t-0">
            <IdentityManual
              key={`manual:${auth.snapshot().epoch}:${effectiveAgentId}`}
              auth={auth}
              agentId={effectiveAgentId}
              authority={manualAuthority}
            />
          </div>
        )}
      </Modal>
    </WorkspacePageShell>
  );
}
