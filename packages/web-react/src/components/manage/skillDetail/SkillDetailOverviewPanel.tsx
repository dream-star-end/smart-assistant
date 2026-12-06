import { ArrowDownRight, ChevronLeft, Lightbulb, Play, Sparkles, Zap } from "lucide-react";
import type { ReactNode } from "react";
import type { SkillMetaInput } from "../../../lib/skillCatalogMeta";
import type { MarketplaceMyAgent, SkillDetail, SkillSummary } from "../../../lib/types";
import { Skeleton, Spinner } from "../../ui";
import type { WorkbenchTab } from "../SkillEditor";
import { SkillDetailConfigScopePanel } from "./SkillDetailConfigScopePanel";
import {
  SkillDetailStatusAlerts,
  SkillDetailStatusBadges,
} from "./SkillDetailRiskAndStatusBanners";
import { SkillAppIcon } from "./SkillIcons";
import type {
  MarketplaceDetailWithPrecheck,
  MarketplaceSkillLifecycle,
  SkillInstallSafetySummary,
} from "./skillSafetyAndLifecycle";

export interface SkillDetailOverviewPanelProps {
  skill: SkillSummary;
  agents: MarketplaceMyAgent[];
  metaInput: SkillMetaInput;
  title: string;
  versionStr?: string;
  isHub: boolean;
  sourceLabel: string;
  installedState: boolean;
  lifecycle: MarketplaceSkillLifecycle;
  sizeLabel: string | null;
  installSafety: SkillInstallSafetySummary | null;
  detailLoading: boolean;
  detail: SkillDetail | null;
  marketDetail: MarketplaceDetailWithPrecheck | null;
  fullDescription: string;
  domainPills: readonly string[];
  examplePrompts: readonly string[];
  advancedOpen: boolean;
  onToggleAdvanced: () => void;
  isWritable: boolean;
  canToggleEnable: boolean;
  isEnabled: boolean;
  showEvalEntry: boolean;
  canAssignScope: boolean;
  scopeLabels: readonly string[];
  agentIds: string[];
  savingScope: boolean;
  installing: boolean;
  toggling: boolean;
  upgrading: boolean;
  uninstalling: boolean;
  toolbarRight: ReactNode;
  onClose: () => void;
  onOpenFiles: () => void;
  onOpenWorkbench?: (tab: WorkbenchTab) => void;
  onPublishToCommunity?: (skill: SkillSummary) => void;
  onDelete?: () => void;
  onScopeChange: (ids: string[]) => void;
  onTryPrompt: (prompt: string) => void;
  onTrySkill: () => void;
  onInstall: () => void;
  onToggleEnable: (checked: boolean) => void;
  onUpgrade: () => void;
  onUninstall: () => void;
}

