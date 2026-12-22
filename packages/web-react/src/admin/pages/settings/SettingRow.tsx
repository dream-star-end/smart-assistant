import {
  AlertTriangle,
  ArrowRight,
  Eye,
  MessageSquareText,
  RotateCcw,
  Save,
  ShieldAlert,
} from "lucide-react";
import { useState } from "react";
import { Alert, Badge, Button, Input, Switch, Textarea, useConfirm, useToast } from "../../../components/ui";
import { Select } from "../../../components/ui/Select";
import { cn } from "../../../lib/utils";
import { TimeAgo } from "../../components";
import { adminSend, apiErrorMessage } from "../../lib/adminApi";
import { ConfigPreviewCard } from "./ConfigDiffPreviewModal";
import { ConfigRollbackModal } from "./ConfigRollbackModal";
import { normalizePreviewResponse } from "./configRegistryMeta";
import type { ConfigPreviewEnvelope, ConfigPreviewResult, SettingRow as Row } from "./types";

/** 常见设置键的白话中文主标题兜底（当后端未下发 description 时使用）。 */
const FALLBACK_KEY_TITLES: Record<string, string> = {
  idle_sweep_min: "空闲容器自动回收时长（分钟）",
  maintenance_mode: "全站维护模式开关",
  allow_registration: "允许新用户注册",
  alerts_enabled: "启用系统告警通知",
  rate_limit_chat_per_min: "单用户每分钟对话限流",
  onboarding_enabled: "启用新用户引导流程",
  onboarding_dry_run: "新用户引导演练模式",
  register_email_domain_blocklist: "注册邮箱域名黑名单",
  phase6_account_uuid_enforce: "强制账号 UUID 校验",
  session_pin_mode: "会话固定路由模式",
};

/** 归一化判断是否为布尔设置项（兼容后端未标 kind="boolean" 但实际值为布尔的项）。 */
function isBooleanSetting(r: Row): boolean {
  const k = r.meta.kind;
  if (k === "boolean" || k === "bool") return true;
  if (k === "number" || k === "enum" || k === "model" || k === "string_array") return false;
  return typeof r.value === "boolean";
}

/** 类型/范围微标签文案：精简可读，避免暴露 true / false 等程序术语。 */
function rangeHint(r: Row): string {
  if (isBooleanSetting(r)) return "开关";
  const m = r.meta;
  switch (m.kind) {
    case "number":
      return `范围 ${m.min ?? "不限"}–${m.max ?? "不限"}`;
    case "enum":
      return `可选：${(m.enumValues ?? []).join(" / ")}`;
    case "string_array":
      return `列表 · 最多 ${m.max ?? "不限"} 项`;
    case "model":
      return `${m.options?.length ?? 0} 个可用模型`;
    default:
      return "JSON";
  }
}

/** 依 kind 计算 editor 初值：boolean→布尔，string_array→逐行文本，其余→字符串（未知 kind→JSON 文本）。 */
function initialDraft(r: Row): string | boolean {
  if (isBooleanSetting(r)) return r.value === true;
  const m = r.meta;
  if (m.kind === "string_array") {
    const items = Array.isArray(r.value) ? (r.value as unknown[]) : [];
    return items.map((x) => String(x)).join("\n");
  }
  if (m.kind === "number" || m.kind === "enum" || m.kind === "model") {
    return r.value == null ? "" : String(r.value);
  }
  return typeof r.value === "string" ? r.value : JSON.stringify(r.value, null, 2);
}

type Converted = { ok: true; value: unknown } | { ok: false; msg: string };

type SettingRisk = "critical" | "high" | "normal";
const CRITICAL_KEYS = new Set([
  "maintenance_mode",
  "allow_registration",
  "alerts_enabled",
  "rate_limit_chat_per_min",
]);
const HIGH_KEYS = new Set([
  "idle_sweep_min",
  "onboarding_enabled",
  "onboarding_dry_run",
  "register_email_domain_blocklist",
  "phase6_account_uuid_enforce",
  "session_pin_mode",
]);

function settingRisk(key: string): SettingRisk {
  if (CRITICAL_KEYS.has(key)) return "critical";
  if (HIGH_KEYS.has(key)) return "high";
  return "normal";
}

const RISK_META: Record<SettingRisk, { label: string; tone: "danger" | "warning" | "neutral" }> = {
  critical: { label: "关键风险", tone: "danger" },
  high: { label: "高风险", tone: "warning" },
  normal: { label: "常规", tone: "neutral" },
};

