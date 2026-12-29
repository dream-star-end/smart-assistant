import {
  ArrowRight,
  Building2,
  CalendarClock,
  Check,
  ChevronDown,
  Copy,
  Crown,
  KeyRound,
  LogOut,
  Plus,
  ReceiptText,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChartCard, barConfig, chartNum, donutConfig, useChart } from "../charts";
import { api, apiErrorMessage } from "../../lib/api";
import { publishAuthLogout } from "../../lib/authBroadcast";
import { useDeveloperMode } from "../../lib/developerMode";
import type {
  AuthSession,
  MySubscription,
  UsageLedgerRow,
  UsageReport,
  UsageReportWindow,
  User,
} from "../../lib/types";
import { cn, formatCredits } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Progress,
  SegmentedControl,
  Skeleton,
  Spinner,
  useConfirm,
  useToast,
} from "../ui";
import { insufficientCreditsCopy } from "../../lib/chat/pure";
import { domainViews, viewSlot } from "../../hooks/domainViews";
const CreateOrgDialog = viewSlot(async () => (await domainViews().org()).CreateOrgDialog);
import { rememberSubscriptionPaid, requestSubscribeIntent } from "./SubscriptionDialog";
import {
  formatReportBucket,
  ledgerReasonLabel,
  ledgerRowView,
  REPORT_WINDOW_NOUN,
  shortTime,
} from "./labels";

/** 账单收支卡窗口（默认 30d，独立于用量 Tab 的窗口）。 */
const ACCT_WINDOWS: { value: UsageReportWindow; label: string }[] = [
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" },
];

