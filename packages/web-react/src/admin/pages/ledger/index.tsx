import {
  ArrowDownLeft,
  ArrowUpRight,
  Download,
  Inbox,
  RotateCw,
  Scale,
  ScrollText,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, EmptyState, Input, useToast } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import {
  AdvancedDetailsSection,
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
import { adminGet, adminText, apiErrorMessage } from "../../lib/adminApi";
import { getAdminPage } from "../../routesMeta";
import { useAdminRoute } from "../../router";

// ── 权威枚举(与 vanilla admin.js:28 + 后端 LEDGER_REASONS 一致)──
const LEDGER_REASONS = [
  "topup",
  "chat",
  "agent_chat",
  "agent_subscription",
  "refund",
  "admin_adjust",
  "promotion",
] as const;
type LedgerReason = (typeof LEDGER_REASONS)[number];
const LEDGER_REASON_LABELS: Record<string, string> = {
  topup: "充值",
  chat: "对话",
  agent_chat: "Agent 对话",
  agent_subscription: "Agent 订阅",
  refund: "退款",
  admin_adjust: "管理员调整",
  promotion: "活动赠送",
};
const QUICK_REASON_PILLS: readonly { value: LedgerReason | ""; label: string }[] = [
  { value: "", label: "全部" },
  { value: "topup", label: "充值" },
  { value: "admin_adjust", label: "管理员调整" },
  { value: "refund", label: "退款" },
];
type TimePresetKey = "today" | "7d" | "30d";
const QUICK_TIME_PRESETS: readonly { key: TimePresetKey; label: string }[] = [
  { key: "today", label: "今天" },
  { key: "7d", label: "近 7 天" },
  { key: "30d", label: "近 30 天" },
];
const LEDGER_CHANNEL_LABELS: Record<string, string> = { web: "网页", wechat: "微信" };
const PAGE_SIZE = 50;

type LedgerRow = {
  id: string;
  user_id: string;
  delta: string;
  balance_after: string;
  reason: string;
  workload?: string | null;
  channel: string | null;
  model: string | null;
  memo: string | null;
  created_at: string;
};
type LedgerResp = { rows: LedgerRow[]; next_before: string | null };

type Filter = { userId: string; reason: LedgerReason | ""; from: string; to: string };

/** cents(字符串/数字)→ ¥X.XX(千分位),与 vanilla fmtCents 逐字节等价。 */
function fmtCents(cents: string | number | null | undefined): string {
  if (cents == null) return "¥0.00";
  const s = String(cents);
  if (!/^-?\d+$/.test(s)) return "¥0.00";
  const negative = s.startsWith("-");
  const digits = negative ? s.slice(1) : s;
  const padded = digits.padStart(3, "0");
  const yuan = padded.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fen = padded.slice(-2);
  return `${negative ? "-" : ""}¥${yuan}.${fen}`;
}

/** ISO → <input type=datetime-local> 的本地显示值。 */
function isoToLocal(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** datetime-local 本地值 → ISO;空/非法 → ""。 */
function localToIso(v: string): string {
  if (!v) return "";
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : "";
}
function fmtDateTime(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function presetStartIso(key: TimePresetKey): string {
  const now = new Date();
  if (key === "today") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    return start.toISOString();
  }
  const days = key === "7d" ? 7 : 30;
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

function triggerCsvDownload(text: string, filename: string): void {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function LedgerDonutChart({ entries }: { entries: Array<[string, number]> }) {
  const donutRef = useRef<HTMLCanvasElement>(null);
  useChart(
    donutRef,
    (theme) =>
      donutConfig(theme, {
        labels: entries.map(([k]) => LEDGER_REASON_LABELS[k] ?? k),
        data: entries.map(([, v]) => Number((v / 100).toFixed(2))),
      }),
    [entries],
  );
  return (
    <ChartCard title="流水构成" hint="按变动原因汇总当前视图金额占比" height={220}>
      {entries.length === 0 ? (
        <div className="flex h-full items-center justify-center text-body text-faint">无记录</div>
      ) : (
        <canvas ref={donutRef} />
      )}
    </ChartCard>
  );
}

export default function LedgerPage() {
  const meta = getAdminPage("ledger");
  const { params, navigate } = useAdminRoute();
  const toast = useToast();

  // 深链初值(#tab=ledger&user=&reason=&from=&to=)。
  const parseParams = (p: Record<string, string>): Filter => ({
    userId: p.user ?? "",
    reason: (LEDGER_REASONS as readonly string[]).includes(p.reason ?? "")
      ? (p.reason as LedgerReason)
      : "",
    from: p.from ?? "",
    to: p.to ?? "",
  });

  const initial = useRef<Filter>(parseParams(params)).current;

  // 已提交的过滤(驱动拉取);快捷胶囊与下拉即时生效，输入框支持回车或点「查询」提交。
  const [filter, setFilter] = useState<Filter>(initial);
  const [dUser, setDUser] = useState(initial.userId);
  const [dReason, setDReason] = useState<LedgerReason | "">(initial.reason);
  const [dFrom, setDFrom] = useState(isoToLocal(initial.from));
  const [dTo, setDTo] = useState(isoToLocal(initial.to));
  const [activeTimePreset, setActiveTimePreset] = useState<TimePresetKey | null>(null);

  const lastParamsKey = useRef(
    `${params.user ?? ""}|${params.reason ?? ""}|${params.from ?? ""}|${params.to ?? ""}`,
  );
  useEffect(() => {
    const nextKey = `${params.user ?? ""}|${params.reason ?? ""}|${params.from ?? ""}|${params.to ?? ""}`;
    if (nextKey === lastParamsKey.current) return;
    lastParamsKey.current = nextKey;
    const next = parseParams(params);
    setFilter(next);
    setDUser(next.userId);
    setDReason(next.reason);
    setDFrom(isoToLocal(next.from));
    setDTo(isoToLocal(next.to));
    setActiveTimePreset(null);
  }, [params]);

  const [rows, setRows] = useState<LedgerRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [exporting, setExporting] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // 提交的过滤变化(或手动刷新)→ 废弃在飞、重拉第一页。
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setRows([]);
    setCursor(null);
    setDone(false);
    (async () => {
      try {
        const data = await adminGet<LedgerResp>("/ledger", {
          limit: PAGE_SIZE,
          user_id: filter.userId,
          reason: filter.reason,
          from: filter.from,
          to: filter.to,
        });
        if (!alive) return;
        setRows(data.rows ?? []);
        setCursor(data.next_before ?? null);
        setDone(!data.next_before);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e : new Error(String(e)));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [filter, reloadTick]);

  const loadMore = async () => {
    if (done || loadingMore || !cursor) return;
    setLoadingMore(true);
    try {
      const data = await adminGet<LedgerResp>("/ledger", {
        limit: PAGE_SIZE,
        user_id: filter.userId,
        reason: filter.reason,
        from: filter.from,
        to: filter.to,
        before: cursor,
      });
      setRows((prev) => [...prev, ...(data.rows ?? [])]);
      setCursor(data.next_before ?? null);
      setDone(!data.next_before);
    } catch (e) {
      toast(`加载失败：${apiErrorMessage(e, "请求失败")}`, "error");
    } finally {
      setLoadingMore(false);
    }
  };

  const selectReason = (next: LedgerReason | "") => {
    setDReason(next);
    setFilter((prev) => ({ ...prev, userId: dUser.trim(), reason: next }));
  };

  const applyTimePreset = (key: TimePresetKey) => {
    if (activeTimePreset === key) {
      setActiveTimePreset(null);
      setDFrom("");
      setDTo("");
      setFilter((prev) => ({ ...prev, userId: dUser.trim(), from: "", to: "" }));
      return;
    }
    const fromIso = presetStartIso(key);
    setActiveTimePreset(key);
    setDFrom(isoToLocal(fromIso));
    setDTo("");
    setFilter((prev) => ({ ...prev, userId: dUser.trim(), from: fromIso, to: "" }));
  };

  const apply = () => {
    setFilter({
      userId: dUser.trim(),
      reason: dReason,
      from: localToIso(dFrom),
      to: localToIso(dTo),
    });
  };
  const clear = () => {
    setDUser("");
    setDReason("");
    setDFrom("");
    setDTo("");
    setActiveTimePreset(null);
    setFilter({ userId: "", reason: "", from: "", to: "" });
  };

  const activeFilterCount =
    Number(Boolean(filter.userId)) +
    Number(Boolean(filter.reason)) +
    Number(Boolean(filter.from || filter.to));

  const exportCsv = async () => {
    setExporting(true);
    try {
      const csv = await adminText("/ledger.csv", {
        user_id: filter.userId,
        reason: filter.reason,
        from: filter.from,
        to: filter.to,
      });
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
      triggerCsvDownload(csv, `ledger-${stamp}.csv`);
      toast("CSV 已开始下载", "success");
    } catch (e) {
      toast(`导出失败：${apiErrorMessage(e, "请求失败")}`, "error");
    } finally {
      setExporting(false);
    }
  };

  // KPI + reason donut over 已加载行(与 vanilla「当前视图」口径一致)。
  const agg = useMemo(() => {
    let totalIn = 0;
    let totalOut = 0;
    const byReason = new Map<string, number>();
    for (const r of rows) {
      const c = Number(r.delta) || 0;
      if (c >= 0) totalIn += c;
      else totalOut += -c;
      byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + Math.abs(c));
    }
    const entries = [...byReason.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    return { totalIn, totalOut, net: totalIn - totalOut, entries };
  }, [rows]);

  const reasonOptions = [
    { label: "全部原因", value: "" as const },
    ...LEDGER_REASONS.map((r) => ({ label: LEDGER_REASON_LABELS[r], value: r })),
  ];

  const columns: Column<LedgerRow>[] = [
    {
      key: "id",
      title: "编号",
      cellClassName: "whitespace-nowrap font-mono text-meta text-muted",
      render: (r) => r.id,
    },
    {
      key: "user_id",
      title: "用户",
      cellClassName: "whitespace-nowrap font-mono text-meta",
      render: (r) => (
        <button
          type="button"
          onClick={() => navigate("users", { q: r.user_id })}
          className="text-accent transition-colors hover:underline"
          title="在用户管理中查看该用户"
        >
          #{r.user_id}
        </button>
      ),
    },
    {
      key: "delta",
      title: "变动金额",
      align: "right",
      cellClassName: "whitespace-nowrap font-medium tabular-nums",
      render: (r) => (
        <span className={String(r.delta).startsWith("-") ? "text-danger" : "text-success"}>
          {String(r.delta).startsWith("-") ? fmtCents(r.delta) : `+${fmtCents(r.delta)}`}
        </span>
      ),
    },
    {
      key: "balance_after",
      title: "变动后余额",
      align: "right",
      cellClassName: "whitespace-nowrap tabular-nums text-muted",
      render: (r) => fmtCents(r.balance_after),
    },
    {
      key: "reason",
      title: "变动原因",
      cellClassName: "whitespace-nowrap",
      render: (r) => (
        <span className="inline-flex items-center gap-1">
          <Badge tone="neutral">{LEDGER_REASON_LABELS[r.reason] ?? r.reason}</Badge>
          {r.workload === "auto_dream" ? <Badge tone="neutral">记忆整理</Badge> : null}
        </span>
      ),
    },
    {
      key: "channel",
      title: "渠道",
      cellClassName: "whitespace-nowrap",
      render: (r) => {
        const label = r.channel ? LEDGER_CHANNEL_LABELS[r.channel] : null;
        return label ? (
          <Badge tone={r.channel === "wechat" ? "success" : "neutral"}>{label}</Badge>
        ) : (
          <span className="text-faint">—</span>
        );
      },
    },
    {
      key: "model",
      title: "模型",
      cellClassName: "font-mono text-meta text-muted",
      render: (r) => r.model || "—",
    },
    { key: "memo", title: "备注", render: (r) => r.memo || "—" },
    {
      key: "created_at",
      title: "时间",
      cellClassName: "whitespace-nowrap font-mono text-meta tabular-nums text-muted",
      render: (r) => fmtDateTime(r.created_at),
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={ScrollText}
        title={meta.title}
        desc={meta.desc}
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => setReloadTick((t) => t + 1)}>
              <RotateCw size={15} />
              刷新
            </Button>
            <Button variant="secondary" size="sm" onClick={exportCsv} disabled={exporting}>
              <Download size={15} />
              {exporting ? "导出中…" : "导出 CSV"}
            </Button>
          </>
        }
      />

      <StatCardRow cols={3}>
        <StatCard
          icon={ArrowDownLeft}
          label="总入账"
          value={fmtCents(agg.totalIn)}
          hint={`当前 ${rows.length} 条${done ? "" : "+"}`}
          tone="success"
          loading={loading}
        />
        <StatCard
          icon={ArrowUpRight}
          label="总扣减"
          value={fmtCents(-agg.totalOut)}
          hint="支出合计"
          tone="danger"
          loading={loading}
        />
        <StatCard
          icon={Scale}
          label="净额"
          value={fmtCents(agg.net)}
          hint="入账 − 扣减"
          tone={agg.net >= 0 ? "success" : "danger"}
          loading={loading}
        />
      </StatCardRow>

      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <fieldset
            aria-label="快捷原因筛选"
            className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
          >
            {QUICK_REASON_PILLS.map((pill) => {
              const active = filter.reason === pill.value;
              return (
                <button
                  key={pill.value || "all"}
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectReason(pill.value)}
                  className={cn(
                    "oc-btn-tactile rounded-full px-3.5 py-1.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-4",
                    active
                      ? "oc-surface-card font-semibold text-accent"
                      : "oc-surface-recessed font-medium text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  {pill.label}
                </button>
              );
            })}
          </fieldset>

          <fieldset
            aria-label="快捷时间预设"
            className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
          >
            {QUICK_TIME_PRESETS.map((preset) => {
              const active = activeTimePreset === preset.key;
              return (
                <button
                  key={preset.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => applyTimePreset(preset.key)}
                  className={cn(
                    "oc-btn-tactile rounded-full px-3 py-1.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
                    active
                      ? "oc-surface-card font-semibold text-accent"
                      : "oc-surface-recessed font-medium text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
          </fieldset>
        </div>

        <FilterBar activeCount={activeFilterCount} onReset={clear}>
          <Input
            value={dUser}
            onChange={(e) => setDUser(e.target.value)}
            placeholder="user_id 过滤"
            className="oc-field-control h-9 w-full font-mono sm:w-44"
            onKeyDown={(e) => {
              if (e.key === "Enter") apply();
            }}
          />
          <SelectFilter
            label="变动原因"
            value={dReason}
            options={reasonOptions}
            onChange={(v) => selectReason(v as LedgerReason | "")}
          />
          <label className="flex items-center gap-1.5 text-meta text-muted">
            从
            <Input
              type="datetime-local"
              value={dFrom}
              onChange={(e) => {
                setActiveTimePreset(null);
                setDFrom(e.target.value);
              }}
              className="oc-field-control h-9 w-auto tabular-nums"
            />
          </label>
          <label className="flex items-center gap-1.5 text-meta text-muted">
            至
            <Input
              type="datetime-local"
              value={dTo}
              onChange={(e) => {
                setActiveTimePreset(null);
                setDTo(e.target.value);
              }}
              className="oc-field-control h-9 w-auto tabular-nums"
            />
          </label>
          <Button variant="primary" size="sm" onClick={apply} className="max-sm:min-h-11">
            查询
          </Button>
        </FilterBar>

        {error ? (
          <div className="oc-surface-card rounded-xl">
            <EmptyState
              icon={Inbox}
              title="加载失败"
              hint={apiErrorMessage(error, "加载失败")}
              action={
                <Button variant="secondary" size="sm" onClick={() => setReloadTick((t) => t + 1)}>
                  重试
                </Button>
              }
            />
          </div>
        ) : (
          <>
            <DataTable
              columns={columns}
              rows={rows}
              rowKey={(r) => r.id}
              loading={loading}
              emptyTitle="无记录"
              emptyHint="当前过滤条件下没有流水"
            />
            {!done && rows.length > 0 && (
              <div className="flex justify-center">
                <Button variant="secondary" size="sm" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? "加载中…" : "加载更多"}
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      <AdvancedDetailsSection
        title="流水构成分布"
        hint="按变动原因汇总当前视图金额占比，按需展开"
      >
        <LedgerDonutChart entries={agg.entries} />
      </AdvancedDetailsSection>
    </div>
  );
}
