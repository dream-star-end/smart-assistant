import {
  Check,
  Eye,
  EyeOff,
  Image as ImageIcon,
  PenLine,
  RefreshCw,
  Sparkles,
  SquarePen,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  ListSkeleton,
  Progress,
  Textarea,
  useToast,
} from "../../../components/ui";
import { BlogProse, type BlogImageSource } from "../../../hooks/blog/BlogArticle";
import { apiErrorMessage } from "../../../lib/api";
import { adminApi } from "../../../lib/api/admin";
import { BLOG_CATEGORIES, blogCategoryLabel } from "../../../lib/blogLib";
import type {
  AdminBlogPost,
  BlogModeration,
  BlogModerationDimension,
  BlogModerationRecord,
  BlogModerationStats,
  CommunityTutorialCategory,
} from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { adminSession } from "../../auth";
import { FilterBar, PageHeader, SearchInput, SelectFilter } from "../../components";
import { getAdminPage } from "../../routesMeta";

type Tab = "human" | "approved" | "rejected" | "records";
type CategoryFilter = "all" | CommunityTutorialCategory;
type VerdictFilter = "all" | BlogModeration["verdict"];

const TABS: Array<{ value: Tab; label: string }> = [
  { value: "human", label: "待人工复核" },
  { value: "approved", label: "已发布" },
  { value: "rejected", label: "已驳回" },
  { value: "records", label: "AI 审核记录" },
];

const DIMENSIONS: Array<{ key: BlogModerationDimension; label: string }> = [
  { key: "violation", label: "违规" },
  { key: "ad", label: "广告" },
  { key: "leak", label: "泄密" },
  { key: "low_quality", label: "低质" },
];

const MODE_LABEL: Record<BlogModerationStats["mode"], string> = {
  on: "开启",
  shadow: "影子模式（只记录）",
  off: "关闭",
};

const VERDICT_LABEL: Record<BlogModeration["verdict"], string> = {
  pass: "通过",
  reject: "驳回",
  uncertain: "转人工",
  error: "出错转人工",
};

const CATEGORY_OPTIONS: Array<{ label: string; value: CategoryFilter }> = [
  { label: "全部分类", value: "all" },
  ...BLOG_CATEGORIES.map((c) => ({ label: c.label, value: c.value })),
];

const VERDICT_OPTIONS: Array<{ label: string; value: VerdictFilter }> = [
  { label: "全部判定", value: "all" },
  { label: "通过", value: "pass" },
  { label: "驳回", value: "reject" },
  { label: "转人工", value: "uncertain" },
  { label: "出错转人工", value: "error" },
];

function stamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 「是」的概率 → 语义进度条 tone：≥0.9 危险、≥0.5 警告、否则成功。 */
function meterTone(yes: number | undefined): "neutral" | "success" | "warning" | "danger" {
  if (yes == null) return "neutral";
  if (yes >= 0.9) return "danger";
  if (yes >= 0.5) return "warning";
  return "success";
}

function meterTextClass(yes: number | undefined): string {
  if (yes == null) return "text-faint";
  if (yes >= 0.9) return "text-danger";
  if (yes >= 0.5) return "text-warning";
  return "text-success";
}

function verdictBadgeTone(
  verdict: BlogModeration["verdict"],
): "success" | "danger" | "warning" {
  if (verdict === "pass") return "success";
  if (verdict === "reject") return "danger";
  return "warning";
}

function Verdict({ moderation }: { moderation: BlogModeration }) {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md">
          <Sparkles size={12.5} />
        </span>
        <h4 className="m-0 text-caption font-semibold text-faint">AI 判定（置信度）</h4>
      </div>
      <div className="oc-surface-recessed flex flex-col gap-2 rounded-xl p-3">
        {DIMENSIONS.map((dim) => {
          const yes = moderation.categories[dim.key]?.yes;
          const pct = yes == null ? null : Math.round(yes * 100);
          return (
            <div
              key={dim.key}
              className="grid grid-cols-[62px_1fr_42px] items-center gap-2 text-caption"
            >
              <span className="text-fg">{dim.label}</span>
              <Progress
                value={pct ?? 0}
                size="sm"
                tone={meterTone(yes ?? undefined)}
                aria-label={`${dim.label}置信度`}
              />
              <span className={cn("text-right font-semibold tabular-nums", meterTextClass(yes ?? undefined))}>
                {pct == null ? "—" : `${pct}%`}
              </span>
            </div>
          );
        })}
      </div>
      {moderation.adminNote && (
        <div className="oc-callout oc-callout-warning rounded-xl px-3 py-2.5 text-caption leading-relaxed text-muted">
          {moderation.adminNote}
        </div>
      )}
    </div>
  );
}

