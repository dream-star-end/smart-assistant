import { AlertTriangle, Check, Copy, Link2, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  type CreatedSessionShare,
  type SessionShareSummary,
  createSessionShare,
  listSessionShares,
  revokeSessionShare,
} from "../lib/api/sessionShareApi";
import type { ChatMessage } from "../lib/chat/model";
import { type ShareRange, prepareShareMessages } from "../lib/chat/shareCard";
import type { AuthSession } from "../lib/types";
import { Alert } from "./ui/Alert";
import { Button } from "./ui/Button";
import { useConfirm } from "./ui/ConfirmDialog";
import { useToast } from "./ui/Toast";

const EXPIRY_OPTIONS: ReadonlyArray<{ value: number | null; label: string }> = [
  { value: 7, label: "7 天" },
  { value: 30, label: "30 天" },
  { value: null, label: "永久有效" },
];

function shortDate(iso: string | null): string {
  if (!iso) return "永久";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

export function ShareLinkPanel({
  auth,
  sessionId,
  open,
  title,
  agentName,
  range,
  pickedMessages,
}: {
  auth: AuthSession;
  sessionId: string;
  open: boolean;
  title: string | null | undefined;
  agentName: string;
  range: ShareRange;
  pickedMessages: readonly ChatMessage[];
}) {
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [expiresInDays, setExpiresInDays] = useState<number | null>(30);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{
    share: CreatedSessionShare;
    range: ShareRange;
    expiresInDays: number | null;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [shares, setShares] = useState<SessionShareSummary[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [listErr, setListErr] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const refreshList = useCallback(async () => {
    setLoadingList(true);
    setListErr(null);
    try {
      const items = await listSessionShares(auth, sessionId);
      setShares(items);
    } catch (err) {
      setListErr(err instanceof Error ? err.message : "加载已生成的分享链接失败");
    } finally {
      setLoadingList(false);
    }
  }, [auth, sessionId]);

  useEffect(() => {
    if (!open) return;
    setCreated(null);
    setCopied(false);
    void refreshList();
  }, [open, refreshList]);

  // 仅当已生成链接与当前分享范围和有效期一致时才展示预览与复制按钮，避免缩窄范围后误复制旧链接。
  const activeCreated =
    created && created.range === range && created.expiresInDays === expiresInDays ? created.share : null;

  const fullShareUrl = activeCreated
    ? `${typeof window !== "undefined" ? window.location.origin : ""}${activeCreated.url}`
    : "";

  const handleCreate = async () => {
    if (creating || pickedMessages.length === 0) return;
    const reqRange = range;
    const reqExpiresInDays = expiresInDays;
    setCreating(true);
    try {
      const prepared = await prepareShareMessages(pickedMessages);
      const share = await createSessionShare(auth, sessionId, {
        title: title ?? undefined,
        agentName,
        range: reqRange,
        expiresInDays: reqExpiresInDays,
        messages: prepared,
      });
      setCreated({ share, range: reqRange, expiresInDays: reqExpiresInDays });
      setCopied(false);
      toast("公开只读链接已生成（链接仅本次完整展示，请及时复制）", "success");
      void refreshList();
    } catch (err) {
      toast(err instanceof Error ? err.message : "生成分享链接失败", "error");
    } finally {
      setCreating(false);
    }
  };

  const handleCopyUrl = async () => {
    if (!fullShareUrl) return;
    try {
      await navigator.clipboard.writeText(fullShareUrl);
      setCopied(true);
      toast("分享链接已复制", "success");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("复制链接失败，请手动选中复制", "error");
    }
  };

  const handleRevoke = async (item: SessionShareSummary) => {
    if (revokingId) return;
    const ok = await confirm({
      title: "撤销此公开分享链接？",
      body: `撤销后，拿到「${item.title || "未命名分享"}」链接的访客将无法继续查看该会话内容，且无法恢复。`,
      confirmText: "确认撤销",
      danger: true,
    });
    if (ok !== true) return;
    setRevokingId(item.id);
    try {
      await revokeSessionShare(auth, sessionId, item.id);
      setShares((prev) => prev.filter((s) => s.id !== item.id));
      if (created?.share.id === item.id) setCreated(null);
      toast("分享链接已撤销", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "撤销失败，请稍后再试", "error");
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div
      className="space-y-2.5 rounded-xl border border-border/80 bg-surface-subtle/40 p-3"
      data-testid="share-link-panel"
    >
      {confirmEl}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-meta font-medium text-fg">
          <Link2 size={14} strokeWidth={1.75} />
          <span>公开只读链接</span>
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor="share-expiry-select" className="sr-only">
            链接有效期
          </label>
          <select
            id="share-expiry-select"
            aria-label="链接有效期"
            value={expiresInDays === null ? "never" : String(expiresInDays)}
            onChange={(e) =>
              setExpiresInDays(e.target.value === "never" ? null : Number(e.target.value))
            }
            className="h-8 rounded-lg border border-border bg-surface px-2 text-caption text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {EXPIRY_OPTIONS.map((opt) => (
              <option key={opt.label} value={opt.value === null ? "never" : String(opt.value)}>
                {opt.label}
              </option>
            ))}
          </select>
          <Button
            variant="secondary"
            size="sm"
            disabled={creating || pickedMessages.length === 0}
            onClick={() => void handleCreate()}
            data-testid="share-link-create-btn"
          >
            {creating ? "生成中…" : "生成链接"}
          </Button>
        </div>
      </div>

      {activeCreated && (
        <div
          className="space-y-2 rounded-xl border border-accent/45 bg-accent-soft/20 p-3"
          data-testid="share-link-created"
        >
          <div className="flex items-center gap-2 rounded-lg border border-accent/30 bg-surface px-2.5 py-2">
            <input
              type="text"
              readOnly
              aria-label="公开分享链接"
              value={fullShareUrl}
              onFocus={(e) => e.currentTarget.select()}
              className="min-w-0 flex-1 bg-transparent font-mono text-caption text-fg outline-none"
            />
            <Button variant="primary" size="sm" onClick={() => void handleCopyUrl()} data-testid="share-link-copy-btn">
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? "已复制" : "复制链接"}
            </Button>
          </div>
          <p className="flex items-start gap-1.5 text-caption leading-relaxed text-warning">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
            <span>出于安全原因，完整链接仅本次展示，关闭弹窗或更换分享范围与有效期后将无法再次查看，请及时复制保存。</span>
          </p>
        </div>
      )}

      <ShareLinkList
        loading={loadingList}
        error={listErr}
        shares={shares}
        revokingId={revokingId}
        onRetry={() => void refreshList()}
        onRevoke={(item) => void handleRevoke(item)}
      />
    </div>
  );
}

