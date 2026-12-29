import { AlertTriangle, ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ApiError, apiErrorMessage } from "../../lib/api";
import {
  type CreatorAccountDto,
  type CreatorPayoutRequestDto,
  type PayeeType,
  type SitePayApplicationDto,
  type SitePayOrderDto,
  WITHDRAWAL_FEE_PERCENT,
  WITHDRAWAL_MIN_CENTS,
  centsBigIntToYuanInput,
  computeCreditTransferPreview,
  computeWithdrawalPreview,
  generateSitePayIdempotencyKey,
  parseCentsBigInt,
  parseYuanInputToCents,
  sitePayApi,
} from "../../lib/sitePayApi";
import type { SiteItem } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { formatCentsYuan, formatCredits } from "../../lib/utils";
import { Alert, Button, Chip, Field, Input, Modal, Select, Textarea, useToast } from "../ui";

export type PendingTransferIntent = {
  idempotencyKey: string;
  amountCents: string;
  memo: string;
  createdAt: string;
};

export const PAYEE_TYPE_LABELS: Record<PayeeType, string> = {
  wechat: "微信收款",
  alipay: "支付宝",
  bank_personal: "个人银行卡",
  bank_corporate: "对公银行账户",
};

const PAYEE_TYPE_OPTIONS: Array<{ value: PayeeType; label: string }> = [
  { value: "wechat", label: PAYEE_TYPE_LABELS.wechat },
  { value: "alipay", label: PAYEE_TYPE_LABELS.alipay },
  { value: "bank_personal", label: PAYEE_TYPE_LABELS.bank_personal },
  { value: "bank_corporate", label: PAYEE_TYPE_LABELS.bank_corporate },
];

const PAYEE_ACCOUNT_PLACEHOLDER: Record<PayeeType, string> = {
  wechat: "微信号或绑定手机号",
  alipay: "支付宝账号（手机号或邮箱）",
  bank_personal: "个人银行卡号",
  bank_corporate: "对公银行账号",
};

const REFUND_QUICK_REASONS = ["买家申请退款", "重复下单", "服务未成功交付"] as const;

const isBankPayeeType = (type: PayeeType) => type === "bank_personal" || type === "bank_corporate";
const transferIntentStorageKey = (slug: string) => `oc_site_pay_transfer_intent:${slug}`;

