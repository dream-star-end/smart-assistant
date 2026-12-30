import {
  Archive,
  Brain,
  CheckSquare,
  Heart,
  ListChecks,
  PauseCircle,
  ChevronRight,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { AuthSession, MemoryIndexResponse } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  EmptyState,
  InlineSelect,
  Input,
  ListGroup,
  ListRow,
  ListSkeleton,
  MetaLine,
  TimeAgo,
  useConfirm,
  useToast,
} from "../ui";
import type { MemoryGardenView } from "./MemoryWorkspaceView";
import { MemoryDetailDrawer } from "./MemoryDetailDrawer";
import {
  type MemoryFileMetaExt,
  type MemorySessionNavigation,
  TYPE_META,
  formatMemorySource,
  groupMemoriesByTime,
  isMemoryExpiringSoon,
  loadWithColdStartRetry,
  memoryTypeVisual,
  memoryTitle,
} from "./MemoryShared";

export type MemoryFilterKind = "all" | "user" | "project" | "feedback" | "reference" | "expiring";
export type MemorySortBy = "recent" | "size" | "expiring";

const FILTER_OPTIONS: Array<{ value: MemoryFilterKind; label: string }> = [
  { value: "all", label: "全部" },
  { value: "user", label: "偏好" },
  { value: "project", label: "项目经验" },
  { value: "feedback", label: "做事习惯" },
  { value: "reference", label: "资料" },
  { value: "expiring", label: "即将过期" },
];

export interface MemoryListTabProps {
  auth: AuthSession;
  agentId: string;
  className?: string;
  /** 外部（如顶栏「+ 记住」）递增以打开新建抽屉。 */
  createSignal?: number;
  /** 外部（如自动学习回执点击某条记忆）触发定位并打开详情抽屉。 */
  openFileSignal?: { file: string; seq: number } | null;
  /** 外部触发刷新（如自动化弹窗恢复/整理后）。 */
  refreshSignal?: number;
  /** 向工作区壳层回传当前列表与总数（供 Tab 徽数与回执跳转复用）。 */
  view?: MemoryGardenView;
  onShowAll?: () => void;
  searchSignal?: number;
  onFilesLoaded?: (files: MemoryFileMetaExt[], pausedSupported: boolean, recall?: boolean, media?: boolean) => void;
  onShowPaused?: () => void;
  memorySession?: MemorySessionNavigation;
  personalRecall?: boolean;
}

/**
 * 「长期记忆」主列表页：
 * - 首屏零运维卡片遮挡，直达常驻搜索 + 分类筛选胶囊 + 排序 + 批量选择；
 * - 按「今天 / 近 7 天 / 更早」时间分组呈现；
 * - 批量模式顶部浮出操作条（一键收纳 / 永久删除调 `batch-delete`）；
 * - 点击单行从右侧平滑展开 `MemoryDetailDrawer`，支持上下连续审阅。
 */
