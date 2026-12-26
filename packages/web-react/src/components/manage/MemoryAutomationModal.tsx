import { Archive, Brain, RotateCcw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type {
  ArchivedMemoryEntry,
  AuthSession,
  AutoDreamReportResponse,
  ContextHealthReport,
} from "../../lib/types";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  ListGroup,
  ListRow,
  ListSkeleton,
  MetaLine,
  Modal,
  Switch,
  TimeAgo,
  useToast,
} from "../ui";
import {
  AutoDreamToggleRow,
  formatRestoreOutcomeFeedback,
} from "./MemoryContextHealthCard";
import {
  AutoDreamReportCard,
  type MemoryFileMetaExt,
  SectionHeading,
  hasDreamCard,
  loadWithColdStartRetry,
} from "./MemoryShared";

const ContextSlimModal = createRetryableLazy(() =>
  import("./ContextSlimModal").then((m) => ({ default: m.ContextSlimModal })),
);

const REASON_LABELS: Record<string, string> = {
  semantic_auto_merge: "已自动合并保留原件",
  expired: "到期自动收纳",
  manual_archive: "手动收纳",
  manual_slim: "手动整理收纳",
  janitor_auto: "后台自动整理",
  janitor_manual: "手动整理",
};

function batchHeading(items: ArchivedMemoryEntry[]): string {
  if (items.some((i) => i.reason === "semantic_auto_merge")) {
    return `自动合并相似记忆 · 原件 ${items.length} 条`;
  }
  if (items.every((i) => i.reason === "expired")) {
    return `到期自动收纳 · ${items.length} 条`;
  }
  return `已收纳记忆 · ${items.length} 条`;
}

export interface MemoryAutomationModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  agentId: string;
  agentName?: string;
  files?: MemoryFileMetaExt[];
  personalRecall?: boolean;
  onRecallChanged?: (enabled: boolean) => void;
  onChanged: () => void;
  onOpenMemory?: (file: MemoryFileMetaExt) => void;
}

/**
 * 记忆自动化与回收站弹窗（由顶栏「● 自动学习已开启 / 已关闭」状态胶囊打开）：
 * - 集中承接 Auto-Dream 开关、立即整理、最近一次整理回执与仅限记忆的回收站；
 * - 彻底剥离技能清理与技能归档，只拉取 `?scope=memory` 与 `listArchivedMemories`。
 */
