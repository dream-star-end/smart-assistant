import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceInstalled,
  MarketplaceMyAgent,
  SkillSummary,
} from "../../lib/types";
import { Modal } from "../ui";
import type { WorkbenchTab } from "./SkillEditor";
import { ForkSkillModal } from "./skillDetail/ForkSkillModal";
import { SkillDetailFilesView } from "./skillDetail/SkillDetailFilesView";
import { SkillDetailOverviewPanel } from "./skillDetail/SkillDetailOverviewPanel";
import { SkillDetailToolbar } from "./skillDetail/SkillDetailToolbar";
import { useSkillDetailState } from "./skillDetail/useSkillDetailState";

export {
  ForkSkillModal,
  type ForkSkillModalProps,
} from "./skillDetail/ForkSkillModal";
export {
  SkillAppIcon,
  SkillIconBadge,
  resolveSkillTheme,
  type SkillBadgeSize,
  type SkillCategoryKey,
  type SkillVisualTheme,
} from "./skillDetail/SkillIcons";
export { SkillMarkdownPreview } from "./skillDetail/SkillMarkdownPreview";
export {
  buildSkillExamplePrompts,
  buildSkillFileTree,
  splitYamlFrontmatter,
  type SkillFileTreeNode,
} from "./skillDetail/skillFileHelpers";
export {
  buildInstallRiskConfirmOptions,
  evaluateSkillInstallSafety,
  resolveMarketplaceSkillLifecycle,
  suggestForkSlug,
  type MarketplaceDetailWithPrecheck,
  type MarketplacePrecheckCheck,
  type MarketplacePrecheckResult,
  type MarketplaceSkillLifecycle,
  type SkillInstallSafetySummary,
} from "./skillDetail/skillSafetyAndLifecycle";

export type SkillDetailModalProps = {
  auth: AuthSession;
  skill: SkillSummary;
  agents: MarketplaceMyAgent[];
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  onAskInChat?: (text: string) => void;
  onOpenEditor?: (initialTab?: WorkbenchTab) => void;
  /** 从只读/社区技能复制为自建副本成功后的回调（外层可直接打开新副本编辑器/详情）。 */
  onForked?: (created: { slug: string; description: string; tags: string[]; body: string }) => void;
  onArchive?: () => void;
  archiving?: boolean;
  onDelete?: () => Promise<boolean>;
  /** 社区市场技能信息（可选，用于未安装市场技能的一键静默安装与详情展示）。 */
  marketplaceCard?: MarketplaceCard | null;
  /** 已安装市场技能记录（含 latestVersion/latestVersionId/listingState，用于版本升级与下架/撤销警示）。 */
  installedRecord?: MarketplaceInstalled | null;
  /** 是否已在本地安装（默认 true；未安装的市场技能传 false）。 */
  isInstalled?: boolean;
  /** 外层接管一键安装回调（不传时由组件自动调 getMarketplaceDetail + installMarketplace）。 */
  onInstall?: () => Promise<boolean>;
  /** 一键升级市场技能回调（不传时由组件自动调 installMarketplace 保留归属并同步容器）。 */
  onUpgrade?: () => Promise<boolean>;
  /** 卸载市场技能回调（已安装市场技能可用）。 */
  onUninstall?: () => Promise<boolean>;
  /** 自建技能一键发布到社区回调（仅可写自建技能展示入口）。 */
  onPublishToCommunity?: (skill: SkillSummary) => void;
};

