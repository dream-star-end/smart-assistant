import { ChevronDown, ChevronUp, History, RefreshCw, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import { type SiteDeploymentItem, type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Badge, Button, IconButton, Skeleton, TimeAgo, useConfirm, useToast } from "../ui";

const DEFAULT_VISIBLE_COUNT = 5;

function formatSnapshotSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export type SiteDeploymentsSectionProps = {
  auth: AuthSession;
  site: SiteItem;
  canEdit: boolean;
  readOnly?: boolean;
  onSiteUpdated?: (site: SiteItem) => void;
};

function SiteDeploymentRow({
  item,
  developerMode,
  canEdit,
  readOnly,
  rollingBackRev,
  onRollback,
}: {
  item: SiteDeploymentItem;
  developerMode: boolean;
  canEdit: boolean;
  readOnly: boolean;
  rollingBackRev: number | null;
  onRollback: (item: SiteDeploymentItem) => void;
}) {
  const isRollingThis = rollingBackRev === item.revision;
  const shortHash = item.contentSha256.slice(0, 7);
  return (
    <li
      data-testid={`site-deployment-row-${item.revision}`}
      className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-body font-semibold tabular-nums text-fg">
            v{item.revision}
          </span>
          {item.isCurrent && (
            <Badge tone="success" size="sm">
              当前线上
            </Badge>
          )}
          {item.rollbackFromRevision && (
            <Badge tone="neutral" size="sm">
              回滚自 v{item.rollbackFromRevision}
            </Badge>
          )}
          {item.hasServerApi && (
            <span className="rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
              含接口
            </span>
          )}
          {developerMode && (
            <span className="font-mono text-micro text-faint">#{shortHash}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-muted">
          <span>
            <TimeAgo value={item.publishedAt} format="relative" />
          </span>
          <span>· {item.fileCount} 个文件</span>
          <span>· {formatSnapshotSize(item.sizeBytes)}</span>
          {item.actorLabel && <span>· {item.actorLabel}</span>}
          {item.note && !item.rollbackFromRevision && (
            <span className="truncate text-faint">· {item.note}</span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {item.isCurrent ? (
          <span className="text-caption font-medium text-success">线上运行中</span>
        ) : canEdit && item.canRollback ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={readOnly || rollingBackRev !== null}
            loading={isRollingThis}
            data-testid={`site-deployment-rollback-${item.revision}`}
            onClick={() => onRollback(item)}
          >
            <RotateCcw size={13} aria-hidden="true" />
            恢复此版本
          </Button>
        ) : canEdit && item.rollbackBlockedReason ? (
          <span
            title={item.rollbackBlockedReason}
            className="rounded-full border border-border/70 bg-bg/60 px-2.5 py-1 text-caption text-faint"
          >
            仅所有者可回滚
          </span>
        ) : null}
      </div>
    </li>
  );
}

export function SiteDeploymentsSection({
  auth,
  site,
  canEdit,
  readOnly = false,
  onSiteUpdated,
}: SiteDeploymentsSectionProps) {
  const toast = useToast();
  const [developerMode] = useDeveloperMode();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const slugRef = useRef(site.slug);
  slugRef.current = site.slug;
  const reqGenRef = useRef(0);

  const [deployments, setDeployments] = useState<SiteDeploymentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [rollingBackRev, setRollingBackRev] = useState<number | null>(null);

  const loadDeployments = useCallback(async () => {
    const reqSlug = site.slug;
    const reqGen = ++reqGenRef.current;
    setLoading(true);
    setLoadErr(null);
    try {
      const res = await sitesApi.listSiteDeployments(auth, reqSlug);
      if (slugRef.current !== reqSlug || reqGenRef.current !== reqGen) return;
      setDeployments(Array.isArray(res.deployments) ? res.deployments : []);
      setLoadErr(null);
    } catch (e) {
      if (slugRef.current !== reqSlug || reqGenRef.current !== reqGen) return;
      setLoadErr(apiErrorMessage(e, "加载发布记录失败，请稍后重试"));
    } finally {
      if (slugRef.current === reqSlug && reqGenRef.current === reqGen) {
        setLoading(false);
      }
    }
  }, [auth, site.slug]);

  useEffect(() => {
    void site.edgeRevision;
    setExpanded(false);
    setRollingBackRev(null);
    void loadDeployments();
  }, [loadDeployments, site.edgeRevision]);

  const handleRollback = async (item: SiteDeploymentItem) => {
    if (!canEdit || readOnly || !item.canRollback || rollingBackRev !== null) return;
    const reqSlug = site.slug;
    const ok = await confirmDialog({
      title: `恢复到历史版本 v${item.revision}？`,
      body: `将立即用历史版本 v${item.revision}（${item.fileCount} 个文件 · ${formatSnapshotSize(item.sizeBytes)}）替换当前线上页面，并生成一个新的线上版本号。数据库记录与环境变量不会被清空，之后仍可随时再次回滚。`,
      confirmText: "确认恢复",
      cancelText: "取消",
    });
    if (ok !== true || slugRef.current !== reqSlug) return;

    setRollingBackRev(item.revision);
    try {
      const res = await sitesApi.rollbackSiteDeployment(auth, reqSlug, {
        revision: item.revision,
        expectedRevision: site.edgeRevision,
      });
      if (slugRef.current !== reqSlug) return;
      if (Array.isArray(res.deployments) && res.deployments.length > 0) {
        setDeployments(res.deployments);
      }
      onSiteUpdated?.(res.site);
      toast(
        `已恢复到 v${item.revision} 的版本内容（当前线上 v${res.site.edgeRevision}）`,
        "success",
      );
    } catch (e) {
      if (slugRef.current !== reqSlug) return;
      toast(apiErrorMessage(e, `恢复到版本 v${item.revision} 失败`, "toast"), "error");
      void loadDeployments();
    } finally {
      if (slugRef.current === reqSlug) setRollingBackRev(null);
    }
  };

  const visibleItems = expanded ? deployments : deployments.slice(0, DEFAULT_VISIBLE_COUNT);
  const hiddenCount = Math.max(0, deployments.length - visibleItems.length);

  return (
    <>
      <section
        id="site-overview-deployments"
        data-testid="site-deployments-section"
        aria-label="发布记录与版本回滚"
        className="oc-surface-card overflow-hidden rounded-2xl"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <History size={16} className="shrink-0 text-muted" aria-hidden="true" />
            <h3 className="text-section font-semibold tracking-tight text-fg">
              发布记录与版本回滚
            </h3>
            {!loading && deployments.length > 0 && (
              <span className="rounded-full bg-hover px-2 py-0.5 text-caption tabular-nums text-muted">
                {deployments.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden text-caption text-faint sm:inline">保留最近 10 个发布快照</span>
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading || rollingBackRev !== null}
              aria-label="刷新发布记录"
              title="刷新发布记录"
              onClick={() => void loadDeployments()}
              className="size-7 rounded-lg text-muted hover:text-fg"
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={cn(loading && "animate-spin")}
              />
            </IconButton>
          </div>
        </div>

        {loading && deployments.length === 0 ? (
          <div className="space-y-2.5 p-4 sm:p-5">
            <Skeleton className="h-12 w-full rounded-xl" />
            <Skeleton className="h-12 w-full rounded-xl" />
          </div>
        ) : loadErr && deployments.length === 0 ? (
          <div className="p-4 sm:p-5">
            <Alert
              tone="warning"
              density="compact"
              action={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void loadDeployments()}
                >
                  重试
                </Button>
              }
            >
              {loadErr}
            </Alert>
          </div>
        ) : deployments.length === 0 ? (
          <p className="px-5 py-6 text-center text-body text-muted">
            暂无可回滚的历史发布快照，下次更新发布后会自动记录。
          </p>
        ) : (
          <>
            <ul className="divide-y divide-border/60" data-testid="site-deployments-list">
              {visibleItems.map((item) => (
                <SiteDeploymentRow
                  key={item.revision}
                  item={item}
                  developerMode={developerMode}
                  canEdit={canEdit}
                  readOnly={readOnly}
                  rollingBackRev={rollingBackRev}
                  onRollback={(target) => void handleRollback(target)}
                />
              ))}
            </ul>

            {(hiddenCount > 0 || expanded) && deployments.length > DEFAULT_VISIBLE_COUNT && (
              <div className="border-t border-border/60 bg-bg/30 px-4 py-2 text-center sm:px-5">
                <button
                  type="button"
                  onClick={() => setExpanded((v) => !v)}
                  className="inline-flex items-center gap-1 text-caption font-medium text-muted transition-colors hover:text-fg"
                >
                  {expanded ? (
                    <>
                      <ChevronUp size={13} aria-hidden="true" />
                      收起历史记录
                    </>
                  ) : (
                    <>
                      <ChevronDown size={13} aria-hidden="true" />
                      展开其余 {hiddenCount} 条发布记录
                    </>
                  )}
                </button>
              </div>
            )}
          </>
        )}
      </section>
      {confirmDialogEl}
    </>
  );
}
