import { Inbox, RefreshCw, Search, ShieldCheck, ShieldX } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, apiErrorMessage } from "../../../lib/api";
import type { AuthSession, MarketplacePending } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Input,
  ListSkeleton,
  SegmentedControl,
  useConfirm,
  useToast,
} from "../../../components/ui";
import { AiReviewLogDrawer } from "./review/AiReviewLogDrawer";
import { EmergencyRevokeModal } from "./review/EmergencyRevokeModal";
import { useRejectReasonPrompt } from "./review/RejectReasonModal";
import { ReviewDetailPane } from "./review/ReviewDetailPane";
import { ReviewQueueList } from "./review/ReviewQueueList";
import {
  type ReviewDetailTab,
  type ReviewKindFilter,
  type ReviewRiskFilter,
  needsAttention,
} from "./review/types";

/**
 * 能力市场管理员审核工作台（Master-Detail）：
 * - 干净审核顶栏：待审计数、类型/AI初审筛选与关键词检索、刷新按钮 + 独立紧急下架弹窗入口
 * - 桌面端双栏主从视图（左侧待审队列 + 右侧焦点审阅详情），移动端平滑切换列表 ↔ 详情
 * - 100% 保持插件功能验收（functionalVerified + expectedSpecHash + securityDecision）与批量安全守卫
 */
