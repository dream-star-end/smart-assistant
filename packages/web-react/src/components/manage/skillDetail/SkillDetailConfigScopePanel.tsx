import {
  ChevronDown,
  FileText,
  FlaskConical,
  Pencil,
  Settings2,
  Trash2,
  Upload,
} from "lucide-react";
import type { MarketplaceMyAgent, SkillSummary } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { AgentScopePicker } from "../../AgentScopePicker";
import type { WorkbenchTab } from "../SkillEditor";

export interface SkillDetailConfigScopePanelProps {
  skill: SkillSummary;
  agents: MarketplaceMyAgent[];
  advancedOpen: boolean;
  onToggleAdvanced: () => void;
  installedState: boolean;
  isWritable: boolean;
  canToggleEnable: boolean;
  isEnabled: boolean;
  showEvalEntry: boolean;
  canAssignScope: boolean;
  scopeLabels: readonly string[];
  agentIds: string[];
  savingScope: boolean;
  onOpenFiles: () => void;
  onOpenWorkbench?: (tab: WorkbenchTab) => void;
  onPublishToCommunity?: (skill: SkillSummary) => void;
  onDelete?: () => void;
  onScopeChange: (ids: string[]) => void;
}

/**
 * 配置与适用范围编辑子面板：
 * 承载查看文件、编辑/评测入口、社区发布入口、删除与 AgentScopePicker 适用范围分配。
 */
export function SkillDetailConfigScopePanel({
  skill,
  agents,
  advancedOpen,
  onToggleAdvanced,
  installedState,
  isWritable,
  canToggleEnable,
  isEnabled,
  showEvalEntry,
  canAssignScope,
  scopeLabels,
  agentIds,
  savingScope,
  onOpenFiles,
  onOpenWorkbench,
  onPublishToCommunity,
  onDelete,
  onScopeChange,
}: SkillDetailConfigScopePanelProps) {
  return (
    <section
      className="mt-7 rounded-2xl border border-border/75 bg-surface/80 p-3.5"
      aria-label="高级设置"
    >
      <button
        type="button"
        aria-expanded={advancedOpen}
        onClick={onToggleAdvanced}
        className="flex w-full items-center justify-between gap-2 text-left text-meta font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="inline-flex items-center gap-2">
          <Settings2 size={14} strokeWidth={1.8} aria-hidden="true" />
          <span>高级设置 · 查看文件、编辑与评测</span>
        </span>
        <ChevronDown
          size={15}
          className={cn("shrink-0 text-faint transition-transform", advancedOpen && "rotate-180")}
          aria-hidden="true"
        />
      </button>

      {advancedOpen && (
        <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onOpenFiles}
              className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <FileText size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>查看技能文件</span>
            </button>
            {installedState && onOpenWorkbench && (
              <>
                <button
                  type="button"
                  onClick={() => onOpenWorkbench("body")}
                  className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <Pencil size={12.5} strokeWidth={1.75} aria-hidden="true" />
                  <span>{isWritable ? "编辑技能" : "工作台查看"}</span>
                </button>
                {showEvalEntry && (
                  <button
                    type="button"
                    onClick={() => onOpenWorkbench("evals")}
                    className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <FlaskConical size={12.5} strokeWidth={1.75} aria-hidden="true" />
                    <span>{isWritable ? "评测与训练" : "查看评测"}</span>
                  </button>
                )}
              </>
            )}
            {canToggleEnable && onPublishToCommunity && (
              <button
                type="button"
                data-testid="skill-detail-publish-btn"
                onClick={() => onPublishToCommunity(skill)}
                className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <Upload size={12.5} strokeWidth={1.75} aria-hidden="true" />
                <span>发布到社区</span>
              </button>
            )}
            {isWritable && onDelete && (
              <button
                type="button"
                onClick={onDelete}
                className="oc-btn-tactile ml-auto inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-caption font-medium text-faint transition-colors hover:bg-hover hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <Trash2 size={12.5} strokeWidth={1.75} aria-hidden="true" />
                <span>删除技能</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3 text-caption text-muted">
            <span>当前适用：{scopeLabels.length > 0 ? scopeLabels.join("、") : "暂未启用"}</span>
            <span className="font-mono text-faint">{skill.name}</span>
          </div>
          {canAssignScope &&
            (isEnabled ? (
              <AgentScopePicker
                bare
                title="适用专家分配（高级）"
                hint="默认自动分配给全能助手；如需仅特定专家可用可在此微调。"
                agents={agents}
                selectedIds={agentIds}
                disabled={savingScope}
                onChange={onScopeChange}
              />
            ) : (
              <div data-testid="skill-scope-disabled-hint">
                <AgentScopePicker
                  bare
                  title="适用专家分配（高级）"
                  hint="启用后可调整适用专家"
                  agents={agents}
                  selectedIds={[]}
                  disabled
                />
              </div>
            ))}
        </div>
      )}
    </section>
  );
}
