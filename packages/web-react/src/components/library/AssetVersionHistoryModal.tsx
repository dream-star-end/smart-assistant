import { ExternalLink, History, RefreshCw, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { formatBytes } from "../../lib/chat/download";
import { useDeveloperMode } from "../../lib/developerMode";
import { listAssetVersions, restoreAssetVersion } from "../../lib/libraryAssetsApi";
import type { AuthSession, ProjectAsset } from "../../lib/types";
import { Alert, Badge, Button, ListSkeleton, Modal, TimeAgo, useConfirm, useToast } from "../ui";
import { formatAssetSourceLabel, resolveAssetSrc } from "./libraryUtils";

function VersionListRow({
  version,
  versionNumber,
  isLatest,
  sessionTitle,
  restoring,
  disabled,
  onOpenSession,
  onRestore,
}: {
  version: ProjectAsset;
  versionNumber: number;
  isLatest: boolean;
  sessionTitle?: string;
  restoring: boolean;
  disabled: boolean;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onRestore: (version: ProjectAsset, versionNumber: number) => void;
}) {
  const sourceLabel = formatAssetSourceLabel(version);
  const sizeLabel = formatBytes(version.sizeBytes) || "大小未知";
  const src = resolveAssetSrc(version);

  return (
    <li
      data-testid="library-version-item"
      data-version-id={version.id}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/75 bg-surface px-3.5 py-3"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-caption font-semibold text-fg">v{versionNumber}</span>
          {isLatest && (
            <Badge size="sm" tone="accent">
              当前最新
            </Badge>
          )}
          <span className="truncate text-body font-medium text-fg">{version.name}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-muted">
          <TimeAgo value={version.createdAt} format="datetime" className="text-caption text-muted" />
          <span aria-hidden="true">·</span>
          <span className="tabular-nums">{sizeLabel}</span>
          <span aria-hidden="true">·</span>
          <span>{sourceLabel}</span>
          {version.sessionId && (
            <>
              <span aria-hidden="true">·</span>
              {onOpenSession ? (
                <button
                  type="button"
                  onClick={() => void onOpenSession(version.sessionId!)}
                  className="max-w-[200px] truncate rounded text-left text-accent hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {sessionTitle || "来源会话"}
                </button>
              ) : (
                <span className="max-w-[200px] truncate">{sessionTitle || "来源会话"}</span>
              )}
            </>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {src && (
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`查看 v${versionNumber} 内容`}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface px-2.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <ExternalLink size={12} aria-hidden="true" />
            查看
          </a>
        )}
        {!isLatest && (
          <Button
            variant="secondary"
            size="sm"
            loading={restoring}
            disabled={disabled}
            onClick={() => onRestore(version, versionNumber)}
            className="shrink-0 [@media(hover:none)]:min-h-11"
          >
            {!restoring && <RotateCcw size={13} className="mr-1.5" />}
            恢复此版本
          </Button>
        )}
      </div>
    </li>
  );
}

function VersionHistoryBody({
  loading,
  error,
  versions,
  sessionTitleMap,
  restoringId,
  onRetry,
  onClose,
  onOpenSession,
  onRestore,
}: {
  loading: boolean;
  error: string | null;
  versions: ProjectAsset[];
  sessionTitleMap: ReadonlyMap<string, string>;
  restoringId: string | null;
  onRetry: () => void;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onRestore: (target: ProjectAsset, versionNumber: number) => void;
}) {
  if (loading) return <ListSkeleton rows={3} />;
  if (error) {
    return (
      <Alert tone="danger">
        <div className="flex items-center justify-between gap-2">
          <span>{error}</span>
          <Button size="sm" variant="secondary" onClick={onRetry}>
            <RefreshCw size={13} className="mr-1.5" />
            重试
          </Button>
        </div>
      </Alert>
    );
  }
  if (versions.length === 0) {
    return <p className="py-6 text-center text-body text-muted">暂无历史版本记录</p>;
  }
  return (
    <ul className="space-y-2">
      {versions.map((v, idx) => (
        <VersionListRow
          key={v.id}
          version={v}
          versionNumber={versions.length - idx}
          isLatest={idx === 0}
          sessionTitle={v.sessionId ? sessionTitleMap.get(v.sessionId) : undefined}
          restoring={restoringId === v.id}
          disabled={Boolean(restoringId)}
          onOpenSession={
            onOpenSession
              ? (sid) => {
                  onClose();
                  return onOpenSession(sid);
                }
              : undefined
          }
          onRestore={onRestore}
        />
      ))}
    </ul>
  );
}

export function AssetVersionHistoryModal({
  auth,
  asset,
  sessionTitleMap,
  onClose,
  onOpenSession,
  onRestored,
}: {
  auth: AuthSession;
  asset: ProjectAsset | null;
  sessionTitleMap: ReadonlyMap<string, string>;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onRestored: (result: { asset: ProjectAsset; created: boolean }) => void;
}) {
  const toast = useToast();
  const [developerMode] = useDeveloperMode();
  const [confirm, confirmEl] = useConfirm();
  const [versions, setVersions] = useState<ProjectAsset[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const assetId = asset?.id ?? null;

  useEffect(() => {
    if (!assetId || reloadNonce < 0) {
      setVersions([]);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void listAssetVersions(auth, assetId)
      .then((list) => {
        if (!cancelled) setVersions(list);
      })
      .catch((err) => {
        if (!cancelled) setError(apiErrorMessage(err, "加载版本历史失败"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auth, assetId, reloadNonce]);

  const handleRestore = async (target: ProjectAsset, versionNumber: number) => {
    const ok = await confirm({
      title: `恢复为 v${versionNumber} 版本？`,
      body: "将以该版本的内容创建最新副本，当前版本仍会保留在版本历史中，随时可以切回。",
      confirmText: "确认恢复",
    });
    if (ok !== true) return;
    setRestoringId(target.id);
    try {
      const result = await restoreAssetVersion(auth, target.id);
      toast(result.created ? "已恢复此版本为最新版本" : "该版本已是最新版本", result.created ? "success" : "info");
      onRestored(result);
      setReloadNonce((n) => n + 1);
    } catch (err) {
      toast(apiErrorMessage(err, "恢复版本失败", "toast"), "error");
    } finally {
      setRestoringId(null);
    }
  };

  return (
    <>
      <Modal open={Boolean(asset)} onOpenChange={(open) => !open && onClose()} title={asset ? `版本历史 · ${asset.name}` : "版本历史"} size="md" mobile="sheet">
        {asset && (
          <div data-testid="library-version-history-modal" className="space-y-3">
            {developerMode && asset.containerPath && (
              <div className="flex items-center gap-2 rounded-lg bg-hover/50 px-3 py-1.5 text-caption text-muted">
                <History size={13} className="shrink-0 text-faint" aria-hidden="true" />
                <span className="truncate font-mono">{asset.containerPath}</span>
              </div>
            )}
            <VersionHistoryBody
              loading={loading}
              error={error}
              versions={versions}
              sessionTitleMap={sessionTitleMap}
              restoringId={restoringId}
              onRetry={() => setReloadNonce((n) => n + 1)}
              onClose={onClose}
              onOpenSession={onOpenSession}
              onRestore={(target, versionNumber) => void handleRestore(target, versionNumber)}
            />
          </div>
        )}
      </Modal>
      {confirmEl}
    </>
  );
}