export function SkillDetailModal({
  auth,
  skill,
  agents,
  open,
  onClose,
  onChanged,
  onAskInChat,
  onOpenEditor,
  onForked,
  onArchive,
  archiving = false,
  onDelete,
  marketplaceCard,
  installedRecord,
  isInstalled = true,
  onInstall,
  onUpgrade,
  onUninstall,
  onPublishToCommunity,
}: SkillDetailModalProps) {
  const s = useSkillDetailState({
    auth,
    skill,
    agents,
    open,
    onClose,
    onChanged,
    onAskInChat,
    onOpenEditor,
    onDelete,
    marketplaceCard,
    installedRecord,
    isInstalled,
    onInstall,
    onUpgrade,
    onUninstall,
  });

  const toolbarRight = (
    <SkillDetailToolbar
      skill={skill}
      title={s.title}
      installedState={s.installedState}
      isHub={s.isHub}
      isWritable={s.isWritable}
      canToggleEnable={s.canToggleEnable}
      isEnabled={s.isEnabled}
      toggling={s.toggling}
      canFork={s.canFork}
      showEvalEntry={s.showEvalEntry}
      copiedShare={s.copiedShare}
      downloading={s.downloading}
      archiving={archiving}
      uninstalling={s.uninstalling}
      onToggleEnable={(checked) => void s.handleToggleEnable(checked)}
      onShareCopy={() => void s.handleShareCopy()}
      onDownload={() => void s.handleDownload()}
      onOpenFiles={() => s.setView("details")}
      onOpenFork={() => s.setForkOpen(true)}
      onPublishToCommunity={onPublishToCommunity}
      onOpenWorkbench={onOpenEditor ? s.handleOpenWorkbench : undefined}
      onArchive={onArchive}
      onUninstall={() => void s.handleUninstallClick()}
      onDelete={onDelete ? () => void s.handleDeleteClick() : undefined}
      onClose={onClose}
    />
  );

  return (
    <>
      <Modal
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
        srTitle="技能详情"
        size="xl"
        mobile="fullscreen"
        hideClose
        className="oc-surface-popover sm:bottom-auto sm:left-1/2 sm:right-auto sm:top-1/2 sm:h-[min(88dvh,680px,calc(var(--oc-visual-height,100dvh)-24px))] sm:max-h-[min(88dvh,calc(var(--oc-visual-height,100dvh)-24px))] sm:w-[min(94vw,680px)] sm:max-w-[760px] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:border sm:border-border sm:p-0 md:h-[min(88dvh,680px,calc(var(--oc-visual-height,100dvh)-24px))] md:max-h-[min(88dvh,calc(var(--oc-visual-height,100dvh)-24px))] md:w-[min(94vw,680px)] md:max-w-[760px] md:rounded-2xl"
        bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
      >
        {s.view === "overview" ? (
          <SkillDetailOverviewPanel
            skill={skill}
            agents={agents}
            metaInput={s.metaInput}
            title={s.title}
            versionStr={s.versionStr}
            isHub={s.isHub}
            sourceLabel={s.sourceLabel}
            installedState={s.installedState}
            lifecycle={s.lifecycle}
            sizeLabel={s.sizeLabel}
            installSafety={s.installSafety}
            detailLoading={s.detailLoading}
            detail={s.detail}
            marketDetail={s.marketDetail}
            fullDescription={s.fullDescription}
            domainPills={s.domainPills}
            examplePrompts={s.examplePrompts}
            advancedOpen={s.advancedOpen}
            onToggleAdvanced={() => s.setAdvancedOpen((v) => !v)}
            isWritable={s.isWritable}
            canToggleEnable={s.canToggleEnable}
            isEnabled={s.isEnabled}
            showEvalEntry={s.showEvalEntry}
            canAssignScope={s.canAssignScope}
            scopeLabels={s.scopeLabels}
            agentIds={s.agentIds}
            savingScope={s.savingScope}
            installing={s.installing}
            toggling={s.toggling}
            upgrading={s.upgrading}
            uninstalling={s.uninstalling}
            toolbarRight={toolbarRight}
            onClose={onClose}
            onOpenFiles={() => s.setView("details")}
            onOpenWorkbench={onOpenEditor ? s.handleOpenWorkbench : undefined}
            onPublishToCommunity={onPublishToCommunity}
            onDelete={onDelete ? () => void s.handleDeleteClick() : undefined}
            onScopeChange={(ids) => void s.handleScopeChange(ids)}
            onTryPrompt={s.handleTryPrompt}
            onTrySkill={s.handleTrySkill}
            onInstall={() => void s.handleInstallClick()}
            onToggleEnable={(checked) => void s.handleToggleEnable(checked)}
            onUpgrade={() => void s.handleUpgradeClick()}
            onUninstall={() => void s.handleUninstallClick()}
          />
        ) : (
          <SkillDetailFilesView
            auth={auth}
            skill={skill}
            detail={s.detail}
            marketDetail={s.marketDetail}
            detailLoading={s.detailLoading}
            installedState={s.installedState}
            isWritable={s.isWritable}
            selectedFile={s.selectedFile}
            onSelectFile={s.setSelectedFile}
            fileCacheRef={s.fileCacheRef}
            toolbarRight={toolbarRight}
            onBackToOverview={() => s.setView("overview")}
            onOpenWorkbench={onOpenEditor ? s.handleOpenWorkbench : undefined}
          />
        )}
      </Modal>
      {s.forkOpen && (
        <ForkSkillModal
          auth={auth}
          open={s.forkOpen}
          onClose={() => s.setForkOpen(false)}
          sourceSlug={skill.name}
          sourceTitle={s.title}
          initialDescription={s.fullDescription}
          initialTags={s.tags}
          initialBody={s.forkInitialBody}
          onForked={(created) => {
            onChanged();
            onClose();
            onForked?.(created);
          }}
        />
      )}
      {s.confirmDialogEl}
    </>
  );
}
