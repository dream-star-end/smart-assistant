import { ChevronRight, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { api, apiErrorMessage } from "../../../../lib/api";
import type { AuthSession, MarketplaceAiReview } from "../../../../lib/types";
import { cn } from "../../../../lib/utils";
import { Alert, Badge, Button, Card, EmptyState, ListSkeleton, TimeAgo } from "../../../../components/ui";

/**
 * AI 自动审批记录（默认折叠，展开时按需拉取）。
 * 记录 AI 直接批准/拒绝的版本（review_source='ai'）；转人工的项在上方主工作台队列中。
 */
export function AiReviewLogDrawer({
  auth,
  reloadKey,
}: {
  auth: AuthSession;
  reloadKey: number;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<MarketplaceAiReview[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    void reloadKey;
    void reload;
    if (!open) return;
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .adminMarketplaceAiReviews(auth)
      .then((r) => alive && setRows(r))
      .catch((e) => alive && setErr(apiErrorMessage(e, "加载 AI 审批记录失败")))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [auth, open, reloadKey, reload]);

  return (
    <Card padding="md" className="rounded-2xl">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? "ai-review-log" : undefined}
        className="flex min-h-11 w-full items-center gap-2 rounded-md text-left text-section font-semibold tracking-tight text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
      >
        <ChevronRight
          size={15}
          strokeWidth={1.85}
          aria-hidden="true"
          className={cn("shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
        />
        <span aria-hidden="true" className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md">
          <Sparkles size={13} strokeWidth={1.85} />
        </span>
        <span>AI 审批记录</span>
        <span className="ml-1 hidden text-caption font-normal text-faint sm:inline">
          （AI 自动批准或拒绝的版本；转人工核查的项见上方待审队列）
        </span>
      </button>

      {open && (
        <div id="ai-review-log" className="mt-3 border-t border-border/70 pt-3">
          {err && (
            <Alert
              tone="danger"
              density="compact"
              className="mb-3"
              action={
                <Button size="sm" variant="secondary" onClick={() => setReload((n) => n + 1)}>
                  重试
                </Button>
              }
            >
              {err}
            </Alert>
          )}
          {loading ? (
            <ListSkeleton rows={3} />
          ) : !rows || rows.length === 0 ? (
            <EmptyState
              icon={Sparkles}
              title="暂无 AI 自动审批记录"
              hint="AI 直接批准或拒绝的版本会记在这里；转人工的项在上方待审队列。"
              action={
                <Button size="sm" variant="secondary" onClick={() => setReload((n) => n + 1)}>
                  刷新
                </Button>
              }
            />
          ) : (
            <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {rows.map((r) => (
                <li
                  key={r.versionId}
                  className="oc-surface-recessed rounded-xl px-3.5 py-2.5"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-body font-semibold tracking-tight text-fg">
                      {r.name}
                    </span>
                    <span className="shrink-0 font-mono text-caption tabular-nums text-faint">
                      v{r.version}
                    </span>
                    {r.kind === "agent" && (
                      <Badge tone="accent" size="sm">
                        专家
                      </Badge>
                    )}
                    <Badge tone={r.status === "approved" ? "success" : "danger"} size="sm">
                      {r.status === "approved" ? "已批准" : "已拒绝"}
                    </Badge>
                    {r.reviewedAt && (
                      <TimeAgo
                        value={r.reviewedAt}
                        className="ml-auto shrink-0 text-caption tabular-nums text-faint"
                      />
                    )}
                  </div>
                  <p className="mt-0.5 font-mono text-caption text-muted">{r.slug}</p>
                  {r.aiNote && (
                    <p className="mt-1.5 text-meta leading-relaxed text-fg">
                      <span className="font-semibold text-accent">AI：</span>
                      {r.aiNote}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
