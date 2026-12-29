import { AlertTriangle, ArrowUpCircle, Bot, Cloud, Crown, Database, Sparkles, Trash2 } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import { isImeComposingKeyEvent } from "../../lib/ime";
import { type SitePgOverview, type SitePgTierSpec, sitesApi } from "../../lib/sitesApi";
import { requestSubscribeIntent } from "../../lib/subscribeIntent";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, Field, Input, Modal, StatusPill, useToast } from "../ui";

const DEFAULT_PG_TIERS: SitePgTierSpec[] = [
  { planCode: 'lite', label: 'Lite', maxBytes: 500 * 1024 * 1024, quotaLabel: '500 MiB' },
  { planCode: 'pro', label: 'Pro', maxBytes: 1024 * 1024 * 1024, quotaLabel: '1 GiB' },
  { planCode: 'max', label: 'Max', maxBytes: 2 * 1024 * 1024 * 1024, quotaLabel: '2 GiB' },
  { planCode: 'ultra', label: 'Ultra', maxBytes: 5 * 1024 * 1024 * 1024, quotaLabel: '5 GiB' },
]

function formatStorageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) {
    const kib = bytes / 1024
    return `${Number.isInteger(kib) ? kib : Number(kib.toFixed(1))} KiB`
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mib = bytes / (1024 * 1024)
    return `${Number.isInteger(mib) ? mib : Number(mib.toFixed(1))} MiB`
  }
  const gib = bytes / (1024 * 1024 * 1024)
  return `${Number.isInteger(gib) ? gib : Number(gib.toFixed(2))} GiB`
}

