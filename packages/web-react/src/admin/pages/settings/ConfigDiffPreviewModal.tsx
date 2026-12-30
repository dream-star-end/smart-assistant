import type { ExperienceBudgetRow } from "@openclaude/protocol/browser";
import { AlertTriangle, ArrowRight, Eye, Save, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { Alert, Badge, Button, Input, Modal, Switch, Textarea, useToast } from "../../../components/ui";
import { adminSend, apiErrorMessage } from "../../lib/adminApi";
import {
  PROVENANCE_META,
  RISK_TIER_META,
  SCOPE_META,
  TIER_META,
  formatConfigValue,
  isEpochConflict,
  normalizePreviewResponse,
} from "./configRegistryMeta";
import type {
  AdminConfigCatalogItem,
  ConfigPreviewEnvelope,
  ConfigPreviewResult,
} from "./types";

type DraftKind = "boolean" | "number" | "string" | "json";

function inferDraftKind(value: unknown): DraftKind {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (typeof value === "string") return "string";
  return "json";
}

function initialDraftValue(value: unknown, kind: DraftKind): string | boolean {
  if (kind === "boolean") return value === true;
  if (kind === "number") return value == null ? "" : String(value);
  if (kind === "string") return typeof value === "string" ? value : "";
  return JSON.stringify(value ?? null, null, 2);
}

function parseDraft(
  draft: string | boolean,
  kind: DraftKind,
): { ok: true; value: unknown } | { ok: false; msg: string } {
  if (kind === "boolean") {
    return { ok: true, value: draft === true };
  }
  if (kind === "number") {
    const raw = String(draft).trim();
    if (!raw) return { ok: false, msg: "请输入有效数字" };
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, msg: "输入的不是有效数字" };
    return { ok: true, value: n };
  }
  if (kind === "string") {
    return { ok: true, value: String(draft) };
  }
  try {
    return { ok: true, value: JSON.parse(String(draft)) };
  } catch {
    return { ok: false, msg: "JSON 格式非法，请检查语法" };
  }
}

