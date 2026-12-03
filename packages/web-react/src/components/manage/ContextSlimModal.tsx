import { AlertTriangle, Archive, CheckCircle2, ShieldCheck, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type {
  AuthSession,
  ContextHealthReport,
  ContextHygieneRunOptions,
  ContextSlimCandidate,
  ContextSlimCandidateKind,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ListGroup,
  ListRow,
  Modal,
  useConfirm,
  useToast,
} from "../ui";

const KIND_META: Record<
  ContextSlimCandidateKind,
  { title: string; badge: string; tone: "warning" | "info" | "neutral" | "accent" | "danger" }
> = {
  expired_memory: { title: "已过期记忆", badge: "已过期", tone: "warning" },
  oversized_memory: { title: "篇幅较长的记忆", badge: "较长", tone: "accent" },
  cold_skill: { title: "久未使用的技能", badge: "久未用", tone: "info" },
  oversized_skill: { title: "内容较多的技能", badge: "较大", tone: "accent" },
  skill_history: { title: "旧版技能快照", badge: "历史快照", tone: "neutral" },
  stale_archival: { title: "过期历史检索记录", badge: "旧记录", tone: "neutral" },
};

const REVERSIBLE_KIND_ORDER: ContextSlimCandidateKind[] = [
  "expired_memory",
  "cold_skill",
  "oversized_memory",
  "oversized_skill",
];

const PERMANENT_KIND_ORDER: ContextSlimCandidateKind[] = [
  "skill_history",
  "stale_archival",
];

/** 永久清理判定：后端显式标 `reversible: false` 或属于不可逆裁剪类别。 */
function isPermanentCandidate(item: ContextSlimCandidate): boolean {
  return item.reversible === false || item.kind === "skill_history" || item.kind === "stale_archival";
}

function extractSkillHistoryName(item: ContextSlimCandidate): string | null {
  const metaName = typeof item.meta?.name === "string" ? item.meta.name.trim() : "";
  if (metaName) return metaName;
  const normalized = item.target
    .trim()
    .replace(/^skills?\//, "")
    .replace(/\/history$/, "");
  if (normalized && normalized !== "*") return normalized;
  if (item.id.startsWith("skill_history:")) {
    const fromId = item.id.slice("skill_history:".length).trim();
    if (fromId) return fromId;
  }
  return null;
}

function extractArchivalIds(item: ContextSlimCandidate, agentId: string): string[] {
  const out: string[] = [];
  if (Array.isArray(item.meta?.ids)) {
    for (const raw of item.meta.ids) {
      if (typeof raw === "string" && raw.trim()) out.push(raw.trim());
    }
  }
  if (typeof item.meta?.id === "string" && item.meta.id.trim()) {
    out.push(item.meta.id.trim());
  }
  if (out.length === 0) {
    const rawTarget = item.target.trim();
    if (rawTarget.startsWith("archival/")) {
      const stripped = rawTarget.slice("archival/".length).trim();
      if (stripped && stripped !== "*") out.push(stripped);
    } else if (rawTarget && rawTarget !== "*" && rawTarget !== agentId) {
      out.push(rawTarget);
    }
  }
  return out;
}

function groupByKind(
  items: ContextSlimCandidate[],
  order: ContextSlimCandidateKind[],
): Array<{ kind: ContextSlimCandidateKind; items: ContextSlimCandidate[] }> {
  const byKind = new Map<ContextSlimCandidateKind, ContextSlimCandidate[]>();
  for (const c of items) {
    const list = byKind.get(c.kind) ?? [];
    list.push(c);
    byKind.set(c.kind, list);
  }
  const out: Array<{ kind: ContextSlimCandidateKind; items: ContextSlimCandidate[] }> = [];
  for (const kind of order) {
    const list = byKind.get(kind);
    if (list && list.length > 0) out.push({ kind, items: list });
  }
  for (const [kind, list] of byKind) {
    if (!order.includes(kind)) out.push({ kind, items: list });
  }
  return out;
}

export type ContextSlimModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  agentId: string;
  report: ContextHealthReport | null;
  /** `memory` 时仅展示记忆相关整理项，彻底剥离技能清理。 */
  scope?: "memory" | "all";
  onSlimmed: () => void;
  onOpenArchive?: () => void;
};

const SKILL_CANDIDATE_KINDS = new Set<ContextSlimCandidateKind>([
  "cold_skill",
  "oversized_skill",
  "skill_history",
]);

/**
 * 手动整理向导（React.lazy 独立分块，零首屏开销；退居低调次入口）。
 * 严格保留 B2 安全护栏：区分「安全收纳（可随时恢复）」与「永久清理（不可撤销，默认不勾选）」，
 * 且按用户精确勾选集合提交目标，绝不误删未勾选项。
 */
export function ContextSlimModal({
  open,
  onOpenChange,
  auth,
  agentId,
  report,
  scope = "all",
  onSlimmed,
  onOpenArchive,
}: ContextSlimModalProps) {
  const toast = useToast();
  const [confirmPermanent, confirmPermanentEl] = useConfirm();
  const memoryOnly = scope === "memory";
  const candidates = useMemo(() => {
    const raw = report?.slimCandidates ?? [];
    return memoryOnly ? raw.filter((c) => !SKILL_CANDIDATE_KINDS.has(c.kind)) : raw;
  }, [report, memoryOnly]);
  const actionable = useMemo(() => candidates.filter((c) => c.actionable), [candidates]);

  const reversibleCandidates = useMemo(
    () => candidates.filter((c) => !isPermanentCandidate(c)),
    [candidates],
  );
  const permanentCandidates = useMemo(
    () => candidates.filter((c) => isPermanentCandidate(c)),
    [candidates],
  );
  const reversibleActionable = useMemo(
    () => reversibleCandidates.filter((c) => c.actionable),
    [reversibleCandidates],
  );

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setErr(null);
    // 仅默认勾选低风险「可逆收纳」项；永久清理项默认全部不勾选。
    const defaults = new Set<string>();
    for (const c of reversibleActionable) {
      if (c.kind === "expired_memory" || c.safeAutoArchive) {
        defaults.add(c.id);
      }
    }
    setSelectedIds(defaults);
  }, [open, reversibleActionable]);

  const reversibleGrouped = useMemo(
    () => groupByKind(reversibleCandidates, REVERSIBLE_KIND_ORDER),
    [reversibleCandidates],
  );
  const permanentGrouped = useMemo(
    () => groupByKind(permanentCandidates, PERMANENT_KIND_ORDER),
    [permanentCandidates],
  );

  const selectedList = useMemo(
    () => actionable.filter((c) => selectedIds.has(c.id)),
    [actionable, selectedIds],
  );
  const selectedReversibleCount = useMemo(
    () => selectedList.filter((c) => !isPermanentCandidate(c)).length,
    [selectedList],
  );
  const selectedPermanentCount = selectedList.length - selectedReversibleCount;

  const allReversibleSelected =
    reversibleActionable.length > 0 && reversibleActionable.every((c) => selectedIds.has(c.id));

  const toggle = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const toggleAllReversible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allReversibleSelected) {
        for (const c of reversibleActionable) next.delete(c.id);
      } else {
        for (const c of reversibleActionable) next.add(c.id);
      }
      return next;
    });
  };

  const handleSlim = async () => {
    if (selectedList.length === 0 || submitting) return;
    if (selectedPermanentCount > 0) {
      const ok = await confirmPermanent({
        title: `永久清理 ${selectedPermanentCount} 项记录？`,
        body: `本次将永久清理 ${selectedPermanentCount} 项旧快照或过期记录，不会进入已收纳记录且无法恢复。${selectedReversibleCount > 0 ? `其余 ${selectedReversibleCount} 项仍会安全收纳，随时可恢复。` : ""}确定继续吗？`,
        confirmText: "确认永久清理",
        danger: true,
      });
      if (ok !== true) return;
    }
    setSubmitting(true);
    setErr(null);
    try {
      const memoryFiles: string[] = [];
      const skillNames: string[] = [];
      const pruneSkillHistoryNamesSet = new Set<string>();
      const pruneArchivalIdsSet = new Set<string>();
      let staleArchivalSelected = false;

      for (const item of selectedList) {
        if (item.kind === "expired_memory" || item.kind === "oversized_memory") {
          const file = item.target.replace(/^memory\//, "");
          if (file) memoryFiles.push(file);
        } else if (item.kind === "cold_skill" || item.kind === "oversized_skill") {
          const name = item.target.replace(/^skill\//, "");
          if (name) skillNames.push(name);
        } else if (item.kind === "skill_history") {
          const skillName = extractSkillHistoryName(item);
          if (skillName) pruneSkillHistoryNamesSet.add(skillName);
        } else if (item.kind === "stale_archival") {
          staleArchivalSelected = true;
          for (const id of extractArchivalIds(item, agentId)) pruneArchivalIdsSet.add(id);
        }
      }

      const pruneSkillHistoryNames = Array.from(pruneSkillHistoryNamesSet);
      const pruneArchivalIds = Array.from(pruneArchivalIdsSet);

      let archivedCount = 0;
      let prunedCount = 0;

      if (memoryFiles.length > 0) {
        const res = await api.archiveMemoryFiles(auth, agentId, memoryFiles, "manual_slim");
        archivedCount += res.archived?.length || memoryFiles.length;
      }

      for (const skillName of skillNames) {
        const res = await api.archiveSkill(auth, skillName, "manual_slim");
        if (res.entry) {
          archivedCount += 1;
        }
      }

      if (pruneSkillHistoryNames.length > 0 || staleArchivalSelected) {
        const hygieneOptions: ContextHygieneRunOptions = {
          dryRun: false,
          archiveExpiredMemories: false,
          archiveColdSkills: false,
          pruneSkillHistory: pruneSkillHistoryNames.length > 0,
          ...(pruneSkillHistoryNames.length > 0 ? { pruneSkillHistoryNames } : {}),
          decayArchival: staleArchivalSelected,
          ...(staleArchivalSelected && pruneArchivalIds.length > 0 ? { pruneArchivalIds } : {}),
        };
        const res = await api.runContextHygiene(auth, agentId, hygieneOptions);
        const reportedPruned =
          (res.run?.skillHistoriesPruned ?? 0) + (res.run?.archivalCleaned ?? 0);
        prunedCount +=
          reportedPruned > 0
            ? reportedPruned
            : pruneSkillHistoryNames.length + (staleArchivalSelected ? Math.max(1, pruneArchivalIds.length) : 0);
      }

      const parts: string[] = [];
      if (archivedCount > 0) {
        parts.push(`已安全收纳 ${archivedCount} 项（随时可在已收纳记录恢复原样）`);
      }
      if (prunedCount > 0) {
        parts.push(`已永久清理 ${prunedCount} 项旧快照/过期记录`);
      }
      const summary = parts.length > 0 ? parts.join("；") : "已完成整理";
      toast(summary, "success");
      onSlimmed();
      onOpenChange(false);
    } catch (e) {
      setErr(apiErrorMessage(e, "整理执行失败，请稍后重试"));
    } finally {
      setSubmitting(false);
    }
  };

  const submitLabel =
    selectedReversibleCount > 0 && selectedPermanentCount > 0
      ? `收纳 ${selectedReversibleCount} 项并永久清理 ${selectedPermanentCount} 项`
      : selectedPermanentCount > 0
        ? `永久清理所选项（${selectedPermanentCount}）`
        : `安全收纳所选项（${selectedReversibleCount}）`;

  const renderCandidateRows = (
    groups: Array<{ kind: ContextSlimCandidateKind; items: ContextSlimCandidate[] }>,
    permanent: boolean,
  ) => (
    <div className="space-y-3">
      {groups.map(({ kind, items }) => {
        const meta = KIND_META[kind] ?? { title: kind, badge: kind, tone: "neutral" as const };
        return (
          <div key={kind} className="space-y-1.5">
            <div className="flex items-center gap-2 text-meta font-medium text-muted">
              <span>{meta.title}</span>
              <span className="oc-surface-recessed rounded-full px-1.5 py-0.5 text-caption font-medium tabular-nums text-faint">
                {items.length}
              </span>
            </div>
            <ListGroup>
              {items.map((item) => {
                const checked = selectedIds.has(item.id);
                return (
                  <ListRow
                    key={item.id}
                    className={cn(
                      "flex items-start gap-3 py-2.5 transition-colors",
                      item.actionable ? "hover:bg-hover/70" : "opacity-80",
                    )}
                  >
                    <div className="pt-0.5">
                      <Checkbox
                        checked={checked}
                        disabled={!item.actionable || submitting}
                        aria-label={`选择 ${item.label}`}
                        onChange={(e) => toggle(item.id, e.target.checked)}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-body font-medium text-fg">{item.label}</span>
                        <Badge tone={meta.tone} size="sm" className="oc-badge-craft">
                          {meta.badge}
                        </Badge>
                        {permanent ? (
                          <Badge tone="danger" size="sm" className="oc-badge-craft">
                            不可撤销
                          </Badge>
                        ) : (
                          item.safeAutoArchive && (
                            <Badge tone="success" size="sm" className="oc-badge-craft">
                              推荐收纳
                            </Badge>
                          )
                        )}
                      </div>
                      <p className="mt-0.5 text-caption text-muted">{item.reason}</p>
                    </div>
                  </ListRow>
                );
              })}
            </ListGroup>
          </div>
        );
      })}
    </div>
  );

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
      size="lg"
      mobile="sheet"
      title={
        <span className="inline-flex items-center gap-2">
          <span className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md" aria-hidden="true">
            <Sparkles size={13} strokeWidth={1.8} />
          </span>
          <span className="text-title font-semibold tracking-tight text-fg">手动整理</span>
        </span>
      }
      className="oc-surface-popover bg-surface"
      footer={
        candidates.length > 0 ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 text-caption tabular-nums text-muted">
              已选 <strong className="text-fg">{selectedList.length}</strong> 项
            </div>
            <div className="flex items-center gap-2">
              {onOpenArchive && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={submitting}
                  onClick={() => {
                    onOpenChange(false);
                    onOpenArchive();
                  }}
                >
                  查看已收纳记录
                </Button>
              )}
              <Button
                size="sm"
                variant={selectedPermanentCount > 0 ? "danger" : "primary"}
                className={cn(
                  "oc-btn-tactile gap-1.5",
                  selectedPermanentCount === 0 && "oc-btn-primary-craft",
                )}
                loading={submitting}
                disabled={selectedList.length === 0 || submitting}
                onClick={() => void handleSlim()}
              >
                <Archive size={14} strokeWidth={1.8} aria-hidden="true" />
                {submitLabel}
              </Button>
            </div>
          </div>
        ) : undefined
      }
    >
      <div className="space-y-4" data-testid="context-slim-modal">
        <div className="oc-callout oc-callout-info flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-caption leading-relaxed text-muted">
          <ShieldCheck size={15} strokeWidth={1.8} className="mt-0.5 shrink-0 text-info" aria-hidden="true" />
          <span>
            日常使用已由系统自动保持干净。如需手动调整，下方<strong className="font-medium text-fg">安全收纳</strong>项会移入
            <strong className="font-medium text-fg">已收纳记录</strong>
            ，随时可恢复原样；
            {permanentCandidates.length > 0
              ? "「永久清理」项不进已收纳记录且不可撤销，默认不勾选。"
              : memoryOnly
                ? "绝不会误删你的长期记忆。"
                : "绝不会误删你的记忆与技能。"}
          </span>
        </div>

        {err && (
          <Alert tone="danger" density="compact" className="oc-callout oc-callout-danger rounded-xl">
            {err}
          </Alert>
        )}

        {candidates.length === 0 ? (
          <div className="oc-surface-card rounded-2xl">
            <EmptyState
              icon={CheckCircle2}
              title={memoryOnly ? "长期记忆非常干净" : "记忆与技能非常干净"}
              hint="后台自动整理运行良好，目前没有需要手动处理的项目。"
            />
          </div>
        ) : (
          <div className="space-y-5">
            {reversibleGrouped.length > 0 && (
              <section aria-label="安全收纳（可随时在已收纳记录恢复）" className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-section font-semibold tracking-tight text-fg">
                    安全收纳（可随时在已收纳记录恢复）
                  </h3>
                  {reversibleActionable.length > 1 && (
                    <button
                      type="button"
                      onClick={toggleAllReversible}
                      className="text-caption font-medium text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {allReversibleSelected ? "取消全选收纳项" : "全选可安全收纳项"}
                    </button>
                  )}
                </div>
                {renderCandidateRows(reversibleGrouped, false)}
              </section>
            )}

            {permanentGrouped.length > 0 && (
              <section aria-label="永久清理（不可撤销，不进已收纳记录）" className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="flex items-center gap-1.5 text-section font-semibold tracking-tight text-fg">
                    <AlertTriangle size={14} strokeWidth={1.9} className="text-warning" aria-hidden="true" />
                    永久清理（不可撤销，不进已收纳记录）
                  </h3>
                </div>
                <div className="oc-callout oc-callout-warning rounded-xl px-3.5 py-2 text-caption leading-relaxed text-muted">
                  以下项目为旧版技能快照或过期历史记录的永久清理，不会进入已收纳记录，执行后无法撤销，因此默认不勾选。
                </div>
                {renderCandidateRows(permanentGrouped, true)}
              </section>
            )}
          </div>
        )}
      </div>
      {confirmPermanentEl}
    </Modal>
  );
}

export default ContextSlimModal;
