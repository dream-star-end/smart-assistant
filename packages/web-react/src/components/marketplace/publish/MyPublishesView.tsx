import { RefreshCw, RotateCcw, Upload } from "lucide-react";
import { useMemo, useState } from "react";
import { api, apiErrorMessage } from "../../../lib/api";
import { marketplaceArtifactKind } from "../../../lib/marketplace";
import type { AuthSession, MarketplaceMyPublish } from "../../../lib/types";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  ListSkeleton,
  SegmentedControl,
  StatusPill,
  TimeAgo,
  useConfirm,
  useToast,
} from "../../ui";
import { CardMark } from "../CardMark";

type StatusFilter = "all" | "pending" | "approved" | "rejected";

const STATUS_META: Record<
  string,
  {
    label: string;
    tone: "neutral" | "warning" | "success" | "danger";
    pillTone: "idle" | "attention" | "done" | "failed";
  }
> = {
  pending: { label: "审核中", tone: "warning", pillTone: "attention" },
  approved: { label: "已上架", tone: "success", pillTone: "done" },
  rejected: { label: "未通过", tone: "danger", pillTone: "failed" },
};

/**
 * 「我的发布」独立卡片流视图：
 * - 顶部状态筛选胶囊（全部 / 审核中 / 已上架 / 未通过）
 * - 未通过投稿高亮退回原因并提供一键「修改并重新提交」
 * - 审核中可撤销，已上架可发新版本或下架
 */
