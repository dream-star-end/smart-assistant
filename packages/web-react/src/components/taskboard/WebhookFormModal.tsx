import { Check, Copy, Eye, EyeOff, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { api, apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import type {
  AuthSession,
  WebhookCreateInput,
  WebhookItem,
  WebhookUpdateInput,
} from "../../lib/types";
import {
  Alert,
  Button,
  Field,
  Input,
  Modal,
  Select,
  Switch,
  Textarea,
  useConfirm,
  useToast,
} from "../ui";

const WEBHOOK_ID_RE = /^[a-zA-Z0-9_-]{2,64}$/;

export interface WebhookAgentOption {
  id: string;
  name: string;
}

export interface WebhookFormSeed {
  id?: string;
  label?: string;
  description?: string;
  prompt?: string;
  agent?: string;
  deliver?: "local" | "webchat" | "telegram";
  requireSignature?: boolean;
}

export interface WebhookFormModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  webhook?: WebhookItem;
  seed?: WebhookFormSeed | null;
  agents: ReadonlyArray<WebhookAgentOption>;
  onSaved: (saved: WebhookItem, isEdit: boolean) => void;
  onSecretRotated?: (updated: WebhookItem) => void;
  onDelete?: (webhook: WebhookItem) => void;
  deleteDisabled?: boolean;
}

const DELIVER_OPTIONS: ReadonlyArray<{
  value: "webchat" | "local" | "telegram";
  label: string;
  hint: string;
  visibleInCreate: boolean;
}> = [
  {
    value: "webchat",
    label: "网页对话通知",
    hint: "触发执行完成后，结果会作为新消息出现在网页对话中。",
    visibleInCreate: true,
  },
  {
    value: "local",
    label: "仅后台记录",
    hint: "仅在后台完成执行与记录，不主动推送到对话窗口。",
    visibleInCreate: true,
  },
  {
    value: "telegram",
    label: "Telegram 通知",
    hint: "触发执行完成后推送结果到已绑定的 Telegram。",
    visibleInCreate: false,
  },
];

export function webhookDeliverLabel(deliver?: string): string {
  const found = DELIVER_OPTIONS.find((item) => item.value === deliver);
  if (found) return found.label;
  return deliver === "local" ? "仅后台记录" : "网页对话通知";
}

export function webhookNeedsSignature(
  wh: Pick<WebhookItem, "requireSignature" | "secret" | "hasSecret">,
): boolean {
  if (typeof wh.requireSignature === "boolean") return wh.requireSignature;
  return Boolean(wh.hasSecret ?? wh.secret);
}

function WebhookModalFooter({
  isEdit,
  webhook,
  onDelete,
  deleteDisabled,
  submitting,
  idError,
  onCancel,
}: {
  isEdit: boolean;
  webhook?: WebhookItem;
  onDelete?: (webhook: WebhookItem) => void;
  deleteDisabled: boolean;
  submitting: boolean;
  idError?: string;
  onCancel: () => void;
}) {
  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-2 max-sm:flex-col-reverse max-sm:[&>*]:w-full">
      <div>
        {isEdit && webhook && onDelete ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={submitting || deleteDisabled}
            data-testid="webhook-modal-delete"
            onClick={() => onDelete(webhook)}
            className="gap-1.5 text-danger hover:bg-danger-soft hover:text-danger max-sm:min-h-11 max-sm:w-full [@media(hover:none)]:min-h-11"
          >
            <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" />
            删除触发器
          </Button>
        ) : null}
      </div>
      <div className="flex items-center justify-end gap-2 max-sm:w-full max-sm:flex-col-reverse max-sm:[&>*]:w-full">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={submitting}
          onClick={onCancel}
          className="max-sm:min-h-11 [@media(hover:none)]:min-h-11"
        >
          取消
        </Button>
        <Button
          type="submit"
          form="webhook-form"
          size="sm"
          variant="accent"
          data-testid="webhook-form-submit"
          loading={submitting}
          disabled={submitting || Boolean(idError)}
          className="max-sm:min-h-11 [@media(hover:none)]:min-h-11"
        >
          {submitting ? (isEdit ? "保存中…" : "创建中…") : isEdit ? "保存修改" : "创建触发器"}
        </Button>
      </div>
    </div>
  );
}

