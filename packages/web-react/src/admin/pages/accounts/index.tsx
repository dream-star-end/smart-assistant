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
import { useCallback, useMemo, useRef, useState } from "react";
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
import { cn } from "../../../lib/utils";
import {
  AdvancedDetailsSection,
  ChartCard,
  type Column,
  DataTable,
  FilterBar,
  PageHeader,
  SearchInput,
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
  ACCOUNT_STATUS_LABELS,
  AccountWarningChips,
  CooldownCell,
  CursorPlanCell,
  CursorPoolCell,
  GrokPlanCell,
  LastUsed,
  LifetimeCell,
  StatusBadge,
  TodayCell,
  fmtDateTime,
  isAccountCooling,
} from "./cells";
import {
  ACCOUNT_STATUSES,
  type AccountPoolSnapshot,
  type AccountRow,
  type AccountsPoolStats,
} from "./types";

const STATUS_KEY = "admin_acc_status";
const PROVIDER_KEY = "admin_acc_provider";

type ProviderSection = {
  id: string;
  title: string;
  shortLabel: string;
  desc: string;
  hiddenColumns: readonly string[];
  poolService?: string;
  keyTitle?: string;
  hideOauthExpiry?: boolean;
  boxClaude?: boolean;
  actions?: (row: AccountRow) => {
    resetQuotaClass?: boolean;
    sandSession?: boolean;
    grokUsage?: boolean;
  };
};

// Keep the provider filter, pool routing, column profile and row actions together.
// A credential-specific action is never inferred from the mere presence of usage data.
const STANDARD_HIDDEN = ["cursor_plan", "cursor_pool", "grok_plan"];
const PROVIDER_SECTIONS: readonly ProviderSection[] = [
  { id: "claude", title: "Claude", shortLabel: "Claude", desc: "Claude Code 订阅账号", hiddenColumns: STANDARD_HIDDEN },
  {
    id: "codex", title: "Codex", shortLabel: "Codex", desc: "Codex 订阅账号",
    hiddenColumns: STANDARD_HIDDEN, keyTitle: "中转 key",
  },
  {
    id: "grok", title: "Grok", shortLabel: "Grok", desc: "Grok Build 订阅账号",
    hiddenColumns: ["cursor_plan", "cursor_pool", "plan"],
    actions: () => ({ grokUsage: true }),
  },
  {
    id: "cursor", title: "Cursor(Box)", shortLabel: "Cursor", desc: "Cursor 订阅账号",
    hiddenColumns: ["grok_plan"], poolService: "box", boxClaude: true, hideOauthExpiry: true,
    actions: (row) => ({
      resetQuotaClass: row.cursor_quota_class !== "unknown",
      sandSession: row.cursor_credential_kind === "session",
    }),
  },
];
const SECTION_BY_ID = new Map(PROVIDER_SECTIONS.map((section) => [section.id, section]));
const ACCOUNT_SERVICES = new Set(PROVIDER_SECTIONS.flatMap((section) =>
  section.poolService ? [section.id, section.poolService] : [section.id],
));

const STATUS_QUICK_PILLS = [
  { value: "", label: "全部" },
  { value: "active", label: "可用" },
  { value: "cooldown", label: "冷却中" },
  { value: "issue", label: "异常或停用" },
] as const;