export function loadPendingTransferIntent(slug: string): PendingTransferIntent | null {
  try {
    const raw = sessionStorage.getItem(transferIntentStorageKey(slug));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingTransferIntent>;
    if (
      typeof parsed.idempotencyKey !== "string" ||
      !parsed.idempotencyKey.trim() ||
      typeof parsed.amountCents !== "string" ||
      !/^[1-9]\d*$/.test(parsed.amountCents)
    ) {
      return null;
    }
    return {
      idempotencyKey: parsed.idempotencyKey,
      amountCents: parsed.amountCents,
      memo: typeof parsed.memo === "string" ? parsed.memo : "",
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function savePendingTransferIntent(slug: string, intent: PendingTransferIntent): void {
  try {
    sessionStorage.setItem(transferIntentStorageKey(slug), JSON.stringify(intent));
  } catch {
    // 隐私模式可能拒绝 sessionStorage，内存态仍保留同一重试标识
  }
}

export function clearPendingTransferIntent(slug: string): void {
  try {
    sessionStorage.removeItem(transferIntentStorageKey(slug));
  } catch {
    // 静默忽略
  }
}

function ModalFooterActions({
  busy,
  onCancel,
  submitLabel,
  submitDisabled,
  submitVariant = "primary",
  submitTestId,
  onSubmit,
}: {
  busy: boolean;
  onCancel: () => void;
  submitLabel: string;
  submitDisabled?: boolean;
  submitVariant?: "primary" | "danger";
  submitTestId: string;
  onSubmit: () => void;
}) {
  return (
    <>
      <Button variant="secondary" disabled={busy} onClick={onCancel}>
        取消
      </Button>
      <Button
        variant={submitVariant}
        loading={busy}
        disabled={submitDisabled}
        onClick={onSubmit}
        data-testid={submitTestId}
      >
        {submitLabel}
      </Button>
    </>
  );
}

// ─── 1. 开通收款弹窗（默认零必填，1 键完成） ─────────────────────────────

export type ApplyPayModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  site: SiteItem;
  latestApp: SitePayApplicationDto | null;
  onSubmitted: () => Promise<void> | void;
};

export function ApplyPayModal({ open, onOpenChange, auth, site, latestApp, onSubmitted }: ApplyPayModalProps) {
  const toast = useToast();

  const defaults = useMemo(() => {
    const autoContact = [site.ownerDisplayName?.trim(), site.ownerEmail?.trim()]
      .filter(Boolean)
      .join(" · ");
    return {
      contactInfo: latestApp?.contactInfo?.trim() || autoContact || "站长本人",
      businessSummary: latestApp?.businessSummary?.trim() || `为「${site.title}」提供在线数字服务收款`,
      pricingDesc: latestApp?.pricingDesc?.trim() || "按网站页面展示价格收取",
      refundPolicy: latestApp?.refundPolicy?.trim() || "交付异常或重复扣款 7 天内全额原路退款",
    };
  }, [latestApp, site.ownerDisplayName, site.ownerEmail, site.title]);

  const [extraNote, setExtraNote] = useState("");
  const [contactInfo, setContactInfo] = useState(defaults.contactInfo);
  const [pricingDesc, setPricingDesc] = useState(defaults.pricingDesc);
  const [refundPolicy, setRefundPolicy] = useState(defaults.refundPolicy);
  const [customOpen, setCustomOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setExtraNote(latestApp?.businessSummary?.trim() ?? "");
    setContactInfo(defaults.contactInfo);
    setPricingDesc(defaults.pricingDesc);
    setRefundPolicy(defaults.refundPolicy);
    setCustomOpen(false);
  }, [open, latestApp, defaults]);

  const effectiveSummary = extraNote.trim() || defaults.businessSummary;
  const effectiveContact = contactInfo.trim() || defaults.contactInfo;
  const effectivePricing = pricingDesc.trim() || defaults.pricingDesc;
  const effectiveRefund = refundPolicy.trim() || defaults.refundPolicy;

  async function handleSubmit() {
    setBusy(true);
    try {
      await sitePayApi.submitApplication(auth, site.slug, {
        businessSummary: effectiveSummary,
        pricingDesc: effectivePricing,
        refundPolicy: effectiveRefund,
        contactInfo: effectiveContact,
      });
      toast("已提交开通申请，审核通过后即可收款", "success");
      onOpenChange(false);
      await onSubmitted();
    } catch (e) {
      toast(apiErrorMessage(e, "提交开通申请失败", "toast"), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title="申请开通收款"
      description="已自动整理站点与账号信息，确认无误即可一键提交"
      footer={
        <ModalFooterActions
          busy={busy}
          onCancel={() => onOpenChange(false)}
          submitLabel="提交开通"
          submitTestId="site-pay-apply-submit"
          onSubmit={() => void handleSubmit()}
        />
      }
    >
      <div className="space-y-4">
        <div className="oc-surface-recessed space-y-2.5 rounded-xl border border-border/75 p-4 text-meta">
          {[
            { label: "站点", value: site.title, emphasis: true },
            { label: "联系方式", value: effectiveContact },
            { label: "退款保障", value: effectiveRefund },
            { label: "收款说明", value: effectiveSummary },
          ].map((row) => (
            <div key={row.label} className="flex items-start justify-between gap-3">
              <span className="shrink-0 text-faint">{row.label}</span>
              <span className={row.emphasis ? "text-right font-medium text-fg" : "text-right text-muted"}>
                {row.value}
              </span>
            </div>
          ))}
        </div>

        <Field label="补充说明想收费的内容（选填）" hint="不填则由系统自动识别站点内容">
          <Input
            value={extraNote}
            onChange={(e) => setExtraNote(e.target.value)}
            placeholder="例如：简历高清导出、会员订阅或付费模板"
          />
        </Field>

        <div className="border-t border-border/70 pt-2">
          <button
            type="button"
            aria-expanded={customOpen}
            onClick={() => setCustomOpen((v) => !v)}
            data-testid="site-pay-apply-custom-toggle"
            className="inline-flex items-center gap-1.5 rounded-md py-1 text-meta font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {customOpen ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
            <span>自定义联系方式与退款规则</span>
          </button>

          {customOpen && (
            <div className="mt-3 space-y-3">
              <Field label="联系方式">
                <Input value={contactInfo} onChange={(e) => setContactInfo(e.target.value)} placeholder="邮箱、微信号或手机号" />
              </Field>
              <Field label="价格说明">
                <Input value={pricingDesc} onChange={(e) => setPricingDesc(e.target.value)} placeholder="例如：单次导出 ¥9.90，月度会员 ¥29.00" />
              </Field>
              <Field label="退款规则">
                <Textarea rows={2} value={refundPolicy} onChange={(e) => setRefundPolicy(e.target.value)} placeholder="例如：交付异常或重复扣款 7 天内全额原路退款" />
              </Field>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ─── 2. 转为积分弹窗（0% 手续费，自动带入全额 + 断网防双转恢复） ─────────

export type TransferCreditsModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  slug: string;
  account: CreatorAccountDto;
  pendingIntent: PendingTransferIntent | null;
  onPendingIntentChange: (intent: PendingTransferIntent | null) => void;
  onTransferred: () => Promise<void> | void;
};

export function TransferCreditsModal({
  open,
  onOpenChange,
  auth,
  slug,
  account,
  pendingIntent,
  onPendingIntentChange,
  onTransferred,
}: TransferCreditsModalProps) {
  const toast = useToast();
  const availableCents = parseCentsBigInt(account.availableCents);
  const [transferYuan, setTransferYuan] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState(() => generateSitePayIdempotencyKey());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const saved = loadPendingTransferIntent(slug);
    onPendingIntentChange(saved);
    if (saved) {
      setTransferYuan(centsBigIntToYuanInput(parseCentsBigInt(saved.amountCents)));
      setIdempotencyKey(saved.idempotencyKey);
    } else {
      setTransferYuan(availableCents > 0n ? centsBigIntToYuanInput(availableCents) : "");
      setIdempotencyKey(generateSitePayIdempotencyKey());
    }
  }, [open, slug, availableCents, onPendingIntentChange]);

  const transferCentsParsed = parseYuanInputToCents(transferYuan);
  const preview = useMemo(() => computeCreditTransferPreview(transferCentsParsed ?? 0n), [transferCentsParsed]);

  const validationError = useMemo(() => {
    if (!transferYuan.trim()) return null;
    if (transferCentsParsed === null || transferCentsParsed <= 0n) return "请输入有效的正数金额（最多两位小数）";
    if (!pendingIntent && transferCentsParsed > availableCents) {
      return `超出可用余额（当前可用 ${formatCentsYuan(availableCents.toString())}）`;
    }
    return null;
  }, [transferYuan, transferCentsParsed, availableCents, pendingIntent]);

  function handleDiscardIntent() {
    clearPendingTransferIntent(slug);
    onPendingIntentChange(null);
    setIdempotencyKey(generateSitePayIdempotencyKey());
    if (availableCents > 0n) setTransferYuan(centsBigIntToYuanInput(availableCents));
  }

  async function handleSubmit() {
    if (!transferCentsParsed || transferCentsParsed <= 0n || validationError) return;
    const intent: PendingTransferIntent = {
      idempotencyKey,
      amountCents: transferCentsParsed.toString(),
      memo: pendingIntent?.memo ?? "",
      createdAt: pendingIntent?.createdAt ?? new Date().toISOString(),
    };
    savePendingTransferIntent(slug, intent);
    onPendingIntentChange(intent);
    setBusy(true);
    try {
      const res = await sitePayApi.transferEarningsToCredits(auth, {
        amountCents: intent.amountCents,
        idempotencyKey: intent.idempotencyKey,
        memo: intent.memo || undefined,
      });
      clearPendingTransferIntent(slug);
      onPendingIntentChange(null);
      toast(
        res.idempotentReplay
          ? `已确认上次转入结果，+${formatCredits(res.creditsAdded)} 积分已到账`
          : `已成功转入 +${formatCredits(res.creditsAdded)} 积分`,
        "success",
      );
      setIdempotencyKey(generateSitePayIdempotencyKey());
      onOpenChange(false);
      await onTransferred();
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        clearPendingTransferIntent(slug);
        onPendingIntentChange(null);
        setIdempotencyKey(generateSitePayIdempotencyKey());
      }
      toast(apiErrorMessage(e, "转入积分失败", "toast"), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title="转为积分"
      description="¥1 = 100 积分，0% 手续费，即时到账"
      footer={
        <ModalFooterActions
          busy={busy}
          onCancel={() => onOpenChange(false)}
          submitLabel={pendingIntent ? "继续确认转入" : "确认转入"}
          submitDisabled={!transferCentsParsed || transferCentsParsed <= 0n || Boolean(validationError)}
          submitTestId="site-pay-transfer-submit"
          onSubmit={() => void handleSubmit()}
        />
      }
    >
      <div className="space-y-4">
        {pendingIntent && (
          <Alert
            tone="info"
            density="compact"
            icon={<RefreshCw size={15} />}
            title={`待确认转入（${formatCentsYuan(pendingIntent.amountCents)}）`}
            data-testid="site-pay-pending-transfer-banner"
            action={
              <Button variant="ghost" size="sm" disabled={busy} onClick={handleDiscardIntent} data-testid="site-pay-discard-transfer-intent">
                取消这笔
              </Button>
            }
          >
            上次转入尚未收到确认结果，点击继续核对即可，不会重复扣款。
          </Alert>
        )}

        <Alert tone="warning" density="compact" live="off" icon={<AlertTriangle size={15} />}>
          ¥1 = 100 积分，0% 手续费，即时到账（转入后不支持退回现金）。
        </Alert>

        <Field
          label="转入金额（元）"
          htmlFor="site-pay-transfer-yuan"
          required
          error={validationError ?? undefined}
          hint={`当前可用余额 ${formatCentsYuan(account.availableCents)}`}
        >
          <div className="flex items-center gap-2">
            <Input
              id="site-pay-transfer-yuan"
              value={transferYuan}
              disabled={Boolean(pendingIntent)}
              onChange={(e) => {
                setTransferYuan(e.target.value);
                setIdempotencyKey(generateSitePayIdempotencyKey());
              }}
              placeholder="例如：50.00"
              inputMode="decimal"
              aria-label="转入金额"
              aria-invalid={validationError ? true : undefined}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={Boolean(pendingIntent)}
              onClick={() => {
                setTransferYuan(centsBigIntToYuanInput(availableCents));
                setIdempotencyKey(generateSitePayIdempotencyKey());
              }}
            >
              全部
            </Button>
          </div>
        </Field>

        <div className="oc-surface-recessed space-y-2 rounded-xl border border-border/75 p-3.5" data-testid="site-pay-transfer-preview">
          <div className="flex items-center justify-between text-meta">
            <span className="text-muted">转出金额</span>
            <span className="font-medium tabular-nums text-fg">{formatCentsYuan(preview.amountCents.toString())}</span>
          </div>
          <div className="flex items-center justify-between text-meta">
            <span className="text-muted">手续费</span>
            <span className="font-medium text-success">0%（免费）</span>
          </div>
          <div className="flex items-center justify-between border-t border-border/70 pt-2 text-section font-semibold">
            <span className="text-fg">预计到账</span>
            <span className="tabular-nums text-success" data-testid="site-pay-transfer-credits">
              +{formatCredits(preview.creditsAdded.toString())} 积分
            </span>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ─── 3. 现金提现弹窗（记住上次方式、自动带入全额、条件渲染开户行） ──────

export type WithdrawModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  account: CreatorAccountDto;
  recentPayouts: CreatorPayoutRequestDto[];
  hasInflightPayout: boolean;
  onSubmitted: () => Promise<void> | void;
};

export function WithdrawModal({
  open,
  onOpenChange,
  auth,
  account,
  recentPayouts,
  hasInflightPayout,
  onSubmitted,
}: WithdrawModalProps) {
  const toast = useToast();
  const availableCents = parseCentsBigInt(account.availableCents);
  const lastPayout = recentPayouts[0] ?? null;

  const [withdrawYuan, setWithdrawYuan] = useState("");
  const [payeeType, setPayeeType] = useState<PayeeType>("wechat");
  const [payeeName, setPayeeName] = useState("");
  const [payeeAccount, setPayeeAccount] = useState("");
  const [payeeBankName, setPayeeBankName] = useState("");
  const [creatorNote, setCreatorNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setWithdrawYuan(availableCents >= WITHDRAWAL_MIN_CENTS ? centsBigIntToYuanInput(availableCents) : "");
    setPayeeType(lastPayout?.payeeType ?? "wechat");
    setPayeeName(account.lastVerifiedPayeeName || lastPayout?.payeeName || "");
    setPayeeAccount(account.lastVerifiedPayeeAccount || lastPayout?.payeeAccount || "");
    setPayeeBankName(lastPayout && isBankPayeeType(lastPayout.payeeType) ? (lastPayout.payeeBankName ?? "") : "");
    setCreatorNote("");
    setNoteOpen(false);
  }, [open, availableCents, account.lastVerifiedPayeeName, account.lastVerifiedPayeeAccount, lastPayout]);

  const isBank = isBankPayeeType(payeeType);
  const withdrawCentsParsed = parseYuanInputToCents(withdrawYuan);
  const preview = useMemo(() => computeWithdrawalPreview(withdrawCentsParsed ?? 0n), [withdrawCentsParsed]);

  const validationError = useMemo(() => {
    if (!withdrawYuan.trim()) return null;
    if (withdrawCentsParsed === null || withdrawCentsParsed <= 0n) return "请输入有效的正数金额（最多两位小数）";
    if (withdrawCentsParsed < WITHDRAWAL_MIN_CENTS) return `单笔满 ${formatCentsYuan(WITHDRAWAL_MIN_CENTS.toString())} 起提`;
    if (withdrawCentsParsed > availableCents) return `超出可用余额（当前可用 ${formatCentsYuan(availableCents.toString())}）`;
    return null;
  }, [withdrawYuan, withdrawCentsParsed, availableCents]);

  const payeeNameWillChange = Boolean(
    account.lastVerifiedPayeeName && payeeName.trim() && payeeName.trim() !== account.lastVerifiedPayeeName,
  );
  const showNoteField = payeeNameWillChange || noteOpen;
  const canSubmit =
    Boolean(withdrawCentsParsed) &&
    !validationError &&
    !hasInflightPayout &&
    Boolean(payeeName.trim()) &&
    Boolean(payeeAccount.trim()) &&
    (!isBank || Boolean(payeeBankName.trim()));

  async function handleSubmit() {
    if (!withdrawCentsParsed || validationError) return;
    if (!payeeName.trim() || !payeeAccount.trim()) {
      toast("请填写收款人姓名和收款账号", "error");
      return;
    }
    if (isBank && !payeeBankName.trim()) {
      toast("银行卡收款请填写开户行", "error");
      return;
    }
    setBusy(true);
    try {
      await sitePayApi.requestCashWithdrawal(auth, {
        grossCents: withdrawCentsParsed.toString(),
        payeeType,
        payeeName: payeeName.trim(),
        payeeAccount: payeeAccount.trim(),
        payeeBankName: isBank ? payeeBankName.trim() || null : null,
        creatorNote: creatorNote.trim() || null,
      });
      toast("提现申请已提交，审核通过后预计 1–3 个工作日打款", "success");
      onOpenChange(false);
      await onSubmitted();
    } catch (e) {
      toast(apiErrorMessage(e, "提交提现申请失败", "toast"), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title="申请提现"
      description={`满 ¥100 起提，${WITHDRAWAL_FEE_PERCENT}% 综合手续费（含通道与税费），每次限 1 笔在途，审核通过后预计 1–3 个工作日到账`}
      footer={
        <ModalFooterActions
          busy={busy}
          onCancel={() => onOpenChange(false)}
          submitLabel="提交提现申请"
          submitDisabled={!canSubmit}
          submitTestId="site-pay-withdraw-submit"
          onSubmit={() => void handleSubmit()}
        />
      }
    >
      <div className="space-y-4">
        <Field
          label="提现金额（元）"
          htmlFor="site-pay-withdraw-yuan"
          required
          error={validationError ?? undefined}
          hint={`满 ¥100 起提 · 可用余额 ${formatCentsYuan(account.availableCents)}`}
        >
          <div className="flex items-center gap-2">
            <Input
              id="site-pay-withdraw-yuan"
              value={withdrawYuan}
              onChange={(e) => setWithdrawYuan(e.target.value)}
              placeholder="例如：100.00"
              inputMode="decimal"
              aria-label="提现金额"
              aria-invalid={validationError ? true : undefined}
            />
            <Button type="button" variant="secondary" size="sm" onClick={() => setWithdrawYuan(centsBigIntToYuanInput(availableCents))}>
              全部
            </Button>
          </div>
        </Field>

        <div className="oc-surface-recessed space-y-2 rounded-xl border border-border/75 p-3.5" data-testid="site-pay-withdraw-preview">
          <div className="flex items-center justify-between text-meta">
            <span className="text-muted">申请金额</span>
            <span className="font-medium tabular-nums text-fg" data-testid="withdraw-gross-value">
              {formatCentsYuan(preview.grossCents.toString())}
            </span>
          </div>
          <div className="flex items-center justify-between text-meta">
            <span className="text-muted">综合手续费（{WITHDRAWAL_FEE_PERCENT}%）</span>
            <span className="font-medium tabular-nums text-warning" data-testid="withdraw-fee-value">
              −{formatCentsYuan(preview.feeCents.toString())}
            </span>
          </div>
          <div className="flex items-center justify-between border-t border-border/70 pt-2 text-section font-semibold">
            <span className="text-fg">预计到账</span>
            <span className="tabular-nums text-success" data-testid="withdraw-net-value">
              {formatCentsYuan(preview.netCents.toString())}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="收款方式" required>
            <Select
              aria-label="收款方式"
              value={payeeType}
              onValueChange={(v) => {
                const next = v as PayeeType;
                setPayeeType(next);
                if (isBankPayeeType(next) && lastPayout && lastPayout.payeeType === next) {
                  setPayeeBankName((cur) => cur || lastPayout.payeeBankName || "");
                }
              }}
              options={PAYEE_TYPE_OPTIONS}
            />
          </Field>
          <Field label="收款人姓名" required>
            <Input value={payeeName} onChange={(e) => setPayeeName(e.target.value)} placeholder="与实名认证一致" />
          </Field>
        </div>

        {payeeNameWillChange && (
          <Alert tone="warning" density="compact" icon={<AlertTriangle size={15} />}>
            收款人姓名与上次（{account.lastVerifiedPayeeName}）不一致，提交后将进行人工核验，请确认收款人为本人。
          </Alert>
        )}

        <div className={isBank ? "grid grid-cols-1 gap-3 sm:grid-cols-2" : undefined}>
          <Field label="收款账号" required>
            <Input value={payeeAccount} onChange={(e) => setPayeeAccount(e.target.value)} placeholder={PAYEE_ACCOUNT_PLACEHOLDER[payeeType]} />
          </Field>
          {isBank && (
            <Field label="开户行" required>
              <Input value={payeeBankName} onChange={(e) => setPayeeBankName(e.target.value)} placeholder="例如：招商银行北京望京支行" />
            </Field>
          )}
        </div>

        {showNoteField ? (
          <Field label="补充说明（选填）">
            <Input value={creatorNote} onChange={(e) => setCreatorNote(e.target.value)} placeholder="如有账户变更或其他情况，可在此说明" />
          </Field>
        ) : (
          <button
            type="button"
            onClick={() => setNoteOpen(true)}
            data-testid="site-pay-withdraw-note-toggle"
            className="inline-flex items-center gap-1 rounded-md py-0.5 text-caption font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronDown size={13} aria-hidden="true" />
            <span>添加补充说明（选填）</span>
          </button>
        )}
      </div>
    </Modal>
  );
}

// ─── 4. 订单退款弹窗（一键快捷原因标签） ─────────────────────────────────

export type RefundOrderModalProps = {
  order: SitePayOrderDto | null;
  onClose: () => void;
  auth: AuthSession;
  slug: string;
  onRefunded: () => Promise<void> | void;
};

export function RefundOrderModal({ order, onClose, auth, slug, onRefunded }: RefundOrderModalProps) {
  const toast = useToast();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (order) setReason("");
  }, [order]);

  async function handleConfirm() {
    if (!order) return;
    if (!reason.trim()) {
      toast("请填写退款原因", "error");
      return;
    }
    setBusy(true);
    try {
      const res = await sitePayApi.refundSiteOrder(auth, slug, order.orderNo, reason.trim());
      const finalStatus = res.refund?.status ?? res.order.status;
      toast(
        finalStatus === "refunded"
          ? `订单 ${order.orderNo} 已原路退款`
          : `订单 ${order.orderNo} 退款申请已提交，正在处理中`,
        finalStatus === "refunded" ? "success" : "info",
      );
      onClose();
      await onRefunded();
    } catch (e) {
      toast(apiErrorMessage(e, "发起退款失败", "toast"), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={Boolean(order)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="sm"
      title="发起退款"
      description={order ? `${order.title} · ${formatCentsYuan(order.amountCents)}` : undefined}
      footer={
        <ModalFooterActions
          busy={busy}
          onCancel={onClose}
          submitLabel="确认退款"
          submitVariant="danger"
          submitDisabled={!reason.trim()}
          submitTestId="site-pay-refund-submit"
          onSubmit={() => void handleConfirm()}
        />
      }
    >
      <div className="space-y-3.5">
        <Alert tone="warning" density="compact" live="off" icon={<AlertTriangle size={14} />}>
          确认后将原路退回给买家，对应金额会从您的收益余额中扣减。
        </Alert>
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {REFUND_QUICK_REASONS.map((preset) => (
              <Chip key={preset} size="sm" selected={reason === preset} onClick={() => setReason(preset)}>
                {preset}
              </Chip>
            ))}
          </div>
          <Field label="退款原因" required>
            <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="点击上方快捷原因，或手动填写说明" />
          </Field>
        </div>
      </div>
    </Modal>
  );
}
