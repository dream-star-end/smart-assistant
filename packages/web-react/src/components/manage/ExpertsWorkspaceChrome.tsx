import {
  ArrowUpCircle,
  ChevronDown,
  ChevronRight,
  Plus,
  Rocket,
  SlidersHorizontal,
  Sparkles,
  UserCheck,
  UserPlus,
} from "lucide-react";
import type { LocalAgentRecord } from "../../lib/expertLocalApi";
import type { AuthSession, MarketplaceMyPublish } from "../../lib/types";
import {
  CommunityPublishModal,
  type PublishAgentPreset,
  type ScopedPublishesState,
} from "../publish";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import type { ExpertStoreItem } from "./ExpertDetailView";
import {
  type ExpertPrivateFormInitial,
  ExpertPrivateFormModal,
} from "./ExpertPrivateFormModal";
import type { MyExpertsFilterId } from "./MyExpertsView";
import {
  WorkspaceAiAssistModal,
  type WorkspaceAiAssistMode,
} from "./WorkspaceAiAssistModal";
import { WorkspaceActionMenuItem } from "./WorkspaceHeaderPrimitives";

const MAX_PREVIEW_AVATARS = 4;

export interface ExpertPrivateModalState {
  open: boolean;
  mode: "create" | "edit";
  initialExpert: ExpertPrivateFormInitial | null;
}

export interface ExpertPublishModalState {
  open: boolean;
  initialAgent: PublishAgentPreset | null;
  revisionOf: MarketplaceMyPublish | null;
}

export interface ExpertsSharedModalsProps {
  auth: AuthSession | null;
  aiAssistMode: WorkspaceAiAssistMode | null;
  privateModal: ExpertPrivateModalState;
  publishModal: ExpertPublishModalState;
  privateAgents: LocalAgentRecord[];
  publishes: ScopedPublishesState;
  onAskInChat?: (text: string) => void;
  onCloseAiAssist: () => void;
  onOpenCreatePrivate: () => void;
  onOpenPublish: () => void;
  onClosePrivateModal: () => void;
  onPrivateSaved: (record: LocalAgentRecord, mode: "create" | "edit") => void;
  onPrivateDeleted: (agentId: string) => void;
  onPublishOpenChange: (open: boolean) => void;
  onPublished: () => void;
}

export function ExpertsSharedModals({
  auth,
  aiAssistMode,
  privateModal,
  publishModal,
  privateAgents,
  publishes,
  onAskInChat,
  onCloseAiAssist,
  onOpenCreatePrivate,
  onOpenPublish,
  onClosePrivateModal,
  onPrivateSaved,
  onPrivateDeleted,
  onPublishOpenChange,
  onPublished,
}: ExpertsSharedModalsProps) {
  return (
    <>
      {aiAssistMode && onAskInChat && (
        <WorkspaceAiAssistModal
          open={Boolean(aiAssistMode)}
          kind="agent"
          mode={aiAssistMode}
          onClose={onCloseAiAssist}
          onSubmitPrompt={(prompt) => onAskInChat(prompt)}
          onSwitchToManualCreate={onOpenCreatePrivate}
          onSwitchToManualPublish={onOpenPublish}
        />
      )}
      {auth && (
        <ExpertPrivateFormModal
          open={privateModal.open}
          auth={auth}
          mode={privateModal.mode}
          initialExpert={privateModal.initialExpert}
          onClose={onClosePrivateModal}
          onSaved={onPrivateSaved}
          onDeleted={onPrivateDeleted}
        />
      )}
      {auth && (
        <CommunityPublishModal
          open={publishModal.open}
          onOpenChange={onPublishOpenChange}
          auth={auth}
          kind="agent"
          initialAgent={publishModal.initialAgent}
          privateAgents={privateAgents}
          revisionOf={publishModal.revisionOf}
          existingPublishes={publishes.items}
          onPublished={onPublished}
        />
      )}
    </>
  );
}

export interface ExpertsAddMenuProps {
  menuMode: "home" | "mine";
  hasAskInChat: boolean;
  pendingPublishCount: number;
  onAiAssist: (mode: WorkspaceAiAssistMode) => void;
  onOpenCreatePrivate: () => void;
  onOpenPublish: () => void;
  onOpenMine: (initialFilter: MyExpertsFilterId) => void;
}