export function MemoryAutomationModal({
  open,
  onOpenChange,
  auth,
  agentId,
  files = [],
  personalRecall,
  onRecallChanged,
  onChanged,
  onOpenMemory,
}: MemoryAutomationModalProps) {
  const toast = useToast();
  const [dream, setDream] = useState<AutoDreamReportResponse | null>(null);
  const [health, setHealth] = useState<ContextHealthReport | null>(null);
  const [archived, setArchived] = useState<ArchivedMemoryEntry[]>([]);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveErr, setArchiveErr] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [slimOpen, setSlimOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [savingRecall, setSavingRecall] = useState(false);
  const showRecall = agentId === "main" && typeof personalRecall === "boolean" && Boolean(onRecallChanged);
  const updateRecall = async (enabled: boolean) => {
    if (!showRecall || savingRecall) return;
    const epoch = auth.snapshot().epoch;
    setSavingRecall(true);
    try {
      const saved = await api.setPersonalMemoryRecall(auth, enabled);
      if (auth.snapshot().epoch !== epoch) return;
      onRecallChanged?.(saved);
      toast(saved ? "已开启自动参考个人记忆" : "已关闭自动参考个人记忆", "success");
    } catch {
      if (auth.snapshot().epoch === epoch) toast("未能保存自动参考设置，请稍后重试。", "error");
    } finally {
      if (auth.snapshot().epoch === epoch) setSavingRecall(false);
    }
  };

  const reloadAll = useCallback(() => {
    setReloadKey((k) => k + 1);
    onChanged();
  }, [onChanged]);

  useEffect(() => {
    void reloadKey;
    if (!open) return;
    let alive = true;
    loadWithColdStartRetry(() => api.getAutoDreamReport(auth, agentId), () => alive)
      .then((d) => {
        if (alive) setDream(d);
      })
      .catch(() => {
        if (alive) setDream(null);
      });
    return () => {
      alive = false;
    };
  }, [open, auth, agentId, reloadKey]);

  useEffect(() => {
    void reloadKey;
    if (!open || typeof api.getContextHealth !== "function") return;
    let alive = true;
    api
      .getContextHealth(auth, agentId, { scope: "memory" })
      .then((report) => {
        if (alive && report && typeof report === "object" && "summary" in report) {
          setHealth(report);
        }
      })
      .catch(() => {
        if (alive) setHealth(null);
      });
    return () => {
      alive = false;
    };
  }, [open, auth, agentId, reloadKey]);

  useEffect(() => {
    void reloadKey;
    if (!open || typeof api.listArchivedMemories !== "function") return;
    let alive = true;
    setArchiveLoading(true);
    setArchiveErr(null);
    api
      .listArchivedMemories(auth, agentId)
      .then((res) => {
        if (alive) setArchived(res.items ?? []);
      })
      .catch((e) => {
        if (alive) setArchiveErr(apiErrorMessage(e, "加载记忆回收站失败"));
      })
      .finally(() => {
        if (alive) setArchiveLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, auth, agentId, reloadKey]);

  const batches = useMemo(() => {
    const map = new Map<string, ArchivedMemoryEntry[]>();
    for (const item of archived) {
      const list = map.get(item.batchId) ?? [];
      list.push(item);
      map.set(item.batchId, list);
    }
    return [...map.entries()];
  }, [archived]);

  const memorySlimCount = useMemo(
    () =>
      (health?.slimCandidates ?? []).filter(
        (c) => c.kind === "expired_memory" || c.kind === "oversized_memory" || c.kind === "stale_archival",
      ).length,
    [health],
  );

  const restoreMemory = useCallback(
    async (opts: { id?: string; batchId?: string }) => {
      const key = `mem:${opts.id ?? opts.batchId}`;
      setBusyKey(key);
      try {
        const settled = await Promise.allSettled([
          api.restoreArchivedMemories(auth, agentId, opts),
        ]);
        const outcome = formatRestoreOutcomeFeedback(settled);
        toast(outcome.message, outcome.tone);
        if (outcome.changed) reloadAll();
      } finally {
        setBusyKey(null);
      }
    },
    [auth, agentId, reloadAll, toast],
  );

  return (
    <>
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        size="lg"
        mobile="fullscreen"
        title={
          <span className="inline-flex items-center gap-2">
            <span
              className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md"
              aria-hidden="true"
            >
              <Sparkles size={13} strokeWidth={1.8} />
            </span>
            <span className="text-title font-semibold tracking-tight text-fg">
              {showRecall ? "记忆设置与回收站" : "自动学习与记忆回收站"}
            </span>
          </span>
        }
        description={showRecall ? "分别设置何时参考已有记忆、是否学习新记忆。" : "管理自动学习开关、最近整理回执与已收纳记忆。"}
      >
        <div className="flex flex-col gap-5" data-testid="memory-automation-modal">
          {showRecall && (
            <section className="oc-surface-card flex items-start gap-3 rounded-xl px-4 py-3.5">
              <span className="oc-icon-badge oc-icon-badge-accent size-8 shrink-0 rounded-lg" aria-hidden="true">
                <Brain size={15} />
              </span>
              <div className="min-w-0 flex-1">
                <h4 className="text-section font-semibold text-fg">自动参考个人记忆</h4>
                <p id="personal-recall-hint" className="mt-1 text-body text-muted">
                  回答时主动参考相关的个人记忆。关闭后不删除记忆，仍可请我查找，也不影响下方的自动学习。
                </p>
              </div>
              <Switch aria-label="自动参考个人记忆" aria-describedby="personal-recall-hint"
                checked={personalRecall === true} disabled={savingRecall}
                onCheckedChange={(value) => void updateRecall(value)} className="mt-0.5 shrink-0" />
            </section>
          )}
          <AutoDreamToggleRow
            auth={auth}
            agentId={agentId}
            recentHygieneRuns={health?.recentRuns}
            scope="memory"
            onChanged={reloadAll}
          />

          {hasDreamCard(dream) && (
            <AutoDreamReportCard
              value={dream}
              files={files}
              onOpenMemory={
                onOpenMemory
                  ? (f) => {
                      onOpenChange(false);
                      onOpenMemory(f);
                    }
                  : undefined
              }
            />
          )}

          {/* 仅限记忆的回收站（不含任何技能） */}
          <section className="flex flex-col gap-3" aria-label="记忆回收站">
            <SectionHeading
              title="记忆回收站"
              count={archived.length}
              hint="手动收纳或后台自动整理归档的记忆会保存在这里，随时可一键恢复原样。"
              action={
                memorySlimCount > 0 ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    className="oc-btn-tactile oc-btn-secondary-craft gap-1"
                    onClick={() => setSlimOpen(true)}
                  >
                    <Archive size={13} strokeWidth={1.8} aria-hidden="true" />
                    筛选待整理记忆（{memorySlimCount}）
                  </Button>
                ) : undefined
              }
            />

            {archiveErr && (
              <Alert
                tone="danger"
                density="compact"
                className="oc-callout oc-callout-danger rounded-xl"
                action={
                  <Button size="sm" variant="secondary" onClick={() => setReloadKey((k) => k + 1)}>
                    重试
                  </Button>
                }
              >
                {archiveErr}
              </Alert>
            )}

            {archiveLoading ? (
              <ListSkeleton rows={2} />
            ) : archived.length === 0 ? (
              <div className="oc-surface-card rounded-2xl">
                <EmptyState
                  icon={Brain}
                  title="记忆回收站为空"
                  hint="过期记忆、合并原件或你手动收纳的长期记忆都会安全暂存在这里。"
                />
              </div>
            ) : (
              <div className="space-y-4">
                {batches.map(([batchId, items]) => {
                  const isSemanticMerge = items.some((i) => i.reason === "semantic_auto_merge");
                  return (
                    <div key={batchId} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-caption font-medium text-muted">
                          {batchHeading(items)}
                        </span>
                        {(items.length > 1 || isSemanticMerge) && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 gap-1 px-2 text-caption text-accent"
                            loading={busyKey === `mem:${batchId}`}
                            disabled={busyKey !== null}
                            onClick={() => void restoreMemory({ batchId })}
                          >
                            <RotateCcw size={12} strokeWidth={1.8} aria-hidden="true" />
                            撤销本次整理
                          </Button>
                        )}
                      </div>
                      <ListGroup>
                        {items.map((entry) => {
                          const title =
                            entry.title?.trim() || "已收纳的记忆";
                          return (
                            <ListRow
                              key={entry.id}
                              className="flex items-center justify-between gap-3 px-4 py-2.5"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate text-body font-medium text-fg">
                                    {title}
                                  </span>
                                  <Badge
                                    tone={entry.reason === "semantic_auto_merge" ? "accent" : "neutral"}
                                    size="sm"
                                    className="oc-badge-craft"
                                  >
                                    {REASON_LABELS[entry.reason] ?? "已收纳"}
                                  </Badge>
                                </div>
                                <MetaLine className="mt-1">
                                  <span>
                                    收纳于{" "}
                                    <TimeAgo value={entry.archivedAt} className="text-meta text-faint" />
                                  </span>
                                </MetaLine>
                              </div>
                              <Button
                                size="sm"
                                variant="secondary"
                                className="oc-btn-tactile oc-btn-secondary-craft shrink-0 gap-1"
                                loading={busyKey === `mem:${entry.id}`}
                                disabled={busyKey !== null}
                                onClick={() => void restoreMemory({ id: entry.id })}
                              >
                                <RotateCcw size={12} strokeWidth={1.8} aria-hidden="true" />
                                恢复原样
                              </Button>
                            </ListRow>
                          );
                        })}
                      </ListGroup>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </Modal>

      {slimOpen && (
        <LazyBoundary fallback={null}>
          <ContextSlimModal
            open={slimOpen}
            onOpenChange={setSlimOpen}
            auth={auth}
            agentId={agentId}
            report={health}
            scope="memory"
            onSlimmed={reloadAll}
          />
        </LazyBoundary>
      )}
    </>
  );
}