function SiteCloudPgTiersGrid({
  tiers,
  currentTierKey,
}: {
  tiers: SitePgTierSpec[];
  currentTierKey?: string;
}) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {tiers.map((tier) => {
        const isCurrent = currentTierKey === tier.planCode;
        return (
          <div
            key={tier.planCode}
            data-current-tier={isCurrent ? "true" : "false"}
            className={cn(
              "rounded-xl border px-3 py-2 transition-colors",
              isCurrent
                ? "border-accent/60 bg-accent-soft/40"
                : "border-border/60 bg-bg/40",
            )}
          >
            <div className="flex items-center justify-between gap-1">
              <span
                className={cn(
                  "text-caption font-medium",
                  isCurrent ? "text-fg" : "text-muted",
                )}
              >
                {tier.label}
              </span>
              {isCurrent && (
                <span className="oc-badge-craft rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-semibold text-accent">
                  当前档位
                </span>
              )}
            </div>
            <div className="mt-1 font-mono text-body font-semibold tabular-nums text-fg">
              {tier.quotaLabel}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function SiteCloudPgDatabaseCard({
  db,
  canSyncQuota,
  entitlement,
  developerView,
  isEligible,
}: {
  db: SitePgOverview["database"];
  canSyncQuota?: boolean;
  entitlement?: SitePgOverview["entitlement"];
  developerView: boolean;
  isEligible: boolean;
}) {
  if (!db) {
    if (!isEligible) return null;
    return (
      <div className="rounded-xl border border-border/60 bg-bg/40 px-3.5 py-2.5 text-caption text-muted">
        {developerView
          ? "当前站点默认使用内置 SQLite（最大 200 MiB）。需要更大容量或 PostgreSQL 事务/全文检索能力时，既可点击上方按钮一键开通，也可直接在对话中告诉 AI「帮我给站点开通云端 PG」由 Agent 自助开通并完成表结构初始化。"
          : "当前站点默认使用自带的基础数据存储（最大 200 MiB）。当数据记录较多或需要更大容量时，点击上方按钮即可一键开启云端扩展存储，也可在对话中让 AI 自动帮你配置。"}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {canSyncQuota && entitlement && (
        <Alert tone="info" density="compact">
          你的会员等级已升级至 {entitlement.planName}，可将当前存储上限从{" "}
          {formatStorageSize(db.maxBytes)} 升级至 {entitlement.quotaLabel}（不增加账户共享总额）。
        </Alert>
      )}
      {developerView ? (
        <>
          <div className="grid grid-cols-2 gap-3 rounded-xl bg-bg/60 p-3 text-caption sm:grid-cols-4">
            <div>
              <div className="text-faint">所在节点</div>
              <div className="mt-0.5 font-mono font-medium text-fg">
                {db.hostName} ({db.hostRegion})
              </div>
            </div>
            <div>
              <div className="text-faint">隔离库名</div>
              <div className="mt-0.5 truncate font-mono font-medium text-fg">{db.dbName}</div>
            </div>
            <div>
              <div className="text-faint">本站占用</div>
              <div className="mt-0.5 font-mono font-medium tabular-nums text-fg">
                {formatStorageSize(db.sizeBytes)}
              </div>
            </div>
            <div>
              <div className="text-faint">状态</div>
              <div className="mt-0.5 font-medium text-fg">{db.status}</div>
            </div>
          </div>
          <div className="rounded-xl border border-border/70 bg-bg/40 p-3 text-caption text-muted">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-fg">
              <Database size={12} aria-hidden="true" />
              后端调用方式（无需配置连接串，自动路由）
            </div>
            <pre className="overflow-x-auto font-mono text-micro text-fg">
              {
                "const { rows } = await ctx.pg.query('SELECT id, title FROM posts WHERE status = $1', ['open'])"
              }
            </pre>
            <p className="mt-2 text-caption text-muted">
              在对话中也可让 AI 直接用 <code className="font-mono text-fg">oc-site pg</code>{" "}
              管理库与建表。
            </p>
          </div>
        </>
      ) : (
        <div className="grid grid-cols-2 gap-3 rounded-xl bg-bg/60 p-3 text-caption">
          <div>
            <div className="text-faint">本站已用空间</div>
            <div className="mt-0.5 font-mono font-medium tabular-nums text-fg">
              {formatStorageSize(db.sizeBytes)}
            </div>
          </div>
          <div>
            <div className="text-faint">运行状态</div>
            <div className="mt-0.5 font-medium text-fg">
              {db.status === "active" ? "运行正常" : db.status}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SiteCloudPgDestroyModal({
  open,
  busy,
  slug,
  developerView,
  confirmInput,
  destroyErr,
  onConfirmInputChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  slug: string;
  developerView: boolean;
  confirmInput: string;
  destroyErr: string | null;
  onConfirmInputChange: (val: string) => void;
  onClose: () => void;
  onSubmit: (e: FormEvent) => void;
}) {
  const destroyConfirmMatched = confirmInput.trim() === slug;
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      size="sm"
      mobile="center"
      title={developerView ? "永久销毁云端 PostgreSQL 数据库？" : "永久销毁云端扩展存储？"}
    >
      <form
        data-testid="site-cloud-pg-destroy-modal"
        onSubmit={onSubmit}
        className="space-y-4"
      >
        <Alert tone="danger" density="compact" icon={<AlertTriangle size={15} />}>
          此操作不可撤销！将永久清空站点{" "}
          <span className="font-mono font-semibold text-fg">{slug}</span>{" "}
          在云端存储中的所有数据表与记录
          {developerView ? "（内置 SQLite 不受影响）。" : "（网站基础数据不受影响）。"}
        </Alert>

        {destroyErr && <Alert tone="danger">{destroyErr}</Alert>}

        <Field
          label={`请输入站点标识「${slug}」以确认销毁`}
          hint="为防止误删线上业务数据，必须完整输入上方站点标识"
        >
          <Input
            aria-label="确认销毁云端库的站点标识"
            value={confirmInput}
            placeholder={`请输入 ${slug}`}
            disabled={busy}
            className="font-mono"
            onChange={(e) => onConfirmInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingKeyEvent(e)) return;
              if (e.key === "Enter" && !destroyConfirmMatched) {
                e.preventDefault();
              }
            }}
          />
        </Field>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            variant="danger"
            size="sm"
            loading={busy}
            disabled={!destroyConfirmMatched || busy}
          >
            确认永久销毁
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function SiteCloudPgHeaderActions({
  provisioned,
  canSyncQuota,
  entitlement,
  isEligible,
  busy,
  remainingBytes,
  developerView,
  onSyncQuota,
  onOpenDestroy,
  onProvision,
  onAskAgentProvision,
  onUpgradeClick,
}: {
  provisioned: boolean;
  canSyncQuota?: boolean;
  entitlement?: SitePgOverview["entitlement"];
  isEligible: boolean;
  busy: boolean;
  remainingBytes?: number;
  developerView: boolean;
  onSyncQuota: () => void;
  onOpenDestroy: () => void;
  onProvision: () => void;
  onAskAgentProvision?: () => void;
  onUpgradeClick: () => void;
}) {
  if (provisioned) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        {canSyncQuota && entitlement && (
          <Button
            type="button"
            size="sm"
            className="rounded-full"
            disabled={busy}
            onClick={onSyncQuota}
          >
            <ArrowUpCircle size={13} aria-hidden="true" />
            {busy ? "正在扩容…" : `扩容至 ${entitlement.quotaLabel}`}
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onOpenDestroy}>
          <Trash2 size={13} className="text-err" aria-hidden="true" />
          {developerView ? "销毁云端库" : "销毁云端存储"}
        </Button>
      </div>
    );
  }
  if (isEligible) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="rounded-full"
          disabled={busy || remainingBytes === 0}
          onClick={onProvision}
        >
          <Sparkles size={13} aria-hidden="true" />
          {busy ? "正在开通…" : developerView ? "一键开通云端 PG" : "一键开通云端存储"}
        </Button>
        {onAskAgentProvision && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="rounded-full"
            disabled={busy}
            onClick={onAskAgentProvision}
          >
            <Bot size={13} aria-hidden="true" />
            让 AI 帮我开通
          </Button>
        )}
      </div>
    );
  }
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      className="rounded-full"
      onClick={onUpgradeClick}
    >
      <Crown size={13} className="text-accent" aria-hidden="true" />
      仅会员可用 · 升级 Lite 起
    </Button>
  );
}

export function SiteCloudPgSection({
  auth,
  slug,
  isOwner,
  onAskAgent,
  forceDeveloperView = false,
  onUpgrade,
}: {
  auth: AuthSession;
  slug: string;
  isOwner: boolean;
  onAskAgent?: (prompt: string) => void;
  forceDeveloperView?: boolean;
  onUpgrade?: () => void;
}) {
  const toast = useToast();
  const [devModeEnabled] = useDeveloperMode();
  const developerView = Boolean(forceDeveloperView || devModeEnabled);
  const [overview, setOverview] = useState<SitePgOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [showUpgradeHint, setShowUpgradeHint] = useState(false);
  const [destroyModalOpen, setDestroyModalOpen] = useState(false);
  const [destroyConfirmInput, setDestroyConfirmInput] = useState("");
  const [destroyErr, setDestroyErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true)
    setErr(null)
    try {
      const res = await sitesApi.getSitePgOverview(auth, slug)
      setOverview(res)
    } catch {
      // Pool not enabled on this instance — keep section hidden cleanly
      setOverview(null)
    } finally {
      setLoading(false)
    }
  }, [auth, slug])

  useEffect(() => {
    void load()
  }, [load])

  if (loading || !overview || (!overview.poolAvailable && !overview.provisioned)) {
    return null
  }

  const entitlement = overview.entitlement
  const usage = isOwner ? entitlement?.sharedUsage : undefined
  const tiers = entitlement?.tiers?.length ? entitlement.tiers : DEFAULT_PG_TIERS
  const isEligible = !entitlement || entitlement.eligible

  const handleProvision = async () => {
    setBusy(true)
    setErr(null)
    try {
      const res = await sitesApi.provisionSitePg(auth, slug)
      setOverview((prev) => {
        const nextEntitlement = res.entitlement ?? prev?.entitlement
        return {
          poolAvailable: true,
          provisioned: true,
          database: res.database,
          entitlement: nextEntitlement,
          canSyncQuota: nextEntitlement
            ? nextEntitlement.eligible && nextEntitlement.maxBytes > res.database.maxBytes
            : false,
        }
      })
      toast(
        developerView
          ? `云端 PostgreSQL 已开通（节点 ${res.database.hostName}）`
          : "云端扩展存储已开通",
        "success",
      );
    } catch (error) {
      setErr(apiErrorMessage(error, developerView ? "开通云端 PostgreSQL 失败" : "开通云端扩展存储失败"));
    } finally {
      setBusy(false);
    }
  };

  const handleSyncQuota = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await sitesApi.provisionSitePg(auth, slug);
      const nextEntitlement = res.entitlement ?? entitlement;
      setOverview((prev) => ({
        poolAvailable: prev?.poolAvailable ?? true,
        provisioned: true,
        database: res.database,
        entitlement: nextEntitlement,
        canSyncQuota: nextEntitlement
          ? nextEntitlement.eligible && nextEntitlement.maxBytes > res.database.maxBytes
          : false,
      }));
      toast(
        `本站已同步账户共享上限至 ${formatStorageSize(res.database.maxBytes)}`,
        "success",
      );
    } catch (error) {
      setErr(apiErrorMessage(error, "扩容云端存储失败"));
    } finally {
      setBusy(false);
    }
  };

  const openDestroyModal = () => {
    if (busy) return;
    setDestroyConfirmInput("");
    setDestroyErr(null);
    setDestroyModalOpen(true);
  };

  const handleDestroyConfirm = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || destroyConfirmInput.trim() !== slug) return;
    setBusy(true);
    setDestroyErr(null);
    setErr(null);
    try {
      await sitesApi.destroySitePg(auth, slug);
      setDestroyModalOpen(false);
      setDestroyConfirmInput("");
      await load();
      toast(
        developerView ? "已删除该站点的云端 PostgreSQL 数据库" : "已销毁该站点的云端扩展存储",
        "success",
      );
    } catch (error) {
      const message = apiErrorMessage(error, "销毁云端数据库失败");
      setDestroyErr(message);
      setErr(message);
    } finally {
      setBusy(false);
    }
  };

  const handleUpgradeClick = () => {
    requestSubscribeIntent("lite");
    setShowUpgradeHint(true);
    if (onUpgrade) {
      onUpgrade();
      return;
    }
    let openedSettings = false;
    if (typeof window !== "undefined") {
      const ev = new CustomEvent("clarvy:open-settings", {
        cancelable: true,
        detail: { section: "account", action: "upgrade", planCode: "lite" },
      });
      window.dispatchEvent(ev);
      openedSettings = ev.defaultPrevented;
    }
    toast(
      openedSettings
        ? "已为你预选 Lite 套餐并打开订阅设置"
        : "已为你预选 Lite 套餐，请前往「设置 → 账户与订阅」完成升级",
      "info",
    );
  };

  const handleAskAgentProvision = () => {
    onAskAgent?.(
      `请帮我给站点 ${slug} 开通云端 PostgreSQL 数据库，并说明如何在后端使用 ctx.pg 读写数据。`,
    );
  };

  const db = overview.database;
  const closeDestroyModal = () => {
    setDestroyModalOpen(false);
    setDestroyConfirmInput("");
    setDestroyErr(null);
  };

  return (
    <div className="oc-surface-card overflow-hidden rounded-2xl">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 bg-bg/50 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-info size-6 rounded-md" aria-hidden="true">
            <Cloud size={13} strokeWidth={1.75} />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-body font-semibold text-fg">
                {developerView ? "云端 PostgreSQL（托管数据库池）" : "云端扩展存储"}
              </span>
              <StatusPill
                variant="pill"
                tone={overview.provisioned ? "done" : "idle"}
                label={overview.provisioned ? "已开通" : "未开通"}
              />
            </div>
            <p className="text-caption text-muted">
              {developerView
                ? "每个站点使用独立的 PostgreSQL 16 数据库。所有站点共享站点所有者的套餐容量，按实际占用计量，不影响内置 SQLite。"
                : "为网站开启更大容量的独立云端存储空间。所有站点共享账户套餐容量，按实际占用计量，不影响现有数据。"}
            </p>
          </div>
        </div>
        {isOwner && (
          <SiteCloudPgHeaderActions
            provisioned={overview.provisioned}
            canSyncQuota={overview.canSyncQuota}
            entitlement={entitlement}
            isEligible={isEligible}
            busy={busy}
            remainingBytes={usage?.remainingBytes}
            developerView={developerView}
            onSyncQuota={() => void handleSyncQuota()}
            onOpenDestroy={openDestroyModal}
            onProvision={() => void handleProvision()}
            onAskAgentProvision={onAskAgent ? handleAskAgentProvision : undefined}
            onUpgradeClick={handleUpgradeClick}
          />
        )}
      </div>

      {err && (
        <div className="px-4 pt-3">
          <Alert tone="danger">{err}</Alert>
        </div>
      )}

      <div className="space-y-3 p-4">
        {usage && entitlement && (entitlement.eligible || usage.siteCount > 0) && (
          <div className="space-y-1 text-caption text-muted">
            <div className="font-medium tabular-nums text-fg">
              账户共享用量：{formatStorageSize(usage.usedBytes)} / {formatStorageSize(entitlement.maxBytes)}
            </div>
            <div>
              {usage.siteCount} 个站点共用 · 剩余 {formatStorageSize(usage.remainingBytes)}
              {usage.remainingBytes === 0 && '。空间已用完，请释放空间或升级套餐。'}
            </div>
          </div>
        )}
        <SiteCloudPgTiersGrid tiers={tiers} currentTierKey={entitlement?.tierKey} />

        {entitlement && !entitlement.eligible && (
          <div className="space-y-2">
            <p className="text-caption text-muted">
              {developerView
                ? "当前为免费版（默认内置 200 MiB SQLite），升级至 Lite 及以上会员即可开通对应容量的独立云端 PostgreSQL；也可直接在对话中让 AI 帮你自助开通。"
                : "当前为免费版（默认自带 200 MiB 基础存储），升级至 Lite 及以上会员即可解锁对应容量的独立云端扩展存储。"}
            </p>
            {showUpgradeHint && (
              <Alert tone="info" density="compact">
                已为你预选 Lite 套餐；如设置窗口未自动弹出，可前往「设置 → 账户与订阅」完成升级，即可解锁 500 MiB 云端存储容量。
              </Alert>
            )}
          </div>
        )}

        <SiteCloudPgDatabaseCard
          db={db}
          canSyncQuota={overview.canSyncQuota}
          entitlement={entitlement}
          developerView={developerView}
          isEligible={isEligible}
        />
      </div>

      <SiteCloudPgDestroyModal
        open={destroyModalOpen}
        busy={busy}
        slug={slug}
        developerView={developerView}
        confirmInput={destroyConfirmInput}
        destroyErr={destroyErr}
        onConfirmInputChange={(val) => {
          setDestroyConfirmInput(val);
          if (destroyErr) setDestroyErr(null);
        }}
        onClose={closeDestroyModal}
        onSubmit={(e) => void handleDestroyConfirm(e)}
      />
    </div>
  );
}