export function ReviewPanel({ auth }: { auth: AuthSession }) {
  const [rows, setRows] = useState<MarketplacePending[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  // 筛选与检索
  const [kindFilter, setKindFilter] = useState<ReviewKindFilter>("all");
  const [riskFilter, setRiskFilter] = useState<ReviewRiskFilter>("all");
  const [query, setQuery] = useState("");

  // Master-Detail 选中态与移动端视图切换
  const [activeId, setActiveId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [detailTab, setDetailTab] = useState<ReviewDetailTab>("overview");

  // 批量与插件验收状态
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [connectorDecisions, setConnectorDecisions] = useState<Record<string, string>>({});
  const [connectorVerified, setConnectorVerified] = useState<Set<string>>(new Set());
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [batchResult, setBatchResult] = useState<{
    reviewed: number;
    failures: Array<{ versionId: string; name: string; message?: string }>;
  } | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);

  const [promptText, promptTextEl] = useRejectReasonPrompt();
  const [confirmDialog, confirmEl] = useConfirm();
  const toast = useToast();

  useEffect(() => {
    void reload;
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .adminMarketplacePending(auth)
      .then((r) => alive && setRows(r))
      .catch((e) => alive && setErr(apiErrorMessage(e, "加载待审失败")))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [auth, reload]);

  const filteredRows = useMemo(() => {
    const list = rows ?? [];
    const q = query.trim().toLocaleLowerCase();
    return list.filter((r) => {
      if (kindFilter !== "all" && r.kind !== kindFilter) return false;
      if (riskFilter === "needs-attention" && !needsAttention(r)) return false;
      if (riskFilter === "ai-clean" && needsAttention(r)) return false;
      if (q) {
        const hay = `${r.name} ${r.slug} ${r.submittedBy} ${r.description}`.toLocaleLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rows, kindFilter, riskFilter, query]);

  // 当前选中条目不在可见列表时自动回落到第一项
  useEffect(() => {
    if (filteredRows.length === 0) {
      setActiveId(null);
      setMobileDetailOpen(false);
      return;
    }
    if (!activeId || !filteredRows.some((r) => r.versionId === activeId)) {
      setActiveId(filteredRows[0].versionId);
      setDetailTab("overview");
    }
  }, [filteredRows, activeId]);

  const activeRow = useMemo(
    () => filteredRows.find((r) => r.versionId === activeId) ?? filteredRows[0] ?? null,
    [filteredRows, activeId],
  );

  const attentionCount = useMemo(
    () => (rows ?? []).filter((r) => needsAttention(r)).length,
    [rows],
  );

  const setRowError = useCallback((versionId: string, message: string | null) => {
    setRowErrors((prev) => {
      if (message === null) {
        if (!(versionId in prev)) return prev;
        const next = { ...prev };
        delete next[versionId];
        return next;
      }
      return { ...prev, [versionId]: message };
    });
  }, []);

  const review = useCallback(
    async (versionId: string, decision: "approve" | "reject") => {
      const row = rows?.find((r) => r.versionId === versionId);
      let note: string | undefined;
      if (decision === "reject") {
        const reason = await promptText({
          title: "退回修改",
          body: "原因会展示给发布者，请写明需要修正什么。",
          placeholder: "例：正文包含内网地址，请移除后重新提交",
          confirmText: "确认退回",
          maxLength: 500,
        });
        if (reason === null) return;
        note = reason;
      }
      setBusy(`${decision}:${versionId}`);
      setRowError(versionId, null);
      try {
        if (row?.kind === "connector" && decision === "approve") {
          // 强安全不变量：functionalVerified 仅能由明确勾选验收的路径发出
          if (!connectorVerified.has(versionId)) {
            setActiveId(versionId);
            setDetailTab("security");
            setRowError(versionId, "批准插件前，必须先确认已使用隔离账号完成真实功能验收。");
            return;
          }
          const suggested = (row.manifest as { proposedSecurityDecision?: unknown } | null)
            ?.proposedSecurityDecision;
          let actual: unknown;
          try {
            actual = JSON.parse(
              connectorDecisions[versionId] ?? JSON.stringify(suggested ?? {}, null, 2),
            );
          } catch {
            setActiveId(versionId);
            setDetailTab("security");
            setRowError(versionId, "实际 SecurityDecision 不是合法 JSON，请修正后再批准。");
            return;
          }
          if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
            setActiveId(versionId);
            setDetailTab("security");
            setRowError(versionId, "实际 SecurityDecision 必须是 JSON 对象。");
            return;
          }
          await api.adminMarketplaceReview(auth, versionId, decision, note, {
            securityDecision: actual as Record<string, unknown>,
            expectedSpecHash: row.artifactHash,
            functionalVerified: true,
          });
        } else {
          await api.adminMarketplaceReview(auth, versionId, decision, note);
        }
        setReload((n) => n + 1);
        setMobileDetailOpen(false);
        toast(
          `已${decision === "approve" ? "批准上架" : "退回"}「${row?.name ?? ""}」v${row?.version ?? ""}`,
          "success",
        );
      } catch (e) {
        setRowError(versionId, apiErrorMessage(e, "审核失败"));
      } finally {
        setBusy(null);
      }
    },
    [auth, connectorDecisions, connectorVerified, promptText, rows, setRowError, toast],
  );

  const batchReview = useCallback(
    async (decision: "approve" | "reject") => {
      const targets = filteredRows.filter((r) => selected.has(r.versionId));
      if (targets.length === 0) return;
      if (decision === "approve" && targets.some((r) => r.kind === "connector")) {
        setErr("插件需逐个核对安全决策并确认功能验收，不能批量批准。");
        return;
      }
      const versionIds = targets.map((r) => r.versionId);
      let note: string | undefined;
      if (decision === "reject") {
        const reason = await promptText({
          title: `批量退回 ${versionIds.length} 个投稿`,
          body: "原因会展示给这些发布者，请写明需要修正什么。",
          placeholder: "例：正文包含内网地址，请移除后重新提交",
          confirmText: "批量退回",
          maxLength: 500,
        });
        if (reason === null) return;
        note = reason;
      } else {
        const go = await confirmDialog({
          title: `批准 ${versionIds.length} 个投稿并立即上架？`,
          body: "上架后所有用户可见，撤回需要走下架流程。",
          confirmText: "批准上架",
        });
        if (!go) return;
      }
      setBusy(`batch:${decision}`);
      setErr(null);
      setBatchResult(null);
      try {
        const r = await api.adminMarketplaceReviewBatch(auth, versionIds, decision, note);
        setReload((n) => n + 1);
        const failures = (r.results ?? [])
          .filter((x) => !x.ok)
          .map((x) => ({
            versionId: x.versionId,
            name: targets.find((t) => t.versionId === x.versionId)?.name ?? x.versionId,
            message: x.message,
          }));
        if (failures.length === 0) {
          setSelected(new Set());
          toast(`已${decision === "approve" ? "批准" : "退回"} ${r.reviewed} 个投稿`, "success");
        } else {
          setSelected(new Set(failures.map((f) => f.versionId)));
          setBatchResult({ reviewed: r.reviewed, failures });
        }
      } catch (e) {
        setErr(apiErrorMessage(e, "批量审核失败"));
      } finally {
        setBusy(null);
      }
    },
    [auth, confirmDialog, filteredRows, promptText, selected, toast],
  );

  const toggleAll = (checked: boolean) => {
    setSelected(checked ? new Set(filteredRows.map((r) => r.versionId)) : new Set());
  };

  const toggleOne = (versionId: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(versionId);
      else next.delete(versionId);
      return next;
    });
  };

  const activeDecisionText = activeRow
    ? (connectorDecisions[activeRow.versionId] ??
      JSON.stringify(
        (activeRow.manifest as { proposedSecurityDecision?: unknown } | null)
          ?.proposedSecurityDecision ?? {},
        null,
        2,
      ))
    : "";

  return (
    <div className="marketplace-review mx-auto flex w-full min-w-0 max-w-[1220px] flex-col gap-4 px-4 py-5 sm:px-6">
      {promptTextEl}
      {confirmEl}
      <EmergencyRevokeModal auth={auth} open={revokeOpen} onOpenChange={setRevokeOpen} />

      {/* 干净审核顶栏 + 统计概览 + 紧急下架弹窗入口 */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl"
          >
            <ShieldCheck size={17} strokeWidth={1.85} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-title font-semibold tracking-tight text-fg">能力审核</h2>
              <Badge tone={(rows?.length ?? 0) > 0 ? "accent" : "neutral"} size="sm">
                待审 {rows?.length ?? 0}
              </Badge>
              {attentionCount > 0 && (
                <Badge tone="warning" size="sm">
                  需重点核查 {attentionCount}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-meta text-muted">
              按提交时间先到先审，核对风险提示、功能验收与展示信息后拍板。
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            loading={loading && rows !== null}
            onClick={() => setReload((n) => n + 1)}
          >
            <RefreshCw size={13} strokeWidth={1.85} aria-hidden="true" />
            刷新
          </Button>
          <Button size="sm" variant="danger" onClick={() => setRevokeOpen(true)}>
            <ShieldX size={14} strokeWidth={1.85} aria-hidden="true" />
            下架已上架条目
          </Button>
        </div>
      </header>

      {/* 筛选与关键词搜索条 */}
      <div className="oc-surface-card flex flex-wrap items-center gap-2.5 rounded-2xl px-3.5 py-2.5">
        <SegmentedControl
          aria-label="按能力类型筛选"
          size="sm"
          value={kindFilter}
          onValueChange={setKindFilter}
          options={[
            { value: "all", label: "全部" },
            { value: "skill", label: "技能" },
            { value: "agent", label: "专家" },
            { value: "connector", label: "插件" },
          ]}
        />
        <SegmentedControl
          aria-label="按 AI 初审结论筛选"
          size="sm"
          value={riskFilter}
          onValueChange={setRiskFilter}
          options={[
            { value: "all", label: "全部结论" },
            { value: "ai-clean", label: "AI 建议通过" },
            { value: "needs-attention", label: "需重点核查" },
          ]}
        />
        <div className="group relative min-w-[180px] flex-1">
          <Search
            size={14}
            strokeWidth={1.85}
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint transition-colors group-focus-within:text-accent"
          />
          <Input
            type="search"
            inputSize="sm"
            aria-label="搜索待审名称、slug 或提交者"
            placeholder="搜索名称、slug 或提交者…"
            className="pl-8"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      {err && (
        <Alert
          tone="danger"
          density="compact"
          action={
            <Button size="sm" variant="secondary" onClick={() => setReload((n) => n + 1)}>
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      )}

      {batchResult && (
        <Alert
          tone="warning"
          density="compact"
          title={`批量处理部分失败：${batchResult.reviewed} 成功，${batchResult.failures.length} 失败`}
          onDismiss={() => setBatchResult(null)}
          action={
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setSelected(new Set(batchResult.failures.map((f) => f.versionId)))}
            >
              只保留失败项
            </Button>
          }
        >
          <ul className="list-disc pl-4">
            {batchResult.failures.map((f) => (
              <li key={f.versionId}>
                {f.name}
                {f.message ? `：${f.message}` : ""}
              </li>
            ))}
          </ul>
        </Alert>
      )}

      {/* 主从分栏审核工作台 */}
      {loading && !rows ? (
        <div className="oc-surface-card rounded-2xl p-4">
          <ListSkeleton rows={4} />
        </div>
      ) : !rows || rows.length === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={Inbox}
            title="暂无待审版本"
            hint="全部审核完毕，新提交的能力会按提交时间排队出现在这里。"
            action={
              <Button size="sm" variant="secondary" onClick={() => setReload((n) => n + 1)}>
                刷新队列
              </Button>
            }
          />
        </div>
      ) : filteredRows.length === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={Search}
            title="没有符合筛选条件的待审投稿"
            hint="尝试清除搜索词或切换类型与初审筛选条件。"
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setKindFilter("all");
                  setRiskFilter("all");
                  setQuery("");
                }}
              >
                重置筛选
              </Button>
            }
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
          {/* 左侧待审队列（移动端进入详情时隐藏） */}
          <div className={cn("min-w-0", mobileDetailOpen && "hidden lg:block")}>
            <ReviewQueueList
              rows={filteredRows}
              activeId={activeRow?.versionId ?? null}
              selected={selected}
              connectorVerified={connectorVerified}
              busy={busy}
              onSelectActive={(id) => {
                setActiveId(id);
                setDetailTab("overview");
                setMobileDetailOpen(true);
              }}
              onToggleAll={toggleAll}
              onToggleOne={toggleOne}
              onClearSelection={() => setSelected(new Set())}
              onBatchReview={(decision) => void batchReview(decision)}
            />
          </div>

          {/* 右侧审阅详情区（移动端未点选条目时隐藏，避免上下双滚动堆叠） */}
          <div className={cn("min-w-0", !mobileDetailOpen && "hidden lg:block")}>
            {activeRow && (
              <ReviewDetailPane
                row={activeRow}
                activeTab={detailTab}
                onTabChange={setDetailTab}
                decisionText={activeDecisionText}
                onDecisionChange={(text) =>
                  setConnectorDecisions((prev) => ({
                    ...prev,
                    [activeRow.versionId]: text,
                  }))
                }
                verified={connectorVerified.has(activeRow.versionId)}
                onVerifiedChange={(checked) =>
                  setConnectorVerified((prev) => {
                    const next = new Set(prev);
                    if (checked) next.add(activeRow.versionId);
                    else next.delete(activeRow.versionId);
                    return next;
                  })
                }
                rowError={rowErrors[activeRow.versionId]}
                onDismissRowError={() => setRowError(activeRow.versionId, null)}
                busy={busy}
                onApprove={() => void review(activeRow.versionId, "approve")}
                onReject={() => void review(activeRow.versionId, "reject")}
                onMobileBack={() => setMobileDetailOpen(false)}
              />
            )}
          </div>
        </div>
      )}

      {/* AI 自动审批记录（按需折叠） */}
      <AiReviewLogDrawer auth={auth} reloadKey={reload} />
    </div>
  );
}
