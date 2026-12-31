import { ChevronRight, Sparkles } from "lucide-react";
import { useId, useState } from "react";
import type { AutoDreamFeatureView } from "../../lib/modelPreferences";
import { Alert, Switch } from "../ui";

export function MemoryLearningOptions({
  on, enhanced, feature, busy, unavailable, failed, canEnhance, onLearning, onEnhancement, ttlDays,
}: {
  on: boolean;
  ttlDays: number;
  enhanced: boolean;
  feature: AutoDreamFeatureView | null;
  busy: boolean;
  unavailable: string | null;
  failed: boolean;
  canEnhance: boolean;
  onLearning: (checked: boolean) => void;
  onEnhancement: (checked: boolean) => void;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const hasEnhancement = feature?.enhanced_available || enhanced;
  if (failed) {
    return <Alert tone="warning" density="compact">暂时无法读取自动学习设置，请稍后重新打开。</Alert>;
  }
  return (
    <section data-testid="auto-dream-toggle-card" aria-label="学习新内容">
      <div className="flex items-start gap-3 px-4 py-4">
        <span className="oc-icon-badge oc-icon-badge-accent size-8 shrink-0 rounded-lg" aria-hidden="true">
          <Sparkles size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <h4 className="text-section font-semibold text-fg">自动记住新内容</h4>
          <p id={id} className="mt-1 text-body text-muted">
            从新对话中记下长期偏好，按实际用量扣积分。关闭后保留已有记忆。
          </p>
          {unavailable && <p className="mt-1 text-meta text-muted">{unavailable}</p>}
          {on && feature && !feature.effective && (
            <p className="mt-1 text-meta text-warning">已开启，暂时无法学习。</p>
          )}
        </div>
        <Switch aria-label="自动记住新内容" aria-describedby={id} checked={on}
          disabled={busy || Boolean(unavailable)} onCheckedChange={onLearning} className="mt-0.5 shrink-0" />
      </div>
      <div className="mx-4 border-t border-border/70">
        <button type="button" aria-expanded={expanded} aria-controls={id + "-details"}
          className="flex min-h-12 w-full items-center gap-2 rounded-lg text-left text-body text-muted hover:text-fg"
          onClick={() => setExpanded((value) => !value)}>
          <span className="flex-1 font-medium">{hasEnhancement ? "更多学习选项" : "学习频率与保留时间"}</span>
          {hasEnhancement && (
            <span className="text-caption">{enhanced ? "增强整理已开启" : "增强整理未开启"}</span>
          )}
          <ChevronRight size={16} aria-hidden="true" className={expanded ? "rotate-90" : undefined} />
        </button>
        <div id={id + "-details"} hidden={!expanded}>
          <p className="pb-3 text-body text-muted">
            {feature && (feature.project_age_fallback
              ? <>同一范围累计 {feature.min_new_sessions} 个新会话后分批整理。项目内容等待满 {feature.min_interval_hours} 小时也会排入整理。</>
              : <>累计 {feature.min_new_sessions} 个新会话后，每 {feature.min_interval_hours} 小时最多学习一次。</>)}
            自动记下的内容保留 {ttlDays} 天，过期后可在回收站恢复。
          </p>
          {hasEnhancement && (
            <div className="oc-surface-recessed mb-4 flex items-start gap-3 rounded-xl p-3">
              <div className="min-w-0 flex-1">
                <h4 className="text-section font-medium text-fg">增强整理</h4>
                <p id={id + "-extra"} className="mt-1 text-body text-muted">
                  允许额外的 AI 服务整理相关记忆片段，计入现有用量。
                  {!on ? "需先开启「自动记住新内容」。" : !canEnhance && !enhanced ? "当前暂不可用。" : "关闭「自动记住新内容」时也会关闭此项。"}
                </p>
              </div>
              <Switch aria-label="增强整理" aria-describedby={id + "-extra"} checked={enhanced}
                disabled={busy || (!enhanced && !canEnhance)} onCheckedChange={onEnhancement} />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
