import { Crown, FileText, Plus, ReceiptText, Users, Wallet } from "lucide-react";
import { type FormEvent, type ComponentProps, type Ref, useId, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api";
import type {
  AuthSession,
  OrgInvoiceProfile,
  OrgInvoiceRequest,
  OrgLedgerRow,
  OrgOrder,
  OrgSubscriptionInfo,
  OrgSummary,
} from "../../lib/types";
import { cn, formatCentsYuan, formatCredits } from "../../lib/utils";
import { Alert, Badge, Button, Input, SegmentedControl, Spinner, useToast } from "../ui";
import { shortTime } from "../../lib/billingLabels";
import {
  ModuleLedgerPanel,
  ModuleOrdersPanel,
  orderPk,
  orderPurposeLabel,
  safeBigInt,
} from "./module-InvoicesHistory";
import { orgErrText } from "./orgShared";

type FinanceSection = "invoices" | "orders" | "ledger";

const SECTION_OPTIONS: { value: FinanceSection; label: string }[] = [
  { value: "invoices", label: "发票与抬头" },
  { value: "orders", label: "充值订单" },
  { value: "ledger", label: "积分流水" },
];

const INVOICE_STATUS_META: Record<
  OrgInvoiceRequest["status"],
  { label: string; tone: "info" | "success" | "danger" }
> = {
  pending: { label: "待处理", tone: "info" },
  issued: { label: "已开具", tone: "success" },
  rejected: { label: "已拒绝", tone: "danger" },
};

function reqStatusMeta(status: OrgInvoiceRequest["status"]) {
  return INVOICE_STATUS_META[status] ?? { label: "处理中", tone: "info" as const };
}

function FinanceSummaryBar({
  org,
  sub,
  planName,
  canManageBilling,
  onOpenTopup,
  onSubscribe,
  onAddSeats,
}: {
  org: OrgSummary | null;
  sub: OrgSubscriptionInfo["subscription"] | null;
  planName: string | null;
  canManageBilling: boolean;
  onOpenTopup?: () => void;
  onSubscribe?: () => void;
  onAddSeats?: () => void;
}) {
  return (
    <div className="oc-surface-card flex flex-wrap items-center justify-between gap-3 rounded-xl p-4">
      <div className="flex flex-wrap items-center gap-4">
        {org && (
          <div className="flex items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-accent size-9 rounded-lg">
              <Wallet size={16} strokeWidth={1.75} />
            </span>
            <div>
              <div className="text-caption text-faint">组织钱包余额</div>
              <div className="text-title font-semibold tabular-nums text-fg">
                {formatCredits(org.credits)}{" "}
                <span className="text-caption font-normal text-faint">积分</span>
              </div>
            </div>
          </div>
        )}
        {sub && (
          <div className="border-l border-border/70 pl-4">
            <div className="text-caption text-faint">当前企业套餐</div>
            <div className="flex flex-wrap items-center gap-1.5 text-body font-medium tabular-nums text-fg">
              <span>{planName ?? sub.planName}</span>
              <Badge tone={sub.status === "active" ? "success" : "warning"} size="sm">
                {sub.seats} 席
              </Badge>
            </div>
          </div>
        )}
      </div>

      {canManageBilling && (onOpenTopup || onSubscribe || onAddSeats) && (
        <div className="flex flex-wrap items-center gap-2">
          {onOpenTopup && (
            <Button variant="primary" size="sm" onClick={onOpenTopup}>
              <Plus size={14} /> 组织充值
            </Button>
          )}
          {onSubscribe && (
            <Button variant="secondary" size="sm" onClick={onSubscribe}>
              <Crown size={14} /> {sub ? "续费 / 变更套餐" : "订阅企业套餐"}
            </Button>
          )}
          {onAddSeats && (
            <Button variant="secondary" size="sm" onClick={onAddSeats}>
              <Users size={14} /> 扩容席位
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function sumCents(vals: string[]): string {
  let acc = 0n;
  for (const v of vals) {
    acc += safeBigInt(v);
  }
  return acc.toString();
}

/**
 * 组织财务工作区：整合钱包/套餐快捷操作 + 开票资料与合并申请开票 + 充值订单明细 + 积分账本流水。
 */
export function InvoicesTab({
  auth,
  canManageBilling = false,
  org = null,
  subInfo = null,
  onOpenTopup,
  onSubscribe,
  onAddSeats,
}: {
  auth: AuthSession;
  canManageBilling: boolean;
  org?: OrgSummary | null;
  subInfo?: OrgSubscriptionInfo | null;
  onOpenTopup?: () => void;
  onSubscribe?: () => void;
  onAddSeats?: () => void;
}) {
  const [section, setSection] = useState<FinanceSection>("invoices");
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<OrgInvoiceProfile | null>(null);
  const [orders, setOrders] = useState<OrgOrder[]>([]);
  const [ordersErr, setOrdersErr] = useState<string | null>(null);
  const [invoices, setInvoices] = useState<OrgInvoiceRequest[]>([]);
  const [invoicesErr, setInvoicesErr] = useState<string | null>(null);
  const [ledger, setLedger] = useState<OrgLedgerRow[]>([]);
  const [ledgerErr, setLedgerErr] = useState<string | null>(null);

  // 抬头表单
  const [title, setTitle] = useState("");
  const [taxId, setTaxId] = useState("");
  const [address, setAddress] = useState("");
  const [email, setEmail] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [submitting, setSubmitting] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);

  const toast = useToast();

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const ledgerPromise =
      typeof api.listOrgLedger === "function"
        ? api.listOrgLedger(auth)
        : Promise.resolve([] as OrgLedgerRow[]);

    Promise.allSettled([
      api.getOrgInvoiceProfile(auth),
      api.listOrgOrders(auth),
      api.listOrgInvoices(auth),
      ledgerPromise,
    ]).then(([pr, or, ir, lr]) => {
      if (!alive) return;
      if (pr.status === "fulfilled") {
        const p = pr.value;
        setProfile(p);
        if (p) {
          setTitle(p.title ?? "");
          setTaxId(p.tax_id ?? "");
          setAddress(p.address ?? "");
          setEmail(p.email ?? "");
        }
      }
      if (or.status === "fulfilled") {
        setOrders(or.value);
        setOrdersErr(null);
      } else {
        setOrdersErr(orgErrText(or.reason, "加载订单失败"));
      }
      if (ir.status === "fulfilled") {
        setInvoices(ir.value);
        setInvoicesErr(null);
      } else {
        setInvoicesErr(orgErrText(ir.reason, "加载开票申请失败"));
      }
      if (lr.status === "fulfilled") {
        setLedger(lr.value);
        setLedgerErr(null);
      } else {
        setLedgerErr(orgErrText(lr.reason, "加载积分流水失败"));
      }
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [auth]);

  const paidOrders = useMemo(() => orders.filter((o) => o.status === "paid"), [orders]);

  const selectedTotal = useMemo(
    () =>
      sumCents(paidOrders.filter((o) => selected.has(orderPk(o))).map((o) => o.amount_cents)),
    [paidOrders, selected],
  );

  async function reloadInvoices() {
    try {
      setInvoices(await api.listOrgInvoices(auth));
      setInvoicesErr(null);
    } catch (e) {
      setInvoicesErr(orgErrText(e, "刷新开票申请失败"));
    }
  }

  async function saveProfile(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || savingProfile) return;
    setSavingProfile(true);
    try {
      const p = await api.putOrgInvoiceProfile(auth, {
        title: title.trim(),
        tax_id: taxId.trim() || null,
        address: address.trim() || null,
        email: email.trim() || null,
      });
      setProfile(p);
      toast("发票抬头已保存", "success");
    } catch (err) {
      toast(orgErrText(err, "保存抬头失败"), "error");
    } finally {
      setSavingProfile(false);
    }
  }

  function toggleOrder(pk: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(pk)) next.delete(pk);
      else next.add(pk);
      return next;
    });
  }

  function toggleAllPaid() {
    if (selected.size === paidOrders.length) {
      setSelected(new Set<string>());
    } else {
      setSelected(new Set(paidOrders.map(orderPk)));
    }
  }

  async function submitInvoice() {
    const ids = Array.from(selected);
    if (ids.length === 0 || submitting) return;
    if (!profile?.title) {
      toast("请先保存发票抬头", "error");
      return;
    }
    setSubmitting(true);
    try {
      await api.createOrgInvoice(auth, ids);
      setSelected(new Set<string>());
      await reloadInvoices();
      toast("开票申请已提交", "success");
    } catch (e) {
      toast(orgErrText(e, "提交开票申请失败"), "error");
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
        <Spinner /> 加载财务与发票…
      </div>
    );
  }

  const sub = subInfo?.subscription ?? null;
  const plan = sub ? (subInfo?.plans.find((p) => p.code === sub.planCode) ?? null) : null;
  const showFinanceBar = Boolean(
    org || sub || (canManageBilling && (onOpenTopup || onSubscribe || onAddSeats)),
  );

  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-5">
      {/* 顶部财务概要与充值/套餐快捷操作 */}
      {showFinanceBar && (
        <FinanceSummaryBar
          org={org}
          sub={sub}
          planName={plan?.name ?? null}
          canManageBilling={canManageBilling}
          onOpenTopup={onOpenTopup}
          onSubscribe={onSubscribe}
          onAddSeats={onAddSeats}
        />
      )}

      {/* 财务分区切换 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<FinanceSection>
          aria-label="账单与发票视图"
          size="sm"
          value={section}
          onValueChange={setSection}
          options={SECTION_OPTIONS}
        />
        <span className="text-caption tabular-nums text-faint">
          {orders.length} 笔订单 · {ledger.length} 条流水 · {invoices.length} 条开票记录
        </span>
      </div>

      {section === "invoices" && (
        <div className="flex flex-col gap-4">
          {!canManageBilling && (
            <Alert tone="info" className="text-meta">
              仅组织拥有者或财务委派人可管理发票抬头与申请开票，下方为开票申请记录（只读）。
            </Alert>
          )}

          {canManageBilling && (
            <form onSubmit={saveProfile} className="oc-surface-card rounded-xl p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="oc-icon-badge size-7 rounded-md">
                    <FileText size={14} strokeWidth={1.75} />
                  </span>
                  <span className="text-section font-semibold text-fg">发票抬头</span>
                </div>
                {profile?.updated_at && (
                  <span className="text-caption tabular-nums text-faint">
                    上次更新 {shortTime(profile.updated_at)}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <InvoiceInput
                  label="发票抬头"
                  inputRef={titleInputRef}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="公司全称"
                  required
                />
                <InvoiceInput label="税号"
                  value={taxId}
                  onChange={(e) => setTaxId(e.target.value)}
                  placeholder="统一社会信用代码"
                />
                <InvoiceInput label="地址"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="开票地址（选填）"
                />
                <InvoiceInput label="接收邮箱"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="电子发票接收邮箱（选填）"
                />
              </div>
              <div className="mt-3.5 flex items-center justify-end gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={savingProfile || title.trim().length === 0}
                >
                  {savingProfile ? <Spinner size={14} /> : null}
                  保存抬头
                </Button>
              </div>
            </form>
          )}

          {canManageBilling && (
            <div className="oc-surface-card rounded-xl p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <span className="text-section font-semibold text-fg">选择已支付订单申请开票</span>
                {paidOrders.length > 0 && (
                  <div className="flex items-center gap-2">
                    <span className="oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
                      {paidOrders.length} 笔可开票
                    </span>
                    <Button variant="ghost" size="sm" onClick={toggleAllPaid}>
                      {selected.size === paidOrders.length ? "取消全选" : "全选"}
                    </Button>
                  </div>
                )}
              </div>
              {ordersErr ? (
                <Alert tone="warning" className="text-meta">
                  {ordersErr}
                </Alert>
              ) : paidOrders.length === 0 ? (
                <p className="oc-surface-recessed rounded-lg py-4 text-center text-meta text-faint">
                  暂无可开票的已支付订单。
                </p>
              ) : (
                <>
                  <ul className="flex flex-col gap-1.5">
                    {paidOrders.map((o) => {
                      const pk = orderPk(o);
                      const checked = selected.has(pk);
                      return (
                        <li key={pk}>
                          <label
                            className={cn(
                              "flex cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 transition-colors [@media(hover:none)]:min-h-11",
                              checked
                                ? "border-accent/50 bg-accent-soft"
                                : "oc-surface-card-hover border-border bg-surface hover:bg-hover/40",
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleOrder(pk)}
                              className="oc-checkbox-box size-5 shrink-0 accent-accent"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-meta font-semibold text-fg">
                                {orderPurposeLabel(o)}
                              </span>
                              <span className="block truncate text-caption tabular-nums text-faint">
                                {o.paid_at ? shortTime(o.paid_at) : shortTime(o.created_at)}
                                {o.credits ? ` · ${formatCredits(o.credits)} 积分` : ""}
                                {" · "}
                                <span className="font-mono">{o.order_no}</span>
                              </span>
                            </span>
                            <span className="shrink-0 text-body font-semibold tabular-nums text-fg">
                              {formatCentsYuan(o.amount_cents)}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="oc-surface-recessed mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5">
                    <span className="text-meta text-muted">
                      已选 <span className="font-medium tabular-nums text-fg">{selected.size}</span>{" "}
                      笔 · 合计{" "}
                      <span className="font-semibold tabular-nums text-fg">
                        {formatCentsYuan(selectedTotal)}
                      </span>
                    </span>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={submitInvoice}
                      disabled={submitting || selected.size === 0 || !profile?.title}
                    >
                      {submitting ? <Spinner size={14} /> : null}
                      申请开票
                    </Button>
                  </div>
                  {!profile?.title && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning/10 px-3 py-2 text-caption text-warning">
                      <span>请先在上方保存发票抬头后再申请开票。</span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => titleInputRef.current?.focus()}
                        data-testid="invoice-goto-profile-btn"
                      >
                        去填写抬头
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* 申请状态记录 */}
          <div className="oc-surface-card rounded-xl p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="oc-icon-badge oc-icon-badge-info size-7 rounded-md">
                  <ReceiptText size={14} strokeWidth={1.75} />
                </span>
                <span className="text-section font-semibold text-fg">开票申请</span>
              </div>
              {invoices.length > 0 && (
                <span className="oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
                  {invoices.length}
                </span>
              )}
            </div>
            {invoicesErr ? (
              <Alert tone="warning" className="text-meta">
                {invoicesErr}
              </Alert>
            ) : invoices.length === 0 ? (
              <p className="oc-surface-recessed rounded-lg py-4 text-center text-meta text-faint">
                暂无开票申请。
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {invoices.map((inv) => {
                  const sm = reqStatusMeta(inv.status);
                  return (
                    <li key={inv.id} className="oc-surface-recessed rounded-xl px-3.5 py-3">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-section font-semibold tabular-nums text-fg">
                          {formatCentsYuan(inv.amount_cents)}
                        </span>
                        <Badge tone={sm.tone} size="sm">
                          {sm.label}
                        </Badge>
                      </div>
                      <div className="mt-1 text-caption tabular-nums text-faint">
                        {inv.profile_snapshot?.title ? `${inv.profile_snapshot.title} · ` : ""}
                        {inv.order_ids.length} 笔订单 · {shortTime(inv.created_at)}
                      </div>
                      {inv.admin_note && (
                        <div className="mt-1.5 text-caption text-muted">备注：{inv.admin_note}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}

      {section === "orders" && <ModuleOrdersPanel orders={orders} ordersErr={ordersErr} />}
      {section === "ledger" && <ModuleLedgerPanel ledger={ledger} ledgerErr={ledgerErr} />}
    </div>
  );
}

function InvoiceInput({
  label,
  inputRef,
  ...props
}: ComponentProps<typeof Input> & { label: string; inputRef?: Ref<HTMLInputElement> }) {
  const id = useId();
  return (
    <label htmlFor={id} className="block">
      <span className="mb-1 block text-meta text-muted">
        {label}
        {props.required && <span className="ml-0.5 text-danger">*</span>}
      </span>
      <Input {...props} ref={inputRef} id={id} />
    </label>
  );
}