function computeWebhookFormDirty({
  open,
  submitting,
  webhook,
  seed,
  label,
  customId,
  prompt,
  agent,
  deliver,
  requireSignature,
}: {
  open: boolean;
  submitting: boolean;
  webhook?: WebhookItem;
  seed?: WebhookFormSeed | null;
  label: string;
  customId: string;
  prompt: string;
  agent: string;
  deliver: "webchat" | "local" | "telegram";
  requireSignature: boolean;
}): boolean {
  if (!open || submitting) return false;
  const initialLabel = webhook?.label ?? seed?.label ?? "";
  const initialCustomId = webhook?.id ?? seed?.id ?? "";
  const initialPrompt = webhook?.prompt ?? seed?.prompt ?? "";
  const initialAgent = webhook?.agent ?? seed?.agent ?? "main";
  const initialDeliver = webhook?.deliver ?? seed?.deliver ?? "webchat";
  const initialRequireSig = webhook ? webhookNeedsSignature(webhook) : Boolean(seed?.requireSignature);
  return (
    label !== initialLabel ||
    customId !== initialCustomId ||
    prompt !== initialPrompt ||
    agent !== initialAgent ||
    deliver !== initialDeliver ||
    requireSignature !== initialRequireSig
  );
}

function formatMaskedSecret(currentSecret: string, webhook?: WebhookItem): string {
  if (currentSecret) {
    return `${currentSecret.slice(0, Math.min(8, currentSecret.length))}${"•".repeat(16)}`;
  }
  if (webhook?.secretPreview) return webhook.secretPreview;
  if (webhook?.hasSecret) return "whsec_••••••••••••••••";
  return "保存后自动生成";
}

