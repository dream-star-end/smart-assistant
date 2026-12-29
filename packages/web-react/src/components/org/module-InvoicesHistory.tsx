import { ArrowDownLeft, ArrowUpRight } from "lucide-react";
import { useMemo, useState } from "react";
import type { OrgLedgerRow, OrgOrder } from "../../lib/types";
import { cn, formatCentsYuan, formatCredits } from "../../lib/utils";
import { Alert, Badge, CopyChip } from "../ui";
import { ledgerReasonView, shortTime } from "../../lib/billingLabels";
import { TablePager, useTablePage } from "../ui/TablePager";

type OrderFilter = "all" | "paid" | "other";
type LedgerFilter = "all" | "in" | "out";

const ORDER_FILTERS: { value: OrderFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "paid", label: "已支付" },
  { value: "other", label: "待支付/其他" },
];

const LEDGER_FILTERS: { value: LedgerFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "in", label: "收入 (+)" },
  { value: "out", label: "支出 (-)" },
];

const PAGE_SIZE = 10;

export function orderPk(o: OrgOrder): string {
  const id = (o as { id?: string }).id;
  return id != null && id !== "" ? id : o.order_no;
}

export function safeBigInt(s: string): bigint {
  if (typeof s !== "string" || !/^-?\d+$/.test(s.trim())) return 0n;
  try {
    return BigInt(s.trim());
  } catch {
    return 0n;
  }
}

/** 根据订单业务类型（后端 kind 或单号前缀）返回可读业务用途主标题，不再把裸订单号当主标题。 */
export function orderPurposeLabel(o: OrgOrder): string {
  const kind = (o as OrgOrder & { kind?: string | null }).kind?.trim().toLowerCase();
  switch (kind) {
    case "topup":
      return "组织钱包充值";
    case "subscription":
      return "企业套餐订阅";
    case "upgrade":
    case "seats":
      return "企业扩容加席";
    case "provision":
      return "开通企业组织";
    case "pack":
      return "积分加量包";
    default: {
      const no = o.order_no.toUpperCase();
      if (no.includes("SEAT")) return "企业扩容加席";
      if (no.includes("SUB")) return "企业套餐订阅";
      return "组织钱包充值";
    }
  }
}

function orderStatusMeta(status: string): {
  label: string;
  tone: "success" | "warning" | "neutral" | "danger";
} {
  switch (status) {
    case "paid":
      return { label: "已支付", tone: "success" };
    case "pending":
    case "created":
      return { label: "待支付", tone: "warning" };
    case "canceled":
    case "cancelled":
    case "expired":
      return { label: "已关闭", tone: "neutral" };
    case "refunded":
      return { label: "已退款", tone: "danger" };
    default:
      return { label: "其他状态", tone: "neutral" };
  }
}

