import {
  Activity,
  Boxes,
  CheckCircle2,
  KeyRound,
  MoreHorizontal,
  Plus,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { useCallback, useRef, useState } from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  useConfirm,
  useToast,
} from "../../../components/ui";
import {
  ChartCard,
  type Column,
  DataTable,
  FilterBar,
  PageHeader,
  SelectFilter,
  StatCard,
  StatCardRow,
  donutConfig,
  useChart,
} from "../../components";
import { adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import { useAdminPoll } from "../../lib/useAdminPoll";
import { getAdminPage } from "../../routesMeta";
import { ApiKeyFormModal, BoxClaudeSection, PolicyNote, PoolSection, QuotaWindowsCell, accountQuota, togglePath } from "../pools";
import { FlowPoolSection } from "../pools/FlowPoolSection";
import type { PoolMember, PoolView, PoolsResponse } from "../pools/types";
import { AccountFormModal } from "./AccountFormModal";
import { BoxClaudeProfilesModal } from "./BoxClaudeProfilesModal";
import { CursorUsageModal, GrokUsageModal, RecentUsersModal, RefreshHistoryModal } from "./AccountInfoModals";
import {
  AccountWarningChips,
  CooldownCell,
  CursorPlanCell,
  CursorPoolCell,
  CursorSandUsageCell,
  GrokCreditUsageCell,
  GrokPlanCell,
  LastUsed,
  LifetimeCell,
  QuotaCell,
  ResetCell,
  StatusBadge,
  TodayCell,
  fmtDateTime,
} from "./cells";
import {
  ACCOUNT_STATUSES,
  type AccountPoolSnapshot,
  type AccountRow,
  type AccountsPoolStats,
} from "./types";

const STATUS_KEY = "admin_acc_status";
const PROVIDER_KEY = "admin_acc_provider";

const PROVIDER_SECTIONS = [
  { id: "claude", title: "Claude", desc: "Claude Code 订阅账号" },
  { id: "codex", title: "Codex", desc: "Codex 订阅账号" },
  { id: "grok", title: "Grok", desc: "Grok Build 订阅账号" },
  { id: "cursor", title: "Cursor(Box)", desc: "Cursor 订阅账号" },
] as const;

/** 0262/0276 — 按 provider 段切换的列:Cursor 段隐藏 Anthropic 配额与 Grok 列,Grok 段隐藏 Sand 与 5h/7d 配额(保留 oauth_exp),其余段隐藏 Sand 与 Grok 列。 */
const CCB_ONLY_COLUMNS = new Set(["oauth_exp"]);
const CURSOR_ONLY_COLUMNS = new Set(["cursor_plan", "usage_upd", "cursor_pool"]);
const GROK_ONLY_COLUMNS = new Set(["grok_plan", "grok_usage_upd"]);

function unionSets(...sets: Array<ReadonlySet<string>>): Set<string> {
  const out = new Set<string>();
  for (const s of sets) for (const k of s) out.add(k);
  return out;
}

function hiddenColumnsForSection(sectionId: string): Set<string> {
  if (sectionId === "cursor") return unionSets(CCB_ONLY_COLUMNS, GROK_ONLY_COLUMNS);
  if (sectionId === "grok") {
    const hidden = unionSets(CCB_ONLY_COLUMNS, CURSOR_ONLY_COLUMNS);
    hidden.delete("oauth_exp");
    return hidden;
  }
  return unionSets(CURSOR_ONLY_COLUMNS, GROK_ONLY_COLUMNS);
}

function errMsg(e: unknown): string {
  return apiErrorMessage(e, "请求失败");
}

type AccountsData = {
  rows: AccountRow[];
  stats: AccountsPoolStats | null;
  snapshot: AccountPoolSnapshot | null;
  pools: PoolsResponse | null;
};

/** Account-pool services: their subscription accounts are the rows above; the pool adds keys. */
// Cursor accounts are the "box" pool on the server (Box runs on them): same rows, one group.
const ACCOUNT_SERVICES = new Set(["claude", "codex", "grok", "cursor", "box"]);
/** Pool service holding an account section's extra members. */
const POOL_SERVICE_OF: Record<string, string> = { cursor: "box" };

/** The non-account members (API keys, relay keys) of an account-pool service. */
function keyMembersOf(pools: PoolsResponse | null, service: string): PoolView | null {
  const pool = pools?.pools?.find((p) => p.service === service);
  if (!pool) return null;
  // Box Claude logins have their own group (BoxClaudeSection) with routes, models and quota.
  const members = pool.members.filter((m) => m.memberKind !== "account" && m.memberKind !== "box_profile");
  if (members.length === 0 && !pool.accepts_api_keys) return null;
  return { ...pool, members };
}

export default function AccountsPage() {
  const meta = getAdminPage("pools");
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();

  const [status, setStatus] = useState<string>(() => sessionStorage.getItem(STATUS_KEY) || "");
  const [provider, setProvider] = useState<string>(() => sessionStorage.getItem(PROVIDER_KEY) || "");

  const { data, error, loading, refresh } = useAdminPoll<AccountsData>(
    async () => {
      const rowsP = adminGet<{ rows: AccountRow[] }>("/accounts", {
        with_stats: 1,
        limit: 500,
        status: status || undefined,
        provider: provider || undefined,
      });
      const statsP = adminGet<AccountsPoolStats>("/accounts/stats").catch(() => null);
      const snapP = adminGet<AccountPoolSnapshot>("/stats/account-pool").catch(() => null);
      // OCV5-424 merged tab: API keys, Gemini/Antigravity and Box members + the shared policy.
      const poolsP = adminGet<PoolsResponse>("/pools").catch(() => null);
      const [rowsR, stats, snapshot, pools] = await Promise.all([rowsP, statsP, snapP, poolsP]);
      return { rows: Array.isArray(rowsR.rows) ? rowsR.rows : [], stats, snapshot, pools };
    },
    { intervalMs: 30_000, deps: [status, provider] },
  );

  const rows = data?.rows ?? [];
  const stats = data?.stats ?? null;
  const snapshot = data?.snapshot ?? null;
  const pools = data?.pools ?? null;
  const keyServices = (pools?.pools ?? []).filter((p) => p.accepts_api_keys).map((p) => p.service);
  const audioPool = keyMembersOf(pools, "google-audio");
  const otherPools = (pools?.pools ?? []).filter(
    (p) => p.service !== "google-audio" && !ACCOUNT_SERVICES.has(p.service) && (p.members.length > 0 || p.accepts_api_keys),
  );
  const [addKeyFor, setAddKeyFor] = useState<string | null | undefined>(undefined);

  // ── modals ──
  const [formModal, setFormModal] = useState<{ mode: "create" | "edit"; account?: AccountRow } | null>(null);
  const [historyAcc, setHistoryAcc] = useState<{ id: string; label: string } | null>(null);
  const [recentAcc, setRecentAcc] = useState<{ id: string; label: string } | null>(null);
  const [cursorUsageAcc, setCursorUsageAcc] = useState<{ id: string; label: string } | null>(null);
  const [grokUsageAcc, setGrokUsageAcc] = useState<{ id: string; label: string } | null>(null);
  const [boxClaudeAcc, setBoxClaudeAcc] = useState<{ id: string; label: string } | null>(null);

  const onStatusChange = useCallback((v: string) => {
    setStatus(v);
    sessionStorage.setItem(STATUS_KEY, v);
  }, []);
  const onProviderChange = useCallback((v: string) => {
    setProvider(v);
    sessionStorage.setItem(PROVIDER_KEY, v);
  }, []);

  const doReset = useCallback(
    async (a: AccountRow) => {
      const ok = await confirm({
        title: `释放账号冷却 #${a.id}`,
        body: `账号:${a.label}。清除 cooldown 与 last_error,不修改 status。`,
      });
      if (!ok) return;
      try {
        await adminSend("POST", `/accounts/${encodeURIComponent(a.id)}/reset-cooldown`);
        toast(`#${a.id} 冷却已释放`, "success");
        refresh();
      } catch (e) {
        toast(`释放失败:${errMsg(e)}`, "error");
      }
    },
    [confirm, toast, refresh],
  );

  const doResetQuotaClass = useCallback(
    async (a: AccountRow) => {
      const ok = await confirm({
        title: `重置 Cursor 配额分类 #${a.id}`,
        body: `账号:${a.label}。将两池学习状态从 ${a.cursor_quota_class} 重置为未观察 (unknown)，直接放开 Opus / Other Models 调度。`,
      });
      if (!ok) return;
      try {
        await adminSend("PATCH", `/accounts/${encodeURIComponent(a.id)}`, {
          cursor_quota_class: "unknown",
        });
        toast(`#${a.id} 配额分类已重置为未观察`, "success");
        refresh();
      } catch (e) {
        toast(`重置失败:${errMsg(e)}`, "error");
      }
    },
    [confirm, toast, refresh],
  );

  const doDelete = useCallback(
    async (a: AccountRow) => {
      const ok = await confirm({
        title: `删除账号 #${a.id}`,
        body: `账号:${a.label}。不可恢复;若有运行中容器仍在使用该账号,后端会拒绝。`,
        danger: true,
        confirmText: "删除",
      });
      if (!ok) return;
      try {
        await adminSend("DELETE", `/accounts/${encodeURIComponent(a.id)}`);
        toast(`#${a.id} 已删除`, "success");
        refresh();
      } catch (e) {
        toast(`删除失败:${errMsg(e)}`, "error");
      }
    },
    [confirm, toast, refresh],
  );

  // 0262 — 立即回源刷新一行的 Sand 用量(同 sweeper 路径:落库 + 重算 slot 权重)。
  const doRefreshCursorUsage = useCallback(
    async (a: AccountRow) => {
      try {
        await adminGet(`/accounts/${encodeURIComponent(a.id)}/cursor-usage?refresh=1`);
        toast(`#${a.id} Sand 用量已刷新`, "success");
        refresh();
      } catch (e) {
        toast(`刷新失败:${errMsg(e)}`, "error");
      }
    },
    [toast, refresh],
  );

  // OCV5-424 — API keys and Antigravity accounts are enabled / disabled from their pool row.
  const togglePoolMember = useCallback(
    async (m: PoolMember) => {
      const next = m.status === "disabled" ? "active" : "disabled";
      if (next === "disabled") {
        const ok = await confirm({
          title: `停用 ${m.label || m.hints.key || m.id}`,
          body: "管理员停用后调度不会再使用它,也不会自动恢复;冷却中的成员无需停用,会自动恢复。",
          danger: true,
          confirmText: "停用",
        });
        if (!ok) return;
      }
      try {
        await adminSend("PATCH", togglePath(m), { status: next });
        toast(next === "active" ? "已启用" : "已停用", "success");
        refresh();
      } catch (e) {
        toast(`操作失败:${errMsg(e)}`, "error");
      }
    },
    [confirm, toast, refresh],
  );

  // 0276 — 立即回源刷新一行的 Grok 周额度(同 grokUsageSweeper 路径)。
  const doRefreshGrokUsage = useCallback(
    async (a: AccountRow) => {
      try {
        await adminGet(`/accounts/${encodeURIComponent(a.id)}/grok-usage?refresh=1`);
        toast(`#${a.id} Grok 额度已刷新`, "success");
        refresh();
      } catch (e) {
        toast(`刷新失败:${errMsg(e)}`, "error");
      }
    },
    [toast, refresh],
  );

  const columns: Column<AccountRow>[] = [
    { key: "id", title: "id", width: 60, render: (a) => <span className="font-mono text-meta">{a.id}</span> },
    {
      key: "label",
      title: "label",
      render: (a) => (
        <div className="min-w-[9rem]">
          <span className="font-medium">{a.label}</span>
          <AccountWarningChips a={a} />
        </div>
      ),
    },
    { key: "plan", title: "plan", width: 64, render: (a) => a.plan },
    { key: "status", title: "状态", width: 90, render: (a) => <StatusBadge status={a.status} /> },
    { key: "health", title: "health", align: "right", cellClassName: "tabular-nums", render: (a) => a.health_score ?? "—" },
    { key: "today", title: "今日 / 错误率", align: "right", render: (a) => <TodayCell a={a} /> },
    { key: "lifetime", title: "累计 ok/fail", align: "right", render: (a) => <LifetimeCell a={a} /> },
    { key: "oauth_exp", title: "OAuth 到期", width: 140, render: (a) => <span className="font-mono text-meta">{fmtDateTime(a.oauth_expires_at)}</span> },
    {
      key: "sub_end",
      title: "订阅到期",
      width: 140,
      render: (a) =>
        a.subscription_end_at ? (
          <span className="font-mono text-meta">{fmtDateTime(a.subscription_end_at)}</span>
        ) : (
          <span className="text-faint">—</span>
        ),
    },
    { key: "group", title: "分组", width: 70, render: (a) => (a.group_id ? <span className="font-mono text-meta">#{a.group_id}</span> : <span className="text-faint">—</span>) },
    { key: "cursor_pool", title: "Cursor 池", width: 120, render: (a) => <CursorPoolCell a={a} /> },
    // 0262 — Cursor 段专用:Sand(Grok Bot)池已用 % / 周重置 / 套餐与账期 / 用量刷新时间。
    // CCB 段专用:Anthropic 5h/7d 滚动配额。两组列语义不同,按 provider 段切换(见 sectionColumns)。
    { key: "cursor_plan", title: "套餐 / 账期", width: 110, render: (a) => <CursorPlanCell a={a} /> },
    { key: "usage_upd", title: "用量更新", width: 100, render: (a) => <LastUsed iso={a.cursor_usage_updated_at ?? null} /> },
    { key: "grok_plan", title: "订阅档", width: 110, render: (a) => <GrokPlanCell a={a} /> },
    { key: "grok_usage_upd", title: "用量更新", width: 100, render: (a) => <LastUsed iso={a.grok_usage_updated_at ?? null} /> },
    // OCV5-424 merged tab: one 使用额度 column for every provider (window · used % · reset), with
    // the reason when the upstream gives nothing (no blank cells).
    { key: "quota", title: "使用额度", render: (a) => <QuotaWindowsCell quota={accountQuota(a)} /> },
    { key: "cooldown", title: "冷却至", align: "right", render: (a) => <CooldownCell cooldownUntil={a.cooldown_until} /> },
    { key: "last_used", title: "最近使用", width: 110, render: (a) => <LastUsed iso={a.last_used_at} /> },
    {
      key: "egress",
      title: "egress",
      render: (a) => (
        <span className="max-w-[10rem] truncate text-meta" title={a.egress_proxy_pool_label || ""}>
          {a.egress_proxy_pool_label || "—"}
        </span>
      ),
    },
    {
      key: "actions",
      title: "操作",
      align: "right",
      render: (a) => (
        <div className="flex items-center justify-end gap-1">
          <Button size="sm" variant="ghost" onClick={() => setFormModal({ mode: "edit", account: a })}>
            编辑
          </Button>
          <Button size="sm" variant="ghost" className="text-danger" onClick={() => doDelete(a)}>
            删除
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton size="sm" shape="square" aria-label="更多操作">
                <MoreHorizontal size={16} />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {a.cooldown_until && (
                <DropdownMenuItem onSelect={() => doReset(a)}>释放冷却</DropdownMenuItem>
              )}
              {a.provider === "cursor" && a.cursor_quota_class !== "unknown" && (
                <DropdownMenuItem onSelect={() => doResetQuotaClass(a)}>
                  重置配额分类 (解除 {a.cursor_quota_class})
                </DropdownMenuItem>
              )}
              {a.provider === "cursor" && a.cursor_credential_kind === "session" && (
                <DropdownMenuItem onSelect={() => setCursorUsageAcc({ id: a.id, label: a.label })}>
                  Cursor 额度 / 用量
                </DropdownMenuItem>
              )}
              {a.provider === "cursor" && a.cursor_credential_kind === "session" && (
                <DropdownMenuItem onSelect={() => setBoxClaudeAcc({ id: a.id, label: a.label })}>
                  Box 内的 Claude Code 账号
                </DropdownMenuItem>
              )}
              {a.provider === "cursor" && a.cursor_credential_kind === "session" && (
                <DropdownMenuItem onSelect={() => doRefreshCursorUsage(a)}>
                  立即刷新 Sand 用量
                </DropdownMenuItem>
              )}
              {a.provider === "grok" && (
                <DropdownMenuItem onSelect={() => setGrokUsageAcc({ id: a.id, label: a.label })}>
                  Grok 额度 / 用量
                </DropdownMenuItem>
              )}
              {a.provider === "grok" && (
                <DropdownMenuItem onSelect={() => doRefreshGrokUsage(a)}>
                  立即刷新 Grok 额度
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => setRecentAcc({ id: a.id, label: a.label })}>
                查看使用方
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setHistoryAcc({ id: a.id, label: a.label })}>
                刷新历史
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={Boxes}
        title={meta.title}
        desc={
          loading && !data
            ? "加载中…"
            : `每个服务一个池:订阅账号与 API key 共用同一套调度、冷却与自动恢复 · 订阅账号 ${rows.length} 个`
        }
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={refresh}>
              <RefreshCw size={15} /> 刷新
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setAddKeyFor(null)} disabled={keyServices.length === 0}>
              <Plus size={15} /> 添加 API key
            </Button>
            <Button variant="primary" size="sm" onClick={() => setFormModal({ mode: "create" })}>
              <Plus size={15} /> 新建订阅账号
            </Button>
          </>
        }
      />

      <StatCardRow>
        <StatCard
          label="总账号"
          value={stats ? stats.total.toLocaleString() : "—"}
          hint={stats ? `disabled ${stats.disabled} · banned ${stats.banned}` : "加载中…"}
          tone={stats && stats.banned > 0 ? "warning" : "accent"}
          icon={KeyRound}
          loading={loading && !stats}
        />
        <StatCard
          label="可用 / 冷却"
          value={stats ? `${stats.active} / ${stats.cooldown}` : "—"}
          hint={stats ? (stats.cooldown > 0 ? `有 ${stats.cooldown} 个冷却中` : "全部可用") : "加载中…"}
          tone={stats ? (stats.cooldown > 0 ? "warning" : "success") : "neutral"}
          icon={CheckCircle2}
          loading={loading && !stats}
        />
        <StatCard
          label="OAuth 过期风险"
          value={stats ? `${stats.expiring_24h} + ${stats.expired_unrefreshable}` : "—"}
          hint={
            stats
              ? `24h 内 ${stats.expiring_24h} / 待刷新 ${stats.expired_refreshable} / 已过期 ${stats.expired_unrefreshable}`
              : "加载中…"
          }
          tone={
            stats
              ? stats.expired_unrefreshable > 0
                ? "danger"
                : stats.expiring_24h > 0
                  ? "warning"
                  : "success"
              : "neutral"
          }
          icon={ShieldAlert}
          loading={loading && !stats}
        />
        <StatCard
          label="今日请求"
          value={stats ? stats.today_requests.toLocaleString() : "—"}
          hint={
            stats
              ? `错误 ${stats.today_errors}(${((stats.today_requests > 0 ? stats.today_errors / stats.today_requests : 0) * 100).toFixed(1)}%)`
              : "加载中…"
          }
          tone={
            stats
              ? (() => {
                  const r = stats.today_requests > 0 ? stats.today_errors / stats.today_requests : 0;
                  return r > 0.1 ? "danger" : r > 0.02 ? "warning" : "success";
                })()
              : "neutral"
          }
          icon={Activity}
          loading={loading && !stats}
        />
      </StatCardRow>

      {pools?.policy ? <PolicyNote policy={pools.policy} /> : null}

      <PoolDonut snapshot={snapshot} />

      <FilterBar>
        <SelectFilter
          label="provider"
          value={provider}
          onChange={onProviderChange}
          options={[
            { label: "全部", value: "" },
            { label: "Cursor", value: "cursor" },
            { label: "Claude", value: "claude" },
            { label: "Codex", value: "codex" },
            { label: "Grok", value: "grok" },
          ]}
        />
        <SelectFilter
          label="状态"
          value={status}
          onChange={onStatusChange}
          options={[
            { label: "全部", value: "" },
            ...ACCOUNT_STATUSES.map((s) => ({ label: s, value: s })),
          ]}
        />
      </FilterBar>

      {error ? (
        <div className="oc-callout oc-callout-danger rounded-xl px-4 py-6 text-center text-sm text-danger">
          加载失败:{errMsg(error)}
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {!provider && pools?.google_flow && <FlowPoolSection view={pools.google_flow} refresh={refresh} />}
          {!provider && audioPool && (
            <PoolSection pool={audioPool} loading={loading && !data} onAdd={setAddKeyFor} onToggle={togglePoolMember} />
          )}
          {PROVIDER_SECTIONS.filter((section) => !provider || provider === section.id).map((section) => {
            const sectionRows = rows.filter((row) => row.provider === section.id);
            const hidden = hiddenColumnsForSection(section.id);
            const sectionColumns = columns.filter((c) => !hidden.has(c.key));
            return (
              <section key={section.id} className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
                      <Boxes size={15} strokeWidth={1.9} />
                    </span>
                    <div>
                      <h2 className="text-title font-semibold tracking-tight text-fg">{section.title}</h2>
                      <p className="text-meta text-muted tabular-nums">{section.desc} · {sectionRows.length} 条</p>
                    </div>
                  </div>
                </div>
                <DataTable
                  columns={sectionColumns}
                  rows={sectionRows}
                  rowKey={(a) => a.id}
                  loading={loading && !data}
                  emptyTitle={`${section.title} 暂无订阅账号`}
                />
                {(() => {
                  const keys = keyMembersOf(pools, POOL_SERVICE_OF[section.id] ?? section.id);
                  return keys ? (
                    <PoolSection
                      pool={keys}
                      loading={loading && !data}
                      onAdd={(svc) => setAddKeyFor(svc)}
                      onToggle={togglePoolMember}
                      title={section.id === "codex" ? "中转 key" : "API key"}
                      bare
                    />
                  ) : null;
                })()}
              </section>
            );
          })}
          {!provider || provider === "cursor" ? (
            <BoxClaudeSection view={data ? (pools ? pools.box_claude : null) : undefined} loading={loading && !data} />
          ) : null}
          {!provider
            ? otherPools.map((p) => (
                <PoolSection
                  key={p.service}
                  pool={p}
                  loading={loading && !data}
                  onAdd={(svc) => setAddKeyFor(svc)}
                  onToggle={togglePoolMember}
                />
              ))
            : null}
        </div>
      )}

      <ApiKeyFormModal
        open={addKeyFor !== undefined}
        onOpenChange={(o) => !o && setAddKeyFor(undefined)}
        services={keyServices}
        initialService={addKeyFor ?? keyServices[0] ?? ""}
        onSaved={refresh}
      />
      <AccountFormModal
        open={formModal !== null}
        onOpenChange={(o) => !o && setFormModal(null)}
        mode={formModal?.mode ?? "create"}
        account={formModal?.account}
        onSaved={refresh}
      />
      <RefreshHistoryModal
        open={historyAcc !== null}
        onOpenChange={(o) => !o && setHistoryAcc(null)}
        accountId={historyAcc?.id ?? null}
        accountLabel={historyAcc?.label ?? ""}
      />
      <RecentUsersModal
        open={recentAcc !== null}
        onOpenChange={(o) => !o && setRecentAcc(null)}
        accountId={recentAcc?.id ?? null}
        accountLabel={recentAcc?.label ?? ""}
      />
      <CursorUsageModal
        open={cursorUsageAcc !== null}
        onOpenChange={(o) => !o && setCursorUsageAcc(null)}
        accountId={cursorUsageAcc?.id ?? null}
        accountLabel={cursorUsageAcc?.label ?? ""}
      />
      <BoxClaudeProfilesModal
        open={boxClaudeAcc !== null}
        onOpenChange={(o) => !o && setBoxClaudeAcc(null)}
        accountId={boxClaudeAcc?.id ?? null}
        accountLabel={boxClaudeAcc?.label ?? ""}
      />
      <GrokUsageModal
        open={grokUsageAcc !== null}
        onClose={() => setGrokUsageAcc(null)}
        accountId={grokUsageAcc?.id ?? null}
        label={grokUsageAcc?.label ?? ""}
      />
      {confirmEl}
    </div>
  );
}

/** 订阅账号状态构成 donut(active/cooldown/disabled/banned)+ 平均健康 / 今日成功率。 */
function PoolDonut({ snapshot }: { snapshot: AccountPoolSnapshot | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const segs = snapshot
    ? [
        { label: "可用 active", value: snapshot.active, token: "success" },
        { label: "冷却 cooldown", value: snapshot.cooldown, token: "warning" },
        { label: "停用 disabled", value: snapshot.disabled, token: "muted" },
        { label: "封禁 banned", value: snapshot.banned, token: "danger" },
      ].filter((x) => x.value > 0)
    : [];
  useChart(
    ref,
    (theme) =>
      donutConfig(theme, {
        labels: segs.map((s) => s.label),
        data: segs.map((s) => s.value),
        colorTokens: segs.map((s) => s.token),
      }),
    [segs.map((s) => `${s.label}:${s.value}`).join("|")],
  );

  const hint = snapshot
    ? `平均健康 ${snapshot.avg_health.toFixed(1)} / 100 · 今日成功率 ${(snapshot.today_success_rate * 100).toFixed(1)}%`
    : undefined;

  return (
    <ChartCard title="订阅账号状态构成" hint={hint} height={240}>
      {segs.length > 0 ? (
        <canvas ref={ref} />
      ) : (
        <div className="flex h-full items-center justify-center text-sm text-faint">
          {snapshot ? "无账号" : "加载中…"}
        </div>
      )}
    </ChartCard>
  );
}