/** 大数字符串 → BigInt（非整数/非法按 0，用于套餐进度精确计算）。 */
function bigOr0(s: string): bigint {
  try {
    return /^-?\d+$/.test(s) ? BigInt(s) : 0n;
  } catch {
    return 0n;
  }
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function userInitial(name?: string | null): string {
  const trimmed = name?.trim();
  if (!trimmed) return "U";
  return Array.from(trimmed)[0]?.toUpperCase() ?? "U";
}

const LEDGER_PAGE = 20;

/**
 * 账户与计费 Tab（Manus 2.0 极简清爽风）：
 *  - 顶部紧凑账号信息行（圆头像 + 姓名）；
 *  - 极简圆角细边白底额度总览卡（计划名 + 升级/管理主钮 + 虚线分隔积分余额与周期刷新明细）；
 *  - 下方极简键值列表（邮箱 + 一键复制、用户 ID 等宽 + 一键复制反馈、组织）；
 *  - 积分收支图与账单流水完整保留。
 */
export function AccountTab({
  auth,
  user,
  onManageSub,
  reloadKey,
  onRefreshMe,
  onOpenOrg,
  onLogout,
  onCloseSettings,
}: {
  auth: AuthSession;
  user: User | null;
  onManageSub: () => void;
  reloadKey: number;
  onRefreshMe?: () => void;
  onOpenOrg?: () => void;
  onLogout?: () => void;
  onCloseSettings?: () => void;
}) {
  const toast = useToast();
  const [confirmLogout, confirmLogoutEl] = useConfirm();
  const [rows, setRows] = useState<UsageLedgerRow[]>([]);
  const [createOrgOpen, setCreateOrgOpen] = useState(false);
  const [resetSending, setResetSending] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [resetErr, setResetErr] = useState<string | null>(null);
  const [resetCooldown, setResetCooldown] = useState(0);
  const handleOpenOrg = useCallback(() => {
    if (onOpenOrg) return onOpenOrg();
    window.history.pushState({}, "", "/org");
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, [onOpenOrg]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ledgerReloadTick, setLedgerReloadTick] = useState(0);
  const [sub, setSub] = useState<MySubscription | null>(null);
  const [subLoading, setSubLoading] = useState(true);
  const [subErr, setSubErr] = useState(false);
  const [subReloadTick, setSubReloadTick] = useState(0);

  const [developerMode] = useDeveloperMode();
  const [techDetailsOpen, setTechDetailsOpen] = useState(false);
  const showTechDetails = developerMode || techDetailsOpen;

  // 邮箱 / 用户 ID 一键复制反馈态。
  const [copiedField, setCopiedField] = useState<"email" | "id" | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (resetCooldown <= 0) return;
    const timer = window.setTimeout(() => setResetCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [resetCooldown]);

  const copyValue = useCallback(
    async (field: "email" | "id", value: string) => {
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        setCopiedField(field);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedField(null), 2000);
      } catch {
        setCopiedField(null);
        toast("复制失败，请手动选中复制", "error");
      }
    },
    [toast],
  );

  const handleRequestPasswordReset = useCallback(async () => {
    const email = user?.email?.trim();
    if (!email || resetSending || resetCooldown > 0) return;
    setResetSending(true);
    setResetErr(null);
    try {
      await api.requestPasswordReset(email);
      setResetSent(true);
      setResetCooldown(60);
      toast(`已向 ${email} 发送重置密码邮件`, "success");
    } catch (e) {
      setResetErr(apiErrorMessage(e, "发送重置密码邮件失败，请稍后重试"));
    } finally {
      setResetSending(false);
    }
  }, [user?.email, resetSending, resetCooldown, toast]);

  const handleLogoutClick = useCallback(async () => {
    const confirmed = await confirmLogout({
      title: "确认退出登录？",
      body: "退出后将清除本设备当前登录状态，下次访问需要重新登录。",
      confirmText: "退出登录",
      cancelText: "取消",
      danger: true,
    });
    if (confirmed !== true) return;
    if (onLogout) {
      onCloseSettings?.();
      onLogout();
      return;
    }
    const expectedEpoch = auth.snapshot().epoch;
    publishAuthLogout();
    if (typeof api.logout === "function") {
      void api.logout(auth);
    }
    auth.expire(expectedEpoch);
    onCloseSettings?.();
  }, [auth, confirmLogout, onCloseSettings, onLogout]);

  // 积分收支卡（窗口口径，独立于用量 Tab）。
  const [acctWindow, setAcctWindow] = useState<UsageReportWindow>("30d");
  const [report, setReport] = useState<UsageReport | null>(null);
  const [reportLoading, setReportLoading] = useState(true);
  const [reportErr, setReportErr] = useState<string | null>(null);
  const [reportReloadTick, setReportReloadTick] = useState(0);

  // 当前订阅（含双钱包余额明细）；reloadKey 变更（到账）后重拉。
  useEffect(() => {
    let alive = true;
    setSubLoading(true);
    setSubErr(false);
    api
      .getMySubscription(auth)
      .then((s) => {
        if (!alive) return;
        setSub(s);
        setSubErr(false);
        rememberSubscriptionPaid(s.paid);
      })
      .catch(() => {
        if (!alive) return;
        setSub(null);
        setSubErr(true);
      })
      .finally(() => {
        if (alive) setSubLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, reloadKey, subReloadTick]);

  // 收支报表：窗口切换 / 到账（reloadKey）/ 重试即重拉。切窗口先清 report 显 Skeleton。
  useEffect(() => {
    let alive = true;
    setReportLoading(true);
    setReportErr(null);
    setReport(null);
    api
      .getMyUsageReport(auth, acctWindow)
      .then((r) => {
        if (alive) setReport(r);
      })
      .catch((e) => {
        if (alive) setReportErr(apiErrorMessage(e, "加载收支图表失败"));
      })
      .finally(() => {
        if (alive) setReportLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, acctWindow, reloadKey, reportReloadTick]);

  const credits = user?.credits ?? null;
  const isZero = credits != null && /^-?0+$/.test(credits.trim());
  const isNegative = credits != null && credits.trim().startsWith("-");
  const low = isZero || isNegative;

  // 首屏 + reloadKey 变更：重拉第一页流水。
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .getUsage(auth, { ledgerLimit: LEDGER_PAGE })
      .then((u) => {
        if (!alive) return;
        setRows(u.ledger.rows);
        setNextBefore(u.ledger.next_before);
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载账单流水失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, reloadKey, ledgerReloadTick]);

  const loadMore = useCallback(async () => {
    if (!nextBefore || loadingMore) return;
    setLoadingMore(true);
    try {
      const u = await api.getUsage(auth, { ledgerLimit: LEDGER_PAGE, ledgerBefore: nextBefore });
      setRows((prev) => [...prev, ...u.ledger.rows]);
      setNextBefore(u.ledger.next_before);
    } catch (e) {
      setErr(apiErrorMessage(e, "加载更多失败"));
    } finally {
      setLoadingMore(false);
    }
  }, [auth, nextBefore, loadingMore]);

  const org = user?.org ?? null;
  const orgRoleLabel = org
    ? org.role === "owner"
      ? "拥有者"
      : org.role === "admin"
        ? "管理员"
        : "成员"
    : "";

  const monthlyBig = sub ? bigOr0(sub.monthlyCredits) : 0n;
  const periodRemainBig = sub ? bigOr0(sub.balance.period) : 0n;
  const showQuota = monthlyBig > 0n;
  const remainOverMonthly = showQuota && periodRemainBig > monthlyBig;
  const remainPct = showQuota
    ? Math.min(100, Math.max(0, Number((periodRemainBig * 10000n) / monthlyBig) / 100))
    : 0;

  const ledgerTrend = report?.ledger?.trend ?? [];
  const byReason = report?.ledger?.by_reason ?? [];
  const trendLabels = ledgerTrend.map((p) => formatReportBucket(p.bucket, acctWindow));
  const reasonHasData = byReason.some((r) => chartNum(r.debited) > 0);
  const trendHasData = ledgerTrend.some(
    (p) => chartNum(p.credited) > 0 || chartNum(p.debited) > 0,
  );

  const flowRef = useRef<HTMLCanvasElement>(null);
  const reasonRef = useRef<HTMLCanvasElement>(null);

  useChart(
    flowRef,
    (theme) =>
      barConfig(theme, {
        labels: trendLabels,
        series: [
          {
            label: "收入（右轴）",
            data: ledgerTrend.map((p) => chartNum(p.credited)),
            colorToken: "success",
            axis: "right",
          },
          {
            label: "支出（左轴）",
            data: ledgerTrend.map((p) => chartNum(p.debited)),
            colorToken: "danger",
          },
        ],
      }),
    [report, acctWindow],
  );
  useChart(
    reasonRef,
    (theme) =>
      donutConfig(theme, {
        labels: byReason.map((r) => ledgerReasonLabel(r.reason)),
        data: byReason.map((r) => chartNum(r.debited)),
        legend: "bottom",
      }),
    [report, acctWindow],
  );

  const displayName = user?.displayName?.trim() || "账户";

  return (
    <div className="flex max-w-3xl flex-col gap-5 px-5 py-5 md:px-7">
      {/* 1. 顶部紧凑账号信息行（Manus 2.0 图 1 质感） */}
      <div className="flex items-center gap-3.5" data-testid="account-profile-header">
        {user?.avatarUrl ? (
          <img
            src={user.avatarUrl}
            alt={displayName}
            className="size-11 shrink-0 rounded-full border border-border object-cover"
          />
        ) : (
          <span
            aria-hidden="true"
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-accent text-base font-semibold text-accent-fg"
          >
            {userInitial(user?.displayName)}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-base font-semibold tracking-tight text-fg">
              {displayName}
            </span>
            {org ? (
              <Badge tone="neutral" size="sm">
                {org.name} · {orgRoleLabel}
              </Badge>
            ) : (
              <Badge tone="neutral" size="sm">
                个人版
              </Badge>
            )}
          </div>
          {user?.email && (
            <div className="mt-0.5 truncate text-caption text-muted">{user.email}</div>
          )}
        </div>
      </div>

      {/* 2. 极简圆角细边白底额度总览卡（对标 Manus 2.0 图 1/2 额度卡） */}
      <section
        id="settings-account-quota"
        className="scroll-mt-4 rounded-xl border border-border bg-surface p-5"
        data-testid="account-quota-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {subLoading ? (
                <Skeleton className="h-7 w-28" />
              ) : subErr ? (
                <button
                  type="button"
                  className="rounded text-body font-medium text-danger outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setSubReloadTick((tick) => tick + 1)}
                >
                  套餐信息加载失败 · 重试
                </button>
              ) : (
                <span className="text-xl font-semibold tracking-tight text-fg">
                  {sub?.planName ?? "免费版"}
                </span>
              )}
              {sub?.paid && (
                <Badge tone="accent" size="sm" className="tabular-nums">
                  到期 {fmtDate(sub.periodEnd)}
                </Badge>
              )}
            </div>
          </div>
          {!low && (
            <Button variant="primary" size="sm" onClick={onManageSub} className="shrink-0 rounded-lg">
              {sub?.paid ? "套餐与加量包" : "升级套餐"}
            </Button>
          )}
        </div>

        <div className="my-4 border-t border-dashed border-border" />

        <div className="space-y-3.5">
          {/* 总积分余额行 */}
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-body font-medium text-fg">
                <Sparkles size={15} strokeWidth={1.7} className="shrink-0 text-muted" aria-hidden />
                <span>积分余额</span>
              </div>
              {sub && (
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 pl-[23px] text-meta tabular-nums text-muted">
                  <span>当期套餐（到期清零）{formatCredits(sub.balance.period)}</span>
                  <span>永久钱包（永不过期）{formatCredits(sub.balance.wallet)}</span>
                </div>
              )}
            </div>
            <div
              className={cn(
                "shrink-0 text-right font-mono text-lg font-semibold tracking-tight tabular-nums",
                low ? "text-danger" : "text-fg",
              )}
            >
              {credits != null ? formatCredits(credits) : "0"}
              <span className="ml-1 font-sans text-caption font-normal text-faint">积分</span>
            </div>
          </div>

          {/* 周期刷新额度行 */}
          {!subErr && (
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-body font-medium text-fg">
                  <CalendarClock size={15} strokeWidth={1.7} className="shrink-0 text-muted" aria-hidden />
                  <span>每月周期额度</span>
                </div>
                <div className="mt-0.5 pl-[23px] text-meta tabular-nums text-muted">
                  {subLoading ? (
                    <Skeleton className="h-3.5 w-36" />
                  ) : sub ? (
                    <>
                      每月刷新 {formatCredits(sub.monthlyCredits)} 积分
                      {sub.paid && fmtDate(sub.periodEnd) ? ` · 到期 ${fmtDate(sub.periodEnd)}` : ""}
                    </>
                  ) : null}
                </div>
              </div>
              <div className="shrink-0 text-right font-mono text-base font-semibold tabular-nums text-fg">
                {subLoading ? (
                  <Skeleton className="h-5 w-16" />
                ) : sub ? (
                  formatCredits(sub.monthlyCredits)
                ) : null}
              </div>
            </div>
          )}
        </div>

        {/* 本期套餐积分进度（仅订阅有月度额度时显示） */}
        {sub && showQuota && (
          <div className="mt-4 border-t border-border/70 pt-3.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 pb-1.5 text-meta">
              <span className="whitespace-nowrap text-muted">本期套餐积分</span>
              <span className="whitespace-nowrap font-mono font-medium tabular-nums text-fg">
                本期剩余 {formatCredits(sub.balance.period)} / {formatCredits(sub.monthlyCredits)}
              </span>
            </div>
            <Progress value={remainPct} aria-label="本期套餐积分剩余" />
            {remainOverMonthly && (
              <p className="mt-1 text-caption text-faint">含加量包积分，剩余高于月度额度。</p>
            )}
          </div>
        )}

        {/* 余额耗尽引导 */}
        {low && (
          <>
            <Alert tone="danger" className="mt-3.5 text-meta">
              {insufficientCreditsCopy(sub?.paid === true).message}
            </Alert>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  requestSubscribeIntent(sub?.paid ? "pack" : "lite");
                  onManageSub();
                }}
              >
                {sub?.paid ? <Plus size={15} strokeWidth={1.75} /> : <Crown size={15} strokeWidth={1.75} />}
                {sub?.paid ? "购买加量包" : "开通 Lite"}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  requestSubscribeIntent(sub?.paid ? "lite" : "pack");
                  onManageSub();
                }}
              >
                {sub?.paid ? <Crown size={15} strokeWidth={1.75} /> : <Plus size={15} strokeWidth={1.75} />}
                {sub?.paid ? "升级套餐" : "加量包"}
              </Button>
            </div>
          </>
        )}

        <p className="oc-surface-recessed mt-3.5 rounded-lg px-3 py-2 text-meta leading-relaxed text-muted">
          扣减顺序：按实际用量扣费，优先消耗当期套餐积分（含加量包，当期有效），用完后再扣除永久有效的钱包余额。
        </p>
      </section>

      {/* 3. 下方极简键值列表行（邮箱 / 用户 ID 一键复制 + 组织） */}
      <section className="divide-y divide-border border-y border-border" aria-label="账号信息">
        <div className="flex items-center justify-between gap-4 py-3.5">
          <div className="min-w-0">
            <div className="text-body font-medium text-fg">邮箱</div>
            <div className="mt-0.5 truncate text-meta text-muted" data-testid="account-email">
              {user?.email || "未绑定邮箱"}
            </div>
            {!user?.email && (
              <p className="mt-1 text-caption leading-relaxed text-faint">
                当前账号未绑定邮箱（通常为第三方快捷登录），暂不支持接收账单邮件或通过邮件重置密码。
              </p>
            )}
          </div>
          {user?.email && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-label="复制邮箱"
              onClick={() => void copyValue("email", user.email!)}
              className="shrink-0 gap-1.5 rounded-lg"
            >
              {copiedField === "email" ? (
                <>
                  <Check size={13} strokeWidth={2} className="text-success" />
                  已复制
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.75} />
                  复制
                </>
              )}
            </Button>
          )}
        </div>

        {user?.id && showTechDetails && (
          <div className="flex items-center justify-between gap-4 py-3.5">
            <div className="min-w-0">
              <div className="text-body font-medium text-fg">用户 ID</div>
              <div
                className="mt-0.5 truncate font-mono text-meta text-muted"
                data-testid="account-user-id"
              >
                {user.id}
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-label="复制用户 ID"
              onClick={() => void copyValue("id", user.id)}
              className="shrink-0 gap-1.5 rounded-lg"
            >
              {copiedField === "id" ? (
                <>
                  <Check size={13} strokeWidth={2} className="text-success" />
                  已复制
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.75} />
                  复制
                </>
              )}
            </Button>
          </div>
        )}

        {/* 组织行（全角色直达 /org 独立工作台） */}
        <AccountOrgRow org={org} orgRoleLabel={orgRoleLabel} onOpenOrg={handleOpenOrg} />

        {user?.id && !developerMode && (
          <div className="py-1 sm:py-2.5">
            <button
              type="button"
              data-testid="account-tech-details-toggle"
              aria-expanded={techDetailsOpen}
              onClick={() => setTechDetailsOpen((prev) => !prev)}
              className="oc-mobile-target inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-caption font-medium text-faint transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 max-sm:px-2 [@media(hover:none)]:min-h-11"
            >
              <span>{techDetailsOpen ? "收起技术明细" : "查看技术明细"}</span>
              <ChevronDown
                size={13}
                strokeWidth={1.8}
                aria-hidden
                className={cn("transition-transform", techDetailsOpen && "rotate-180")}
              />
            </button>
          </div>
        )}
      </section>

      {/* 3.5 账号与安全（重置密码邮件 + 退出登录） */}
      <AccountSecuritySection
        email={user?.email}
        resetSending={resetSending}
        resetSent={resetSent}
        resetErr={resetErr}
        resetCooldown={resetCooldown}
        onRequestPasswordReset={() => void handleRequestPasswordReset()}
        onLogoutClick={() => void handleLogoutClick()}
      />

      {/* 4. 积分收支（窗口口径图表，独立于用量 Tab） */}
      <section className="rounded-xl border border-border bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
          <div className="flex items-center gap-2">
            <TrendingUp size={15} strokeWidth={1.75} className="text-muted" aria-hidden />
            <div className="text-section font-semibold text-fg">积分收支</div>
          </div>
          <SegmentedControl<UsageReportWindow>
            aria-label="收支统计窗口"
            size="sm"
            value={acctWindow}
            onValueChange={setAcctWindow}
            options={ACCT_WINDOWS}
            className="[@media(hover:none)]:[&_button]:min-w-11"
          />
        </div>
        <div className="pb-2 text-caption font-medium uppercase tracking-wide text-faint">
          近 {REPORT_WINDOW_NOUN[acctWindow]}
        </div>
        {reportLoading ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Skeleton className="h-[200px] rounded-xl" />
            <Skeleton className="h-[200px] rounded-xl" />
          </div>
        ) : reportErr ? (
          <>
            <Alert tone="danger" className="text-meta">
              {reportErr}
            </Alert>
            <Button
              size="sm"
              variant="secondary"
              className="mt-2"
              aria-label="重试收支图表"
              onClick={() => setReportReloadTick((t) => t + 1)}
            >
              重试
            </Button>
          </>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <ChartCard
              title="收支趋势"
              hint="充值/赠送为收入（右轴），扣费为支出（左轴）"
              height={200}
              ariaLabel={`收支趋势，近 ${REPORT_WINDOW_NOUN[acctWindow]}`}
              dataTable={{
                columns: ["时间", "收入积分", "支出积分"],
                rows: ledgerTrend.map((point, index) => [
                  trendLabels[index],
                  formatCredits(point.credited),
                  formatCredits(point.debited),
                ]),
                emptyText: "该时段暂无收支记录。",
              }}
            >
              {trendHasData ? (
                <canvas ref={flowRef} />
              ) : (
                <div className="flex h-full items-center justify-center text-meta text-faint">
                  该时段暂无收支记录。
                </div>
              )}
            </ChartCard>
            <ChartCard
              title="支出构成"
              hint="按扣费类型"
              height={200}
              ariaLabel={`支出构成，近 ${REPORT_WINDOW_NOUN[acctWindow]}`}
              dataTable={{
                columns: ["类型", "支出积分"],
                rows: byReason.map((reason) => [
                  ledgerReasonLabel(reason.reason),
                  formatCredits(reason.debited),
                ]),
                emptyText: "该时段暂无支出。",
              }}
            >
              {reasonHasData ? (
                <canvas ref={reasonRef} />
              ) : (
                <div className="flex h-full items-center justify-center text-meta text-faint">
                  该时段暂无支出。
                </div>
              )}
            </ChartCard>
          </div>
        )}
      </section>

      {/* 5. 账单流水 */}
      <AccountLedgerSection
        err={err}
        loading={loading}
        rows={rows}
        nextBefore={nextBefore}
        loadingMore={loadingMore}
        onRetry={() => setLedgerReloadTick((tick) => tick + 1)}
        onLoadMore={loadMore}
      />

      <CreateOrgDialog
        open={createOrgOpen}
        auth={auth}
        onClose={() => setCreateOrgOpen(false)}
        onCreated={() => {
          setCreateOrgOpen(false);
          onRefreshMe?.();
        }}
      />
      {confirmLogoutEl}
    </div>
  );
}