export function ExpertsAddMenu({
  menuMode,
  hasAskInChat,
  pendingPublishCount,
  onAiAssist,
  onOpenCreatePrivate,
  onOpenPublish,
  onOpenMine,
}: ExpertsAddMenuProps) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        {menuMode === "home" ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="experts-add-menu-trigger"
            className="shrink-0 gap-1.5 rounded-xl px-3"
          >
            <Plus size={14} strokeWidth={2.1} aria-hidden="true" />
            <span>添加专家</span>
            <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
          </Button>
        ) : (
          <button
            type="button"
            data-testid="experts-add-menu-trigger"
            className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-body font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>管理</span>
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[17rem]">
        {hasAskInChat ? (
          <>
            <WorkspaceActionMenuItem
              testId="experts-menu-ai-create"
              icon={Sparkles}
              title="AI 帮我定制专家"
              description="说清角色目标，助手一步步帮你配好"
              recommended
              accent
              onSelect={() => onAiAssist("create")}
            />
            <WorkspaceActionMenuItem
              testId="experts-menu-ai-publish"
              icon={Rocket}
              title="AI 帮我发布到社区"
              description="自动打磨人设、配置能力并提交审核"
              accent
              onSelect={() => onAiAssist("publish")}
            />
          </>
        ) : (
          <WorkspaceActionMenuItem
            testId="experts-menu-publish-community"
            icon={Rocket}
            title="发布专家到社区"
            description="填写专家设定并提交社区审核分享"
            accent
            onSelect={onOpenPublish}
          />
        )}
        <DropdownMenuSeparator />
        <WorkspaceActionMenuItem
          testId="experts-menu-manual-create"
          icon={UserPlus}
          title="手动新建私用专家"
          description="表单填写称呼、头像与角色设定"
          onSelect={onOpenCreatePrivate}
        />
        {menuMode === "home" ? (
          <WorkspaceActionMenuItem
            testId="experts-menu-my-experts"
            icon={SlidersHorizontal}
            title="我的专家与发布记录"
            description="查看私用、已安装专家与审核进度"
            badge={
              pendingPublishCount > 0 ? (
                <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium tabular-nums text-accent">
                  {pendingPublishCount} 待审
                </span>
              ) : undefined
            }
            onSelect={() => onOpenMine(pendingPublishCount > 0 ? "published" : "all")}
          />
        ) : (
          hasAskInChat && (
            <WorkspaceActionMenuItem
              testId="experts-menu-publish-community"
              icon={Rocket}
              title="手动发布专家到社区"
              description="填写专家设定并提交社区审核分享"
              onSelect={onOpenPublish}
            />
          )
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface MyExpertsEntryCardProps {
  loading: boolean;
  myExperts: readonly ExpertStoreItem[];
  mineNeedsAuthCount: number;
  mineUpdateCount: number;
  publishes: ScopedPublishesState;
  onOpenMine: () => void;
}

export function MyExpertsEntryCard({
  loading,
  myExperts,
  mineNeedsAuthCount,
  mineUpdateCount,
  publishes,
  onOpenMine,
}: MyExpertsEntryCardProps) {
  const previewMyExperts = myExperts.slice(0, MAX_PREVIEW_AVATARS);
  const overflowMyExpertsCount = Math.max(0, myExperts.length - MAX_PREVIEW_AVATARS);

  return (
    <button
      type="button"
      data-testid="my-experts-entry-card"
      data-interactive="true"
      aria-label="打开我的专家"
      onClick={onOpenMine}
      className="oc-skill-store-card group flex w-full items-center justify-between gap-3.5 px-4 py-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex min-w-0 items-center gap-3.5">
        <span
          aria-hidden="true"
          data-testid="my-experts-entry-icon"
          className="oc-skill-mine-icon-box inline-flex size-11 shrink-0 items-center justify-center rounded-xl"
        >
          <UserCheck size={20} strokeWidth={1.8} />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex items-center gap-2">
            <span className="truncate text-title font-semibold leading-snug tracking-tight text-fg">
              我的专家
            </span>
            {!loading && myExperts.length > 0 && (
              <span
                data-testid="my-experts-count"
                className="inline-flex min-w-6 items-center justify-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted"
              >
                {myExperts.length}
              </span>
            )}
          </span>
          <span className="truncate text-meta text-muted">
            已安装和我创建的专家
            {!publishes.loading && publishes.pendingCount > 0
              ? ` · ${publishes.pendingCount} 个待审发布`
              : !publishes.loading && publishes.publishedCount > 0
                ? ` · ${publishes.publishedCount} 个社区发布`
                : ""}
          </span>
        </span>
      </span>

      <span className="flex shrink-0 items-center gap-2">
        {!loading && mineNeedsAuthCount > 0 && (
          <span
            data-testid="my-experts-auth-count"
            className="hidden items-center rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium tabular-nums text-warning sm:inline-flex"
          >
            {mineNeedsAuthCount} 待授权
          </span>
        )}
        {!loading && mineUpdateCount > 0 && (
          <span
            data-testid="my-experts-update-count"
            className="hidden items-center gap-0.5 rounded-full bg-accent-soft px-2 py-0.5 text-caption font-medium tabular-nums text-accent sm:inline-flex"
          >
            <ArrowUpCircle size={11} aria-hidden="true" />
            <span>{mineUpdateCount} 可更新</span>
          </span>
        )}
        {!publishes.loading && publishes.pendingCount > 0 && (
          <span
            data-testid="my-experts-publish-badge"
            title={`${publishes.pendingCount} 个待审核`}
            className="inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-accent-soft px-2 py-0.5 text-caption font-medium tabular-nums text-accent"
          >
            {publishes.pendingCount}
            <span className="hidden sm:inline">{" 待审"}</span>
          </span>
        )}
        {!loading && previewMyExperts.length > 0 && (
          <span
            data-testid="experts-installed-strip"
            className="hidden items-center -space-x-1.5 sm:flex"
            aria-hidden="true"
          >
            {previewMyExperts.map((item) => (
              <ExpertAvatar
                key={item.slug}
                slug={item.slug}
                name={item.name}
                avatarUrl={item.avatarUrl}
                fallbackEmoji={item.avatarEmoji}
                size={28}
                shape="circle"
                className="ring-2 ring-surface"
              />
            ))}
            {overflowMyExpertsCount > 0 && (
              <span className="relative z-[1] flex size-7 items-center justify-center rounded-full bg-hover text-caption font-semibold text-muted ring-2 ring-surface">
                +{overflowMyExpertsCount}
              </span>
            )}
          </span>
        )}
        <ChevronRight
          size={17}
          strokeWidth={1.85}
          aria-hidden="true"
          className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
        />
      </span>
    </button>
  );
}
