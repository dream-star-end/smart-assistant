import { AlertTriangle, RefreshCw, Scale, ShieldAlert, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Badge, Button, useConfirm, useToast } from "../../../components/ui";
import {
  type Column,
  DataTable,
  FilterBar,
  PageHeader,
  SearchInput,
  SectionCard,
  SelectFilter,
  TimeAgo,
} from "../../components";
import { adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";

interface ReviewRow {
  id: number;
  createdAt: number;
  userId: string;
  sessionKey: string;
  excerpt: string;
  choice: string;
  confidence: number | null;
  thresholdMet: boolean;
  bannedAt: number | null;
}

interface AppealRow {
  id: string;
  userId: string;
  statement: string;
  excerpt: string;
}

type ReviewStatusFilter = "all" | "actionable" | "notified" | "below_threshold";

const STATUS_FILTER_OPTIONS: Array<{ label: string; value: ReviewStatusFilter }> = [
  { label: "全部记录", value: "all" },
  { label: "达阈值待通知", value: "actionable" },
  { label: "已通知", value: "notified" },
  { label: "未达阈值", value: "below_threshold" },
];

export default function ContentReviewsPage() {
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [items, setItems] = useState<ReviewRow[]>([]);
  const [appeals, setAppeals] = useState<AppealRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ReviewStatusFilter>("all");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [data, pending] = await Promise.all([
        adminGet<{ items: ReviewRow[] }>("/api/admin/content-reviews"),
        adminGet<{ items: AppealRow[] }>("/api/admin/content-appeals"),
      ]);
      setItems(data.items ?? []);
      setAppeals(pending.items ?? []);
    } catch (err) {
      const msg = apiErrorMessage(err, "请求失败");
      setError(msg);
      toast(msg, "error");
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((row) => {
      if (statusFilter === "actionable" && (!row.thresholdMet || row.bannedAt != null)) return false;
      if (statusFilter === "notified" && row.bannedAt == null) return false;
      if (statusFilter === "below_threshold" && row.thresholdMet) return false;
      if (!q) return true;
      return (
        row.userId.toLowerCase().includes(q) ||
        row.excerpt.toLowerCase().includes(q) ||
        row.choice.toLowerCase().includes(q) ||
        row.sessionKey.toLowerCase().includes(q)
      );
    });
  }, [items, query, statusFilter]);

  const activeFilterCount = (query.trim() ? 1 : 0) + (statusFilter !== "all" ? 1 : 0);

  async function notify(row: ReviewRow) {
    const ok = await confirm({
      title: "确认发送违规说明并记录违规？",
      body: (
        <div className="flex flex-col gap-3 text-body">
          <div className="oc-callout oc-callout-danger flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-meta font-medium text-danger">
            <AlertTriangle size={15} className="mt-0.5 shrink-0" />
            <p>该操作将向用户发送站内违规说明并记录一次违规，累计 3 次将自动封禁账号。</p>
          </div>
          <div className="oc-surface-recessed rounded-xl px-3.5 py-2.5 text-meta">
            <div className="mb-1 flex flex-wrap items-center gap-2 text-caption text-faint">
              <span>用户 #{row.userId}</span>
              <span>·</span>
              <span>
                判定：{row.choice}
                {row.confidence != null ? ` (${row.confidence.toFixed(2)})` : ""}
              </span>
            </div>
            <p className="line-clamp-3 text-fg">{row.excerpt}</p>
          </div>
        </div>
      ),
      confirmText: "确认发送并记次",
      cancelText: "取消",
      danger: true,
    });
    if (!ok) return;

    setBusy(`review:${row.id}`);
    try {
      const result = await adminSend<{ accountBanned?: boolean }>(
        "POST",
        `/api/admin/content-reviews/${row.id}/notify`,
      );
      toast(result.accountBanned ? "已记次并封禁账号" : "已发送站内信并记一次违规", "success");
      await load();
    } catch (err) {
      toast(apiErrorMessage(err, "请求失败"), "error");
    } finally {
      setBusy(null);
    }
  }

  async function decide(id: string, approve: boolean) {
    setBusy(`appeal:${id}`);
    try {
      await adminSend("POST", `/api/admin/content-appeals/${id}/${approve ? "approve" : "reject"}`);
      toast(approve ? "已通过申诉，这一次不再计入" : "已驳回申诉", "success");
      await load();
    } catch (err) {
      toast(apiErrorMessage(err, "请求失败"), "error");
    } finally {
      setBusy(null);
    }
  }

  const reviewColumns: Column<ReviewRow>[] = [
    {
      key: "createdAt",
      title: "时间",
      width: 148,
      render: (row) => (
        <TimeAgo value={row.createdAt} className="whitespace-nowrap text-meta tabular-nums text-muted" />
      ),
    },
    {
      key: "userId",
      title: "用户",
      width: 112,
      render: (row) => (
        <Badge tone="neutral" className="font-mono tabular-nums">
          #{row.userId}
        </Badge>
      ),
    },
    {
      key: "choice",
      title: "判定",
      width: 156,
      render: (row) => (
        <Badge tone={row.thresholdMet ? "danger" : "neutral"} className="tabular-nums">
          {row.choice}
          {row.confidence != null ? ` ${row.confidence.toFixed(2)}` : ""}
          {row.thresholdMet ? " · 达阈值" : ""}
        </Badge>
      ),
    },
    {
      key: "excerpt",
      title: "摘录",
      render: (row) => (
        <div className="oc-surface-recessed max-w-xl rounded-lg px-3 py-2 text-body leading-relaxed text-fg">
          {row.excerpt}
        </div>
      ),
    },
    {
      key: "action",
      title: "操作",
      width: 140,
      align: "right",
      render: (row) =>
        row.bannedAt ? (
          <Badge tone="neutral">已通知</Badge>
        ) : (
          <Button
            size="sm"
            variant={row.thresholdMet ? "danger" : "secondary"}
            disabled={busy === `review:${row.id}` || !row.thresholdMet}
            onClick={() => void notify(row)}
            className="oc-btn-tactile max-sm:min-h-11"
          >
            发送违规说明
          </Button>
        ),
    },
  ];

  const appealColumns: Column<AppealRow>[] = [
    {
      key: "userId",
      title: "用户",
      width: 120,
      render: (row) => (
        <Badge tone="info" className="tabular-nums">
          用户 {row.userId}
        </Badge>
      ),
    },
    {
      key: "excerpt",
      title: "摘录",
      render: (row) => (
        <div className="oc-surface-recessed rounded-lg px-3 py-2 text-body leading-relaxed text-fg">
          {row.excerpt}
        </div>
      ),
    },
    {
      key: "statement",
      title: "申诉说明",
      render: (row) => (
        <div className="oc-callout oc-callout-info rounded-lg px-3 py-2 text-body leading-relaxed text-muted">
          {row.statement}
        </div>
      ),
    },
    {
      key: "action",
      title: "操作",
      width: 148,
      align: "right",
      render: (row) => (
        <div className="flex justify-end gap-1.5">
          <Button
            size="sm"
            variant="primary"
            disabled={busy === `appeal:${row.id}`}
            onClick={() => void decide(row.id, true)}
            className="oc-btn-tactile max-sm:min-h-11"
          >
            通过
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy === `appeal:${row.id}`}
            onClick={() => void decide(row.id, false)}
            className="oc-btn-tactile max-sm:min-h-11"
          >
            驳回
          </Button>
        </div>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={ShieldCheck}
        title="内容记录"
        desc="发消息前记录，不拦截。确认后发站内信并记一次；申诉通过可减免该次计数，累计 3 次自动封禁账号。"
        badge={
          appeals.length > 0 ? (
            <Badge tone="warning" className="tabular-nums">
              {appeals.length} 条待审申诉
            </Badge>
          ) : undefined
        }
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            className="oc-btn-tactile gap-1.5 max-sm:min-h-11"
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
            刷新
          </Button>
        }
      />

      {error && <Alert tone="danger">加载失败：{error}</Alert>}

      <FilterBar
        activeCount={activeFilterCount}
        onReset={() => {
          setQuery("");
          setStatusFilter("all");
        }}
      >
        <SearchInput
          value={query}
          onChange={setQuery}
          debounceMs={0}
          placeholder="搜索用户 ID、判定或内容摘录…"
        />
        <SelectFilter
          label="状态"
          value={statusFilter}
          options={STATUS_FILTER_OPTIONS}
          onChange={setStatusFilter}
        />
        <span className="text-caption tabular-nums text-faint">
          显示 {filteredItems.length} / {items.length} 条
        </span>
      </FilterBar>

      <SectionCard
        title="最近记录"
        hint={`共 ${filteredItems.length} 条记录`}
        icon={ShieldAlert}
        iconTone="warning"
        bodyClassName="px-0 py-0"
      >
        <DataTable
          variant="embedded"
          columns={reviewColumns}
          rows={filteredItems}
          rowKey={(row) => String(row.id)}
          loading={loading && items.length === 0}
          skeletonRows={4}
          emptyTitle={activeFilterCount > 0 ? "没有匹配的违规记录" : "还没有记录"}
          emptyHint={
            activeFilterCount > 0
              ? "可尝试调整筛选条件或清空搜索关键词。"
              : "开关打开后，新的用户消息才会出现在这里。"
          }
        />
      </SectionCard>

      <SectionCard
        title="待审申诉"
        hint={`共 ${appeals.length} 条待审`}
        icon={Scale}
        iconTone="info"
        bodyClassName="px-0 py-0"
      >
        <DataTable
          variant="embedded"
          columns={appealColumns}
          rows={appeals}
          rowKey={(row) => row.id}
          loading={loading && appeals.length === 0}
          skeletonRows={3}
          emptyTitle="没有待审申诉"
          emptyHint="用户提交违规申诉后将显示在此队列中。"
        />
      </SectionCard>

      {confirmEl}
    </div>
  );
}