function AccountOrgRow({
  org,
  orgRoleLabel,
  onOpenOrg,
}: {
  org: User["org"] | null;
  orgRoleLabel: string;
  onOpenOrg: () => void;
}) {
  return (
    <div id="settings-account-org" className="scroll-mt-4 py-3.5" data-testid="account-org-row">
      {org ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-body font-medium text-fg">我的组织</span>
              <span className="text-meta font-semibold text-fg">{org.name}</span>
              <Badge tone="neutral" size="sm">
                {orgRoleLabel}
              </Badge>
              {org.billing_delegate && (
                <Badge tone="accent" size="sm">
                  财务委派
                </Badge>
              )}
            </div>
            {org.status === "suspended" ? (
              <Alert tone="warning" className="mt-2 text-meta">
                该组织已被暂停，组织钱包与共享技能暂不可用。
              </Alert>
            ) : (
              <p className="mt-1 text-caption text-faint">
                {org.billing_enabled
                  ? "你的对话用量可由组织钱包统一结算。"
                  : "该组织未对你开启统一结算，用量按个人账户计费。"}
              </p>
            )}
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="account-open-org-btn"
            onClick={onOpenOrg}
            className="shrink-0 gap-1.5 rounded-lg"
          >
            <Building2 size={14} strokeWidth={1.75} />
            进入组织工作台
            <ArrowRight size={13} strokeWidth={1.75} />
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-body font-medium text-fg">组织与团队</div>
            <p className="mt-0.5 text-caption text-muted">
              通过邀请链接加入现有团队，或自助创建企业组织，共享积分池、部门架构、技能与统一发票。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="account-open-org-btn"
              onClick={onOpenOrg}
              className="shrink-0 gap-1.5 rounded-lg"
            >
              <Building2 size={14} strokeWidth={1.75} />
              组织与团队
              <ArrowRight size={13} strokeWidth={1.75} />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function AccountSecuritySection({
  email,
  resetSending,
  resetSent,
  resetErr,
  resetCooldown,
  onRequestPasswordReset,
  onLogoutClick,
}: {
  email?: string | null;
  resetSending: boolean;
  resetSent: boolean;
  resetErr: string | null;
  resetCooldown: number;
  onRequestPasswordReset: () => void;
  onLogoutClick: () => void;
}) {
  return (
    <section
      id="settings-account-security"
      data-testid="account-security-section"
      aria-label="账号与安全"
      className="scroll-mt-4 rounded-xl border border-border bg-surface p-4"
    >
      <div className="mb-3 flex items-center gap-2">
        <ShieldCheck size={15} strokeWidth={1.75} className="text-muted" aria-hidden />
        <div className="text-section font-semibold text-fg">账号与安全</div>
      </div>
      <div className="divide-y divide-border">
        <div className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-body font-medium text-fg">
              <KeyRound size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden />
              <span>重置登录密码</span>
            </div>
            {email ? (
              <p className="mt-0.5 text-meta leading-relaxed text-muted">
                发送密码重置链接到 <span className="font-medium text-fg">{email}</span>，点击邮件内链接即可设置新密码。
              </p>
            ) : (
              <p className="mt-0.5 text-meta leading-relaxed text-muted">
                当前账号尚未绑定邮箱，暂无法通过邮件重置密码；如需调整登录安全设置，请前往对应的第三方登录平台管理。
              </p>
            )}
            {resetSent && email && (
              <p role="status" className="mt-1.5 text-meta text-success" data-testid="account-reset-sent">
                重置密码邮件已发送至 {email}，请查收邮箱（如未收到请检查垃圾邮件箱）。
              </p>
            )}
            {resetErr && (
              <Alert tone="danger" className="mt-2 text-meta">
                {resetErr}
              </Alert>
            )}
          </div>
          {email && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="account-password-reset-btn"
              loading={resetSending}
              disabled={resetSending || resetCooldown > 0}
              onClick={onRequestPasswordReset}
              className="shrink-0 rounded-lg"
            >
              {resetCooldown > 0 ? `已发送（${resetCooldown}s）` : "发送重置密码邮件"}
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-body font-medium text-fg">
              <LogOut size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden />
              <span>退出登录</span>
            </div>
            <p className="mt-0.5 text-meta leading-relaxed text-muted">
              退出当前设备的登录状态，下次访问需要重新登录。
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="account-logout-btn"
            onClick={onLogoutClick}
            className="shrink-0 gap-1.5 rounded-lg text-danger hover:border-danger/35 hover:bg-danger-soft/50"
          >
            <LogOut size={13} strokeWidth={1.8} aria-hidden />
            退出登录
          </Button>
        </div>
      </div>
    </section>
  );
}

function AccountLedgerRow({ row: r }: { row: UsageLedgerRow }) {
  const neg = r.delta.trim().startsWith("-");
  const reason = ledgerRowView(r);
  return (
    <li className="flex items-center gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-hover/70">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-section font-medium text-fg" title={reason.raw ?? undefined}>
          {reason.label}
          {reason.memo ? <span className="font-normal text-faint"> · {reason.memo}</span> : null}
        </span>
        <span className="mt-0.5 block truncate text-caption tabular-nums text-faint">
          {shortTime(r.created_at)} · 余额 {formatCredits(r.balance_after)} 积分
        </span>
      </span>
      <span
        className={cn(
          "shrink-0 font-mono text-section font-semibold tabular-nums",
          neg ? "text-fg" : "text-success",
        )}
      >
        <span>
          {neg ? "" : "+"}
          {formatCredits(r.delta)}
        </span>
        <span className="ml-0.5 font-sans text-caption font-normal text-faint">积分</span>
      </span>
    </li>
  );
}

function AccountLedgerSection({
  err,
  loading,
  rows,
  nextBefore,
  loadingMore,
  onRetry,
  onLoadMore,
}: {
  err: string | null;
  loading: boolean;
  rows: UsageLedgerRow[];
  nextBefore: string | null;
  loadingMore: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
}) {
  return (
    <section id="settings-account-ledger" className="scroll-mt-4 rounded-xl border border-border bg-surface p-4">
      <div className="mb-1 flex items-center gap-2">
        <ReceiptText size={15} strokeWidth={1.75} className="text-muted" aria-hidden />
        <div>
          <div className="text-section font-semibold text-fg">账单流水</div>
          <p className="text-caption text-faint">对话结束后结算入账，时间为北京时间</p>
        </div>
      </div>
      {err && (
        <div className="my-2">
          <Alert tone="danger" className="text-meta">
            {err}
          </Alert>
          <Button size="sm" variant="secondary" className="mt-2" aria-label="重试账单流水" onClick={onRetry}>
            重试
          </Button>
        </div>
      )}
      {loading ? (
        <div className="flex items-center justify-center gap-2 py-8 text-body text-faint">
          <Spinner /> 加载中…
        </div>
      ) : err && rows.length === 0 ? null : rows.length === 0 ? (
        <div className="oc-surface-recessed mt-3 rounded-xl py-6 text-center text-body text-faint">
          暂无账单记录
        </div>
      ) : (
        <>
          <ul className="mt-2.5 flex flex-col divide-y divide-border/60">
            {rows.map((r) => (
              <AccountLedgerRow key={r.id} row={r} />
            ))}
          </ul>
          {nextBefore && (
            <div className="pt-3 text-center">
              <Button variant="secondary" size="sm" onClick={onLoadMore} disabled={loadingMore}>
                {loadingMore ? "加载中…" : "加载更多"}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
