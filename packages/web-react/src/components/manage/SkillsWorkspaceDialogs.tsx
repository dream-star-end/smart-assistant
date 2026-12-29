import {
  Archive,
  BookOpen,
  ChevronDown,
  FilePlus2,
  Play,
  Plus,
  Rocket,
  Sparkles,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import type { ModelRates } from "../../lib/skillRunCost";
import type {
  AuthSession,
  MarketplaceMyAgent,
  MarketplaceMyPublish,
  SkillSummary,
} from "../../lib/types";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { notifySkillsCatalogChanged } from "../../lib/composerSkillsHelper";
import {
  CommunityPublishModal,
  type PublishSkillPreset,
  type ScopedPublishesState,
} from "../publish";
import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
import { SkillDetailModal } from "./SkillDetailModal";
import { SkillEditor, type WorkbenchTab } from "./SkillEditor";
import { CreateSkillModal } from "./SkillsPanel";
import {
  WorkspaceAiAssistModal,
  type WorkspaceAiAssistMode,
} from "./WorkspaceAiAssistModal";
import { WorkspaceActionMenuItem } from "./WorkspaceHeaderPrimitives";
import { skillDisplayTitle } from "../../lib/skillDisplay";
import { type StoreSkillItem, toDetailSkillSummary } from "./skillsWorkspaceCatalog";
import type { SkillReadyGuidance } from "./useSkillsWorkspaceData";

const ContextArchiveDrawer = createRetryableLazy(() =>
  import("./ContextArchiveDrawer").then((m) => ({ default: m.ContextArchiveDrawer })),
);
const SkillLearningDialog = createRetryableLazy(() => import("./SkillLearningDialog"));

export interface SkillEditorTarget {
  skillName: string;
  displayTitle: string;
  writable: boolean;
  tab: WorkbenchTab;
}

export interface SkillReadyGuidanceBannerProps {
  guidance: SkillReadyGuidance | null;
  onDismiss: () => void;
  onTryInChat?: (slug: string, displayName: string) => void;
  onOpenDetail: (id: string) => void;
}

export function SkillReadyGuidanceBanner({
  guidance,
  onDismiss,
  onTryInChat,
  onOpenDetail,
}: SkillReadyGuidanceBannerProps) {
  if (!guidance) return null;
  const { slug, displayName, kind } = guidance;
  return (
    <Alert
      tone="info"
      density="compact"
      data-testid="skill-ready-guidance-banner"
      onDismiss={onDismiss}
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          {onTryInChat && (
            <Button
              size="sm"
              variant="primary"
              data-testid="skill-ready-try-in-chat-btn"
              onClick={() => {
                onTryInChat(slug, displayName);
                onDismiss();
              }}
            >
              <Play size={12} strokeWidth={2.2} className="fill-current" aria-hidden="true" />
              <span>去对话里试试</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              onOpenDetail(slug.toLowerCase());
              onDismiss();
            }}
          >
            查看详情
          </Button>
        </div>
      }
    >
      <div className="space-y-0.5">
        <div className="font-medium">
          {kind === "created"
            ? `新技能「${displayName}」已创建并启用`
            : `技能「${displayName}」已安装并启用`}
        </div>
        <p className="text-caption opacity-90">
          对话中会自动触发，在聊天框键入 <code className="font-mono">/{slug}</code>{" "}
          或点击「+」菜单也可手动指定使用。
        </p>
      </div>
    </Alert>
  );
}

export interface SkillsManageMenuProps {
  trigger: "home" | "mine";
  hasAskInChat: boolean;
  onAiAssist: (mode: WorkspaceAiAssistMode) => void;
  onOpenPublishNew: () => void;
  onOpenCreate: () => void;
  onOpenArchive: () => void;
  onOpenLearning?: () => void;
}

/** Keep local observation settings off the store, and outside the dropdown's lifetime. */
export function MySkillsManageMenu({
  auth,
  ...props
}: Omit<SkillsManageMenuProps, "trigger" | "onOpenLearning"> & { auth: AuthSession }) {
  const readEpoch = () => auth.snapshot().epoch;
  const epoch = useSyncExternalStore(auth.subscribeAccessGeneration, readEpoch, readEpoch);
  const [owner, setOwner] = useState<{ auth: AuthSession; epoch: number } | null>(null);
  return (
    <>
      <SkillsManageMenu {...props} trigger="mine" onOpenLearning={() => setOwner({ auth, epoch })} />
      {owner?.auth === auth && owner.epoch === epoch && (
        <LazyBoundary fallback={null}>
          <SkillLearningDialog auth={auth} epoch={epoch} onClose={() => setOwner(null)} />
        </LazyBoundary>
      )}
    </>
  );
}