export function MemoryListTab({
  auth,
  agentId,
  className,
  createSignal = 0,
  openFileSignal = null,
  refreshSignal = 0,
  onFilesLoaded,
  onShowPaused,
  memorySession,
  personalRecall,
  view = "long-term",
  onShowAll,
  searchSignal = 0,
}: MemoryListTabProps) {
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [index, setIndex] = useState<MemoryIndexResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [coldStart, setColdStart] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const home = view === "home";
  const showList = view !== "projects" && view !== "about-me" && view !== "paused" && view !== "album";
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filterKind, setFilterKind] = useState<MemoryFilterKind>("all");
  const [sortBy, setSortBy] = useState<MemorySortBy>("recent");

  const [batchMode, setBatchMode] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState<"archive" | "delete" | null>(null);

  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    if (createSignal > 0) {
      setActiveFile(null);
      setCreating(true);
    }
  }, [createSignal]);

  useEffect(() => {
    if (refreshSignal > 0) {
      setReloadKey((k) => k + 1);
    }
  }, [refreshSignal]);

  useEffect(() => {
    void reloadKey;
    let alive = true;
    setLoading(true);
    setColdStart(false);
    setErr(null);
    loadWithColdStartRetry(
      () => api.getMemoryIndex(auth, agentId),
      () => alive,
      () => setColdStart(true),
    )
      .then((d) => {
        if (!alive) return;
        const files = ((d.files ?? []) as MemoryFileMetaExt[]).filter((file) => !file.paused);
        setIndex({ ...d, files });
        onFilesLoaded?.(files, agentId === "main" && d.pausedSupported === true,
          agentId === "main" && typeof d.personalRecallEnabled === "boolean" ? d.personalRecallEnabled : undefined,
          agentId === "main" && "mediaSupported" in d && d.mediaSupported === true);
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载记忆失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, agentId, reloadKey, onFilesLoaded]);

  const rawFiles = useMemo(
    () => (index?.files ?? []) as MemoryFileMetaExt[],
    [index?.files],
  );

  // A personal memory tagged "project" is a global experience, not a board-scoped rule.
  const visibleFiles = useMemo(() => rawFiles.filter((f) => {
    if (view === "habits") return !f.expired && f.type !== "user";
    if (view === "personal") return !f.expired && f.type === "user";
    return !home || !f.expired;
  }), [rawFiles, home, view]);

  useEffect(() => {
    void view;
    setFilterKind("all");
    setQuery("");
    setBatchMode(false);
    setSelectedFiles(new Set());
    setSortBy("recent");
  }, [view]);
  useEffect(() => {
    if (searchSignal) searchRef.current?.focus();
  }, [searchSignal]);

  // 响应外部定位打开某条记忆
  const openedSeq = useRef<number | null>(null);
  useEffect(() => {
    if (!openFileSignal?.file || openedSeq.current === openFileSignal.seq) return;
    if (rawFiles.some((f) => f.file === openFileSignal.file)) {
      setCreating(false);
      openedSeq.current = openFileSignal.seq;
      setActiveFile(openFileSignal.file);
    }
  }, [openFileSignal, rawFiles]);

  // 列表变化时清理已不存在的批量勾选
  useEffect(() => {
    setSelectedFiles((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(rawFiles.map((f) => f.file));
      const next = new Set<string>();
      for (const f of prev) {
        if (valid.has(f)) next.add(f);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [rawFiles]);

  const filterCounts = useMemo(() => {
    const counts: Record<MemoryFilterKind, number> = {
      all: visibleFiles.length,
      user: 0,
      project: 0,
      feedback: 0,
      reference: 0,
      expiring: 0,
    };
    for (const f of visibleFiles) {
      if (f.type === "user" || f.type === "project" || f.type === "feedback" || f.type === "reference") {
        counts[f.type] += 1;
      }
      if (isMemoryExpiringSoon(f)) counts.expiring += 1;
    }
    return counts;
  }, [visibleFiles]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = visibleFiles.filter((f) => {
      if (filterKind === "expiring") {
        if (!isMemoryExpiringSoon(f)) return false;
      } else if (filterKind !== "all" && f.type !== filterKind) {
        return false;
      }
      if (!q) return true;
      const typeLabel = TYPE_META[f.type]?.label ?? f.type;
      const sourceLabel = formatMemorySource(f.source);
      return `${f.name} ${f.description} ${typeLabel} ${sourceLabel}`.toLowerCase().includes(q);
    });

    const sorted = [...matched];
    if (sortBy === "size") {
      sorted.sort((a, b) => (b.bytes ?? b.size ?? 0) - (a.bytes ?? a.size ?? 0));
    } else if (sortBy === "expiring") {
      sorted.sort((a, b) => {
        const ae = a.expired ? 0 : a.expiresAt ? 1 : 2;
        const be = b.expired ? 0 : b.expiresAt ? 1 : 2;
        if (ae !== be) return ae - be;
        if (a.expiresAt && b.expiresAt) return a.expiresAt.localeCompare(b.expiresAt);
        return b.mtimeMs - a.mtimeMs;
      });
    } else {
      sorted.sort((a, b) => b.mtimeMs - a.mtimeMs);
    }
    return sorted;
  }, [visibleFiles, query, filterKind, sortBy]);

  const groups = useMemo(() => {
    if (sortBy === "recent") {
      return groupMemoriesByTime(filtered);
    }
    return filtered.length > 0 ? [{ key: "sorted", label: "", items: filtered }] : [];
  }, [filtered, sortBy]);

  const activeIndex = useMemo(
    () => (activeFile ? filtered.findIndex((f) => f.file === activeFile) : -1),
    [filtered, activeFile],
  );
  const editingMeta = useMemo(
    () =>
      activeFile
        ? (filtered.find((f) => f.file === activeFile) ??
          rawFiles.find((f) => f.file === activeFile) ??
          null)
        : null,
    [activeFile, filtered, rawFiles],
  );

  const navigateDrawer = useCallback(
    (dir: "prev" | "next") => {
      if (activeIndex < 0) return;
      const targetIdx = dir === "prev" ? activeIndex - 1 : activeIndex + 1;
      const target = filtered[targetIdx];
      if (target) setActiveFile(target.file);
    },
    [activeIndex, filtered],
  );

  const toggleSelect = useCallback((file: string, checked: boolean) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (checked) next.add(file);
      else next.delete(file);
      return next;
    });
  }, []);

  const allVisibleSelected =
    filtered.length > 0 && filtered.every((f) => selectedFiles.has(f.file));

  const toggleSelectAllVisible = useCallback(() => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const f of filtered) next.delete(f.file);
      } else {
        for (const f of filtered) next.add(f.file);
      }
      return next;
    });
  }, [allVisibleSelected, filtered]);

  const exitBatchMode = useCallback(() => {
    setBatchMode(false);
    setSelectedFiles(new Set());
  }, []);

  const archiveSingleFile = useCallback(
    async (file: MemoryFileMetaExt) => {
      try {
        await api.archiveMemoryFiles(auth, agentId, [file.file], "manual_archive");
        toast(
          `已收纳「${memoryTitle(file)}」，随时可在回收站恢复`,
          "success",
        );
        reload();
      } catch (e) {
        toast(apiErrorMessage(e, "收纳失败", "toast"), "error");
        return false;
      }
    },
    [auth, agentId, reload, toast],
  );

  const handleBatchArchive = useCallback(async () => {
    const targets = [...selectedFiles];
    if (targets.length === 0 || batchBusy) return;
    setBatchBusy("archive");
    try {
      await api.archiveMemoryFiles(auth, agentId, targets, "manual_archive");
      toast(`已收纳 ${targets.length} 条记忆，随时可在回收站恢复`, "success");
      exitBatchMode();
      reload();
    } catch (e) {
      toast(apiErrorMessage(e, "批量收纳失败", "toast"), "error");
    } finally {
      setBatchBusy(null);
    }
  }, [selectedFiles, batchBusy, auth, agentId, toast, exitBatchMode, reload]);

  const handleBatchDelete = useCallback(async () => {
    const targets = [...selectedFiles];
    if (targets.length === 0 || batchBusy) return;
    const ok = await confirm({
      title: `永久删除所选 ${targets.length} 条记忆？`,
      body: "永久删除后不会进入回收站，且无法恢复。若想保留恢复机会，请选择「一键收纳」。",
      danger: true,
      confirmText: `确认删除（${targets.length}）`,
    });
    if (!ok) return;
    setBatchBusy("delete");
    try {
      const res = await api.batchDeleteMemoryFiles(auth, agentId, targets);
      if (res.failed.length > 0 && res.deleted.length > 0) {
        toast(`已删除 ${res.deleted.length} 条记忆，另有 ${res.failed.length} 条未能删除`, "info");
      } else if (res.failed.length > 0 && res.deleted.length === 0) {
        toast("删除失败，请稍后重试。", "error");
      } else {
        toast(`已永久删除 ${res.deleted.length || targets.length} 条记忆`, "success");
      }
      if (activeFile && res.deleted.includes(activeFile)) {
        setActiveFile(null);
      }
      exitBatchMode();
      reload();
    } catch (e) {
      toast(apiErrorMessage(e, "批量删除失败", "toast"), "error");
    } finally {
      setBatchBusy(null);
    }
  }, [selectedFiles, batchBusy, confirm, auth, agentId, activeFile, toast, exitBatchMode, reload]);

  const failedCold = Boolean(err) && !index;
  const hasFilter = Boolean(query.trim()) || filterKind !== "all";

  return (
    <div
      data-testid="memory-list-tab"
      className={cn(showList ? "flex min-w-0 flex-col gap-4 pt-4 pb-6" : "contents", className)}
    >
      {showList && (<>
      {err && (
        <Alert
          tone="danger"
          density="compact"
          className="oc-callout oc-callout-danger rounded-xl"
          action={
            <Button
              size="sm"
              variant="secondary"
              className="oc-btn-tactile oc-btn-secondary-craft"
              onClick={reload}
            >
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      )}

      {/* 常驻工具栏：搜索框（取消 >6 门槛）+ 分类筛选胶囊 + 排序 + 批量选择开关 */}
      {!failedCold && !home && (
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[12rem] flex-1">
              <Search
                size={15}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
              />
              <Input
                type="search"
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索记忆标题、摘要或分类…"
                aria-label="搜索长期记忆"
                className="oc-surface-recessed h-9 rounded-xl border-transparent bg-hover pl-9 transition-colors hover:bg-active focus:bg-surface max-md:h-10"
                autoComplete="off"
              />
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <InlineSelect
                aria-label="记忆排序方式"
                value={sortBy}
                onValueChange={(v) =>
                  setSortBy(v === "size" ? "size" : v === "expiring" ? "expiring" : "recent")
                }
                options={[
                  { value: "recent", label: "最近更新" },
                  { value: "size", label: "篇幅最长" },
                  { value: "expiring", label: "即将过期" },
                ]}
              />

              <Button
                type="button"
                size="sm"
                variant={batchMode ? "primary" : "secondary"}
                aria-pressed={batchMode}
                data-testid="memory-batch-toggle"
                disabled={rawFiles.length === 0}
                className={cn(
                  "oc-btn-tactile gap-1.5",
                  batchMode ? "oc-btn-primary-craft" : "oc-btn-secondary-craft",
                )}
                onClick={() => {
                  if (batchMode) exitBatchMode();
                  else setBatchMode(true);
                }}
              >
                <CheckSquare size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>{batchMode ? "完成" : "批量"}</span>
              </Button>
            </div>
          </div>

          {onShowPaused && view === "long-term" && !batchMode && (
            <button type="button" onClick={onShowPaused} className="garden-link self-start">
              <PauseCircle size={15} aria-hidden="true" /> 查看已暂停的记忆 <ChevronRight size={15} aria-hidden="true" />
            </button>
          )}
          {/* 分类筛选胶囊 */}
          <fieldset
            aria-label="按分类筛选记忆"
            className="flex min-w-0 flex-wrap items-center gap-1.5"
          >
            {FILTER_OPTIONS.filter((opt) => {
              if (view === "habits") return opt.value !== "user";
              if (view === "personal") return opt.value === "all" || opt.value === "expiring";
              return true;
            }).map((opt) => {
              const active = filterKind === opt.value;
              const count = filterCounts[opt.value];
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  data-testid={`memory-filter-${opt.value}`}
                  onClick={() => setFilterKind(opt.value)}
                  className={cn(
                    "inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 py-1 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9",
                    active
                      ? "bg-accent text-white shadow-xs"
                      : "oc-surface-recessed text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  <span>{opt.label}</span>
                  {count > 0 && (
                    <span
                      className={cn(
                        "tabular-nums",
                        active ? "text-white/85" : "text-faint",
                      )}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </fieldset>
        </div>
      )}

      {/* 批量操作浮条 */}
      {batchMode && rawFiles.length > 0 && (
        <div
          data-testid="memory-batch-bar"
          className="oc-surface-card sticky top-2 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/30 px-3.5 py-2.5 shadow-sm"
        >
          <div className="flex items-center gap-2.5">
            <Checkbox
              checked={allVisibleSelected}
              aria-label="全选当前列表"
              onChange={toggleSelectAllVisible}
            />
            <span className="text-caption font-medium tabular-nums text-fg">
              已选 <strong>{selectedFiles.size}</strong> 项
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              className="oc-btn-tactile oc-btn-secondary-craft gap-1"
              loading={batchBusy === "archive"}
              disabled={selectedFiles.size === 0 || batchBusy !== null}
              onClick={() => void handleBatchArchive()}
            >
              <Archive size={13} strokeWidth={1.8} aria-hidden="true" />
              一键收纳
            </Button>
            <Button
              size="sm"
              variant="danger"
              className="oc-btn-tactile gap-1"
              loading={batchBusy === "delete"}
              disabled={selectedFiles.size === 0 || batchBusy !== null}
              onClick={() => void handleBatchDelete()}
            >
              <Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
              永久删除
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="gap-1 text-muted"
              disabled={batchBusy !== null}
              onClick={exitBatchMode}
            >
              <X size={13} strokeWidth={1.8} aria-hidden="true" />
              取消
            </Button>
          </div>
        </div>
      )}

      {home && (
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-title font-semibold text-fg">最近记住的</h3>
          <button type="button" onClick={onShowAll} className="garden-link">
            查看全部 <ChevronRight size={15} />
          </button>
        </div>
      )}
      {/* 主列表区 */}
      {loading && !index ? (
        <div className="flex flex-col gap-3">
          {coldStart && (
            <Alert tone="info" density="compact" className="oc-callout oc-callout-info rounded-xl">
              正在唤醒你的专家，首次打开大约需要 10 秒。
            </Alert>
          )}
          <ListSkeleton rows={4} />
        </div>
      ) : failedCold ? null : visibleFiles.length === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={Brain}
            title={view === "habits" ? "还没有做事习惯" : view === "personal" ? "还没有个人偏好" : "还没有长期记忆"}
            hint="告诉我你希望我记住什么，或在这里添加一条。"
            action={
              <Button
                variant="primary"
                size="sm"
                className="oc-btn-tactile oc-btn-primary-craft gap-1.5"
                onClick={() => setCreating(true)}
              >
                <Plus size={14} strokeWidth={1.9} />
                记住第一条
              </Button>
            }
          />
        </div>
      ) : home ? (
        <div className="-mt-3">
          {filtered.slice(0, 3).map((f) => {
            const personal = f.type === "user";
            const Icon = personal ? Heart : ListChecks;
            return (
              <button
                type="button" key={f.file}
                className="garden-recent-row group"
                onClick={() => setActiveFile(f.file)}
              >
                <span className={cn("oc-icon-badge size-9 shrink-0 rounded-xl", personal ? "oc-icon-badge-accent" : "oc-icon-badge-success")}>
                  <Icon size={17} aria-hidden="true" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="line-clamp-2 text-section font-medium text-fg [overflow-wrap:anywhere]">
                    {memoryTitle(f)}
                  </span>
                  <span className="text-caption text-muted">
                    {personal ? "关于我" : "做事习惯"} · {personalRecall === false ? "按需查找" : "所有适用对话"}
                  </span>
                </span>
                <TimeAgo value={f.mtimeMs} className="shrink-0 text-caption text-faint" />
                <ChevronRight size={14} className="shrink-0 text-faint" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      ) : filtered.length === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={Search}
            title="没有匹配的记忆"
            hint="试试更换关键词或切换分类筛选。"
            action={
              hasFilter ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="oc-btn-tactile oc-btn-secondary-craft"
                  onClick={() => {
                    setQuery("");
                    setFilterKind("all");
                  }}
                >
                  清除筛选
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {groups.map((g) => (
            <section key={g.key} className="flex flex-col gap-1.5">
              {g.label && (
                <h3 className="flex items-center gap-2 px-1 text-caption font-semibold tracking-tight text-muted">
                  <span>{g.label}</span>
                  <span className="oc-surface-recessed rounded-full px-1.5 py-0.5 text-caption font-medium tabular-nums text-faint">
                    {g.items.length}
                  </span>
                </h3>
              )}
              <ListGroup>
                {g.items.map((file) => {
                  const typeMeta = TYPE_META[file.type] ?? {
                    label: file.type || "记忆",
                    shortLabel: file.type || "记忆",
                    tone: "neutral" as const,
                  };
                  const { Icon, badgeClass } = memoryTypeVisual(file.type);
                  const title = memoryTitle(file);
                  const isChecked = selectedFiles.has(file.file);
                  const isActive = activeFile === file.file;

                  return (
                    <ListRow
                      key={file.file}
                      className={cn(
                        "flex items-center p-0 transition-colors",
                        isActive && "bg-hover/70",
                      )}
                    >
                      {batchMode && (
                        <div className="pl-3.5 pr-1">
                          <Checkbox
                            checked={isChecked}
                            aria-label={`选择 ${title}`}
                            onChange={(e) => toggleSelect(file.file, e.target.checked)}
                          />
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (batchMode) {
                            toggleSelect(file.file, !isChecked);
                          } else {
                            setCreating(false);
                            setActiveFile(file.file);
                          }
                        }}
                        className="group flex min-w-0 flex-1 items-start gap-3 px-4 py-3 text-left outline-none transition-colors duration-150 hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                      >
                        <span
                          className={cn(
                            "oc-icon-badge mt-0.5 size-7 shrink-0 rounded-lg",
                            badgeClass,
                          )}
                          aria-hidden="true"
                        >
                          <Icon size={14} strokeWidth={1.75} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 truncate text-section font-medium leading-5 text-fg transition-colors group-hover:text-accent">
                              {title}
                            </span>
                            <Badge
                              tone={typeMeta.tone}
                              size="sm"
                              className="oc-badge-craft shrink-0"
                            >
                              {typeMeta.shortLabel}
                            </Badge>
                          </span>
                          {file.description?.trim() && (
                            <span
                              data-testid="memory-row-description"
                              className="mt-0.5 line-clamp-2 break-words text-body text-muted"
                            >
                              {file.description}
                            </span>
                          )}
                          <MetaLine className="mt-1.5">
                            {file.expired && (
                              <Badge tone="warning" size="sm" className="oc-badge-craft">
                                已过期
                              </Badge>
                            )}
                            {!file.expired && isMemoryExpiringSoon(file) && file.expiresAt && (
                              <Badge tone="warning" size="sm" className="oc-badge-craft">
                                即将过期
                              </Badge>
                            )}
                            {file.source && formatMemorySource(file.source) !== "已保存的记忆" && (
                              <span>{formatMemorySource(file.source)}</span>
                            )}
                            <TimeAgo value={file.mtimeMs} className="text-meta text-faint" />
                          </MetaLine>
                        </span>
                        {!batchMode && (
                          <ChevronRight
                            size={15}
                            strokeWidth={1.75}
                            aria-hidden="true"
                            className="mt-1 shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-fg"
                          />
                        )}
                      </button>
                    </ListRow>
                  );
                })}
              </ListGroup>
            </section>
          ))}
        </div>
      )}

      </>)}
      {/* 右侧详情/新建抽屉 */}
      {editingMeta && (
        <MemoryDetailDrawer
          mode="edit"
          key={editingMeta.file}
          open
          auth={auth}
          agentId={agentId}
          file={editingMeta}
          memorySession={memorySession}
          personalRecall={personalRecall}
          onPauseChanged={() => {
            const files = rawFiles.filter((item) => item.file !== editingMeta.file);
            setActiveFile(null);
            setIndex((prev) => prev && { ...prev, files });
            onFilesLoaded?.(files, true, personalRecall);
            reload();
            toast("已暂停，可在「已暂停的记忆」中恢复。", "success");
          }}
          hasPrev={activeIndex > 0}
          hasNext={activeIndex >= 0 && activeIndex < filtered.length - 1}
          onNavigate={navigateDrawer}
          onArchive={archiveSingleFile}
          onReload={reload}
          onClose={() => setActiveFile(null)}
          onDeleted={() => {
            setActiveFile(null);
            toast("记忆已删除", "success");
          }}
        />
      )}

      {creating && (
        <MemoryDetailDrawer
          mode="create"
          defaultType={view === "habits" ? "feedback" : "user"}
          open
          auth={auth}
          agentId={agentId}
          existing={rawFiles.map((f) => f.file)}
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            onShowAll?.();
            reload();
            toast("已记住新内容", "success");
          }}
        />
      )}

      {confirmEl}
    </div>
  );
}
