import { AlertTriangle, RotateCcw, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Input, Modal, useToast } from "../../../components/ui";
import { adminSend, apiErrorMessage } from "../../lib/adminApi";
import {
  PROVENANCE_META,
  RISK_TIER_META,
  TIER_META,
  formatConfigValue,
  isEpochConflict,
} from "./configRegistryMeta";
import type {
  ConfigRiskTier,
  ConfigRollbackMode,
  ConfigSourceProvenance,
  ConfigTier,
} from "./types";

export interface ConfigRollbackModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  settingKey: string;
  tier?: ConfigTier;
  riskTier?: ConfigRiskTier;
  currentValue: unknown;
  currentProvenance?: ConfigSourceProvenance;
  expectedEpoch?: string;
  onRolledBack: () => Promise<void> | void;
}

export function ConfigRollbackModal({
  open,
  onOpenChange,
  settingKey,
  tier = "L1",
  riskTier = "T0",
  currentValue,
  currentProvenance,
  expectedEpoch,
  onRolledBack,
}: ConfigRollbackModalProps) {
  const toast = useToast();
  const [mode, setMode] = useState<ConfigRollbackMode>("previous");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const tierMeta = TIER_META[tier];
  const riskMeta = RISK_TIER_META[riskTier];
  const provMeta = currentProvenance ? PROVENANCE_META[currentProvenance] : null;

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      await adminSend("POST", `/settings/${encodeURIComponent(settingKey)}/rollback`, {
        mode,
        ...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      toast(
        mode === "previous"
          ? `${settingKey} 已回滚至上一版本`
          : `${settingKey} 已恢复默认 / Env 回退`,
        "success",
      );
      setReason("");
      onOpenChange(false);
      await onRolledBack();
    } catch (err) {
      toast(expectedEpoch && isEpochConflict(err)
        ? "预算已被修改，请关闭并刷新后重新核对。"
        : apiErrorMessage(err, "回滚配置失败"), "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={next => { if (!submitting) onOpenChange(next); }}
      size="md"
      title="一键回滚配置"
      description="选择回滚策略后立即写入事务、记录 admin_audit 并广播热同步。"
      footer={
        <>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            取消
          </Button>
          <Button
            variant={riskTier === "T2" ? "danger" : "primary"}
            size="sm"
            onClick={() => void handleConfirm()}
            disabled={submitting}
            className="gap-1.5"
          >
            <RotateCcw size={13.5} />
            {submitting ? "回滚中…" : "确认回滚"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="oc-surface-recessed flex flex-col gap-2 rounded-xl p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all font-mono text-body font-semibold text-fg">
              {settingKey}
            </span>
            <Badge tone={tierMeta.tone} size="sm">
              {tierMeta.shortLabel}
            </Badge>
            {riskTier === "T2" && (
              <Badge tone={riskMeta.tone} size="sm">
                {riskMeta.label}
              </Badge>
            )}
            {provMeta && (
              <Badge tone={provMeta.tone} size="sm">
                {provMeta.label}
              </Badge>
            )}
          </div>
          <div className="text-caption text-muted">
            {expectedEpoch !== undefined ? "当前配置目标：" : "当前生效值："}
            <code className="ml-1 break-all font-mono text-fg">
              {formatConfigValue(currentValue)}
            </code>
          </div>
        </div>

        <div className="flex flex-col gap-2" role="radiogroup" aria-label="回滚模式">
          <label
            className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors ${
              mode === "previous"
                ? "border-accent bg-accent-soft/30"
                : "border-border hover:bg-hover/60"
            }`}
          >
            <input
              type="radio"
              name="rollback-mode"
              value="previous"
              checked={mode === "previous"}
              onChange={() => setMode("previous")}
              className="mt-1 accent-accent"
            />
            <div className="min-w-0">
              <div className="text-body font-medium text-fg">回滚至上一版本（previous）</div>
              <p className="mt-0.5 text-caption text-muted">
                从 system_settings_history 恢复上一条历史快照值。
              </p>
            </div>
          </label>

          <label
            className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors ${
              mode === "default"
                ? "border-accent bg-accent-soft/30"
                : "border-border hover:bg-hover/60"
            }`}
          >
            <input
              type="radio"
              name="rollback-mode"
              value="default"
              checked={mode === "default"}
              onChange={() => setMode("default")}
              className="mt-1 accent-accent"
            />
            <div className="min-w-0">
              <div className="text-body font-medium text-fg">恢复默认 / Env 回退（default）</div>
              <p className="mt-0.5 text-caption text-muted">
                删除 system_settings 中的 DB 覆盖行，立即回落到环境变量或平台默认值。
              </p>
            </div>
          </label>
        </div>

        <div>
          <label
            htmlFor={`rollback-reason-${settingKey}`}
            className="mb-1.5 block text-caption font-medium text-faint"
          >
            回滚原因（可选，将记录到 admin_audit）
          </label>
          <Input
            id={`rollback-reason-${settingKey}`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="例如：线上灰度异常，回退上一版本"
          />
        </div>

        {riskTier === "T2" ? (
          <div className="oc-callout oc-callout-danger flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-meta text-danger">
            <ShieldAlert size={15} className="mt-0.5 shrink-0" />
            <span>该项为 T2 高危配置，回滚后将在控制面/在线节点立即生效，请核对影响范围。</span>
          </div>
        ) : (
          <div className="oc-callout oc-callout-warning flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-caption text-muted">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warning" />
            <span>回滚操作会在同一事务内递增 config_sync_epoch 并触发热同步。</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
