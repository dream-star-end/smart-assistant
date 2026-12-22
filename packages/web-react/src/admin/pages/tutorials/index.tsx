import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Clock3,
  Layers,
  RefreshCw,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Badge, Button, EmptyState, ListSkeleton, Textarea } from "../../../components/ui";
import { Markdown } from "../../../hooks/sharedRenderers";
import { apiErrorMessage } from "../../../lib/api";
import { adminApi } from "../../../lib/api/admin";
import { deriveTutorialArtifacts, tutorialKindOf } from "../../../lib/tutorialStudio";
import type { CommunityTutorialPending } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { adminSession } from "../../auth";
import { FilterBar, PageHeader, SearchInput, SelectFilter, TimeAgo } from "../../components";
import { getAdminPage } from "../../routesMeta";
import { TutorialEvalsPanel } from "./TutorialEvalsPanel";

const CATEGORY_LABEL = { research: "科研", coding: "编码", general: "通用" } as const;

type CategoryFilter = "all" | "research" | "coding" | "general";
type KindFilter = "all" | "article" | "snapshot";

const CATEGORY_OPTIONS: Array<{ label: string; value: CategoryFilter }> = [
  { label: "全部分类", value: "all" },
  { label: "科研", value: "research" },
  { label: "编码", value: "coding" },
  { label: "通用", value: "general" },
];

const KIND_OPTIONS: Array<{ label: string; value: KindFilter }> = [
  { label: "全部类型", value: "all" },
  { label: "图文教程", value: "article" },
  { label: "会话快照", value: "snapshot" },
];

