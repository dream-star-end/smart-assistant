import {
  BarChart3,
  BookOpen,
  Bot,
  Brain,
  CircleHelp,
  MoreHorizontal,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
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
  Tooltip,
} from "../ui";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";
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

const MEMORY_TABS: ReadonlyArray<{ id: MemoryWorkspaceTab; label: string }> = [
  { id: "core", label: "核心记忆" },
  { id: "profile", label: "用户画像" },
];

type SecondaryModal = "usage" | "manual" | null;

/**
 * 「记忆」独立全屏工作区（OCV5-1001，对标 Manus 2.0 极简底线页签壳层）：
 * - 顶栏：`WorkspaceShellHeader`（标题「记忆」+ 移动端抽屉/侧栏展开钮；右侧多智能体 `InlineSelect` + `更多 ⋯` + 帮助钮）；
 * - 主画布：居中宽画布，仅保留「核心记忆」|「用户画像」2 个一级底线 Tab（彻底移除项目范围耦合与重复的「用量」一级页签）；
 * - 低频能力（「记忆命中统计」「本实例运行手册」）收进 `更多 ⋯` 弹窗，按需打开不丢能力。
 */
export function MemoryWorkspaceView(props: MemoryWorkspaceViewProps) {
  if (!props.auth) {
    return (
      <div
        data-testid="memory-workspace"
        data-product-feature={PRODUCT_CAPABILITIES.memory.id}
        className="flex min-h-0 flex-1 flex-col bg-bg"
      >
        <WorkspaceShellHeader
          onOpenMobileNav={props.onOpenMobileNav}
          sidebarCollapsed={props.sidebarCollapsed}
          onExpandSidebar={props.onExpandSidebar}
          sessionUnreadCount={props.sessionUnreadCount}
          contentClassName="gap-x-3"
        >
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-title font-semibold tracking-tight text-fg">记忆</h1>
          </div>
          {props.onOpenHelp && (
            <div className="ml-auto flex shrink-0 items-center gap-2">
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
            </div>
          )}
        </WorkspaceShellHeader>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[960px] flex-col px-4 py-8 sm:px-6">
            <div className="mx-auto mt-4 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
              <EmptyState
                icon={Brain}
                title="登录后即可管理长期记忆"
                hint="查看与编辑智能体的核心记忆、Auto-Dream 梦境报告和个人用户画像，都需要登录后才能访问。"
                action={
                  props.onRequireLogin ? (
                    <Button variant="primary" onClick={props.onRequireLogin}>
                      去登录
                    </Button>
                  ) : undefined
                }
              />
            </div>
          </div>
        </div>
      </div>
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
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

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

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const last = MEMORY_TABS.length - 1;
    let next = -1;
    if (e.key === "ArrowRight") next = idx === last ? 0 : idx + 1;
    else if (e.key === "ArrowLeft") next = idx === 0 ? last : idx - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    if (next === -1) return;
    e.preventDefault();
    setActiveTab(MEMORY_TABS[next].id);
    tabRefs.current[next]?.focus();
  };

  return (
    <div
      data-testid="memory-workspace"
      data-product-feature={PRODUCT_CAPABILITIES.memory.id}
      className="flex min-h-0 flex-1 flex-col bg-bg"
    >
      <WorkspaceShellHeader
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        contentClassName="gap-x-3"
      >
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-title font-semibold tracking-tight text-fg">记忆</h1>
        </div>

        {/* 右侧动作栏：多智能体轻量切换器 + 更多 ⋯（命中统计/运行手册）+ 怎么用 */}
        <div className="ml-auto flex min-w-0 items-center gap-1.5 sm:gap-2">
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
        </div>
      </WorkspaceShellHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[960px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6">
          {/* 极简 2 个一级底线页签：核心记忆 | 用户画像 */}
          <div className="flex items-end justify-between gap-4 border-b border-border/75">
            <div
              role="tablist"
              aria-label="记忆视图切换"
              aria-orientation="horizontal"
              className="flex items-stretch gap-6"
            >
              {MEMORY_TABS.map((item, idx) => {
                const selected = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      tabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="tab"
                    id={`memory-ws-tab-${item.id}`}
                    aria-selected={selected}
                    aria-controls={selected ? `memory-ws-panel-${item.id}` : undefined}
                    tabIndex={selected ? 0 : -1}
                    data-active={selected ? "true" : undefined}
                    onClick={() => setActiveTab(item.id)}
                    onKeyDown={(e) => handleTabKeyDown(e, idx)}
                    className={cn(
                      "relative inline-flex items-center pb-2.5 text-section outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                      selected
                        ? "font-semibold text-fg"
                        : "font-medium text-muted hover:text-fg",
                    )}
                  >
                    <span>{item.label}</span>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "pointer-events-none absolute inset-x-0 -bottom-px h-[2px] rounded-full transition-opacity duration-150",
                        selected ? "bg-fg opacity-100" : "bg-transparent opacity-0",
                      )}
                    />
                  </button>
                );
              })}
            </div>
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
        </div>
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
    </div>
  );
}