function WebhookSecretSection({
  webhook, currentSecret, maskedSecret, showSecret, copiedSecret,
  rotatingSecret, submitting, onToggleShow, onCopy, onRotate,
}: {
  webhook: WebhookItem; currentSecret: string; maskedSecret: string; showSecret: boolean;
  copiedSecret: boolean; rotatingSecret: boolean; submitting: boolean;
  onToggleShow: () => void; onCopy: () => void; onRotate: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-caption font-medium text-muted">签名密钥</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {currentSecret && (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="webhook-secret-toggle"
                onClick={onToggleShow}
                className="h-7 gap-1 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
              >
                {showSecret ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
                {showSecret ? "隐藏" : "显示"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="webhook-secret-copy"
                onClick={onCopy}
                className="h-7 gap-1 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
              >
                {copiedSecret ? <Check size={12} className="text-success" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                {copiedSecret ? "已复制" : "复制密钥"}
              </Button>
            </>
          )}
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="webhook-secret-rotate"
            loading={rotatingSecret}
            disabled={rotatingSecret || submitting}
            onClick={onRotate}
            className="h-7 gap-1 px-2.5 text-caption max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
          >
            <RefreshCw size={12} aria-hidden="true" />
            重置密钥
          </Button>
        </div>
      </div>
      <div
        data-testid="webhook-secret-value"
        className="rounded-lg border border-border/80 bg-surface px-3 py-2 font-mono text-caption text-fg break-all select-all"
      >
        {showSecret && currentSecret ? currentSecret : maskedSecret}
      </div>
      {!currentSecret && (webhook.hasSecret || webhook.secretPreview) && (
        <p className="text-caption text-muted">
          出于安全考虑，完整签名密钥仅在创建或重置后显示一次；如需重新获取，请点击「重置密钥」。
        </p>
      )}
    </div>
  );
}

export function WebhookFormModal({
  open,
  onOpenChange,
  auth,
  webhook,
  seed,
  agents,
  onSaved,
  onSecretRotated,
  onDelete,
  deleteDisabled = false,
}: WebhookFormModalProps) {
  const isEdit = Boolean(webhook);
  const [developerMode] = useDeveloperMode();
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const labelId = useId();
  const customIdInputId = useId();
  const promptId = useId();
  const agentId = useId();
  const deliverId = useId();

  const [label, setLabel] = useState(webhook?.label ?? seed?.label ?? "");
  const [customId, setCustomId] = useState(webhook?.id ?? seed?.id ?? "");
  const [prompt, setPrompt] = useState(webhook?.prompt ?? seed?.prompt ?? "");
  const [agent, setAgent] = useState(webhook?.agent ?? seed?.agent ?? "main");
  const [deliver, setDeliver] = useState<"webchat" | "local" | "telegram">(
    webhook?.deliver ?? seed?.deliver ?? "webchat",
  );
  const [requireSignature, setRequireSignature] = useState(
    webhook ? webhookNeedsSignature(webhook) : Boolean(seed?.requireSignature),
  );
  const [currentSecret, setCurrentSecret] = useState(webhook?.secret ?? "");
  const [showSecret, setShowSecret] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [rotatingSecret, setRotatingSecret] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, []);

  const initKey = open ? `${webhook?.id ?? "new"}:${seed?.label ?? ""}:${seed?.prompt ?? ""}` : "";
  const lastInitKeyRef = useRef<string>(initKey);

  useEffect(() => {
    if (!open) {
      lastInitKeyRef.current = "";
      return;
    }
    if (lastInitKeyRef.current === initKey) return;
    lastInitKeyRef.current = initKey;
    setLabel(webhook?.label ?? seed?.label ?? "");
    setCustomId(webhook?.id ?? seed?.id ?? "");
    setPrompt(webhook?.prompt ?? seed?.prompt ?? "");
    setAgent(webhook?.agent ?? seed?.agent ?? "main");
    setDeliver(webhook?.deliver ?? seed?.deliver ?? "webchat");
    setRequireSignature(webhook ? webhookNeedsSignature(webhook) : Boolean(seed?.requireSignature));
    setCurrentSecret(webhook?.secret ?? "");
    setShowSecret(false);
    setCopiedSecret(false);
    setFormError(null);
  }, [initKey, open, seed, webhook]);

  const agentOptions = useMemo(() => {
    const base: WebhookAgentOption[] =
      agents.length > 0 ? [...agents] : [{ id: "main", name: "全能助手 (main)" }];
    if (!base.some((a) => a.id === "main")) {
      base.unshift({ id: "main", name: "全能助手 (main)" });
    }
    if (agent && !base.some((a) => a.id === agent)) {
      base.push({ id: agent, name: agent });
    }
    return base.map((item) => ({ value: item.id, label: item.name || item.id }));
  }, [agent, agents]);

  const deliverOptions = useMemo(() => {
    return DELIVER_OPTIONS.filter((opt) => opt.visibleInCreate || opt.value === deliver).map(
      (opt) => ({
        value: opt.value,
        label: opt.label,
      }),
    );
  }, [deliver]);

  const deliverHint = useMemo(() => {
    return DELIVER_OPTIONS.find((opt) => opt.value === deliver)?.hint;
  }, [deliver]);

  const trimmedId = customId.trim();
  const idError =
    !isEdit && trimmedId.length > 0 && !WEBHOOK_ID_RE.test(trimmedId)
      ? "标识 ID 仅支持 2-64 位字母、数字、短横线 (-) 和下划线 (_)"
      : undefined;

  const handleCopySecret = async () => {
    if (!currentSecret) return;
    try {
      await navigator.clipboard.writeText(currentSecret);
      setCopiedSecret(true);
      toast("已复制签名密钥", "success");
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedSecret(false), 1600);
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  };

  const handleRotateSecret = async () => {
    if (!webhook || rotatingSecret) return;
    const ok = await confirmDialog({
      title: "重置签名密钥？",
      body: "重置后会生成全新的密钥，原有签名密钥将立即失效，已接入的外部系统需要同步更新。",
      confirmText: "确认重置",
      danger: true,
    });
    if (!ok) return;
    setRotatingSecret(true);
    setFormError(null);
    try {
      const updated = await api.updateWebhook(auth, webhook.id, { rotateSecret: true });
      setCurrentSecret(updated.secret ?? "");
      setShowSecret(true);
      onSecretRotated?.(updated);
      toast("已重置签名密钥", "success");
    } catch (e) {
      const msg = apiErrorMessage(e, "重置签名密钥失败");
      setFormError(msg);
      toast(msg, "error");
    } finally {
      setRotatingSecret(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setFormError("请填写收到事件后要执行的指令");
      return;
    }
    if (!isEdit && trimmedId && !WEBHOOK_ID_RE.test(trimmedId)) {
      setFormError("标识 ID 格式不正确，仅支持 2-64 位字母、数字、- 和 _");
      return;
    }

    setSubmitting(true);
    setFormError(null);
    try {
      if (isEdit && webhook) {
        const patch: WebhookUpdateInput = {
          label: label.trim(),
          ...(webhook.description !== undefined ? { description: webhook.description } : {}),
          agent: agent || "main",
          prompt: trimmedPrompt,
          deliver,
          requireSignature,
        };
        const updated = await api.updateWebhook(auth, webhook.id, patch);
        onSaved(updated, true);
      } else {
        const body: WebhookCreateInput = {
          ...(trimmedId ? { id: trimmedId } : {}),
          ...(label.trim() ? { label: label.trim() } : {}),
          ...(seed?.description ? { description: seed.description } : {}),
          agent: agent || "main",
          prompt: trimmedPrompt,
          deliver,
          enabled: true,
          requireSignature,
        };
        const created = await api.createWebhook(auth, body);
        onSaved(created, false);
      }
    } catch (err) {
      setFormError(apiErrorMessage(err, isEdit ? "保存触发器失败" : "创建触发器失败"));
    } finally {
      setSubmitting(false);
    }
  };

  const dirty = computeWebhookFormDirty({
    open,
    submitting,
    webhook,
    seed,
    label,
    customId,
    prompt,
    agent,
    deliver,
    requireSignature,
  });

  const guardClose = useUnsavedChangesGuard(dirty, confirmDialog, {
    title: "放弃未保存的触发器修改？",
    body: "当前表单内容尚未保存，关闭后将丢失本次编辑。",
    confirmText: "放弃并关闭",
    cancelText: "继续编辑",
  });

  const handleOpenChange = (next: boolean) => {
    if (next) {
      onOpenChange(true);
      return;
    }
    if (submitting) return;
    void guardClose(() => onOpenChange(false));
  };

  const maskedSecret = formatMaskedSecret(currentSecret, webhook);

  return (
    <>
      {confirmDialogEl}
      <Modal
        open={open}
        onOpenChange={handleOpenChange}
        title={isEdit ? "编辑 Webhook 触发器" : "新建 Webhook 触发器"}
        description={
          developerMode
            ? "为外部系统生成专属回调地址；收到 JSON 推送后，由专家自动按指令处理并通知你。"
            : "为外部应用生成专属接收地址；收到事件通知后，由专家自动按指令处理并通知你。"
        }
        size="lg"
        mobile="sheet"
        footer={
          <WebhookModalFooter
            isEdit={isEdit}
            webhook={webhook}
            onDelete={onDelete}
            deleteDisabled={deleteDisabled}
            submitting={submitting}
            idError={idError}
            onCancel={() => handleOpenChange(false)}
          />
        }
      >
        <form id="webhook-form" onSubmit={handleSubmit} className="flex flex-col gap-4">
          {formError && (
            <Alert tone="danger" density="compact">
              {formError}
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="触发器名称" htmlFor={labelId} hint="便于在列表中一眼识别用途（选填）">
              <Input
                id={labelId}
                data-testid="webhook-form-label"
                placeholder="例如：GitHub 代码推送总结"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>

            {isEdit && webhook ? (
              <Field label="标识 ID" hint="创建后不可修改">
                <div
                  data-testid="webhook-form-readonly-id"
                  className="oc-surface-recessed flex h-9 items-center rounded-lg px-3 font-mono text-meta text-muted"
                >
                  <span className="truncate">{webhook.id}</span>
                </div>
              </Field>
            ) : (
              <Field
                label="标识 ID（选填）"
                htmlFor={customIdInputId}
                error={idError}
                hint="留空将自动生成；支持 2-64 位字母、数字、- 和 _"
              >
                <Input
                  id={customIdInputId}
                  data-testid="webhook-form-id"
                  placeholder="例如：github-push（可留空）"
                  value={customId}
                  onChange={(e) => setCustomId(e.target.value)}
                  className="font-mono"
                />
              </Field>
            )}
          </div>

          <Field
            label="收到事件后执行的指令"
            htmlFor={promptId}
            required
            hint={
              developerMode
                ? "支持 {{字段路径}} 变量占位符，例如 {{repository.full_name}}、{{title}}、{{message}}，触发时会自动替换为推送 JSON 中的对应字段。"
                : "用自然语言写明收到事件后希望专家怎么处理，触发时会自动带上外部传入的事件内容。"
            }
          >
            <Textarea
              id={promptId}
              data-testid="webhook-form-prompt"
              rows={5}
              placeholder="例如：收到来自 {{service}} 的 {{level}} 告警：{{message}}。请分析可能原因并给出排查建议。"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </Field>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="执行专家" htmlFor={agentId}>
              <Select
                id={agentId}
                data-testid="webhook-form-agent"
                aria-label="执行专家"
                value={agent}
                onValueChange={setAgent}
                options={agentOptions}
              />
            </Field>

            <Field label="触发后通知方式" htmlFor={deliverId} hint={deliverHint}>
              <Select
                id={deliverId}
                data-testid="webhook-form-deliver"
                aria-label="触发后通知方式"
                value={deliver}
                onValueChange={(next) => setDeliver(next as "webchat" | "local" | "telegram")}
                options={deliverOptions}
              />
            </Field>
          </div>

          {/* 安全设置 */}
          <div className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-3.5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-body font-medium text-fg">
                  <ShieldCheck
                    size={14}
                    strokeWidth={1.75}
                    className="shrink-0 text-accent"
                    aria-hidden="true"
                  />
                  <span>要求签名 / 密钥校验</span>
                </div>
                <p className="mt-1 text-caption leading-relaxed text-muted">
                  {developerMode
                    ? "默认回调链接已带防伪签名，直接 POST 即可；对接 GitHub 或需双层校验时开启。"
                    : "默认专属链接已具备安全防护，可直接接入；对接 GitHub 等需要额外校验密钥的场景再开启。"}
                </p>
              </div>
              <Switch
                checked={requireSignature}
                onCheckedChange={setRequireSignature}
                aria-label="要求签名或密钥校验"
                data-testid="webhook-form-require-signature"
              />
            </div>

            {isEdit && webhook && (
              <WebhookSecretSection
                webhook={webhook}
                currentSecret={currentSecret}
                maskedSecret={maskedSecret}
                showSecret={showSecret}
                copiedSecret={copiedSecret}
                rotatingSecret={rotatingSecret}
                submitting={submitting}
                onToggleShow={() => setShowSecret((v) => !v)}
                onCopy={() => void handleCopySecret()}
                onRotate={() => void handleRotateSecret()}
              />
            )}
          </div>
        </form>
      </Modal>
    </>
  );
}
