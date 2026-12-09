import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Download,
  Inbox,
  RotateCw,
  ShoppingCart,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Modal,
  Spinner,
  useToast,
} from "../../../components/ui";
import {
  ChartCard,
  type Column,
  CopyChip,
  DataTable,
  FilterBar,
  KeyValue,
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

const ORDER_STATUSES = ["pending", "paid", "expired", "refunded", "canceled"] as const;
type OrderStatus = (typeof ORDER_STATUSES)[number];
const ORDER_STATUS_LABELS: Record<string, string> = {
  pending: "待支付",
  paid: "已支付",
  expired: "已过期",
  refunded: "已退款",
  canceled: "已取消",
};
type BadgeTone = "neutral" | "success" | "warning" | "danger" | "info" | "accent";
const ORDER_STATUS_TONE: Record<string, BadgeTone> = {
  paid: "success",
  pending: "warning",
  expired: "danger",
  refunded: "danger",
  canceled: "danger",
};
const ORDER_STATUS_DONUT_TOKEN: Record<string, string> = {
  paid: "success",
  pending: "warning",
  expired: "muted",
  refunded: "info",
  canceled: "danger",
};
const ORDER_PROVIDER_LABELS: Record<string, string> = {
  wechat_v3: "微信支付",
  hupijiao: "虎皮椒",
};
function formatOrderProvider(provider: string): string {
  return ORDER_PROVIDER_LABELS[provider] ?? provider;
}
const PAGE_SIZE = 50;

type OrderRow = {
  id: string;
  order_no: string;
  user_id: string;
  username: string | null;
  provider: string;
  provider_order: string | null;
  amount_cents: string;
  credits: string;
  status: string;
  paid_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
};
type OrderDetail = OrderRow & {
  callback_payload: unknown;
  ledger_id: string | null;
  refunded_ledger_id: string | null;
};
type OrdersResp = {
  rows: OrderRow[];
  next_before_created_at: string | null;
  next_before_id: string | null;
};
type OrdersKpi = {
  pending_overdue: number;
  pending_overdue_24h: number;
  callback_conflicts_24h: number;
  paid_24h_count: number;
  paid_24h_amount_cents: string;
};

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
function fmtDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

function OrderDetailModal({
  orderNo,
  onClose,
}: {
  orderNo: string | null;
  onClose: () => void;
}) {
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!orderNo) return;
    let alive = true;
    setLoading(true);
    setError(null);
    setOrder(null);
    (async () => {
      try {
        const data = await adminGet<{ order: OrderDetail }>(
          `/orders/${encodeURIComponent(orderNo)}`,
        );
        if (alive) setOrder(data.order);
      } catch (e) {
        if (alive) setError(apiErrorMessage(e, "请求失败"));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [orderNo]);

  const payloadText = order?.callback_payload
    ? JSON.stringify(order.callback_payload, null, 2)
    : "(无 callback,可能未到账或还在 pending)";

  return (
    <Modal
      open={orderNo !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={orderNo ? `订单 · ${orderNo}` : "订单"}
      className="max-w-xl"
    >
      {loading ? (
        <div className="flex items-center justify-center py-10">
          <Spinner />
        </div>
      ) : error ? (
        <div className="oc-callout oc-callout-danger rounded-xl px-4 py-6 text-center text-body text-danger">
          加载失败：{error}
        </div>
      ) : order ? (
        <div className="flex flex-col gap-4">
          <div className="oc-surface-card divide-y divide-border/60 rounded-xl px-4 py-1">
            <KeyValue
              label="状态"
              value={
                <Badge tone={ORDER_STATUS_TONE[order.status] ?? "neutral"}>
                  {ORDER_STATUS_LABELS[order.status] ?? order.status}
                </Badge>
              }
            />
            <KeyValue
              label="用户"
              value={
                <span>
                  {order.username ? `${order.username} ` : ""}
                  <span className="font-mono text-muted">#{order.user_id}</span>
                </span>
              }
            />
            <KeyValue
              label="支付通道"
              value={
                <span className="flex items-center justify-end gap-2">
                  <Badge tone="neutral">{formatOrderProvider(order.provider)}</Badge>
                  {order.provider_order && <CopyChip value={order.provider_order} />}
                </span>
              }
            />
            <KeyValue
              label="金额 / 积分"
              value={
                <span className="font-medium tabular-nums">
                  {fmtCents(order.amount_cents)} → {order.credits} 积分
                </span>
              }
            />
            <KeyValue label="创建时间" value={<span className="font-mono tabular-nums">{fmtDateTime(order.created_at)}</span>} />
            <KeyValue label="支付时间" value={<span className="font-mono tabular-nums">{fmtDateTime(order.paid_at)}</span>} />
            <KeyValue label="过期时间" value={<span className="font-mono tabular-nums">{fmtDateTime(order.expires_at)}</span>} />
            <KeyValue label="更新时间" value={<span className="font-mono tabular-nums">{fmtDateTime(order.updated_at)}</span>} />
            {order.ledger_id && (
              <KeyValue
                label="积分流水"
                value={
                  <span className="font-mono text-meta">
                    #{order.ledger_id}
                    {order.refunded_ledger_id ? ` · 退款 #${order.refunded_ledger_id}` : ""}
                  </span>
                }
              />
            )}
          </div>
          <div className="oc-code-shell">
            <div className="oc-code-shell-header flex items-center justify-between px-3.5 py-2">
              <span className="text-caption font-medium text-muted">callback_payload(支付方原始回调)</span>
              <span className="oc-badge-craft rounded-md bg-surface px-1.5 py-0.5 font-mono text-micro text-faint">
                JSON
              </span>
            </div>
            <pre className="max-h-72 overflow-auto p-3.5 font-mono text-caption leading-relaxed text-fg">
              {payloadText}
            </pre>
          </div>
        </div>
      ) : (
        <p className="py-6 text-center text-body text-faint">未找到该订单</p>
      )}
    </Modal>
  );
}

export default function OrdersPage() {
  const meta = getAdminPage("orders");
  const { params } = useAdminRoute();
  const toast = useToast();

  const initStatus = (ORDER_STATUSES as readonly string[]).includes(params.status ?? "")
    ? (params.status as OrderStatus)
    : "";
  const [status, setStatus] = useState<OrderStatus | "">(initStatus);
  const [userId, setUserId] = useState(params.user ?? "");
  const [dStatus, setDStatus] = useState<OrderStatus | "">(initStatus);
  const [dUser, setDUser] = useState(params.user ?? "");

  const [rows, setRows] = useState<OrderRow[]>([]);
  const [cursor, setCursor] = useState<{ createdAt: string | null; id: string | null }>({
    createdAt: null,
    id: null,
  });
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [exporting, setExporting] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [kpi, setKpi] = useState<OrdersKpi | null>(null);
  const [detailOrderNo, setDetailOrderNo] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setRows([]);
    setCursor({ createdAt: null, id: null });
    setDone(false);
    (async () => {
      try {
        const data = await adminGet<OrdersResp>("/orders", {
          limit: PAGE_SIZE,
          status,
          user_id: userId,
        });
        if (!alive) return;
        setRows(data.rows ?? []);
        setCursor({ createdAt: data.next_before_created_at, id: data.next_before_id });
        setDone(!data.next_before_created_at || !data.next_before_id);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e : new Error(String(e)));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, userId, reloadTick]);

  // KPI 独立失败,不阻塞列表。
  useEffect(() => {
    let alive = true;
    adminGet<{ kpi: OrdersKpi }>("/orders/kpi")
      .then((r) => {
        if (alive) setKpi(r.kpi ?? null);
      })
      .catch(() => {
        /* KPI 拉失败保持空 */
      });
    return () => {
      alive = false;
    };
  }, [reloadTick]);

  const loadMore = async () => {
    if (done || loadingMore || !cursor.createdAt || !cursor.id) return;
    setLoadingMore(true);
    try {
      const data = await adminGet<OrdersResp>("/orders", {
        limit: PAGE_SIZE,
        status,
        user_id: userId,
        before_created_at: cursor.createdAt,
        before_id: cursor.id,
      });
      setRows((prev) => [...prev, ...(data.rows ?? [])]);
      setCursor({ createdAt: data.next_before_created_at, id: data.next_before_id });
      setDone(!data.next_before_created_at || !data.next_before_id);
    } catch (e) {
      toast(`加载失败：${apiErrorMessage(e, "请求失败")}`, "error");
    } finally {
      setLoadingMore(false);
    }
  };

  const apply = () => {
    setStatus(dStatus);
    setUserId(dUser.trim());
  };
  const clear = () => {
    setDStatus("");
    setDUser("");
    setStatus("");
    setUserId("");
  };

  const exportCsv = async () => {
    setExporting(true);
    try {
      const csv = await adminText("/orders.csv", { status, user_id: userId });
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
      triggerCsvDownload(csv, `orders-${stamp}.csv`);
      toast("CSV 已开始下载", "success");
    } catch (e) {
      toast(`导出失败：${apiErrorMessage(e, "请求失败")}`, "error");
    } finally {
      setExporting(false);
    }
  };

  const statusAgg = useMemo(() => {
    const by = new Map<string, number>();
    for (const r of rows) by.set(r.status, (by.get(r.status) ?? 0) + 1);
    return [...by.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  }, [rows]);

  const donutRef = useRef<HTMLCanvasElement>(null);
  useChart(
    donutRef,
    (theme) =>
      donutConfig(theme, {
        labels: statusAgg.map(([k]) => ORDER_STATUS_LABELS[k] ?? k),
        data: statusAgg.map(([, v]) => v),
        colorTokens: statusAgg.map(([k]) => ORDER_STATUS_DONUT_TOKEN[k] ?? "muted"),
      }),
    [statusAgg],
  );

  const statusOptions = [
    { label: "全部状态", value: "" as const },
    ...ORDER_STATUSES.map((s) => ({ label: ORDER_STATUS_LABELS[s], value: s })),
  ];

  const columns: Column<OrderRow>[] = [
    {
      key: "order_no",
      title: "order_no",
      cellClassName: "font-mono text-meta",
      render: (r) => r.order_no,
    },
    {
      key: "user_id",
      title: "用户",
      render: (r) => (
        <span>
          {r.username ? `${r.username} ` : ""}
          <span className="font-mono text-meta text-muted">#{r.user_id}</span>
        </span>
      ),
    },
    {
      key: "provider",
      title: "支付通道",
      render: (r) => <Badge tone="neutral">{formatOrderProvider(r.provider)}</Badge>,
    },
    {
      key: "amount_cents",
      title: "金额",
      align: "right",
      cellClassName: "tabular-nums",
      render: (r) => fmtCents(r.amount_cents),
    },
    { key: "credits", title: "积分", align: "right", cellClassName: "tabular-nums text-muted", render: (r) => r.credits },
    {
      key: "status",
      title: "状态",
      render: (r) => (
        <Badge tone={ORDER_STATUS_TONE[r.status] ?? "neutral"}>
          {ORDER_STATUS_LABELS[r.status] ?? r.status}
        </Badge>
      ),
    },
    {
      key: "paid_at",
      title: "paid_at",
      cellClassName: "font-mono text-meta tabular-nums text-muted",
      render: (r) => fmtDateTime(r.paid_at),
    },
    {
      key: "created_at",
      title: "created_at",
      cellClassName: "font-mono text-meta tabular-nums text-muted",
      render: (r) => fmtDateTime(r.created_at),
    },
    {
      key: "actions",
      title: "操作",
      align: "right",
      render: (r) => (
        <Button
          variant="ghost"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            setDetailOrderNo(r.order_no);
          }}
        >
          查看
        </Button>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={ShoppingCart}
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

      <StatCardRow>
        <StatCard
          icon={Clock}
          label="24h 卡单"
          value={kpi ? kpi.pending_overdue_24h : "—"}
          hint="超时未支付"
          tone={kpi && kpi.pending_overdue_24h > 0 ? "warning" : "success"}
        />
        <StatCard
          icon={AlertCircle}
          label="累计卡单"
          value={kpi ? kpi.pending_overdue : "—"}
          hint="pending 超时"
          tone={kpi && kpi.pending_overdue > 0 ? "warning" : "success"}
        />
        <StatCard
          icon={TriangleAlert}
          label="24h 回调冲突"
          value={kpi ? kpi.callback_conflicts_24h : "—"}
          hint="需人工核对"
          tone={kpi && kpi.callback_conflicts_24h > 0 ? "danger" : "success"}
        />
        <StatCard
          icon={CheckCircle2}
          label="24h 已付"
          value={kpi ? kpi.paid_24h_count : "—"}
          hint={kpi ? fmtCents(kpi.paid_24h_amount_cents) : undefined}
          tone="success"
        />
      </StatCardRow>

      <ChartCard title="支付状态构成" hint="当前视图 · 按 status">
        {statusAgg.length === 0 ? (
          <div className="flex h-full items-center justify-center text-body text-faint">无订单</div>
        ) : (
          <canvas ref={donutRef} />
        )}
      </ChartCard>

      <div className="flex flex-col gap-3">
        <FilterBar>
          <SelectFilter
            label="状态"
            value={dStatus}
            options={statusOptions}
            onChange={(v) => setDStatus(v as OrderStatus | "")}
          />
          <Input
            value={dUser}
            onChange={(e) => setDUser(e.target.value)}
            placeholder="user_id 过滤"
            className="oc-field-control h-9 w-full font-mono sm:w-44"
            onKeyDown={(e) => {
              if (e.key === "Enter") apply();
            }}
          />
          <Button variant="primary" size="sm" onClick={apply}>
            查询
          </Button>
          <Button variant="ghost" size="sm" onClick={clear}>
            清空过滤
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
              rowKey={(r) => r.order_no}
              loading={loading}
              onRowClick={(r) => setDetailOrderNo(r.order_no)}
              emptyTitle="无订单"
              emptyHint="当前过滤条件下没有订单"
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

      <OrderDetailModal orderNo={detailOrderNo} onClose={() => setDetailOrderNo(null)} />
    </div>
  );
}