export default function TutorialReviewPage() {
  const meta = getAdminPage("tutorials");
  const [items, setItems] = useState<CommunityTutorialPending[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [bodyExpanded, setBodyExpanded] = useState(true);

  const load = useCallback(async (cursor: string | null, append: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const page = await adminApi.adminPendingCommunityTutorials(adminSession, cursor);
      setItems((current) => (append ? [...current, ...page.tutorials] : page.tutorials));
      setNextCursor(page.nextCursor);
    } catch (cause) {
      setError(apiErrorMessage(cause, "加载教程审核队列失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(null, false);
  }, [load]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (categoryFilter !== "all" && item.category !== categoryFilter) return false;
      const isSnap = tutorialKindOf(item) === "snapshot";
      if (kindFilter === "snapshot" && !isSnap) return false;
      if (kindFilter === "article" && isSnap) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        item.authorName.toLowerCase().includes(q)
      );
    });
  }, [items, query, categoryFilter, kindFilter]);

  // 选中项保持同步：当前选中不在筛选结果内时自动落到第一条。
  const activeItem = useMemo(() => {
    if (filteredItems.length === 0) return null;
    return filteredItems.find((entry) => entry.id === selectedId) ?? filteredItems[0]!;
  }, [filteredItems, selectedId]);

  useEffect(() => {
    if (activeItem && activeItem.id !== selectedId) {
      setSelectedId(activeItem.id);
    }
  }, [activeItem, selectedId]);

  const activeFilterCount =
    (query.trim() ? 1 : 0) + (categoryFilter !== "all" ? 1 : 0) + (kindFilter !== "all" ? 1 : 0);

  const review = async (item: CommunityTutorialPending, decision: "approve" | "reject") => {
    const note = notes[item.id]?.trim() ?? "";
    if (decision === "reject" && !note) {
      setError("拒绝教程时必须填写审核意见");
      return;
    }
    setBusyId(item.id);
    setError(null);
    try {
      await adminApi.adminReviewCommunityTutorial(
        adminSession,
        item.id,
        decision,
        note || undefined,
        item.reviewToken,
      );
      setItems((current) => current.filter((entry) => entry.id !== item.id));
      setNotes((current) => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
    } catch (cause) {
      setError(apiErrorMessage(cause, "审核失败"));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={BookOpen}
        title={meta.title}
        desc={meta.desc}
        badge={
          items.length > 0 ? (
            <Badge tone="warning" className="tabular-nums">
              {items.length} 待审
            </Badge>
          ) : undefined
        }
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void load(null, false)}
            disabled={loading}
            className="oc-btn-tactile gap-1.5 max-sm:min-h-11"
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
            刷新
          </Button>
        }
      />

      {error && <Alert tone="danger">{error}</Alert>}

      {items.length > 0 && (
        <FilterBar
          activeCount={activeFilterCount}
          onReset={() => {
            setQuery("");
            setCategoryFilter("all");
            setKindFilter("all");
          }}
        >
          <SearchInput
            value={query}
            onChange={setQuery}
            debounceMs={0}
            placeholder="搜索标题、摘要或作者…"
          />
          <SelectFilter
            label="分类"
            value={categoryFilter}
            options={CATEGORY_OPTIONS}
            onChange={setCategoryFilter}
          />
          <SelectFilter
            label="类型"
            value={kindFilter}
            options={KIND_OPTIONS}
            onChange={setKindFilter}
          />
          <span className="text-caption tabular-nums text-faint">
            显示 {filteredItems.length} / {items.length} 条
          </span>
        </FilterBar>
      )}

      {loading && items.length === 0 ? (
        <div className="oc-surface-card rounded-2xl p-5">
          <ListSkeleton rows={3} />
        </div>
      ) : items.length === 0 ? (
        <div className="oc-surface-card rounded-2xl p-12 text-center">
          <span className="oc-icon-badge oc-icon-badge-success mx-auto size-12 rounded-2xl">
            <Check size={24} />
          </span>
          <p className="mt-3.5 text-body font-medium text-fg">教程审核队列已清空</p>
          <p className="mt-1 text-meta text-faint">新的用户投稿会自动出现在这里。</p>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={BookOpen}
            title="未找到匹配的待审教程"
            hint="可调整分类、类型筛选或清空搜索关键词。"
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[360px_minmax(0,1fr)] lg:items-start">
          {/* 左栏：紧凑待审队列列表，避免多篇长文平铺成无限滚屏墙 */}
          <aside className="oc-surface-card flex flex-col overflow-hidden rounded-2xl lg:sticky lg:top-4">
            <div className="flex items-center justify-between border-b border-border/80 bg-sidebar/40 px-4 py-3 dark:bg-elevated/40">
              <span className="text-meta font-semibold text-fg">待审队列</span>
              <span className="text-caption tabular-nums text-faint">{filteredItems.length} 篇</span>
            </div>
            <div className="max-h-[60vh] divide-y divide-border/70 overflow-y-auto">
              {filteredItems.map((item) => {
                const isSelected = activeItem?.id === item.id;
                const isSnap = tutorialKindOf(item) === "snapshot";
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => {
                      setSelectedId(item.id);
                      setBodyExpanded(true);
                    }}
                    className={cn(
                      "flex w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      isSelected
                        ? "bg-accent-soft/60"
                        : "hover:bg-hover/65",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-body font-semibold text-fg">{item.title}</span>
                      {isSnap && (
                        <Layers size={13} className="shrink-0 text-accent" aria-hidden />
                      )}
                    </div>
                    <p className="line-clamp-2 text-caption leading-relaxed text-muted">
                      {item.summary}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-faint">
                      <span>{CATEGORY_LABEL[item.category]}</span>
                      <span>·</span>
                      <span className="truncate">{item.authorName}</span>
                      <span>·</span>
                      <TimeAgo value={item.createdAt} tooltip={false} className="tabular-nums" />
                    </div>
                  </button>
                );
              })}
            </div>
            {nextCursor && (
              <div className="border-t border-border/80 p-3">
                <Button
                  variant="secondary"
                  size="sm"
                  loading={loading}
                  onClick={() => void load(nextCursor, true)}
                  className="w-full max-sm:min-h-11"
                >
                  加载更多
                </Button>
              </div>
            )}
          </aside>

          {/* 右栏：单篇沉浸审阅工作区 */}
          {activeItem && (
            <article className="oc-surface-card overflow-hidden rounded-2xl">
              <div className="border-b border-border/80 bg-sidebar/35 p-5 dark:bg-elevated/35">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="warning">
                    <Clock3 size={12} /> 待审核
                  </Badge>
                  {tutorialKindOf(activeItem) === "snapshot" && (
                    <Badge tone="accent">会话快照</Badge>
                  )}
                  <Badge tone="neutral">{CATEGORY_LABEL[activeItem.category]}</Badge>
                  <span className="text-caption text-faint">作者：{activeItem.authorName}</span>
                  <TimeAgo
                    value={activeItem.createdAt}
                    className="text-caption tabular-nums text-faint"
                  />
                </div>
                <h2 className="mt-3 text-title font-semibold tracking-tight text-fg">
                  {activeItem.title}
                </h2>
                <p className="mt-1.5 text-body leading-relaxed text-muted">{activeItem.summary}</p>
                {tutorialKindOf(activeItem) === "snapshot" && (
                  <p className="oc-callout oc-callout-info mt-3 inline-flex rounded-lg px-3 py-1.5 text-caption tabular-nums text-muted">
                    清单 {activeItem.snapshot?.messageCount ?? 0} 条消息 ·{" "}
                    {activeItem.snapshot?.pages?.length ?? 0} 页 ·{" "}
                    {deriveTutorialArtifacts(activeItem).length} 件成果
                  </p>
                )}
              </div>

              <div className="p-5">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <span className="text-caption font-semibold uppercase tracking-wide text-faint">
                    投稿正文预览
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setBodyExpanded((v) => !v)}
                    className="gap-1 text-caption text-muted"
                  >
                    {bodyExpanded ? <ChevronUp size={13.5} /> : <ChevronDown size={13.5} />}
                    {bodyExpanded ? "收起正文" : "展开全文"}
                  </Button>
                </div>
                {bodyExpanded ? (
                  <div className="oc-surface-recessed max-h-96 overflow-y-auto rounded-xl p-4">
                    <Markdown readOnly blockImages>
                      {activeItem.bodyMarkdown}
                    </Markdown>
                  </div>
                ) : (
                  <div className="oc-surface-recessed rounded-xl px-4 py-3 text-meta text-muted">
                    正文已折叠（共 {activeItem.bodyMarkdown.length.toLocaleString("zh-CN")} 字符），点击「展开全文」查看完整 Markdown。
                  </div>
                )}
              </div>

              <div className="border-t border-border/80 bg-sidebar/55 p-5 dark:bg-elevated/45">
                <label
                  className="text-meta font-medium text-muted"
                  htmlFor={`tutorial-note-${activeItem.id}`}
                >
                  审核意见
                </label>
                <Textarea
                  id={`tutorial-note-${activeItem.id}`}
                  rows={2}
                  maxLength={2000}
                  value={notes[activeItem.id] ?? ""}
                  onChange={(event) =>
                    setNotes((current) => ({ ...current, [activeItem.id]: event.target.value }))
                  }
                  placeholder="批准时可选；拒绝时必填，说明需要修改的内容"
                  className="oc-field-control mt-2"
                />
                <div className="mt-3 flex flex-wrap justify-end gap-2">
                  <Button
                    variant="danger"
                    loading={busyId === activeItem.id}
                    disabled={busyId !== null || !notes[activeItem.id]?.trim()}
                    onClick={() => void review(activeItem, "reject")}
                    className="max-sm:min-h-11"
                  >
                    <X size={14} /> 拒绝
                  </Button>
                  <Button
                    variant="primary"
                    loading={busyId === activeItem.id}
                    disabled={busyId !== null}
                    onClick={() => void review(activeItem, "approve")}
                    className="max-sm:min-h-11"
                  >
                    <Check size={14} /> 审核通过并上线
                  </Button>
                </div>
              </div>
            </article>
          )}
        </div>
      )}

      <TutorialEvalsPanel />
    </div>
  );
}