/** 视图 A：消费级技能详情展示面板（Hero + 状态/风控横幅 + 简介/擅长领域/示例问句 + 高级范围配置 + 吸底主操作）。 */
export function SkillDetailOverviewPanel({
  skill,
  agents,
  metaInput,
  title,
  versionStr,
  isHub,
  sourceLabel,
  installedState,
  lifecycle,
  sizeLabel,
  installSafety,
  detailLoading,
  detail,
  marketDetail,
  fullDescription,
  domainPills,
  examplePrompts,
  advancedOpen,
  onToggleAdvanced,
  isWritable,
  canToggleEnable,
  isEnabled,
  showEvalEntry,
  canAssignScope,
  scopeLabels,
  agentIds,
  savingScope,
  installing,
  toggling,
  upgrading,
  uninstalling,
  toolbarRight,
  onClose,
  onOpenFiles,
  onOpenWorkbench,
  onPublishToCommunity,
  onDelete,
  onScopeChange,
  onTryPrompt,
  onTrySkill,
  onInstall,
  onToggleEnable,
  onUpgrade,
  onUninstall,
}: SkillDetailOverviewPanelProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg/45" data-skill-modal-view="overview">
      {/* 顶部栏：左侧返回 `<` + 「技能详情」，右侧轻工具栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-border/55 bg-elevated/80 px-5 py-3 backdrop-blur-sm max-sm:px-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onClose}
            aria-label="返回"
            className="oc-skill-circle-btn size-8"
          >
            <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
          </button>
          <span className="truncate text-title font-semibold tracking-tight text-fg">技能详情</span>
        </div>
        {toolbarRight}
      </div>

      {/* 主滚动区域 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 pt-6 max-sm:px-4">
        {/* Hero 头部：64px 大圆角 App 图标 + 技能名 + 版本/来源/风控胶囊 */}
        <div className="flex items-center gap-4">
          <SkillAppIcon skill={metaInput} size="xl" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-xl font-semibold leading-snug tracking-tight text-fg sm:text-2xl">
              {title}
            </h2>
            <SkillDetailStatusBadges
              versionStr={versionStr}
              isHub={isHub}
              sourceLabel={sourceLabel}
              installedState={installedState}
              lifecycle={lifecycle}
              sizeLabel={sizeLabel}
              useCount30d={skill.useCount30d}
              installSafety={installSafety}
            />
          </div>
        </div>

        <SkillDetailStatusAlerts
          installedState={installedState}
          lifecycle={lifecycle}
          versionStr={versionStr}
          installSafety={installSafety}
          upgrading={upgrading}
          uninstalling={uninstalling}
          onUpgrade={onUpgrade}
          onUninstall={onUninstall}
        />

        {/* 区块 1：⚡ 技能介绍 */}
        <section className="mt-7" aria-label="技能介绍">
          <h3 className="flex items-center gap-2 text-title font-semibold text-fg">
            <Zap size={16} strokeWidth={1.9} className="shrink-0 text-fg/80" aria-hidden="true" />
            <span>技能介绍</span>
          </h3>
          {detailLoading && !detail && !marketDetail && !skill.description ? (
            <div className="mt-3 space-y-2">
              <Skeleton className="h-4 w-full rounded" />
              <Skeleton className="h-4 w-4/5 rounded" />
            </div>
          ) : (
            <p className="mt-2.5 text-section leading-relaxed text-muted">
              {fullDescription || "暂无技能简介，可在下方高级设置中查看完整技能规范与文件目录。"}
            </p>
          )}
        </section>

        {/* 区块 2：✨ 擅长领域 */}
        <section className="mt-6" aria-label="擅长领域">
          <h3 className="flex items-center gap-2 text-title font-semibold text-fg">
            <Sparkles
              size={16}
              strokeWidth={1.9}
              className="shrink-0 text-fg/80"
              aria-hidden="true"
            />
            <span>擅长领域</span>
          </h3>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {domainPills.map((pill) => (
              <span
                key={pill}
                className="inline-flex items-center rounded-lg bg-hover px-3 py-1 text-body font-medium text-muted"
              >
                {pill}
              </span>
            ))}
          </div>
        </section>

        {/* 区块 3：💡 试试这样问我 */}
        <section className="mt-6" aria-label="试试这样问我">
          <h3 className="flex items-center gap-2 text-title font-semibold text-fg">
            <Lightbulb
              size={16}
              strokeWidth={1.9}
              className="shrink-0 text-fg/80"
              aria-hidden="true"
            />
            <span>试试这样问我</span>
          </h3>
          <fieldset
            className="mt-3 m-0 flex min-w-0 flex-col gap-2.5 border-0 p-0"
            aria-label="示例指令"
          >
            {examplePrompts.map((prompt, idx) => (
              <button
                key={`${idx}-${prompt.slice(0, 24)}`}
                type="button"
                data-skill-example-prompt=""
                onClick={() => onTryPrompt(prompt)}
                className="oc-skill-prompt-card group flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left text-section text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="min-w-0 flex-1 leading-snug text-fg/90">{prompt}</span>
                <ArrowDownRight
                  size={16}
                  strokeWidth={1.85}
                  className="shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:translate-y-0.5 group-hover:text-fg"
                  aria-hidden="true"
                />
              </button>
            ))}
          </fieldset>
        </section>

        {/* 高级能力与适用范围配置子面板 */}
        <SkillDetailConfigScopePanel
          skill={skill}
          agents={agents}
          advancedOpen={advancedOpen}
          onToggleAdvanced={onToggleAdvanced}
          installedState={installedState}
          isWritable={isWritable}
          canToggleEnable={canToggleEnable}
          isEnabled={isEnabled}
          showEvalEntry={showEvalEntry}
          canAssignScope={canAssignScope}
          scopeLabels={scopeLabels}
          agentIds={agentIds}
          savingScope={savingScope}
          onOpenFiles={onOpenFiles}
          onOpenWorkbench={onOpenWorkbench}
          onPublishToCommunity={onPublishToCommunity}
          onDelete={onDelete}
          onScopeChange={onScopeChange}
        />
      </div>

      {/* 吸底全宽主 CTA 栏 */}
      <div className="oc-skill-detail-footer shrink-0 border-t border-border/60 px-6 pt-3 max-sm:px-4">
        {!installedState ? (
          <button
            type="button"
            disabled={installing}
            onClick={onInstall}
            className="oc-btn-tactile flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-title font-semibold text-primary-fg shadow-soft transition-opacity hover:opacity-92 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {installing ? <Spinner size={16} /> : null}
            <span>{installing ? "正在安装…" : "安装"}</span>
          </button>
        ) : !isEnabled && canToggleEnable ? (
          <button
            type="button"
            disabled={toggling}
            onClick={() => onToggleEnable(true)}
            className="oc-btn-tactile flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-title font-semibold text-primary-fg shadow-soft transition-opacity hover:opacity-92 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {toggling ? <Spinner size={16} /> : null}
            <span>{toggling ? "正在启用…" : "启用"}</span>
          </button>
        ) : (
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onTrySkill}
              className="oc-btn-tactile flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-primary text-title font-semibold text-primary-fg shadow-soft transition-opacity hover:opacity-92 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Play size={14} strokeWidth={2.2} className="fill-current" aria-hidden="true" />
              <span>去使用</span>
            </button>
            {canToggleEnable ? (
              <button
                type="button"
                disabled={toggling}
                onClick={() => onToggleEnable(false)}
                className="oc-btn-tactile inline-flex h-12 shrink-0 items-center justify-center rounded-2xl border border-border bg-surface px-4 text-body font-medium text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                停用
              </button>
            ) : isHub ? (
              <button
                type="button"
                disabled={uninstalling}
                onClick={onUninstall}
                className="oc-btn-tactile inline-flex h-12 shrink-0 items-center justify-center rounded-2xl border border-border bg-surface px-4 text-body font-medium text-muted transition-colors hover:bg-hover hover:text-danger disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {uninstalling ? "卸载中…" : "卸载"}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
