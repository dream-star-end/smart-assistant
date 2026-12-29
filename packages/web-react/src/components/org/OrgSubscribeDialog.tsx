import { CalendarClock } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { canLeavePlanStep, clampSeats, computeSeatTotal } from "../../lib/orgBilling";
import type {
  AuthSession,
  OrgPayResult,
  OrgPlan,
  OrgSubscriptionInfo,
} from "../../lib/types";
import { cn, formatCentsYuan, formatCredits } from "../../lib/utils";
import { Alert, Badge, Button, Modal, Spinner, useConfirm } from "../ui";
import { orgErrText } from "./orgShared";
import { SeatPicker } from "./CreateOrgWizard";
import { OrgPaySuccess, OrgPayQr } from "./OrgPayQr";

export type OrgSubMode = "subscribe" | "seats";

/** 加席短周期预警门槛（天）：剩余不足 7 天时醒目提醒不延长周期。 */
export const SEATS_SHORT_PERIOD_DAYS = 7;

type Phase =
  | { kind: "form" }
  | { kind: "qr"; order: OrgPayResult; amountCents: string; note: string }
  | { kind: "done"; note: string };

function fmtCycleDate(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 计算当前计费周期距离到期还剩多少天（向上取整，最低 0；非法时间返回 null）。 */
export function computeRemainingPeriodDays(
  periodEnd?: string | null,
  now = Date.now(),
): number | null {
  if (!periodEnd) return null;
  const endMs = new Date(periodEnd).getTime();
  if (!Number.isFinite(endMs)) return null;
  const diff = endMs - now;
  if (diff <= 0) return 0;
  return Math.ceil(diff / (24 * 60 * 60 * 1000));
}

function SubscribePlanModeBody({
  plans,
  plan,
  planCode,
  currentPlanCode,
  seats,
  activeMemberCount,
  belowActiveMembers,
  onSelectPlan,
  onChangeSeats,
}: {
  plans: OrgPlan[];
  plan: OrgPlan | null;
  planCode: string | null;
  currentPlanCode: string | null;
  seats: number;
  activeMemberCount?: number;
  belowActiveMembers: boolean;
  onSelectPlan: (p: OrgPlan) => void;
  onChangeSeats: (n: number) => void;
}) {
  return (
    <>
      {plans.length === 0 ? (
        <p className="py-8 text-center text-body text-faint">暂无可用企业套餐。</p>
      ) : (
        <div role="radiogroup" aria-label="选择企业套餐" className="flex flex-col gap-2">
          {plans.map((p) => {
            const selected = p.code === planCode;
            const isCurrent = p.code === currentPlanCode;
            return (
              <button
                key={p.code}
                type="button"
                // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radiogroup plan card
                role="radio"
                onClick={() => onSelectPlan(p)}
                aria-checked={selected}
                className={cn(
                  "flex items-center justify-between gap-3 rounded-xl px-4 py-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border border-accent bg-accent-soft shadow-soft transition-colors"
                    : "oc-surface-card oc-surface-card-hover",
                )}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-title font-semibold text-fg">{p.name}</span>
                    {isCurrent && (
                      <span className="oc-badge-craft rounded-full bg-accent px-2 py-0.5 text-micro font-medium text-accent-fg">
                        当前
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-meta tabular-nums text-muted">
                    {formatCentsYuan(p.seatPriceCents)}/席·月 · 每席{" "}
                    {formatCredits(p.perSeatCredits)} 积分
                  </div>
                </div>
                <span className="oc-badge-craft shrink-0 rounded-full bg-hover px-2 py-0.5 text-caption tabular-nums text-muted">
                  最低 {p.minSeats} 席
                </span>
              </button>
            );
          })}
        </div>
      )}
      {plan && (
        <SeatPicker
          plan={plan}
          seats={seats}
          onChange={(n) => onChangeSeats(clampSeats(n, plan.minSeats))}
        />
      )}
      {belowActiveMembers && (
        <Alert
          tone="warning"
          className="text-meta"
          data-testid="org-seats-below-members-warning"
        >
          当前组织已有 {activeMemberCount} 位活跃成员，目标席位不能低于当前活跃成员数（请至少选择{" "}
          {activeMemberCount} 席）。
        </Alert>
      )}
    </>
  );
}

function AddSeatsModeBody({
  currentSub,
  plan,
  currentSeats,
  seats,
  remainingDays,
  isShortRemainingPeriod,
  onSwitchToSubscribe,
  onChangeSeats,
}: {
  currentSub: OrgSubscriptionInfo["subscription"] | null;
  plan: OrgPlan | null;
  currentSeats: number;
  seats: number;
  remainingDays: number | null;
  isShortRemainingPeriod: boolean;
  onSwitchToSubscribe: () => void;
  onChangeSeats: (n: number) => void;
}) {
  return (
    <>
      {currentSub && plan ? (
        <div
          className="oc-surface-recessed rounded-xl px-4 py-3 text-meta"
          data-testid="org-seats-cycle-summary"
        >
          <div className="flex items-center justify-between">
            <span className="text-muted">当前套餐</span>
            <span className="font-semibold text-fg">{plan.name}</span>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-faint">
            <span>当前席位</span>
            <span className="font-medium tabular-nums text-muted">{currentSeats} 席</span>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
            <span className="inline-flex items-center gap-1 text-muted">
              <CalendarClock size={13} aria-hidden="true" />
              当前计费周期到期日
            </span>
            <span className="inline-flex items-center gap-1.5 font-medium tabular-nums text-fg">
              <span>{fmtCycleDate(currentSub.periodEnd)}</span>
              {remainingDays !== null && (
                <Badge tone={isShortRemainingPeriod ? "warning" : "accent"} size="sm">
                  剩余 {remainingDays} 天
                </Badge>
              )}
            </span>
          </div>
        </div>
      ) : (
        <Alert
          tone="warning"
          className="text-meta"
          action={
            <Button
              size="sm"
              variant="primary"
              onClick={onSwitchToSubscribe}
              data-testid="org-seats-switch-to-subscribe"
            >
              订阅套餐
            </Button>
          }
        >
          未找到当前订阅信息，无法加席。请先订阅企业套餐。
        </Alert>
      )}
      {currentSub && plan && isShortRemainingPeriod && (
        <Alert
          tone="warning"
          className="text-meta"
          data-testid="org-seats-short-period-warning"
        >
          当前计费周期仅剩 {remainingDays} 天（{fmtCycleDate(currentSub.periodEnd)}{" "}
          到期）。加席不延长当前计费周期，请确认后再下单。
        </Alert>
      )}
      {plan && (
        <SeatPicker
          plan={plan}
          seats={seats}
          min={currentSeats + 1}
          onChange={(n) => onChangeSeats(clampSeats(n, currentSeats + 1))}
          label="加席至"
        />
      )}
    </>
  );
}

function resolveSubscribeDialogTitle(
  phaseKind: Phase["kind"],
  activeMode: OrgSubMode,
  hasCurrentSub: boolean,
): string {
  if (phaseKind === "done") return "支付成功";
  if (phaseKind === "qr") return "微信支付";
  if (activeMode === "seats") return "增加席位";
  return hasCurrentSub ? "续费 / 变更套餐" : "订阅企业套餐";
}

function SubscribePriceFooter({
  activeMode,
  plan,
  priced,
  seatsValid,
  seats,
  currentSeats,
  creating,
  onClose,
  onSubmit,
}: {
  activeMode: OrgSubMode;
  plan: OrgPlan | null;
  priced: { totalCents: string; totalCredits: string } | null;
  seatsValid: boolean;
  seats: number;
  currentSeats: number;
  creating: boolean;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <>
      {plan && priced && seatsValid && (
        <div className="oc-surface-recessed rounded-xl px-4 py-3">
          <div className="flex items-center justify-between text-body">
            <span className="text-muted">应付合计</span>
            <span className="text-base font-semibold tabular-nums text-fg">
              {formatCentsYuan(priced.totalCents)}
            </span>
          </div>
          <div className="mt-1 text-meta tabular-nums text-faint">
            {activeMode === "subscribe"
              ? `${seats} 席 × ${formatCentsYuan(plan.seatPriceCents)}/月 · 入池 ${formatCredits(priced.totalCredits)} 积分`
              : `+${seats - currentSeats} 席 × ${formatCentsYuan(plan.seatPriceCents)} · 入池 ${formatCredits(priced.totalCredits)} 积分`}
          </div>
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button variant="ghost" size="sm" onClick={onClose} className="text-muted">
          取消
        </Button>
        <Button variant="primary" size="sm" disabled={creating || !seatsValid} onClick={onSubmit}>
          {creating ? <Spinner size={15} /> : null}
          {activeMode === "subscribe" ? "去支付" : "确认加席"}
        </Button>
      </div>

      <p className="text-caption leading-relaxed text-faint">
        {activeMode === "subscribe"
          ? "支付后即时开通，席位积分整份入组织期内池；续费顺延一个计费周期。期内池到期清零，超额与非订阅用量由组织钱包承接。"
          : "加席按整席全价购，整份积分即时入池，当前计费周期不变。"}
      </p>
    </>
  );
}

/**
 * owner 的订阅 / 续费 / 加席弹层(两模式)。QR + 到账复用 OrgPayQr(轮询 payment/orders)。
 *   - subscribe：选档 + 席位 → 二次确认 + 活跃成员数护栏 → POST /api/org/subscribe {plan_code, seats};
 *   - seats：当前档不变，目标席位(min = 当前+1)→ 周期到期与短周期预警 → POST /api/org/seats {seats=增量}。
 */
export function OrgSubscribeDialog({
  open,
  auth,
  mode,
  subInfo,
  activeMemberCount,
  onSwitchMode,
  onClose,
  onPaid,
}: {
  open: boolean;
  auth: AuthSession;
  mode: OrgSubMode;
  /** 当前订阅 + 档列表(OrgCenter / OrgWorkspaceView 单一权威，已加载)。 */
  subInfo: OrgSubscriptionInfo | null;
  /** 当前活跃成员数（用于校验订阅/换档目标席位不低于现有活跃成员数）。 */
  activeMemberCount?: number;
  /** 可选：通知父级切换模式（如无订阅时从加席一键切到订阅套餐）。 */
  onSwitchMode?: (next: OrgSubMode) => void;
  onClose: () => void;
  /** 到账后回调：重拉订阅 + 刷新 /api/me。 */
  onPaid: () => void;
}) {
  const plans = subInfo?.plans ?? [];
  const currentSub = subInfo?.subscription ?? null;
  const currentSeats = currentSub?.seats ?? 0;

  const [activeMode, setActiveMode] = useState<OrgSubMode>(mode);
  const [planCode, setPlanCode] = useState<string | null>(null);
  const [seats, setSeats] = useState(0);
  const [creating, setCreating] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "form" });
  const [confirm, confirmEl] = useConfirm();

  useEffect(() => {
    setActiveMode(mode);
  }, [mode]);

  // 打开或切换模式时初始化选择。
  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshot subInfo on open/mode switch without resetting mid-flow
  useEffect(() => {
    if (!open) return;
    if (activeMode === "subscribe") {
      const p = plans.find((x) => x.code === currentSub?.planCode) ?? plans[0] ?? null;
      setPlanCode(p?.code ?? null);
      const minFloor = Math.max(p?.minSeats ?? 2, activeMemberCount ?? 0);
      setSeats(clampSeats(currentSeats || minFloor, p?.minSeats ?? 2));
    } else {
      setPlanCode(currentSub?.planCode ?? null);
      setSeats(currentSeats + 1); // 加席：目标总数默认 +1
    }
    setPhase({ kind: "form" });
    setErr(null);
  }, [open, activeMode]);

  const switchMode = useCallback(
    (next: OrgSubMode) => {
      setActiveMode(next);
      onSwitchMode?.(next);
    },
    [onSwitchMode],
  );

  const plan: OrgPlan | null = useMemo(
    () => plans.find((p) => p.code === planCode) ?? null,
    [plans, planCode],
  );

  const remainingDays = useMemo(
    () => computeRemainingPeriodDays(currentSub?.periodEnd),
    [currentSub?.periodEnd],
  );
  const isShortRemainingPeriod =
    remainingDays !== null && remainingDays < SEATS_SHORT_PERIOD_DAYS;

  const belowActiveMembers =
    activeMode === "subscribe" &&
    activeMemberCount != null &&
    activeMemberCount > 0 &&
    seats < activeMemberCount;

  // subscribe 计价 = 席位全额；seats 计价 = 增量席位全额(§11 加席按整席全价购)。
  const priced = useMemo(() => {
    if (!plan) return null;
    if (activeMode === "subscribe") return computeSeatTotal(plan, seats);
    const delta = Math.max(0, seats - currentSeats);
    return computeSeatTotal(plan, delta);
  }, [plan, seats, activeMode, currentSeats]);

  const seatsValid =
    activeMode === "subscribe"
      ? canLeavePlanStep(plan, seats) && !belowActiveMembers
      : !!plan && seats > currentSeats;

  const createOrder = useCallback(async () => {
    if (creating || !plan || !seatsValid) return;
    setCreating(true);
    setErr(null);
    try {
      let order: OrgPayResult;
      let note: string;
      if (activeMode === "subscribe") {
        order = await api.subscribeOrg(auth, { planCode: plan.code, seats });
        note = `${plan.name} · ${seats} 席`;
      } else {
        // seats 端点收「增量」(见 api.addOrgSeats，对齐 F);UI 用目标总数选择，发送 delta。
        const delta = seats - currentSeats;
        order = await api.addOrgSeats(auth, delta);
        note = `加席至 ${seats} 席（+${delta}）`;
      }
      const amountCents = priced?.totalCents ?? "0";
      setPhase({ kind: "qr", order, amountCents, note });
    } catch (e) {
      setErr(orgErrText(e, "发起订单失败，请稍后重试。"));
    } finally {
      setCreating(false);
    }
  }, [auth, creating, activeMode, plan, seats, seatsValid, priced, currentSeats]);

  const submit = useCallback(async () => {
    if (creating || !plan || !seatsValid || !priced) return;
    if (activeMode === "subscribe") {
      const actionTitle = currentSub
        ? currentSub.planCode === plan.code
          ? "确认续费企业套餐？"
          : "确认变更企业套餐？"
        : "确认订阅企业套餐？";
      const ok = await confirm({
        title: actionTitle,
        body: `套餐档位：${plan.name} · 席位数：${seats} 席 · 应付金额：${formatCentsYuan(priced.totalCents)}（入池 ${formatCredits(priced.totalCredits)} 积分）。支付成功后即时生效。`,
        confirmText: "确认并去支付",
        cancelText: "返回核对",
      });
      if (ok !== true) return;
    } else if (isShortRemainingPeriod) {
      const delta = seats - currentSeats;
      const ok = await confirm({
        title: "当前计费周期即将到期，确认继续加席？",
        body: `当前周期将于 ${fmtCycleDate(currentSub?.periodEnd)} 到期（仅剩 ${remainingDays} 天）。本次加席 +${delta} 席（应付 ${formatCentsYuan(priced.totalCents)}）不会延长计费周期，周期结束后期内池积分将清零。`,
        confirmText: "已知晓，继续下单",
        cancelText: "暂不加席",
        danger: true,
      });
      if (ok !== true) return;
    }
    await createOrder();
  }, [
    activeMode,
    confirm,
    createOrder,
    creating,
    currentSeats,
    currentSub,
    isShortRemainingPeriod,
    plan,
    priced,
    remainingDays,
    seats,
    seatsValid,
  ]);

  const handlePaid = useCallback(() => {
    setPhase((p) => ({ kind: "done", note: p.kind === "qr" ? p.note : "" }));
    onPaid();
  }, [onPaid]);

  const title = resolveSubscribeDialogTitle(phase.kind, activeMode, Boolean(currentSub));

  return (
    <>
      <Modal open={open} onOpenChange={(o) => !o && onClose()} title={title} className="max-w-lg">
        <div>
          {phase.kind === "form" && (
            <div className="flex flex-col gap-3">
              {err && (
                <Alert tone="warning" className="text-meta">
                  {err}
                </Alert>
              )}

              {activeMode === "subscribe" ? (
                <SubscribePlanModeBody
                  plans={plans}
                  plan={plan}
                  planCode={planCode}
                  currentPlanCode={currentSub?.planCode ?? null}
                  seats={seats}
                  activeMemberCount={activeMemberCount}
                  belowActiveMembers={belowActiveMembers}
                  onSelectPlan={(p) => {
                    setPlanCode(p.code);
                    setSeats((s) => clampSeats(s, p.minSeats));
                  }}
                  onChangeSeats={setSeats}
                />
              ) : (
                <AddSeatsModeBody
                  currentSub={currentSub}
                  plan={plan}
                  currentSeats={currentSeats}
                  seats={seats}
                  remainingDays={remainingDays}
                  isShortRemainingPeriod={isShortRemainingPeriod}
                  onSwitchToSubscribe={() => switchMode("subscribe")}
                  onChangeSeats={setSeats}
                />
              )}

              <SubscribePriceFooter
                activeMode={activeMode}
                plan={plan}
                priced={priced}
                seatsValid={seatsValid}
                seats={seats}
                currentSeats={currentSeats}
                creating={creating}
                onClose={onClose}
                onSubmit={() => void submit()}
              />
            </div>
          )}

          {phase.kind === "qr" && (
            <OrgPayQr
              auth={auth}
              order={phase.order}
              amountCents={phase.amountCents}
              note={phase.note}
              onPaid={handlePaid}
              onReorder={() => void createOrder()}
              onBack={() => setPhase({ kind: "form" })}
              backLabel="改配置"
            />
          )}

          {phase.kind === "done" && (
            <OrgPaySuccess
              title={activeMode === "subscribe" ? "订阅成功" : "加席成功"}
              subtitle="席位积分已入组织期内池，余额与席位已更新。"
              onDone={onClose}
            />
          )}
        </div>
      </Modal>
      {confirmEl}
    </>
  );
}
