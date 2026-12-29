import { ArrowRight, Wallet } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Input, Modal, useToast } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import { adminSend, apiErrorMessage } from "../../lib/adminApi";
import { fmtYuan, parseYuanToCents } from "./format";

type AdjustResult = { ledger_id: string; balance_after: string; audit_id: string };

const QUICK_AMOUNTS = [
  { label: "+10", value: "10" },
  { label: "+50", value: "50" },
  { label: "+100", value: "100" },
  { label: "-10", value: "-10" },
] as const;

const QUICK_MEMOS = ["测试补偿", "活动赠送", "异常退款"] as const;

function buildCreditPreview(amount: string, cents: number | null) {
  if (amount.trim() === "") {
    return {
      preview: "解析后：—",
      previewTone: "text-faint",
      previewCallout: "oc-callout",
    };
  }
  if (cents == null) {
    return {
      preview: "解析后：无效金额（最多 2 位小数、非零）",
      previewTone: "text-danger",
      previewCallout: "oc-callout oc-callout-danger",
    };
  }
  const sign = cents > 0 ? "+" : "";
  return {
    preview: `解析后：${sign}${fmtYuan(cents)}（等价 ${sign}${cents.toLocaleString("zh-CN")} 积分）`,
    previewTone: "text-success",
    previewCallout: cents > 0 ? "oc-callout oc-callout-success" : "oc-callout oc-callout-warning",
  };
}

function BalanceSummaryBar({
  currentNum,
  projectedCents,
  cents,
}: {
  currentNum: number;
  projectedCents: number | null;
  cents: number | null;
}) {
  return (
    <div className="oc-surface-recessed flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5">
      <div className="flex items-center gap-2 text-meta">
        <span className="text-muted">当前余额</span>
        <span className="font-mono font-semibold text-fg tabular-nums">
          {fmtYuan(currentNum)}
        </span>
        <span className="text-caption tabular-nums text-faint">
          （{Math.round(currentNum).toLocaleString("zh-CN")} 积分）
        </span>
      </div>
      {projectedCents != null && (
        <div className="flex items-center gap-1.5 text-meta">
          <ArrowRight size={14} className="text-faint" aria-hidden="true" />
          <span className="text-muted">预计新余额</span>
          <span
            className={cn(
              "font-mono font-semibold tabular-nums",
              projectedCents < 0
                ? "text-danger"
                : cents != null && cents > 0
                  ? "text-success"
                  : "text-warning",
            )}
          >
            {fmtYuan(projectedCents)}
          </span>
          <span className="text-caption tabular-nums text-faint">
            （{Math.round(projectedCents).toLocaleString("zh-CN")} 积分）
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * 调整用户余额 —— 当前/预计余额核对 + 两字段（¥ 金额 + 必填备注）+ 快捷金额/备注芯片。
 *
 * 为何不用 usePrompt：usePrompt 只提供单输入框，而动账需「金额 + 备注」双字段且
 * 金额要实时解析预览（避免 admin 误把「¥1」发成 1 分）。故用 Modal 原语自建。
 * 金额→cents 的解析与 vanilla parseYuanToCents 同语义；服务端另有 ±¥100 万硬 cap。
 */
export function AdjustCreditsModal({
  userId,
  userEmail,
  currentCredits,
  onClose,
  onDone,
}: {
  userId: string | null;
  userEmail?: string;
  currentCredits?: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // 每次打开（userId 变化）重置输入。userId 是「打开/切换用户」触发器（body 内不直接读）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: userId 作为重置触发器
  useEffect(() => {
    setAmount("");
    setMemo("");
    setSubmitting(false);
  }, [userId]);

  const cents = parseYuanToCents(amount);
  const currentNum = currentCredits != null && currentCredits !== "" ? Number(currentCredits) : Number.NaN;
  const hasCurrent = Number.isFinite(currentNum);
  const projectedCents = hasCurrent && cents != null ? currentNum + cents : null;

  const { preview, previewTone, previewCallout } = buildCreditPreview(amount, cents);

  const canSubmit = cents != null && memo.trim().length > 0 && !submitting;

  const submit = async () => {
    if (cents == null) {
      toast("金额必须是非零数字，最多 2 位小数（如 1.00 / -0.50）", "error");
      return;
    }
    if (memo.trim().length === 0) {
      toast("备注不能为空", "error");
      return;
    }
    setSubmitting(true);
    try {
      const r = await adminSend<AdjustResult>("POST", `/users/${userId}/credits`, {
        delta: String(cents),
        memo: memo.trim(),
      });
      toast(`已记账，新余额 ${fmtYuan(r.balance_after)}`, "success");
      onDone();
      onClose();
    } catch (e) {
      toast(`调账失败：${apiErrorMessage(e, "请求失败")}`, "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={userId !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="调整余额"
      description={userEmail ? `用户 ${userEmail}（#${userId}）` : `用户 #${userId}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting} className="max-sm:min-h-11">
            取消
          </Button>
          <Button variant="primary" onClick={submit} disabled={!canSubmit} className="max-sm:min-h-11">
            {submitting ? "提交中…" : "提交"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {hasCurrent && (
          <BalanceSummaryBar
            currentNum={currentNum}
            projectedCents={projectedCents}
            cents={cents}
          />
        )}

        <div className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-3.5">
          <div className="flex flex-col gap-1.5">
            <label className="text-meta font-medium text-fg" htmlFor="adj-amount">
              金额（¥ 元，1 元 = 100 积分；支持两位小数，正数加、负数扣）
            </label>
            <Input
              id="adj-amount"
              value={amount}
              placeholder="例如 1.00 或 -0.50"
              autoComplete="off"
              className="oc-field-control font-mono tabular-nums"
              onChange={(e) => setAmount(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && canSubmit) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="text-caption text-faint">快捷金额：</span>
              {QUICK_AMOUNTS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setAmount(item.value)}
                  className={cn(
                    "oc-btn-tactile rounded-md px-2 py-0.5 font-mono text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    amount === item.value
                      ? "oc-surface-card text-accent"
                      : "bg-hover text-muted hover:text-fg",
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          <div className={`${previewCallout} flex items-center gap-2 rounded-lg px-3 py-2`}>
            <Wallet size={14} className="shrink-0 text-muted" aria-hidden="true" />
            <p className={`text-caption font-medium tabular-nums ${previewTone}`}>{preview}</p>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-meta font-medium text-fg" htmlFor="adj-memo">
            备注（必填）
          </label>
          <Input
            id="adj-memo"
            value={memo}
            maxLength={500}
            placeholder="如：补偿 / 退款 / 测试"
            className="oc-field-control"
            onChange={(e) => setMemo(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <span className="text-caption text-faint">快捷备注：</span>
            {QUICK_MEMOS.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => setMemo(tag)}
                className={cn(
                  "oc-btn-tactile rounded-md px-2 py-0.5 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  memo === tag
                    ? "oc-surface-card text-accent"
                    : "bg-hover text-muted hover:text-fg",
                )}
              >
                {tag}
              </button>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}