function ReviewCard({
  item,
  tab,
  busy,
  onApprove,
  onReject,
  onTakedown,
}: {
  item: AdminBlogPost;
  tab: Tab;
  busy: boolean;
  onApprove: () => void;
  onReject: (note: string) => void;
  onTakedown: (note: string) => void;
}) {
  const [preview, setPreview] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  const source = useMemo<BlogImageSource>(() => ({ kind: "private", auth: adminSession }), []);
  const excerpt = item.bodyMarkdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/[#>*`_-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const actionLabel = tab === "approved" ? "下架" : "驳回";

  return (
    <article
      className={cn(
        "oc-surface-card oc-surface-card-hover grid gap-5 rounded-2xl p-5",
        item.moderation && "lg:grid-cols-[1fr_300px]",
      )}
    >
      <div className="min-w-0">
        <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
          {item.editId && (
            <Badge
              tone="warning"
              size="sm"
              title="已发布帖的修改稿：审核通过后替换线上版本，驳回则线上不变"
            >
              <SquarePen size={12} aria-hidden /> 修改稿 · 线上为旧版
            </Badge>
          )}
          <Badge tone="accent" size="sm">
            {blogCategoryLabel(item.category)}
          </Badge>
          {(item.imageCount ?? 0) > 0 && (
            <Badge tone="neutral" size="sm">
              <ImageIcon size={12} aria-hidden /> {item.imageCount} 张图
            </Badge>
          )}
          <Badge tone="neutral" size="sm">
            #{item.id} · {item.authorName} · {stamp(item.createdAt)}
          </Badge>
          {item.reviewSource && (
            <Badge tone="neutral" size="sm">
              {item.reviewSource === "ai" ? "AI 处理" : "人工处理"}
            </Badge>
          )}
        </div>
        <h3 className="m-0 mb-2 text-title font-bold tracking-tight text-fg">{item.title}</h3>
        <div className="oc-surface-recessed my-2.5 rounded-xl p-3.5 text-body leading-relaxed text-muted">
          {excerpt.slice(0, 120)}
          {excerpt.length > 120 ? "……" : ""}
          <br />
          <span className="tabular-nums">
            （正文 {(item.bodyChars ?? [...item.bodyMarkdown].length).toLocaleString("zh-CN")} 字）
          </span>
        </div>
        {item.reviewNote && tab !== "human" && (
          <div
            className={cn(
              "oc-callout mb-3 rounded-xl px-3 py-2 text-caption leading-relaxed text-muted",
              tab === "approved" ? "oc-callout-info" : "oc-callout-danger",
            )}
          >
            {tab === "approved" ? "审核备注" : "驳回理由"}：{item.reviewNote}
          </div>
        )}
        <Button variant="secondary" size="sm" shape="pill" onClick={() => setPreview((v) => !v)}>
          {preview ? <EyeOff size={14} /> : <Eye size={14} />} {preview ? "收起全文" : "预览全文"}
        </Button>
        {preview && (
          <div className="oc-surface-recessed mt-3 max-h-[36rem] overflow-y-auto rounded-xl p-4">
            <BlogProse markdown={item.bodyMarkdown} source={source} />
          </div>
        )}
        {!item.moderation && tab !== "records" && (
          <Actions
            tab={tab}
            busy={busy}
            actionLabel={actionLabel}
            approveLabel={item.editId ? "通过并替换线上" : "通过发布"}
            noteOpen={noteOpen}
            note={note}
            setNote={setNote}
            setNoteOpen={setNoteOpen}
            onApprove={onApprove}
            onReject={onReject}
            onTakedown={onTakedown}
          />
        )}
      </div>
      {item.moderation && (
        <div className="flex flex-col gap-3 border-border/80 lg:border-l lg:pl-5">
          <Verdict moderation={item.moderation} />
          <Actions
            tab={tab}
            busy={busy}
            actionLabel={actionLabel}
            approveLabel={item.editId ? "通过并替换线上" : "通过发布"}
            noteOpen={noteOpen}
            note={note}
            setNote={setNote}
            setNoteOpen={setNoteOpen}
            onApprove={onApprove}
            onReject={onReject}
            onTakedown={onTakedown}
          />
        </div>
      )}
    </article>
  );
}

function Actions(props: {
  tab: Tab;
  busy: boolean;
  actionLabel: string;
  approveLabel: string;
  noteOpen: boolean;
  note: string;
  setNote: (v: string) => void;
  setNoteOpen: (v: boolean) => void;
  onApprove: () => void;
  onReject: (note: string) => void;
  onTakedown: (note: string) => void;
}) {
  const { tab, busy, actionLabel, noteOpen, note, setNote, setNoteOpen } = props;
  if (tab === "rejected" || tab === "records") return null;
  return (
    <div className="mt-auto flex flex-col gap-2 pt-1">
      {noteOpen && (
        <Textarea
          rows={3}
          maxLength={2000}
          value={note}
          autoFocus
          aria-label={`${actionLabel}理由`}
          placeholder={
            tab === "approved" ? "下架理由（作者会看到）" : "驳回理由（作者会看到，说明怎么改）"
          }
          onChange={(event) => setNote(event.target.value)}
        />
      )}
      <div className="flex flex-wrap gap-2">
        {tab === "human" && !noteOpen && (
          <Button
            variant="accent"
            size="sm"
            shape="pill"
            loading={busy}
            disabled={busy}
            onClick={props.onApprove}
            className="max-sm:min-h-11"
          >
            <Check size={14} /> {props.approveLabel}
          </Button>
        )}
        {noteOpen ? (
          <>
            <Button
              variant="danger"
              size="sm"
              shape="pill"
              loading={busy}
              disabled={busy || !note.trim()}
              onClick={() =>
                tab === "approved"
                  ? props.onTakedown(note.trim())
                  : props.onReject(note.trim())
              }
              className="max-sm:min-h-11"
            >
              确认{actionLabel}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              shape="pill"
              onClick={() => setNoteOpen(false)}
              className="max-sm:min-h-11"
            >
              取消
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            shape="pill"
            disabled={busy}
            onClick={() => setNoteOpen(true)}
            className="max-sm:min-h-11"
          >
            <X size={14} /> {actionLabel}…
          </Button>
        )}
      </div>
    </div>
  );
}

function RecordRow({ record }: { record: BlogModerationRecord }) {
  return (
    <article className="oc-surface-card oc-surface-card-hover grid gap-5 rounded-2xl p-5 lg:grid-cols-[1fr_300px]">
      <div className="min-w-0">
        <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
          <Badge tone={verdictBadgeTone(record.verdict)} size="sm">
            {VERDICT_LABEL[record.verdict]}
          </Badge>
          <Badge tone="neutral" size="sm">
            {record.mode === "shadow" ? "影子模式" : record.applied ? "已生效" : "未生效"}
          </Badge>
          {record.revisionId && (
            <Badge tone="warning" size="sm">
              修改稿
            </Badge>
          )}
          <Badge tone="neutral" size="sm">
            #{record.publicationId} · {record.authorName} · {stamp(record.createdAt)}
          </Badge>
        </div>
        <h3 className="m-0 text-section font-semibold tracking-tight text-fg">{record.title}</h3>
        {record.reason && (
          <div className="oc-callout oc-callout-info mt-3 rounded-xl px-3 py-2 text-caption leading-relaxed text-muted">
            给作者的理由：{record.reason}
          </div>
        )}
      </div>
      <div className="border-border/80 lg:border-l lg:pl-5">
        <Verdict moderation={record} />
      </div>
    </article>
  );
}

export default function BlogAdminPage() {
  const meta = getAdminPage("blog");
  const toast = useToast();
  const [tab, setTab] = useState<Tab>("human");
  const [items, setItems] = useState<AdminBlogPost[]>([]);
  const [records, setRecords] = useState<BlogModerationRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [stats, setStats] = useState<BlogModerationStats | null>(null);
  const [humanCount, setHumanCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>("all");

  const load = useCallback(
    async (cursor: string | null) => {
      setLoading(true);
      setError(null);
      try {
        if (tab === "records") {
          const page = await adminApi.adminBlogModerations(adminSession, cursor);
          setRecords((current) => (cursor ? [...current, ...page.moderations] : page.moderations));
          setNextCursor(page.nextCursor);
        } else {
          const page = await adminApi.adminListBlogPosts(adminSession, {
            status: tab === "human" ? "pending" : tab,
            needsHuman: tab === "human",
            cursor,
          });
          setItems((current) => (cursor ? [...current, ...page.tutorials] : page.tutorials));
          setNextCursor(page.nextCursor);
        }
      } catch (cause) {
        setError(
          apiErrorMessage(cause, tab === "records" ? "加载 AI 审核记录失败" : "加载经验分享失败"),
        );
      } finally {
        setLoading(false);
      }
    },
    [tab],
  );

  useEffect(() => {
    setItems([]);
    setRecords([]);
    void load(null);
  }, [load]);

  useEffect(() => {
    // AI 审核(PR-B)之前的后端没有这个接口:拿不到就不显示 AI 状态行。
    adminApi
      .adminBlogModerationStats(adminSession)
      .then(setStats)
      .catch(() => setStats(null));
    adminApi
      .adminListBlogPosts(adminSession, { status: "pending", needsHuman: true })
      .then((page) => setHumanCount(page.tutorials.length + (page.nextCursor ? 1 : 0)))
      .catch(() => {});
  }, []);

  const act = async (
    item: AdminBlogPost,
    run: () => Promise<unknown>,
    successMsg: string,
    failure: string,
  ) => {
    setBusyId(item.id);
    setError(null);
    try {
      await run();
      setItems((current) => current.filter((entry) => entry.id !== item.id));
      if (tab === "human") setHumanCount((n) => (n == null ? n : Math.max(0, n - 1)));
      toast(successMsg, "success");
    } catch (cause) {
      // 作者中途改过（409）或已被处理：先刷新列表（load 会清掉旧错误），再显示原因。
      const message = apiErrorMessage(cause, failure);
      await load(null);
      setError(message);
      toast(message, "error");
    } finally {
      setBusyId(null);
    }
  };

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (categoryFilter !== "all" && item.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.authorName.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q)
      );
    });
  }, [items, query, categoryFilter]);

  const filteredRecords = useMemo(() => {
    const q = query.trim().toLowerCase();
    return records.filter((rec) => {
      if (verdictFilter !== "all" && rec.verdict !== verdictFilter) return false;
      if (!q) return true;
      return (
        rec.title.toLowerCase().includes(q) ||
        rec.authorName.toLowerCase().includes(q) ||
        (rec.reason ?? "").toLowerCase().includes(q)
      );
    });
  }, [records, query, verdictFilter]);

  const activeFilterCount =
    (query.trim() ? 1 : 0) +
    (tab === "records" ? (verdictFilter !== "all" ? 1 : 0) : categoryFilter !== "all" ? 1 : 0);

  const desc = stats
    ? `AI 自动审核：${MODE_LABEL[stats.mode]} · 今日自动通过 ${stats.today.autoApproved} / 自动驳回 ${stats.today.autoRejected} / 转人工 ${stats.today.toHuman}`
    : meta.desc;

  const visibleTabs = stats ? TABS : TABS.filter((entry) => entry.value !== "records");
  const rawTotal = tab === "records" ? records.length : items.length;
  const filteredTotal = tab === "records" ? filteredRecords.length : filteredItems.length;
  const empty = rawTotal === 0;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={PenLine}
        title={meta.title}
        desc={desc}
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void load(null)}
            disabled={loading}
            className="oc-btn-tactile gap-1.5 max-sm:min-h-11"
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
            刷新
          </Button>
        }
      />

      <div
        role="tablist"
        aria-label="经验分享状态"
        className="oc-surface-recessed inline-flex max-w-full items-center gap-1 self-start overflow-x-auto rounded-full p-1"
      >
        {visibleTabs.map((entry) => (
          <button
            key={entry.value}
            type="button"
            role="tab"
            aria-selected={tab === entry.value}
            onClick={() => setTab(entry.value)}
            className={cn(
              "oc-btn-tactile flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-body outline-none transition-[background-color,color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring",
              "[@media(hover:none)]:min-h-11",
              tab === entry.value
                ? "oc-segmented-thumb font-semibold text-fg"
                : "font-medium text-muted hover:text-fg",
            )}
          >
            {entry.label}
            {entry.value === "human" && humanCount != null && humanCount > 0 && (
              <Badge tone="warning" size="sm" className="px-1.5 py-0 text-micro font-bold leading-4">
                {humanCount}
              </Badge>
            )}
          </button>
        ))}
      </div>

      <FilterBar
        activeCount={activeFilterCount}
        onReset={() => {
          setQuery("");
          setCategoryFilter("all");
          setVerdictFilter("all");
        }}
      >
        <SearchInput
          value={query}
          onChange={setQuery}
          debounceMs={0}
          placeholder={tab === "records" ? "搜索标题、作者或判定理由…" : "搜索标题、作者或摘要…"}
        />
        {tab === "records" ? (
          <SelectFilter
            label="判定"
            value={verdictFilter}
            options={VERDICT_OPTIONS}
            onChange={setVerdictFilter}
          />
        ) : (
          <SelectFilter
            label="分类"
            value={categoryFilter}
            options={CATEGORY_OPTIONS}
            onChange={setCategoryFilter}
          />
        )}
        {rawTotal > 0 && (
          <span className="text-caption tabular-nums text-faint">
            显示 {filteredTotal} / {rawTotal} 条
          </span>
        )}
      </FilterBar>

      {error && (
        <Alert
          tone="danger"
          action={
            <Button size="sm" variant="secondary" onClick={() => void load(null)}>
              重试
            </Button>
          }
        >
          {error}
        </Alert>
      )}

      {loading && empty ? (
        <div className="oc-surface-card rounded-2xl p-5" data-testid="blog-admin-loading">
          <ListSkeleton rows={3} />
        </div>
      ) : empty ? (
        <div className="oc-surface-card rounded-2xl p-12 text-center">
          <span className="oc-icon-badge oc-icon-badge-success mx-auto size-12 rounded-2xl">
            <Check size={24} />
          </span>
          <p className="mt-3.5 text-body font-medium text-fg">
            {tab === "human"
              ? "没有需要人工复核的投稿"
              : tab === "records"
                ? "还没有 AI 审核记录"
                : "这里还没有内容"}
          </p>
        </div>
      ) : filteredTotal === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={PenLine}
            title="未找到匹配的经验分享"
            hint="可尝试清空搜索词或切换分类筛选。"
          />
        </div>
      ) : tab === "records" ? (
        <div className="grid gap-4">
          {filteredRecords.map((record) => (
            <RecordRow key={record.id} record={record} />
          ))}
        </div>
      ) : (
        <div className="grid gap-4">
          {filteredItems.map((item) => (
            <ReviewCard
              key={item.id}
              item={item}
              tab={tab}
              busy={busyId === item.id}
              onApprove={() =>
                void act(
                  item,
                  () =>
                    adminApi.adminReviewCommunityTutorial(
                      adminSession,
                      item.id,
                      "approve",
                      undefined,
                      item.reviewToken,
                    ),
                  item.editId ? "已通过并替换线上版本" : "已通过发布",
                  "通过失败",
                )
              }
              onReject={(note) =>
                void act(
                  item,
                  () =>
                    adminApi.adminReviewCommunityTutorial(
                      adminSession,
                      item.id,
                      "reject",
                      note,
                      item.reviewToken,
                    ),
                  "已驳回投稿",
                  "驳回失败",
                )
              }
              onTakedown={(note) =>
                void act(
                  item,
                  () => adminApi.adminTakedownCommunityTutorial(adminSession, item.id, note),
                  "已下架文章",
                  "下架失败",
                )
              }
            />
          ))}
        </div>
      )}

      {nextCursor && (
        <div className="flex justify-center">
          <Button
            variant="secondary"
            loading={loading}
            onClick={() => void load(nextCursor)}
            className="max-sm:min-h-11"
          >
            加载更多
          </Button>
        </div>
      )}
    </div>
  );
}