export function MyPublishesView({
  auth,
  rows,
  loading,
  error,
  onRefresh,
  onMuteTransition,
  onRefill,
  onStartCreate,
}: {
  auth: AuthSession;
  rows: MarketplaceMyPublish[] | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onMuteTransition: (versionId: string, muted: boolean) => void;
  onRefill: (r: MarketplaceMyPublish, mode?: "refill" | "new-version") => void | Promise<void>;
  onStartCreate: () => void;
}) {
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [confirmDialog, confirmEl] = useConfirm();
  const toast = useToast();

  const counts = useMemo(() => {
    const list = rows ?? [];
    return {
      all: list.length,
      pending: list.filter((r) => r.status === "pending").length,
      approved: list.filter((r) => r.status === "approved").length,
      rejected: list.filter((r) => r.status === "rejected").length,
    };
  }, [rows]);

  const filteredRows = useMemo(() => {
    const list = rows ?? [];
    if (filter === "all") return list;
    return list.filter((r) => r.status === filter);
  }, [rows, filter]);

  const withdraw = async (r: MarketplaceMyPublish) => {
    const go = await confirmDialog({
      title: `撤销 ${r.name} v${r.version}？`,
      body: "撤销后该版本不会再进入审核；记录会保留在「我的发布」里。",
      confirmText: "撤销发布",
      danger: true,
    });
    if (!go) return;
    setBusyId(`withdraw:${r.versionId}`);
    setActionErr(null);
    onMuteTransition(r.versionId, true);
    try {
      await api.withdrawMarketplacePublish(auth, r.versionId);
      onRefresh();
      toast(`已撤销「${r.name}」v${r.version}`, "success");
    } catch (e) {
      onMuteTransition(r.versionId, false);
      setActionErr(apiErrorMessage(e, "撤销发布失败"));
    } finally {
      setBusyId(null);
    }
  };

  const unlist = async (r: MarketplaceMyPublish) => {
    const go = await confirmDialog({
      title: `下架「${r.name}」？`,
      body: "下架后其他用户不能再搜索或安装；已安装用户的容器下次同步会移除该条目。以后提交新版本并通过审核可重新上架。",
      confirmText: "下架",
      danger: true,
    });
    if (!go) return;
    setBusyId(`unlist:${r.versionId}`);
    setActionErr(null);
    try {
      await api.unlistMarketplaceListing(auth, r.slug);
      onRefresh();
      toast(`已下架「${r.name}」`, "success");
    } catch (e) {
      setActionErr(apiErrorMessage(e, "下架失败"));
    } finally {
      setBusyId(null);
    }
  };

  if (loading && !rows) {
    return (
      <div className="oc-surface-card rounded-2xl p-4">
        <ListSkeleton rows={3} />
      </div>
    );
  }

  return (
    <div id="my-publishes-list" className="flex flex-col gap-4">
      {confirmEl}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <SegmentedControl
          aria-label="按发布状态筛选"
          size="sm"
          value={filter}
          onValueChange={setFilter}
          options={[
            { value: "all", label: `全部 (${counts.all})` },
            { value: "pending", label: `审核中 (${counts.pending})` },
            { value: "approved", label: `已上架 (${counts.approved})` },
            { value: "rejected", label: `未通过 (${counts.rejected})` },
          ]}
        />
        <Button
          size="sm"
          variant="secondary"
          loading={loading && rows !== null}
          onClick={onRefresh}
        >
          <RefreshCw size={13} strokeWidth={1.85} aria-hidden="true" />
          刷新状态
        </Button>
      </div>

      {error && (
        <Alert
          tone="danger"
          density="compact"
          action={
            <Button size="sm" variant="secondary" onClick={onRefresh}>
              重试
            </Button>
          }
        >
          {error}
        </Alert>
      )}

      {actionErr && (
        <Alert tone="danger" density="compact" onDismiss={() => setActionErr(null)}>
          {actionErr}
        </Alert>
      )}

      {!rows || rows.length === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={Upload}
            title="还没有发布记录"
            hint="把你做好的技能、智能体或插件发布到能力市场后，审核进度与版本记录会实时同步在这里。"
            action={
              <Button size="sm" variant="primary" onClick={onStartCreate}>
                <Upload size={14} strokeWidth={1.85} aria-hidden="true" />
                发布第一个能力
              </Button>
            }
          />
        </div>
      ) : filteredRows.length === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={Upload}
            title="该状态下暂无发布记录"
            hint="切换到「全部」可以查看你提交过的所有版本。"
            action={
              <Button size="sm" variant="secondary" onClick={() => setFilter("all")}>
                查看全部记录
              </Button>
            }
          />
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-3">
          {filteredRows.map((r) => {
            const withdrawn = r.status === "rejected" && r.reviewNote === "作者撤销发布";
            const unlisted = r.status === "approved" && r.listingState === "unlisted";
            const revoked = r.status === "approved" && r.listingState === "revoked";
            const artifactKind = marketplaceArtifactKind(r);
            const meta = withdrawn
              ? { label: "已撤销", tone: "neutral" as const, pillTone: "idle" as const }
              : unlisted
                ? { label: "已下架", tone: "warning" as const, pillTone: "attention" as const }
                : revoked
                  ? { label: "平台下架", tone: "danger" as const, pillTone: "failed" as const }
                  : (STATUS_META[r.status] ?? {
                      label: r.status,
                      tone: "warning" as const,
                      pillTone: "attention" as const,
                    });
            const canWithdraw = r.status === "pending";
            const canUnlist = r.status === "approved" && r.isCurrent && r.listingState === "active";
            const canRefill = r.status === "rejected";
            const canPublishNewVersion = r.status === "approved" && !revoked;

            return (
              <li
                key={r.versionId}
                className="oc-surface-card flex flex-col gap-3 rounded-2xl p-4 transition-colors hover:border-border-strong"
              >
                <div className="flex flex-wrap items-start gap-3">
                  <CardMark
                    name={r.name}
                    size="md"
                    tone={
                      r.kind === "agent"
                        ? "accent"
                        : artifactKind === "plugin"
                          ? "info"
                          : "default"
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-section font-semibold tracking-tight text-fg">
                        {r.name}
                      </span>
                      <span className="font-mono text-caption tabular-nums text-faint">
                        v{r.version}
                      </span>
                      {r.kind === "agent" ? (
                        <Badge tone="accent" size="sm">
                          智能体
                        </Badge>
                      ) : artifactKind === "plugin" ? (
                        <Badge tone="info" size="sm">
                          插件
                        </Badge>
                      ) : (
                        <Badge tone="neutral" size="sm">
                          技能
                        </Badge>
                      )}
                      <Badge tone={meta.tone} size="sm">
                        <StatusPill variant="dot" tone={meta.pillTone} decorative />
                        {meta.label}
                      </Badge>
                      {r.status === "approved" && !r.isCurrent && !revoked && !unlisted && (
                        <Badge tone="neutral" size="sm">
                          已被新版本取代
                        </Badge>
                      )}
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-faint">
                      <span className="font-mono">{r.slug}</span>
                      <span aria-hidden="true">·</span>
                      <TimeAgo value={r.createdAt} className="tabular-nums" />
                      <span>提交</span>
                    </p>
                  </div>
                </div>

                {r.status === "pending" && (
                  <p className="oc-surface-recessed rounded-xl px-3 py-2 text-meta text-muted">
                    AI 审核通常几分钟内完成；需要人工复核的会稍慢，状态会自动更新。
                  </p>
                )}

                {withdrawn && (
                  <p className="text-meta text-muted">你已撤销此提交，可以随时载入修改后重新提交。</p>
                )}

                {!withdrawn && r.status === "rejected" && r.reviewNote && (
                  <div className="oc-callout oc-callout-danger rounded-xl px-3.5 py-2.5 text-meta leading-relaxed text-fg">
                    <span className="font-semibold text-danger">审核退回原因：</span>
                    {r.reviewNote}
                  </div>
                )}

                {(canWithdraw || canUnlist || canRefill || canPublishNewVersion) && (
                  <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/70 pt-3">
                    {canRefill && (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void onRefill(r, "refill")}
                      >
                        <RotateCcw size={13} strokeWidth={1.85} aria-hidden="true" />
                        修改并重新提交
                      </Button>
                    )}
                    {canPublishNewVersion && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void onRefill(r, "new-version")}
                      >
                        <Upload size={13} strokeWidth={1.85} aria-hidden="true" />
                        发新版本
                      </Button>
                    )}
                    {canWithdraw && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void withdraw(r)}
                        loading={busyId === `withdraw:${r.versionId}`}
                        disabled={busyId !== null}
                      >
                        撤销发布
                      </Button>
                    )}
                    {canUnlist && (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => void unlist(r)}
                        loading={busyId === `unlist:${r.versionId}`}
                        disabled={busyId !== null}
                      >
                        下架
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
