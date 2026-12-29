import { CheckCircle2, CircleSlash, Network, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Button, Switch, useConfirm, useToast } from "../../../components/ui";
import {
  type Column,
  DataTable,
  FilterBar,
  PageHeader,
  SearchInput,
  SelectFilter,
  StatCard,
  StatCardRow,
  TimeAgo,
} from "../../components";
import { ApiError, adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import { getAdminPage } from "../../routesMeta";
import { EgressProxyFormModal } from "./EgressProxyFormModal";
import { type EgressProxyRow, EGRESS_STATUSES } from "./types";

const STATUS_KEY = "admin_ep_status";
const EGRESS_STATUS_LABELS: Record<string, string> = {
  active: "可用",
  disabled: "已停用",
};

function errMsg(e: unknown): string {
  return apiErrorMessage(e, "请求失败");
}

function buildEgressProxyColumns({
  togglingId,
  toggleStatus,
  onEdit,
  onDelete,
}: {
  togglingId: string | null;
  toggleStatus: (r: EgressProxyRow) => Promise<void>;
  onEdit: (r: EgressProxyRow) => void;
  onDelete: (r: EgressProxyRow) => Promise<void>;
}): Column<EgressProxyRow>[] {
  return [
    { key: "label", title: "代理名称", render: (r) => <span className="font-medium">{r.label}</span> },
    {
      key: "url_masked",
      title: "出口地址（已遮蔽）",
      render: (r) => <span className="font-mono text-meta break-all">{r.url_masked}</span>,
    },
    {
      key: "status",
      title: "状态",
      width: 148,
      render: (r) => {
        const isActive = r.status === "active";
        return (
          <div className="inline-flex items-center gap-2 whitespace-nowrap">
            <Switch
              checked={isActive}
              disabled={togglingId === r.id}
              onCheckedChange={() => void toggleStatus(r)}
              aria-label={`切换代理 ${r.label} 状态`}
            />
            <Badge tone={isActive ? "success" : "neutral"}>
              {EGRESS_STATUS_LABELS[r.status] ?? r.status}
            </Badge>
          </div>
        );
      },
    },
    { key: "notes", title: "备注", render: (r) => r.notes || <span className="text-faint">—</span> },
    { key: "updated_at", title: "更新时间", width: 120, render: (r) => <TimeAgo value={r.updated_at} className="text-meta" /> },
    {
      key: "actions",
      title: "操作",
      align: "right",
      width: 120,
      render: (r) => (
        <div className="flex items-center justify-end gap-1">
          <Button size="sm" variant="ghost" onClick={() => onEdit(r)}>
            编辑
          </Button>
          <Button size="sm" variant="ghost" className="text-danger" onClick={() => void onDelete(r)}>
            删除
          </Button>
        </div>
      ),
    },
  ];
}

export default function EgressProxiesPage() {
  const meta = getAdminPage("egressProxies");
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();

  const [rows, setRows] = useState<EgressProxyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string>(() => sessionStorage.getItem(STATUS_KEY) || "");
  const [searchQuery, setSearchQuery] = useState("");
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  // 首载 + 手动刷新(egressProxies 不在 30s 自动轮询名单)。全量拉,客户端按 status 过滤,
  // 使 KPI / donut 口径稳定不随过滤器抖动(池总量 < 500,一次全拉安全)。
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    void adminGet<{ rows: EgressProxyRow[] }>("/egress-proxies", { limit: 500 })
      .then((d) => {
        if (alive) setRows(Array.isArray(d.rows) ? d.rows : []);
      })
      .catch((e) => {
        if (alive) setError(errMsg(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  const [formRow, setFormRow] = useState<EgressProxyRow | null | undefined>(undefined);
  // undefined = 关闭;null = 新建;row = 编辑
  const formOpen = formRow !== undefined;

  const onStatusChange = useCallback((v: string) => {
    setStatus(v);
    sessionStorage.setItem(STATUS_KEY, v);
  }, []);

  const total = rows.length;
  const activeN = rows.filter((r) => r.status === "active").length;
  const disabledN = rows.filter((r) => r.status === "disabled").length;
  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows.filter((r) => {
      if (status && r.status !== status) return false;
      if (!q) return true;
      return (
        r.label.toLowerCase().includes(q) ||
        r.url_masked.toLowerCase().includes(q) ||
        (r.notes ?? "").toLowerCase().includes(q)
      );
    });
  }, [rows, status, searchQuery]);

  const activeFilterCount = (searchQuery.trim() ? 1 : 0) + (status ? 1 : 0);
  const resetFilters = useCallback(() => {
    setSearchQuery("");
    setStatus("");
    sessionStorage.setItem(STATUS_KEY, "");
  }, []);

  const toggleStatus = useCallback(
    async (r: EgressProxyRow) => {
      const next = r.status === "active" ? "disabled" : "active";
      if (next === "disabled") {
        const ok = await confirm({
          title: `停用出口代理 ${r.label}？`,
          body: "停用后，当前在「服务池」中绑定该代理的活跃订阅账号将无法通过此线路发起上游请求，可能立即影响上游调用。请确认已迁移绑定账号或允许中断。",
          danger: true,
          confirmText: "确认停用",
        });
        if (!ok) return;
      }
      setTogglingId(r.id);
      try {
        await adminSend("PATCH", `/egress-proxies/${encodeURIComponent(r.id)}`, { status: next });
        toast(`${r.label} ${next === "active" ? "已启用" : "已停用"}`, "success");
        refresh();
      } catch (e) {
        toast(`切换状态失败：${errMsg(e)}`, "error");
      } finally {
        setTogglingId(null);
      }
    },
    [confirm, toast, refresh],
  );

  const doDelete = useCallback(
    async (r: EgressProxyRow) => {
      const ok = await confirm({
        title: `删除代理 ${r.label}`,
        body: "若仍有账号绑定该代理，后端会拒绝；请先在「服务池」页把绑定账号迁到其他代理。",
        danger: true,
        confirmText: "删除",
      });
      if (!ok) return;
      try {
        await adminSend("DELETE", `/egress-proxies/${encodeURIComponent(r.id)}`);
        toast("已删除", "success");
        refresh();
      } catch (e) {
        // 0055 — 409 PROXY_IN_USE 把 bound_account_count surface 出来。
        const bound = e instanceof ApiError ? e.issue("bound_account_count") : undefined;
        toast(`删除失败:${errMsg(e)}${bound ? `(${bound} 个账号仍绑定)` : ""}`, "error");
      }
    },
    [confirm, toast, refresh],
  );

  const columns = buildEgressProxyColumns({
    togglingId,
    toggleStatus,
    onEdit: setFormRow,
    onDelete: doDelete,
  });

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={Network}
        title={meta.title}
        desc={loading ? "加载中…" : `共 ${filtered.length} 条`}
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={refresh}>
              <RefreshCw size={15} /> 刷新
            </Button>
            <Button variant="primary" size="sm" onClick={() => setFormRow(null)}>
              <Plus size={15} /> 新建代理
            </Button>
          </>
        }
      />

      <StatCardRow cols={3}>
        <StatCard label="代理总数" value={total.toLocaleString()} icon={Network} tone="accent" loading={loading} />
        <StatCard label="可用" value={activeN.toLocaleString()} icon={CheckCircle2} tone="success" loading={loading} />
        <StatCard
          label="已停用"
          value={disabledN.toLocaleString()}
          tone={disabledN > 0 ? "warning" : "neutral"}
          icon={CircleSlash}
          loading={loading}
        />
      </StatCardRow>

      <FilterBar activeCount={activeFilterCount} onReset={resetFilters}>
        <SearchInput
          value={searchQuery}
          onChange={setSearchQuery}
          debounceMs={0}
          placeholder="搜索代理名称、地址或备注…"
        />
        <SelectFilter
          label="状态"
          value={status}
          onChange={onStatusChange}
          options={[
            { label: "全部", value: "" },
            ...EGRESS_STATUSES.map((s) => ({ label: EGRESS_STATUS_LABELS[s] ?? s, value: s })),
          ]}
        />
      </FilterBar>

      {error ? (
        <div className="oc-callout oc-callout-danger rounded-xl px-4 py-6 text-center text-sm text-danger">
          加载失败:{error}
        </div>
      ) : (
        <DataTable
          columns={columns}
          rows={filtered}
          rowKey={(r) => r.id}
          loading={loading}
          emptyTitle={activeFilterCount > 0 ? "没有匹配的出口代理" : "尚无代理"}
        />
      )}

      <EgressProxyFormModal
        open={formOpen}
        onOpenChange={(o) => !o && setFormRow(undefined)}
        row={formRow ?? undefined}
        onSaved={refresh}
      />
      {confirmEl}
    </div>
  );
}
