import { ShieldX } from "lucide-react";
import { useEffect, useState } from "react";
import { api, apiErrorMessage } from "../../../../lib/api";
import type { AuthSession, MarketplaceCard } from "../../../../lib/types";
import { Alert, Button, Field, Input, Modal, useConfirm } from "../../../../components/ui";

/**
 * 高危「紧急下架已上架条目（kill-switch）」独立安全确认弹窗：
 * - 不再常驻霸占审核页顶部，改由审核顶栏高危按钮按需呼出；
 * - 100% 保留原有 catalog datalist 提示、二次确认回显条目名与影响范围反馈。
 */
export function EmergencyRevokeModal({
  auth,
  open,
  onOpenChange,
}: {
  auth: AuthSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [slug, setSlug] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [catalog, setCatalog] = useState<MarketplaceCard[]>([]);
  const [confirmDialog, confirmDialogEl] = useConfirm();

  useEffect(() => {
    if (!open) return;
    let alive = true;
    Promise.all([
      api
        .searchMarketplace(auth, "", "skill", 50)
        .catch(() => ({ results: [] as MarketplaceCard[] })),
      api
        .searchMarketplace(auth, "", "agent", 50)
        .catch(() => ({ results: [] as MarketplaceCard[] })),
      api
        .searchMarketplace(auth, "", "connector", 50)
        .catch(() => ({ results: [] as MarketplaceCard[] })),
    ]).then(([s, a, c]) => {
      if (alive) setCatalog([...s.results, ...a.results, ...c.results]);
    });
    return () => {
      alive = false;
    };
  }, [auth, open]);

  const revoke = async () => {
    const target = slug.trim();
    if (!target) return;
    const known = catalog.find((c) => c.slug === target);
    const ok = await confirmDialog({
      title: `下架「${known ? `${known.name}（${target}）` : target}」？`,
      body: "所有已安装用户将在下次会话同步时被移除该条目，此操作不可直接撤销。",
      confirmText: "确认下架",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.adminMarketplaceRevoke(auth, target, reason.trim() || undefined);
      setMsg({ tone: "success", text: `已下架，影响 ${r.affectedInstalls} 个已安装用户。` });
      setSlug("");
      setReason("");
    } catch (e) {
      setMsg({ tone: "danger", text: apiErrorMessage(e, "下架失败") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {confirmDialogEl}
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        size="md"
        title={
          <span className="flex items-center gap-2 text-danger">
            <span aria-hidden="true" className="oc-icon-badge oc-icon-badge-danger size-7 rounded-lg">
              <ShieldX size={15} strokeWidth={1.85} />
            </span>
            紧急下架已上架条目（kill-switch）
          </span>
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
            <Button
              variant="danger"
              onClick={() => void revoke()}
              loading={busy}
              disabled={!slug.trim()}
            >
              确认执行下架
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="oc-callout oc-callout-danger rounded-xl px-3.5 py-3 text-meta leading-relaxed text-fg">
            <span className="font-semibold text-danger">高危操作提醒：</span>
            撤销一个已上架条目后，市场将立即停止分发，所有已安装用户在下次会话同步时会自动移除该条目。
          </div>

          {msg && (
            <Alert tone={msg.tone} density="compact">
              {msg.text}
            </Alert>
          )}

          <Field
            label="要下架的条目 slug"
            required
            hint="输入或从已上架目录选择目标条目的 slug。"
          >
            <Input
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="要下架的条目 slug，如 ppt-master"
              aria-label="要下架的条目 slug"
              list="revoke-slug-options"
              className="font-mono"
            />
          </Field>

          <datalist id="revoke-slug-options">
            {catalog.map((c) => (
              <option key={c.slug} value={c.slug}>
                {c.name}（
                {c.kind === "agent" ? "专家" : c.kind === "connector" ? "插件" : "技能"}）
              </option>
            ))}
          </datalist>

          <Field label="下架原因" hint="选填，将记入平台审核日志。">
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="下架原因（可选）"
              aria-label="下架原因"
            />
          </Field>
        </div>
      </Modal>
    </>
  );
}