export function ConfigPreviewCard({ preview }: { preview: ConfigPreviewResult }) {
  const beforeProv = PROVENANCE_META[preview.provenanceBefore];
  const afterProv = PROVENANCE_META[preview.provenanceAfter];
  const riskMeta = RISK_TIER_META[preview.riskTier];

  return (
    <div
      data-testid="config-diff-preview"
      className="flex flex-col gap-3 rounded-xl border border-border bg-bg/60 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-caption font-semibold text-fg">服务端 Diff 预览</span>
          <Badge tone={TIER_META[preview.tier].tone} size="sm">
            {preview.tier}
          </Badge>
          {preview.riskTier !== "T0" && (
            <Badge tone={riskMeta.tone} size="sm">
              {riskMeta.label}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-caption text-faint">影响范围：</span>
          {preview.affectedScopes.length > 0 ? (
            preview.affectedScopes.map((scope) => {
              const sm = SCOPE_META[scope];
              return (
                <Badge key={scope} tone={sm?.tone ?? "neutral"} size="sm">
                  {sm?.label ?? scope}
                </Badge>
              );
            })
          ) : (
            <Badge tone="neutral" size="sm">
              无
            </Badge>
          )}
        </div>
      </div>

      <div className="oc-surface-recessed grid gap-3 rounded-xl p-3 sm:grid-cols-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-caption font-medium text-faint">
            <span>修改前</span>
            {beforeProv && (
              <Badge tone={beforeProv.tone} size="sm">
                {beforeProv.label}
              </Badge>
            )}
          </div>
          <code className="mt-1.5 block break-all font-mono text-meta text-muted">
            {formatConfigValue(preview.before)}
          </code>
        </div>
        <div className="min-w-0 border-t border-border/70 pt-2 sm:border-l sm:border-t-0 sm:pl-3 sm:pt-0">
          <div className="flex items-center gap-1.5 text-caption font-medium text-accent">
            <ArrowRight size={12} />
            <span>修改后</span>
            {afterProv && (
              <Badge tone={afterProv.tone} size="sm">
                {afterProv.label}
              </Badge>
            )}
          </div>
          <code className="mt-1.5 block break-all font-mono text-meta font-semibold text-fg">
            {formatConfigValue(preview.after)}
          </code>
        </div>
      </div>

      {preview.warnings.length > 0 && (
        <div className="oc-callout oc-callout-warning flex flex-col gap-1.5 rounded-xl px-3.5 py-2.5 text-meta text-fg">
          <div className="flex items-center gap-1.5 font-medium text-warning">
            <AlertTriangle size={14} className="shrink-0" />
            <span>变更提醒（{preview.warnings.length}）</span>
          </div>
          <ul className="list-disc space-y-1 pl-5 text-caption text-muted">
            {preview.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export interface ConfigEditPreviewModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: AdminConfigCatalogItem | null;
  budget?: Pick<ExperienceBudgetRow, "label" | "unit" | "min" | "max" | "recommended"> & { expectedEpoch: string };
  onSaved: () => Promise<void> | void;
}

export function ConfigEditPreviewModal({
  open,
  onOpenChange,
  item,
  budget,
  onSaved,
}: ConfigEditPreviewModalProps) {
  const toast = useToast();
  const [kind, setKind] = useState<DraftKind>("string");
  const [draft, setDraft] = useState<string | boolean>("");
  const [description, setDescription] = useState("");
  const [preview, setPreview] = useState<ConfigPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !item) return;
    const inferred = inferDraftKind(item.effectiveValue);
    setKind(inferred);
    setDraft(initialDraftValue(item.effectiveValue, inferred));
    setDescription(item.description ?? "");
    setPreview(null);
    setPreviewError(null);
  }, [open, item]);

  if (!item || !item.settingKey) return null;

  const settingKey = item.settingKey;
  const tierMeta = TIER_META[item.tier];
  const riskMeta = RISK_TIER_META[item.riskTier];
  const provMeta = PROVENANCE_META[item.provenance];
  const editableNumber = parseDraft(draft, "number");
  const validBudget = editableNumber.ok && typeof editableNumber.value === "number" &&
    Number.isSafeInteger(editableNumber.value) &&
    (budget?.min === undefined || editableNumber.value >= budget.min) &&
    (budget?.max === undefined || editableNumber.value <= budget.max);
  const canPreview = !budget || (validBudget && editableNumber.ok && editableNumber.value !== item.effectiveValue);
  const canSave = !budget || (canPreview && editableNumber.ok && preview?.key === settingKey &&
    preview.before === item.effectiveValue && preview.after === editableNumber.value);

  const handlePreview = async () => {
    if (!canPreview || previewing || saving) return;
    const parsed = parseDraft(draft, kind);
    if (!parsed.ok) {
      setPreviewError(parsed.msg);
      return;
    }
    setPreviewing(true);
    setPreviewError(null);
    try {
      const res = await adminSend<ConfigPreviewEnvelope>(
        "POST",
        `/settings/${encodeURIComponent(settingKey)}/preview`,
        { value: parsed.value, ...(budget ? { expectedEpoch: budget.expectedEpoch } : {}) },
      );
      const diff = normalizePreviewResponse(res);
      if (budget && (diff.key !== settingKey || diff.before !== item.effectiveValue ||
        diff.after !== parsed.value || diff.provenanceAfter !== "db_override" ||
        diff.tier !== item.tier || diff.riskTier !== item.riskTier)) {
        setPreview(null);
        setPreviewError("返回的变更与当前预算不一致，请关闭并刷新后重试。");
        return;
      }
      setPreview(diff);
    } catch (err) {
      setPreview(null);
      setPreviewError(budget && isEpochConflict(err)
        ? "预算已被修改，请关闭并刷新后重新预览。"
        : apiErrorMessage(err, "预览配置变更失败"));
    } finally {
      setPreviewing(false);
    }
  };

  const handleSave = async () => {
    if (!canSave || previewing || saving) return;
    const parsed = parseDraft(draft, kind);
    if (!parsed.ok) {
      toast(parsed.msg, "error");
      return;
    }
    setSaving(true);
    try {
      await adminSend("PUT", `/settings/${encodeURIComponent(settingKey)}`, {
        value: parsed.value,
        description,
        ...(budget ? { expectedEpoch: budget.expectedEpoch } : {}),
      });
      toast(budget ? `${budget.label} 已保存，请刷新核对观测值` : `${settingKey} 已保存并触发热同步`, "success");
      onOpenChange(false);
      await onSaved();
    } catch (err) {
      if (budget) setPreview(null);
      if (budget && isEpochConflict(err)) setPreviewError("预算已被修改，请关闭并刷新后重新预览。");
      else toast(apiErrorMessage(err, "保存配置失败"), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={next => { if (!saving) onOpenChange(next); }}
      size="lg"
      title="编辑配置与 Diff 预览"
      description={budget ? `${budget.label} · 先预览变更，再确认保存；保存不代表所有会话已更新。` : "先调用后端校验并预览变更影响范围，确认无误后再提交生效。"}
      footer={
        <>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            取消
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handlePreview()}
            disabled={previewing || saving || !canPreview}
            className="gap-1.5"
          >
            <Eye size={13.5} />
            {previewing ? "预览中…" : "预览 Diff"}
          </Button>
          <Button
            variant={item.riskTier === "T2" ? "danger" : "primary"}
            size="sm"
            onClick={() => void handleSave()}
            disabled={saving || previewing || !canSave}
            className="gap-1.5"
          >
            <Save size={13.5} />
            {saving ? "保存中…" : "确认保存"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="oc-surface-recessed flex flex-col gap-1.5 rounded-xl p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all font-mono text-body font-semibold text-fg">
              {settingKey}
            </span>
            <Badge tone={tierMeta.tone} size="sm">
              {tierMeta.label}
            </Badge>
            <Badge tone={provMeta.tone} size="sm">
              {provMeta.label}
            </Badge>
            {item.riskTier !== "T0" && (
              <Badge tone={riskMeta.tone} size="sm">
                {riskMeta.label}
              </Badge>
            )}
          </div>
          {item.envKey && (
            <div className="text-caption text-faint">
              关联环境变量：<code className="font-mono text-muted">{item.envKey}</code>
            </div>
          )}
          {item.description && (
            <p className="text-caption leading-relaxed text-muted">{item.description}</p>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor={`edit-config-value-${settingKey}`}
              className="text-caption font-medium text-faint"
            >
              目标配置值{budget && `（${budget.unit}）`}
            </label>
            {budget?.recommended !== undefined && (
              <Button size="sm" variant="secondary" disabled={previewing || saving} onClick={() => {
                setDraft(String(budget.recommended));
                setPreview(null);
                setPreviewError(null);
              }}>
                填入宽松建议 · {budget.recommended} {budget.unit}
              </Button>
            )}
            {!budget && kind !== "json" && (
              <button
                type="button"
                onClick={() => {
                  const parsed = parseDraft(draft, kind);
                  setDraft(
                    JSON.stringify(parsed.ok ? parsed.value : item.effectiveValue, null, 2),
                  );
                  setKind("json");
                  setPreview(null);
                }}
                className="text-caption font-medium text-accent hover:underline"
              >
                切换 JSON 编辑
              </button>
            )}
          </div>

          {kind === "boolean" ? (
            <div className="oc-surface-recessed inline-flex w-fit items-center gap-3 rounded-xl px-3.5 py-2">
              <Switch
                checked={draft === true}
                onCheckedChange={(v) => {
                  setDraft(v);
                  setPreview(null);
                }}
                aria-label={`${settingKey} 开关`}
              />
              <span className="font-mono text-body font-medium text-fg">
                {draft === true ? "true" : "false"}
              </span>
            </div>
          ) : kind === "number" ? (
            <Input
              id={`edit-config-value-${settingKey}`}
              type="number"
              min={budget?.min}
              max={budget?.max}
              disabled={!!budget && (previewing || saving)}
              value={String(draft)}
              onChange={(e) => {
                setDraft(e.target.value);
                setPreview(null);
                setPreviewError(null);
              }}
              className="w-56 font-mono tabular-nums"
            />
          ) : kind === "string" ? (
            <Input
              id={`edit-config-value-${settingKey}`}
              value={String(draft)}
              onChange={(e) => {
                setDraft(e.target.value);
                setPreview(null);
              }}
              className="font-mono"
            />
          ) : (
            <Textarea
              id={`edit-config-value-${settingKey}`}
              rows={5}
              value={String(draft)}
              onChange={(e) => {
                setDraft(e.target.value);
                setPreview(null);
              }}
              className="font-mono text-meta"
              placeholder="请输入合法 JSON 值"
            />
          )}
          {budget && (
            <p className="text-caption text-muted">
              {budget.min !== undefined && budget.max !== undefined
                ? `可调整范围：${budget.min} – ${budget.max} ${budget.unit}，仅限整数。`
                : "请输入整数。"}
              {editableNumber.ok && editableNumber.value === item.effectiveValue && " 与当前目标相同。"}
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor={`edit-config-desc-${settingKey}`}
            className="mb-1.5 block text-caption font-medium text-faint"
          >
            变更说明（可选）
          </label>
          <Input
            id={`edit-config-desc-${settingKey}`}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="可选说明（保存时写入 system_settings 与审计）"
          />
        </div>

        {previewError && <Alert tone="danger">{previewError}</Alert>}

        {preview && <ConfigPreviewCard preview={preview} />}

        {item.riskTier === "T2" && (
          <div className="oc-callout oc-callout-danger flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-meta text-danger">
            <ShieldAlert size={15} className="mt-0.5 shrink-0" />
            <span>T2 高危配置项：保存后将立即影响控制面或线上用户能力，请先点击「预览 Diff」确认影响范围。</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