function diffValue(value: unknown): string {
  if (typeof value === "string") return value;
  const encoded = JSON.stringify(value);
  return encoded === undefined ? String(value) : encoded;
}

/** 保存前的 JS 类型转换 —— 与 server 端严格 zod 校验对齐。 */
function convert(r: Row, draft: string | boolean): Converted {
  const key = r.key;
  if (isBooleanSetting(r)) {
    return { ok: true, value: draft === true };
  }
  switch (r.meta.kind) {
    case "number": {
      const s = String(draft);
      if (s.trim() === "") return { ok: false, msg: `${key}: 不能为空` };
      const n = Number(s);
      if (!Number.isFinite(n)) return { ok: false, msg: `${key}: 不是有效数字` };
      return { ok: true, value: n };
    }
    case "string_array": {
      const arr = String(draft)
        .split(/[\n,]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      return { ok: true, value: arr };
    }
    case "enum":
      return { ok: true, value: String(draft) };
    case "model":
      return String(draft).trim()
        ? { ok: true, value: String(draft) }
        : { ok: false, msg: `${key}: 请选择可用模型` };
    default: {
      try {
        return { ok: true, value: JSON.parse(String(draft)) };
      } catch {
        return { ok: false, msg: `${key}: JSON 解析失败` };
      }
    }
  }
}

/** 单条系统设置：白话中文主标题 + key 微标签 + 紧凑编辑器 + 按需折叠备注说明。 */
export function SettingRow({ row, onSaved }: { row: Row; onSaved: () => Promise<void> }) {
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const initial = initialDraft(row);
  const initialDescription = row.description ?? row.meta.description ?? "";
  const [draft, setDraft] = useState<string | boolean>(initial);
  const [desc, setDesc] = useState<string>(initialDescription);
  const [notesOpen, setNotesOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [serverPreview, setServerPreview] = useState<ConfigPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [rollbackOpen, setRollbackOpen] = useState(false);

  const kind = row.meta.kind;
  const isBool = isBooleanSetting(row);
  const isMultiline = !isBool && kind !== "number" && kind !== "enum" && kind !== "model";
  const isDefault = row.is_default;
  const risk = settingRisk(row.key);
  const riskMeta = RISK_META[risk];
  const baseline = convert(row, initial);
  const edited = desc !== initialDescription || draft !== initial;
  const dirty = isDefault || edited;
  const previewConverted = edited ? convert(row, draft) : null;

  // 白话中文主标题：优先业务说明，其次常用键白话映射，最后回退 key（避免 key 重复渲染两份）。
  const primaryTitle =
    row.meta.description?.trim() ||
    row.description?.trim() ||
    FALLBACK_KEY_TITLES[row.key] ||
    null;

  const requestPreview = async () => {
    const c = convert(row, draft);
    if (!c.ok) {
      toast(c.msg, "error");
      return;
    }
    setPreviewing(true);
    setPreviewError(null);
    try {
      const res = await adminSend<ConfigPreviewEnvelope>(
        "POST",
        `/settings/${encodeURIComponent(row.key)}/preview`,
        { value: c.value },
      );
      setServerPreview(normalizePreviewResponse(res));
    } catch (e) {
      setServerPreview(null);
      setPreviewError(apiErrorMessage(e, "预览变更失败"));
    } finally {
      setPreviewing(false);
    }
  };

  const save = async () => {
    const c = convert(row, draft);
    if (!c.ok) {
      toast(c.msg, "error");
      return;
    }
    const ok = await confirm({
      title: risk === "critical" ? "确认关键设置变更？" : "确认保存设置？",
      body: (
        <div className="flex flex-col gap-3 text-body">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={riskMeta.tone}>{riskMeta.label}</Badge>
            <span className="break-all font-mono font-medium text-fg">{row.key}</span>
          </div>
          {primaryTitle && <p className="text-meta text-muted">{primaryTitle}</p>}
          <div className="oc-surface-recessed grid gap-3 rounded-xl p-3 sm:grid-cols-2">
            <div className="min-w-0">
              <div className="text-caption font-medium text-faint">
                当前值{isDefault ? "（继承默认）" : ""}
              </div>
              <code className="mt-1 block break-all font-mono text-meta text-muted">
                {diffValue(baseline.ok ? baseline.value : row.value)}
              </code>
            </div>
            <div className="min-w-0 border-t border-border/70 pt-2 sm:border-l sm:border-t-0 sm:pl-3 sm:pt-0">
              <div className="text-caption font-medium text-accent">保存后</div>
              <code className="mt-1 block break-all font-mono text-meta font-semibold text-fg">
                {diffValue(c.value)}
              </code>
            </div>
          </div>
          {desc !== initialDescription && (
            <div className="oc-surface-recessed rounded-xl p-3 text-meta text-muted">
              备注说明：<span className="line-through">{initialDescription || "（空）"}</span> →{" "}
              <span className="text-fg">{desc || "（空）"}</span>
            </div>
          )}
          {risk === "critical" && (
            <div className="oc-callout oc-callout-danger flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-meta font-medium text-danger">
              <ShieldAlert size={15} className="mt-0.5 shrink-0" />
              <p>该设置可能立即影响用户访问、注册、限流或告警能力，请再次核对。</p>
            </div>
          )}
        </div>
      ),
      confirmText: "确认保存",
      danger: risk === "critical",
    });
    if (!ok) return;
    setSaving(true);
    try {
      await adminSend("PUT", `/settings/${encodeURIComponent(row.key)}`, {
        value: c.value,
        description: desc,
      });
      toast(`${row.key} 已保存`, "success");
      await onSaved();
    } catch (e) {
      toast(apiErrorMessage(e, "保存失败"), "error");
    } finally {
      setSaving(false);
    }
  };

  let editor: React.ReactNode;
  if (isBool) {
    const on = draft === true;
    editor = (
      <div className="oc-surface-recessed inline-flex items-center gap-2.5 rounded-xl px-3 py-1.5">
        <Switch
          checked={on}
          onCheckedChange={(v) => setDraft(v)}
          aria-label={`${row.key} 开关`}
        />
        <span
          className={cn(
            "min-w-11 text-meta font-medium",
            on ? "text-success" : "text-muted",
          )}
        >
          {on ? "开启" : "关闭"}
        </span>
      </div>
    );
  } else if (kind === "enum" || kind === "model") {
    const options =
      kind === "model"
        ? (row.meta.options ?? [])
        : (row.meta.enumValues ?? []).map((value) => ({ value, label: value }));
    const currentValue = String(draft);
    const currentModelUnavailable =
      kind === "model" && !options.some((option) => option.value === currentValue);
    const selectOptions = [
      ...(currentModelUnavailable
        ? [{ value: currentValue, label: `当前模型不可用（${currentValue}）` }]
        : []),
      ...options.map((option) => ({
        value: option.value,
        label: kind === "model" ? `${option.label}（${option.value}）` : option.label,
      })),
    ];
    editor = (
      <div className="w-full min-w-[11rem] sm:w-52">
        <Select
          aria-label={`${row.key} 取值`}
          value={currentValue}
          onValueChange={(next) => setDraft(next)}
          options={selectOptions}
        />
      </div>
    );
  } else if (kind === "number") {
    editor = (
      <Input
        aria-label={`${row.key} 取值`}
        type="number"
        min={row.meta.min}
        max={row.meta.max}
        step={1}
        value={String(draft)}
        onChange={(e) => setDraft(e.target.value)}
        className="w-32 font-mono tabular-nums"
      />
    );
  } else {
    const count =
      kind === "string_array"
        ? String(draft)
            .split(/[\n,]+/)
            .map((s) => s.trim())
            .filter(Boolean).length
        : null;
    editor = (
      <div className="w-full">
        <Textarea
          aria-label={`${row.key} 取值`}
          rows={3}
          className="font-mono text-meta"
          value={String(draft)}
          placeholder={kind === "string_array" ? "一行一个，例如：tempmail.com" : "JSON"}
          onChange={(e) => setDraft(e.target.value)}
        />
        {count !== null && (
          <div className="mt-1 text-caption tabular-nums text-faint">当前 {count} 项</div>
        )}
      </div>
    );
  }

  const showNotes = notesOpen || desc !== initialDescription;

  return (
    <div
      data-testid={`setting-${row.key}`}
      className={cn(
        "flex flex-col gap-2.5 py-3.5 transition-colors first:pt-1 last:pb-1",
        edited && "-mx-2 rounded-xl bg-warning-soft/40 px-2.5",
      )}
    >
      {/* 主行：左（中文标题 + key 微标签 + 风险/状态 + 精简元信息） / 右（轻量编辑器 + 操作钮） */}
      <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between lg:gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {primaryTitle ? (
              <>
                <span className="text-body font-semibold text-fg">{primaryTitle}</span>
                <code className="oc-surface-recessed rounded px-1.5 py-0.5 font-mono text-caption text-muted">
                  {row.key}
                </code>
              </>
            ) : (
              <span className="break-all font-mono text-body font-semibold text-fg">{row.key}</span>
            )}
            {risk !== "normal" && (
              <Badge tone={riskMeta.tone} size="sm" title={`风险等级：${riskMeta.label}`}>
                {riskMeta.label}
              </Badge>
            )}
            {isDefault ? (
              <Badge tone="neutral" size="sm" title="当前使用平台推荐默认值">
                默认
              </Badge>
            ) : (
              <Badge tone="info" size="sm" title="已自定义修改并保存生效">
                已覆盖
              </Badge>
            )}
            {edited && (
              <Badge tone="warning" size="sm">
                未保存
              </Badge>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-caption text-faint">
            <span>{rangeHint(row)}</span>
            {!isDefault && row.updated_at && (
              <TimeAgo value={row.updated_at} className="tabular-nums text-faint" />
            )}
            {!isDefault && row.updated_by && (
              <span className="font-mono text-faint">by #{row.updated_by}</span>
            )}
            <a
              href="#tab=audit"
              className="rounded font-medium text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              查看审计
            </a>
            <button
              type="button"
              onClick={() => setNotesOpen((v) => !v)}
              aria-expanded={showNotes}
              className="inline-flex items-center gap-1 rounded font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <MessageSquareText size={12} />
              {showNotes ? "收起备注" : "备注说明"}
            </button>
          </div>
        </div>

        {/* 右侧控制与操作区：单行编辑器内联呈现，多行文本域另起一行 */}
        <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
          {!isMultiline && editor}
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void requestPreview()}
              disabled={previewing || saving}
              className="oc-btn-tactile gap-1 max-sm:min-h-11"
            >
              <Eye size={13.5} />
              {previewing ? "预览中…" : "Diff 预览"}
            </Button>
            {!isDefault && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setRollbackOpen(true)}
                disabled={saving}
                className="oc-btn-tactile gap-1 max-sm:min-h-11"
              >
                <RotateCcw size={13.5} />
                回滚
              </Button>
            )}
            <Button
              variant={edited ? "primary" : "secondary"}
              size="sm"
              onClick={save}
              disabled={saving || !dirty}
              className="oc-btn-tactile gap-1.5 max-sm:min-h-11"
            >
              <Save size={13.5} />
              {saving ? "保存中…" : "保存"}
            </Button>
          </div>
        </div>
      </div>

      {/* 多行编辑器（列表 / JSON）独立全宽区 */}
      {isMultiline && <div>{editor}</div>}

      {/* 按需折叠的紧凑备注说明单行输入 */}
      {showNotes && (
        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
          <label
            htmlFor={`setting-desc-${row.key}`}
            className="shrink-0 text-caption font-medium text-faint"
          >
            备注说明
          </label>
          <Input
            id={`setting-desc-${row.key}`}
            value={desc}
            placeholder="可选：填写改动原因或备注（保存时一并记录）"
            onChange={(e) => setDesc(e.target.value)}
            className="h-8 text-meta"
          />
        </div>
      )}

      {/* 未保存变更条 */}
      {edited && (
        <div className="oc-callout oc-callout-warning flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-caption text-fg">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <AlertTriangle size={13.5} className="shrink-0 text-warning" />
            <span className="font-medium">待保存：</span>
            {draft !== initial && (
              <span className="inline-flex min-w-0 items-center gap-1.5 font-mono">
                <span className="max-w-[14rem] truncate text-muted">
                  {diffValue(baseline.ok ? baseline.value : row.value)}
                </span>
                <ArrowRight size={12} className="shrink-0 text-faint" />
                <span className="max-w-[14rem] truncate font-semibold text-fg">
                  {previewConverted?.ok ? diffValue(previewConverted.value) : "待修正输入"}
                </span>
              </span>
            )}
            {desc !== initialDescription && <span className="text-muted">（备注已修改）</span>}
          </div>
          <span className="text-micro text-faint">点击「保存」生效并记录审计</span>
        </div>
      )}

      {previewError && <Alert tone="danger">{previewError}</Alert>}
      {serverPreview && <ConfigPreviewCard preview={serverPreview} />}
      <ConfigRollbackModal
        open={rollbackOpen}
        onOpenChange={setRollbackOpen}
        settingKey={row.key}
        tier="L1"
        riskTier={risk === "critical" ? "T2" : risk === "high" ? "T1" : "T0"}
        currentValue={baseline.ok ? baseline.value : row.value}
        currentProvenance={isDefault ? "default" : "db_override"}
        onRolledBack={onSaved}
      />
      {confirmEl}
    </div>
  );
}