function ShareLinkList({
  loading,
  error,
  shares,
  revokingId,
  onRetry,
  onRevoke,
}: {
  loading: boolean;
  error: string | null;
  shares: SessionShareSummary[];
  revokingId: string | null;
  onRetry: () => void;
  onRevoke: (item: SessionShareSummary) => void;
}) {
  if (loading && shares.length === 0) {
    return <p className="text-caption text-muted">正在加载已生成的链接…</p>;
  }
  if (error) {
    return (
      <Alert
        tone="danger"
        density="compact"
        action={
          <Button variant="secondary" size="sm" onClick={onRetry}>
            重试
          </Button>
        }
      >
        {error}
      </Alert>
    );
  }
  if (shares.length === 0) {
    return (
      <p className="text-caption text-muted">
        按当前所选范围冻结只读快照，无需登录即可打开，随时可撤销。
      </p>
    );
  }
  return (
    <ul className="space-y-1.5" data-testid="share-link-list">
      {shares.map((item) => {
        const shareTitle = item.title || "未命名分享";
        const shareMeta = `创建于 ${shortDate(item.createdAt)} · ${item.expired ? "已过期" : `有效期：${shortDate(item.expiresAt)}`}`;
        return (
          <li
            key={item.id}
            className="flex items-center justify-between gap-2 rounded-lg bg-surface px-2.5 py-1.5 text-caption"
          >
            <div className="min-w-0 truncate text-muted" title={`${shareTitle} · ${shareMeta}`}>
              <span className="font-medium text-fg">{shareTitle}</span>
              <span className="ml-2">{shareMeta}</span>
            </div>
            <button
              type="button"
              disabled={revokingId === item.id}
              onClick={() => onRevoke(item)}
              data-testid={`share-link-revoke-${item.id}`}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-caption text-danger transition-colors hover:bg-hover disabled:opacity-50"
            >
              <Trash2 size={12} />
              {revokingId === item.id ? "撤销中…" : "撤销"}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