function quotaClassLabel(cls: AccountRow["cursor_quota_class"]): string {
  if (cls === "other_ok") return "全模型可用";
  if (cls === "cursor_only") return "仅基础模型";
  return "未观察";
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

/** The non-account members (API keys, relay keys) of an account-pool service. */
function keyMembersOf(pools: PoolsResponse | null, service: string): PoolView | null {
  const pool = pools?.pools?.find((p) => p.service === service);
  if (!pool) return null;
  // Box Claude logins have their own group (BoxClaudeSection) with routes, models and quota.
  const members = pool.members.filter((m) => m.memberKind !== "account" && m.memberKind !== "box_profile");
  if (members.length === 0 && !pool.accepts_api_keys) return null;
  return { ...pool, members };
}

function StatusQuickPills({
  status,
  onStatusChange,
}: {
  status: string;
  onStatusChange: (v: string) => void;
}) {
  return (
    <fieldset
      aria-label="状态快捷筛选"
      className="m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0"
    >
      {STATUS_QUICK_PILLS.map((pill) => {
        const active =
          pill.value === "issue"
            ? status === "issue" || status === "disabled" || status === "banned"
            : status === pill.value;
        return (
          <button
            key={pill.value || "all"}
            type="button"
            aria-pressed={active}
            onClick={() => onStatusChange(pill.value)}
            className={cn(
              "oc-btn-tactile rounded-full px-3 py-1 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
              active
                ? "oc-surface-card font-semibold text-accent"
                : "font-medium text-muted hover:bg-hover hover:text-fg",
            )}
          >
            {pill.label}
          </button>
        );
      })}
    </fieldset>
  );
}

function ProviderQuickNav({
  allProviders,
  provider,
  totalVisible,
  providerCounts,
  onProviderChange,
}: {
  allProviders: boolean;
  provider: string;
  totalVisible: number;
  providerCounts: Record<string, number>;
  onProviderChange: (v: string) => void;
}) {
  return (
    <nav aria-label="服务商快捷跳转" className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        aria-pressed={allProviders}
        onClick={() => onProviderChange("")}
        className={cn(
          "oc-btn-tactile rounded-full border px-3 py-1 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
          "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
          allProviders
            ? "border-accent/40 bg-accent-soft/60 font-semibold text-accent"
            : "border-border bg-surface/60 font-medium text-muted hover:bg-hover hover:text-fg",
        )}
      >
        全部服务商 ({totalVisible})
      </button>
      {PROVIDER_SECTIONS.map((sec) => {
        const active = provider === sec.id;
        const cnt = providerCounts[sec.id] ?? 0;
        return (
          <button
            key={sec.id}
            type="button"
            aria-pressed={active}
            onClick={() => onProviderChange(active ? "" : sec.id)}
            className={cn(
              "oc-btn-tactile rounded-full border px-3 py-1 text-meta tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
              active
                ? "border-accent/40 bg-accent-soft/60 font-semibold text-accent"
                : "border-border bg-surface/60 font-medium text-muted hover:bg-hover hover:text-fg",
            )}
          >
            {sec.shortLabel} ({cnt})
          </button>
        );
      })}
    </nav>
  );
}

export default function AccountsPage() {
  const meta = getAdminPage("pools");
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();

  const [status, setStatus] = useState<string>(() => sessionStorage.getItem(STATUS_KEY) || "");
  const [provider, setProvider] = useState<string>(() => sessionStorage.getItem(PROVIDER_KEY) || "");
  const [searchQuery, setSearchQuery] = useState("");
  const apiStatus = status === "issue" ? undefined : status || undefined;

  const { data, error, loading, refresh } = useAdminPoll<AccountsData>(
    async () => {
      const rowsP = adminGet<{ rows: AccountRow[] }>("/accounts", {
        with_stats: 1,
        limit: 500,
        status: apiStatus,
        provider: provider || undefined,
      });
      const statsP = adminGet<AccountsPoolStats>("/accounts/stats").catch(() => null);
      const snapP = adminGet<AccountPoolSnapshot>("/stats/account-pool").catch(() => null);
      // OCV5-424 merged tab: API keys, Gemini/Antigravity and Box members + the shared policy.
      const poolsP = adminGet<PoolsResponse>("/pools").catch(() => null);
      const [rowsR, stats, snapshot, pools] = await Promise.all([rowsP, statsP, snapP, poolsP]);
      return { rows: Array.isArray(rowsR.rows) ? rowsR.rows : [], stats, snapshot, pools };
    },
    { intervalMs: 30_000, deps: [apiStatus, provider] },
  );

  const rows = data?.rows ?? [];
  const stats = data?.stats ?? null;
  const snapshot = data?.snapshot ?? null;
  const pools = data?.pools ?? null;

  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const now = Date.now();
    return rows.filter((a) => {
      if (status === "issue") {
        const oauthExp = a.oauth_expires_at ? new Date(a.oauth_expires_at).getTime() : Number.NaN;
        const oauthRisk = Number.isFinite(oauthExp) && oauthExp - now < 24 * 3600 * 1000;
        const isIssue =
          a.status === "disabled" || a.status === "banned" || Boolean(a.last_error) || oauthRisk;
        if (!isIssue) return false;
      }
      if (!q) return true;
      return (
        a.label.toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q) ||
        (a.egress_proxy_pool_label ?? "").toLowerCase().includes(q)
      );
    });
  }, [rows, searchQuery, status]);

  const providerCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of visibleRows) counts[r.provider] = (counts[r.provider] ?? 0) + 1;
    return counts;
  }, [visibleRows]);

  const allProviders = !provider;
  const visibleSections = PROVIDER_SECTIONS.filter((section) => allProviders || provider === section.id);
  const activeFilterCount = (searchQuery.trim() ? 1 : 0) + (status ? 1 : 0) + (provider ? 1 : 0);
  const resetFilters = useCallback(() => {
    setSearchQuery("");
    setStatus("");
    setProvider("");
    sessionStorage.setItem(STATUS_KEY, "");
    sessionStorage.setItem(PROVIDER_KEY, "");
  }, []);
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
  const [refreshingIds, setRefreshingIds] = useState<Set<string>>(() => new Set());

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
        body: `账号：${a.label}。将清除冷却时间与最近报错记录，不会修改账号启停状态。`,
      });
      if (!ok) return;
      try {
        await adminSend("POST", `/accounts/${encodeURIComponent(a.id)}/reset-cooldown`);
        toast(`#${a.id} 冷却已释放`, "success");
        refresh();
      } catch (e) {
        toast(`释放失败：${errMsg(e)}`, "error");
      }
    },
    [confirm, toast, refresh],
  );

  const doResetQuotaClass = useCallback(
    async (a: AccountRow) => {
      const ok = await confirm({
        title: `重置 Cursor 配额分类 #${a.id}`,
        body: `账号：${a.label}。将两池学习状态从「${quotaClassLabel(a.cursor_quota_class)}」重置为「未观察」，直接放开 Opus / 其他高级模型调度。`,
      });
      if (!ok) return;
      try {
        await adminSend("PATCH", `/accounts/${encodeURIComponent(a.id)}`, {
          cursor_quota_class: "unknown",
        });
        toast(`#${a.id} 配额分类已重置为未观察`, "success");
        refresh();
      } catch (e) {
        toast(`重置失败：${errMsg(e)}`, "error");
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

  // 0262 — 立即回源刷新一行的代理会话用量(同 sweeper 路径:落库 + 重算 slot 权重)。
  const doRefreshCursorUsage = useCallback(
    async (a: AccountRow) => {
      if (refreshingIds.has(a.id)) return;
      setRefreshingIds((prev) => {
        const next = new Set(prev);
        next.add(a.id);
        return next;
      });
      try {
        await adminGet(`/accounts/${encodeURIComponent(a.id)}/cursor-usage?refresh=1`);
        toast(`#${a.id} 代理会话用量已刷新`, "success");
        refresh();
      } catch (e) {
        toast(`刷新失败：${errMsg(e)}`, "error");
      } finally {
        setRefreshingIds((prev) => {
          const next = new Set(prev);
          next.delete(a.id);
          return next;
        });
      }
    },
    [refreshingIds, toast, refresh],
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
      if (refreshingIds.has(a.id)) return;
      setRefreshingIds((prev) => {
        const next = new Set(prev);
        next.add(a.id);
        return next;
      });
      try {
        await adminGet(`/accounts/${encodeURIComponent(a.id)}/grok-usage?refresh=1`);
        toast(`#${a.id} Grok 额度已刷新`, "success");
        refresh();
      } catch (e) {
        toast(`刷新失败：${errMsg(e)}`, "error");
      } finally {
        setRefreshingIds((prev) => {
          const next = new Set(prev);
          next.delete(a.id);
          return next;
        });
      }
    },
    [refreshingIds, toast, refresh],
  );

  const columns: Column<AccountRow>[] = [
    { key: "id", title: "编号", width: 56, render: (a) => <span className="font-mono text-meta">{a.id}</span> },
    {
      key: "label",
      title: "账号名",
      render: (a) => (
        <div className="min-w-[8.5rem]">
          <span className="font-medium">{a.label}</span>
          <AccountWarningChips a={a} />
        </div>
      ),
    },
    { key: "plan", title: "订阅档", width: 68, render: (a) => a.plan || "—" },
    {
      key: "status",
      title: "状态",
      width: 96,
      render: (a) => (
        <div className="flex flex-col items-start gap-1">
          <StatusBadge status={a.status} />
          {a.cooldown_until && <CooldownCell cooldownUntil={a.cooldown_until} />}
        </div>
      ),
    },
    { key: "health", title: "健康分", width: 68, align: "right", cellClassName: "tabular-nums", render: (a) => a.health_score ?? "—" },
    {
      key: "usage_stats",
      title: "今日 / 累计",
      align: "right",
      render: (a) => (
        <div className="flex flex-col items-end gap-0.5 whitespace-nowrap leading-tight">
          <TodayCell a={a} />
          <span className="text-caption text-faint">
            累计 <LifetimeCell a={a} />
          </span>
        </div>
      ),
    },
    {
      key: "expiry",
      title: "到期时间",
      width: 148,
      render: (a) => {
        const showOauth = !SECTION_BY_ID.get(a.provider)?.hideOauthExpiry && Boolean(a.oauth_expires_at);
        const showSub = Boolean(a.subscription_end_at);
        if (!showOauth && !showSub) return <span className="text-faint">—</span>;
        return (
          <div className="flex flex-col gap-0.5 font-mono text-caption leading-tight text-muted">
            {showOauth && <span title="OAuth 到期">OAuth {fmtDateTime(a.oauth_expires_at)}</span>}
            {showSub && <span title="订阅到期">订阅 {fmtDateTime(a.subscription_end_at)}</span>}
          </div>
        );
      },
    },
    { key: "cursor_pool", title: "Cursor 池", width: 118, render: (a) => <CursorPoolCell a={a} /> },
    // 0262 — Cursor 段专用:套餐与账期 + 用量更新时间。
    {
      key: "cursor_plan",
      title: "套餐 / 账期",
      width: 112,
      render: (a) => (
        <div className="flex flex-col gap-0.5">
          <CursorPlanCell a={a} />
          {a.cursor_usage_updated_at && (
            <span className="text-caption text-faint">
              更新 <LastUsed iso={a.cursor_usage_updated_at} />
            </span>
          )}
        </div>
      ),
    },
    {
      key: "grok_plan",
      title: "订阅档",
      width: 112,
      render: (a) => (
        <div className="flex flex-col gap-0.5">
          {a.grok_subscription_tier || a.grok_credit_period_end ? <GrokPlanCell a={a} /> : <span>{a.plan || "—"}</span>}
          {a.grok_usage_updated_at && (
            <span className="text-caption text-faint">
              更新 <LastUsed iso={a.grok_usage_updated_at} />
            </span>
          )}
        </div>
      ),
    },
    // OCV5-424 merged tab: one 使用额度 column for every provider (window · used % · reset), with
    // the reason when the upstream gives nothing (no blank cells).
    { key: "quota", title: "使用额度", render: (a) => <QuotaWindowsCell quota={accountQuota(a)} /> },
    { key: "last_used", title: "最近使用", width: 100, render: (a) => <LastUsed iso={a.last_used_at} /> },
    {
      key: "egress",
      title: "出口代理",
      render: (a) => (
        <div className="flex flex-col gap-0.5 leading-tight">
          <span className="max-w-36 truncate text-meta" title={a.egress_proxy_pool_label || ""}>
            {a.egress_proxy_pool_label || "—"}
          </span>
          {a.group_id && <span className="font-mono text-caption text-faint">分组 #{a.group_id}</span>}
        </div>
      ),
    },
    {
      key: "actions",
      title: "操作",
      align: "right",
      render: (a) => {
        const cooling = isAccountCooling(a);
        const actions = SECTION_BY_ID.get(a.provider)?.actions?.(a);
        const isRefreshing = refreshingIds.has(a.id);
        return (
          <div className="flex items-center justify-end gap-1 whitespace-nowrap">
            {isRefreshing && (
              <span className="inline-flex items-center gap-1 px-1.5 text-caption text-accent">
                <RefreshCw size={12} className="animate-spin" aria-hidden="true" />
                刷新中…
              </span>
            )}
            {cooling && (
              <Button size="sm" variant="secondary" onClick={() => doReset(a)}>
                释放冷却
              </Button>
            )}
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
                {!cooling && a.cooldown_until && (
                  <DropdownMenuItem onSelect={() => doReset(a)}>释放冷却</DropdownMenuItem>
                )}
                {actions?.resetQuotaClass && (
                  <DropdownMenuItem onSelect={() => doResetQuotaClass(a)}>
                    重置配额分类（当前：{quotaClassLabel(a.cursor_quota_class)}）
                  </DropdownMenuItem>
                )}
                {actions?.sandSession && (
                  <DropdownMenuItem onSelect={() => setCursorUsageAcc({ id: a.id, label: a.label })}>
                    Cursor 额度 / 用量
                  </DropdownMenuItem>
                )}
                {actions?.sandSession && (
                  <DropdownMenuItem onSelect={() => setBoxClaudeAcc({ id: a.id, label: a.label })}>
                    Box 内的 Claude Code 账号
                  </DropdownMenuItem>
                )}
                {actions?.sandSession && (
                  <DropdownMenuItem disabled={isRefreshing} onSelect={() => void doRefreshCursorUsage(a)}>
                    {isRefreshing ? "正在刷新代理会话用量…" : "立即刷新代理会话用量"}
                  </DropdownMenuItem>
                )}
                {actions?.grokUsage && (
                  <DropdownMenuItem onSelect={() => setGrokUsageAcc({ id: a.id, label: a.label })}>
                    Grok 额度 / 用量
                  </DropdownMenuItem>
                )}
                {actions?.grokUsage && (
                  <DropdownMenuItem disabled={isRefreshing} onSelect={() => void doRefreshGrokUsage(a)}>
                    {isRefreshing ? "正在刷新 Grok 额度…" : "立即刷新 Grok 额度"}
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
        );
      },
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
          hint={stats ? `已停用 ${stats.disabled} · 已封禁 ${stats.banned}` : "加载中…"}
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

      <AdvancedDetailsSection
        title={
          snapshot
            ? `状态构成与统一调度策略 · 平均健康 ${snapshot.avg_health.toFixed(1)}/100`
            : "状态构成与统一调度策略"
        }
        hint={
          snapshot
            ? `今日成功率 ${(snapshot.today_success_rate * 100).toFixed(1)}% · 可用 ${snapshot.active} · 冷却中 ${snapshot.cooldown} · 已停用 ${snapshot.disabled} · 已封禁 ${snapshot.banned}`
            : "展开查看账号状态分布与 429 / 配额 / 认证退避调度规则"
        }
      >
        <div className="flex flex-col gap-4">
          {pools?.policy ? <PolicyNote policy={pools.policy} /> : null}
          <PoolDonut snapshot={snapshot} />
        </div>
      </AdvancedDetailsSection>

      <FilterBar activeCount={activeFilterCount} onReset={resetFilters}>
        <SearchInput
          value={searchQuery}
          onChange={setSearchQuery}
          debounceMs={0}
          placeholder="搜索账号名、编号或出口代理…"
        />
        <StatusQuickPills status={status} onStatusChange={onStatusChange} />
        <SelectFilter
          label="服务商"
          value={provider}
          onChange={onProviderChange}
          options={[
            { label: "全部", value: "" },
            ...PROVIDER_SECTIONS.map((section) => ({ label: section.title, value: section.id })),
          ]}
        />
        <SelectFilter
          label="状态"
          value={status}
          onChange={onStatusChange}
          options={[
            { label: "全部", value: "" },
            ...ACCOUNT_STATUSES.map((s) => ({ label: ACCOUNT_STATUS_LABELS[s] ?? s, value: s })),
            { label: "异常或停用", value: "issue" },
          ]}
        />
      </FilterBar>

      <ProviderQuickNav
        allProviders={allProviders}
        provider={provider}
        totalVisible={visibleRows.length}
        providerCounts={providerCounts}
        onProviderChange={onProviderChange}
      />

      {error ? (
        <div className="oc-callout oc-callout-danger rounded-xl px-4 py-6 text-center text-sm text-danger">
          加载失败:{errMsg(error)}
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {allProviders && pools?.google_flow && <FlowPoolSection view={pools.google_flow} refresh={refresh} />}
          {allProviders && audioPool && (
            <PoolSection pool={audioPool} loading={loading && !data} onAdd={setAddKeyFor} onToggle={togglePoolMember} />
          )}
          {visibleSections.map((section) => {
            const sectionRows = visibleRows.filter((row) => row.provider === section.id);
            const sectionColumns = columns.filter((c) => !section.hiddenColumns.includes(c.key));
            return (
              <section key={section.id} id={`pool-section-${section.id}`} className="flex flex-col gap-3">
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
                  emptyTitle={searchQuery.trim() || status ? `${section.title} 无匹配筛选条件的账号` : `${section.title} 暂无订阅账号`}
                />
                {(() => {
                  const keys = keyMembersOf(pools, section.poolService ?? section.id);
                  return keys ? (
                    <PoolSection
                      pool={keys}
                      loading={loading && !data}
                      onAdd={(svc) => setAddKeyFor(svc)}
                      onToggle={togglePoolMember}
                      title={section.keyTitle ?? "API key"}
                      bare
                    />
                  ) : null;
                })()}
              </section>
            );
          })}
          {visibleSections.some((section) => section.boxClaude) ? (
            <BoxClaudeSection view={data ? (pools ? pools.box_claude : null) : undefined} loading={loading && !data} />
          ) : null}
          {allProviders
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
        { label: "可用", value: snapshot.active, token: "success" },
        { label: "冷却中", value: snapshot.cooldown, token: "warning" },
        { label: "已停用", value: snapshot.disabled, token: "muted" },
        { label: "已封禁", value: snapshot.banned, token: "danger" },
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