export function ModuleOrdersPanel({
  orders,
  ordersErr,
}: {
  orders: OrgOrder[];
  ordersErr: string | null;
}) {
  const [orderFilter, setOrderFilter] = useState<OrderFilter>("all");

  const filteredOrders = useMemo(() => {
    if (orderFilter === "paid") return orders.filter((o) => o.status === "paid");
    if (orderFilter === "other") return orders.filter((o) => o.status !== "paid");
    return orders;
  }, [orders, orderFilter]);

  const ordersPage = useTablePage(filteredOrders, PAGE_SIZE);

  return (
    <div className="oc-surface-card rounded-xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-section font-semibold text-fg">充值与订阅订单</span>
        {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA filter pill group */}
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="筛选订单状态">
          {ORDER_FILTERS.map((f) => {
            const active = orderFilter === f.value;
            return (
              <button
                key={f.value}
                type="button"
                aria-pressed={active}
                onClick={() => setOrderFilter(f.value)}
                className={
                  active
                    ? "rounded-full bg-accent-soft px-2.5 py-1 text-caption font-medium text-accent [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                    : "rounded-full px-2.5 py-1 text-caption text-muted hover:bg-hover [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                }
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {ordersErr ? (
        <Alert tone="warning" className="text-meta">
          {ordersErr}
        </Alert>
      ) : filteredOrders.length === 0 ? (
        <p className="oc-surface-recessed rounded-lg py-6 text-center text-meta text-faint">
          暂无符合条件的订单记录。
        </p>
      ) : (
        <>
          <ul className="flex flex-col gap-2">
            {ordersPage.pageRows.map((o) => (
              <OrderRowItem key={orderPk(o)} order={o} />
            ))}
          </ul>
          <TablePager
            page={ordersPage.page}
            pageCount={ordersPage.pageCount}
            onPageChange={ordersPage.setPage}
            label="订单"
          />
        </>
      )}
    </div>
  );
}

function OrderRowItem({ order: o }: { order: OrgOrder }) {
  const sm = orderStatusMeta(o.status);
  return (
    <li className="oc-surface-recessed flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-body font-semibold text-fg">
            {orderPurposeLabel(o)}
          </span>
          <Badge tone={sm.tone} size="sm">
            {sm.label}
          </Badge>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-caption tabular-nums text-faint">
          <CopyChip value={o.order_no} label={o.order_no} className="bg-surface" />
          <span>
            下单 {shortTime(o.created_at)}
            {o.paid_at ? ` · 支付于 ${shortTime(o.paid_at)}` : ""}
          </span>
        </div>
      </div>
      <div className="text-right tabular-nums">
        <div className="text-section font-semibold text-fg">
          {formatCentsYuan(o.amount_cents)}
        </div>
        {o.credits && (
          <div className="text-caption text-muted">
            +{formatCredits(o.credits)} 积分
          </div>
        )}
      </div>
    </li>
  );
}

export function ModuleLedgerPanel({
  ledger,
  ledgerErr,
}: {
  ledger: OrgLedgerRow[];
  ledgerErr: string | null;
}) {
  const [ledgerFilter, setLedgerFilter] = useState<LedgerFilter>("all");

  const filteredLedger = useMemo(() => {
    if (ledgerFilter === "in") return ledger.filter((r) => safeBigInt(r.delta) > 0n);
    if (ledgerFilter === "out") return ledger.filter((r) => safeBigInt(r.delta) < 0n);
    return ledger;
  }, [ledger, ledgerFilter]);

  const ledgerPage = useTablePage(filteredLedger, PAGE_SIZE);

  return (
    <div className="oc-surface-card rounded-xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-section font-semibold text-fg">积分账本流水</span>
        {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA filter pill group */}
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="筛选收支类型">
          {LEDGER_FILTERS.map((f) => {
            const active = ledgerFilter === f.value;
            return (
              <button
                key={f.value}
                type="button"
                aria-pressed={active}
                onClick={() => setLedgerFilter(f.value)}
                className={
                  active
                    ? "rounded-full bg-accent-soft px-2.5 py-1 text-caption font-medium text-accent [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                    : "rounded-full px-2.5 py-1 text-caption text-muted hover:bg-hover [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                }
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {ledgerErr ? (
        <Alert tone="warning" className="text-meta">
          {ledgerErr}
        </Alert>
      ) : filteredLedger.length === 0 ? (
        <p className="oc-surface-recessed rounded-lg py-6 text-center text-meta text-faint">
          暂无积分流水记录。
        </p>
      ) : (
        <>
          <ul className="flex flex-col gap-1.5">
            {ledgerPage.pageRows.map((row) => {
              const deltaBig = safeBigInt(row.delta);
              const isIncome = deltaBig > 0n;
              const rv = ledgerReasonView(row.reason);
              return (
                <li
                  key={row.id}
                  className="oc-surface-recessed flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "oc-icon-badge mt-0.5 size-7 shrink-0 rounded-md",
                        isIncome ? "oc-icon-badge-success" : "",
                      )}
                    >
                      {isIncome ? <ArrowDownLeft size={14} /> : <ArrowUpRight size={14} />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="truncate text-body font-medium text-fg"
                          title={rv.raw ?? undefined}
                        >
                          {rv.label}
                        </span>
                        {row.memo && (
                          <span className="truncate text-caption text-muted">{row.memo}</span>
                        )}
                      </div>
                      <div className="text-caption tabular-nums text-faint">
                        {shortTime(row.created_at)}
                      </div>
                    </div>
                  </div>
                  <div className="text-right tabular-nums">
                    <div
                      className={cn(
                        "text-body font-semibold",
                        isIncome ? "text-success" : "text-fg",
                      )}
                    >
                      {isIncome ? "+" : ""}
                      {formatCredits(row.delta)}
                    </div>
                    <div className="text-caption text-faint">
                      余 {formatCredits(row.balance_after)}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          <TablePager
            page={ledgerPage.page}
            pageCount={ledgerPage.pageCount}
            onPageChange={ledgerPage.setPage}
            label="流水"
          />
        </>
      )}
    </div>
  );
}