export function SkillsManageMenu({
  trigger,
  hasAskInChat,
  onAiAssist,
  onOpenPublishNew,
  onOpenCreate,
  onOpenArchive,
  onOpenLearning,
}: SkillsManageMenuProps) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        {trigger === "home" ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="skills-create-manage-trigger"
            className="shrink-0 gap-1.5 rounded-xl px-3"
          >
            <Plus size={14} strokeWidth={2.1} aria-hidden="true" />
            <span>添加技能</span>
            <ChevronDown size={13} strokeWidth={2} aria-hidden="true" />
          </Button>
        ) : (
          <button
            type="button"
            data-testid="my-skills-manage-trigger"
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
              testId="skills-menu-ai-create"
              icon={Sparkles}
              title="AI 帮我创建技能"
              description="说一句话，助手引导生成并配好评测"
              recommended
              accent
              onSelect={() => onAiAssist("create")}
            />
            <WorkspaceActionMenuItem
              testId="skills-menu-ai-publish"
              icon={Rocket}
              title="AI 帮我发布到社区"
              description="自动整理规范、校验说明并提交审核"
              accent
              onSelect={() => onAiAssist("publish")}
            />
          </>
        ) : (
          <WorkspaceActionMenuItem
            testId="skills-menu-publish-community"
            icon={Rocket}
            title="发布技能到社区"
            description="提交自建技能到社区审核分享"
            accent
            onSelect={onOpenPublishNew}
          />
        )}
        <DropdownMenuSeparator />
        <WorkspaceActionMenuItem
          testId="skills-menu-manual-create"
          icon={FilePlus2}
          title="手动新建技能"
          description="直接填写技能名称、触发条件与步骤"
          onSelect={onOpenCreate}
        />
        <WorkspaceActionMenuItem
          testId="skills-menu-archive"
          icon={Archive}
          title="已归档技能"
          description="查看并随时恢复已收纳的技能"
          onSelect={onOpenArchive}
        />
        {onOpenLearning && (
          <WorkspaceActionMenuItem
            testId="skills-menu-learning"
            icon={BookOpen}
            title="技能学习"
            description="设置本地学习，查看或撤销改进"
            onSelect={onOpenLearning}
          />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface SkillsWorkspaceDialogsProps {
  auth: AuthSession | null;
  agents: MarketplaceMyAgent[];
  rates: ModelRates | null;
  localSkills: SkillSummary[];
  allItems: StoreSkillItem[];
  selectedItem: StoreSkillItem | null;
  editorTarget: SkillEditorTarget | null;
  aiAssistMode: WorkspaceAiAssistMode | null;
  createOpen: boolean;
  archiveOpen: boolean;
  publishOpen: boolean;
  publishPreset: PublishSkillPreset | null;
  publishRevision: MarketplaceMyPublish | null;
  publishes: ScopedPublishesState;
  onAskInChat?: (text: string) => void;
  onCloseDetail: () => void;
  onCloseEditor: () => void;
  onSetEditorTarget: (target: SkillEditorTarget | null) => void;
  onCloseAiAssist: () => void;
  onSetCreateOpen: (open: boolean) => void;
  onSetArchiveOpen: (open: boolean) => void;
  onPublishOpenChange: (open: boolean) => void;
  onOpenPublishNew: () => void;
  onOpenPublishFromSkill: (skill: SkillSummary) => void;
  onCreatedSkill: (created?: { slug: string; description: string }) => void;
  onRefreshData: () => void;
  onInstallSkill: (item: StoreSkillItem) => Promise<boolean>;
  onUpgradeSkill: (item: StoreSkillItem) => Promise<boolean>;
  onUninstallSkill: (item: StoreSkillItem) => Promise<boolean>;
  onArchiveSkill: (item: StoreSkillItem) => Promise<void>;
  onDeleteSkill: (item: StoreSkillItem) => Promise<boolean>;
}

export function SkillsWorkspaceDialogs({
  auth,
  agents,
  rates,
  localSkills,
  allItems,
  selectedItem,
  editorTarget,
  aiAssistMode,
  createOpen,
  archiveOpen,
  publishOpen,
  publishPreset,
  publishRevision,
  publishes,
  onAskInChat,
  onCloseDetail,
  onCloseEditor,
  onSetEditorTarget,
  onCloseAiAssist,
  onSetCreateOpen,
  onSetArchiveOpen,
  onPublishOpenChange,
  onOpenPublishNew,
  onOpenPublishFromSkill,
  onCreatedSkill,
  onRefreshData,
  onInstallSkill,
  onUpgradeSkill,
  onUninstallSkill,
  onArchiveSkill,
  onDeleteSkill,
}: SkillsWorkspaceDialogsProps) {
  if (!auth) return null;

  const handleSkillForked = (created: { slug: string; description: string }) => {
    onCloseDetail();
    onSetEditorTarget({
      skillName: created.slug,
      displayTitle:
        skillDisplayTitle({ name: created.slug, description: created.description }).title ||
        created.slug,
      writable: true,
      tab: "body",
    });
    onRefreshData();
  };

  return (
    <>
      {selectedItem && (
        <SkillDetailModal
          auth={auth}
          skill={toDetailSkillSummary(selectedItem)}
          marketplaceCard={selectedItem.marketplaceCard}
          installedRecord={selectedItem.installedRecord}
          isInstalled={selectedItem.installed}
          agents={agents}
          open={Boolean(selectedItem)}
          onClose={onCloseDetail}
          onChanged={onRefreshData}
          onAskInChat={onAskInChat}
          onForked={handleSkillForked}
          onInstall={() => onInstallSkill(selectedItem)}
          onUpgrade={selectedItem.hasUpdate ? () => onUpgradeSkill(selectedItem) : undefined}
          onUninstall={
            selectedItem.isHub && selectedItem.installed
              ? () => onUninstallSkill(selectedItem)
              : undefined
          }
          onOpenEditor={
            selectedItem.installed
              ? (tab = "body") => {
                  const target = selectedItem;
                  onCloseDetail();
                  onSetEditorTarget({
                    skillName: target.slug,
                    displayTitle: target.displayName,
                    writable: target.writable,
                    tab,
                  });
                }
              : undefined
          }
          onArchive={selectedItem.writable ? () => void onArchiveSkill(selectedItem) : undefined}
          onDelete={selectedItem.writable ? () => onDeleteSkill(selectedItem) : undefined}
          onPublishToCommunity={
            selectedItem.writable && !selectedItem.isHub ? onOpenPublishFromSkill : undefined
          }
        />
      )}

      {editorTarget && (
        <SkillEditor
          auth={auth}
          skillName={editorTarget.skillName}
          displayTitle={editorTarget.displayTitle}
          open={Boolean(editorTarget)}
          initialTab={editorTarget.tab}
          rates={rates}
          onClose={onCloseEditor}
          onChanged={onRefreshData}
          onForked={handleSkillForked}
          onDelete={
            editorTarget.writable
              ? async () => {
                  const matched = allItems.find((i) => i.slug === editorTarget.skillName);
                  return matched ? onDeleteSkill(matched) : false;
                }
              : undefined
          }
        />
      )}

      {aiAssistMode && onAskInChat && (
        <WorkspaceAiAssistModal
          open={Boolean(aiAssistMode)}
          kind="skill"
          mode={aiAssistMode}
          onClose={onCloseAiAssist}
          onSubmitPrompt={(prompt) => onAskInChat(prompt)}
          onSwitchToManualCreate={() => onSetCreateOpen(true)}
          onSwitchToManualPublish={onOpenPublishNew}
        />
      )}

      {createOpen && (
        <CreateSkillModal
          auth={auth}
          open={createOpen}
          onClose={() => onSetCreateOpen(false)}
          onAskInChat={onAskInChat}
          onCreated={onCreatedSkill}
        />
      )}

      {archiveOpen && (
        <LazyBoundary fallback={null}>
          <ContextArchiveDrawer
            open={archiveOpen}
            onOpenChange={onSetArchiveOpen}
            auth={auth}
            agentId={agents[0]?.id ?? "main"}
            initialTab="skills"
            onRestored={() => {
              notifySkillsCatalogChanged();
              onRefreshData();
            }}
          />
        </LazyBoundary>
      )}

      {publishOpen && (
        <CommunityPublishModal
          open={publishOpen}
          onOpenChange={onPublishOpenChange}
          auth={auth}
          kind="skill"
          initialSkill={publishPreset}
          localSkills={localSkills}
          revisionOf={publishRevision}
          existingPublishes={publishes.items}
          onPublished={() => {
            void publishes.refresh();
            onRefreshData();
          }}
        />
      )}
    </>
  );
}
