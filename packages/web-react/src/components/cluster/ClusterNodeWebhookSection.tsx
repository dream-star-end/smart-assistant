import {
  CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS,
  CLUSTER_WEBHOOK_MAX_COOLDOWN_SECONDS,
  type AssistantClusterSnapshot,
  type ClusterNode,
  type ClusterNodeWebhookInfo,
  type ConfigureClusterNodeWebhookRequest,
} from "@openclaude/protocol/browser";
import { Check, Copy, KeyRound, Play, RotateCcw, Trash2, Webhook, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  configureClusterNodeWebhook,
  deleteClusterNodeWebhook,
  testClusterNodeWebhook,
} from "../../lib/assistantClusterApi";
import type { AuthSession } from "../../lib/types";
import { StatusPill } from "../ui/StatusPill";
import { useConfirm } from "../ui/ConfirmDialog";
import { formatClusterTime } from "./ClusterInspectorChrome";

const COPY_FEEDBACK_DURATION_MS = 1800;

type CopyField = "url" | "secret" | "curl";
type ToastTone = "info" | "success" | "warning" | "error";

function extractWebhookError(err: unknown, fallback: string): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    const trimmed = err.message.trim();
    if (trimmed) return trimmed;
  }
  return fallback;
}

function clampCooldownSeconds(raw: number): number {
  if (!Number.isFinite(raw)) return CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS;
  return Math.max(0, Math.min(CLUSTER_WEBHOOK_MAX_COOLDOWN_SECONDS, Math.round(raw)));
}

export function buildWebhookFullUrl(webhook: ClusterNodeWebhookInfo): string {
  const path = (webhook.ingressPath || webhook.endpoint || "").trim();
  if (!path) return "";
  if (/^https?:\/\//i.test(path)) return path;
  const origin =
    typeof window !== "undefined" && window.location?.origin ? window.location.origin : "";
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${origin}${normalizedPath}`;
}

export function buildWebhookCurlExample(url: string, needSecret: boolean): string {
  const lines = [`curl -X POST "${url}"`, '  -H "Content-Type: application/json"'];
  if (needSecret) lines.push('  -H "X-Webhook-Secret: <your-webhook-secret>"');
  lines.push(`  -d '{"event":"alert","summary":"外部事件已触发"}'`);
  return lines.join(" \\\n");
}

async function copyTextSafe(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Ignore clipboard failures in headless/restricted environments.
    }
  }
}

function WebhookDisabledCard({ disabled, onEnable }: { disabled: boolean; onEnable: () => void }) {
  return (
    <section
      data-testid="cluster-node-webhook-section"
      className="space-y-2 rounded-xl border border-border bg-bg/60 p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-meta font-medium text-muted">
          <Webhook className="h-3.5 w-3.5 shrink-0 text-faint" />
          <span>Webhook 事件唤醒</span>
        </div>
        <button
          type="button"
          data-testid="cluster-webhook-enable-btn"
          disabled={disabled}
          onClick={onEnable}
          className="shrink-0 rounded-lg border border-border-strong bg-surface px-2.5 py-1 text-caption font-medium text-accent transition-colors hover:bg-accent-soft disabled:opacity-45"
        >
          开启 Webhook
        </button>
      </div>
      <p className="text-caption leading-relaxed text-faint">
        开启后外部系统 POST 回调即可按需唤醒节点，平时保持零消耗休眠。
      </p>
    </section>
  );
}

function WebhookUrlRow({
  fullUrl,
  copied,
  onCopy,
}: {
  fullUrl: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <div
        data-testid="cluster-webhook-url"
        title={fullUrl}
        className="min-w-0 flex-1 truncate rounded-lg border border-border bg-surface px-2 py-1 font-mono text-micro text-fg select-all"
      >
        {fullUrl}
      </div>
      <button
        type="button"
        data-testid="cluster-webhook-copy-url-btn"
        onClick={onCopy}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border-strong bg-surface px-2 py-1 text-micro font-medium text-fg transition-colors hover:bg-hover"
      >
        {copied ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3 text-muted" />}
        <span>{copied ? "已复制" : "复制地址"}</span>
      </button>
    </div>
  );
}

function WebhookOneTimeSecretBanner({
  secret,
  copied,
  onCopy,
  onDismiss,
}: {
  secret: string;
  copied: boolean;
  onCopy: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      data-testid="cluster-webhook-secret-banner"
      className="space-y-1.5 rounded-lg border border-warning/35 bg-warning-soft px-2.5 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 text-caption font-semibold text-warning">
          <KeyRound className="h-3.5 w-3.5 shrink-0" />
          <span>仅此一次显示签名密钥</span>
        </span>
        <button
          type="button"
          aria-label="关闭密钥提示"
          onClick={onDismiss}
          className="rounded p-0.5 text-warning/80 transition-colors hover:bg-surface/60 hover:text-warning"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="flex items-center gap-1.5">
        <code
          data-testid="cluster-webhook-secret-value"
          className="min-w-0 flex-1 break-all rounded-md border border-warning/25 bg-surface/90 px-2 py-1 font-mono text-micro text-fg select-all"
        >
          {secret}
        </code>
        <button
          type="button"
          data-testid="cluster-webhook-copy-secret-btn"
          onClick={onCopy}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border-strong bg-surface px-2 py-1 text-micro font-medium text-fg transition-colors hover:bg-hover"
        >
          {copied ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3 text-muted" />}
          <span>{copied ? "已复制" : "复制密钥"}</span>
        </button>
      </div>
    </div>
  );
}

function WebhookControlsBox({
  webhook,
  directMode,
  signatureRequired,
  disabled,
  onToggleSignature,
  onTest,
  onRotateSecret,
  onDelete,
}: {
  webhook: ClusterNodeWebhookInfo;
  directMode: boolean;
  signatureRequired: boolean;
  disabled: boolean;
  onToggleSignature: (next: boolean) => void;
  onTest: () => void;
  onRotateSecret: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="space-y-1.5 rounded-lg border border-border/80 bg-surface/70 px-2.5 py-2">
      <div className="flex items-center justify-between gap-2">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-caption text-fg">
          <input
            type="checkbox"
            aria-label="签名校验"
            checked={signatureRequired}
            disabled={disabled || directMode}
            onChange={(e) => onToggleSignature(e.target.checked)}
            className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
          />
          <span>签名校验</span>
        </label>
        {directMode ? (
          <span className="text-micro text-faint">直连模式始终校验密钥</span>
        ) : webhook.secretPreview ? (
          <span className="font-mono text-micro text-faint">{webhook.secretPreview}</span>
        ) : null}
      </div>

      {webhook.lastError && (
        <p className="rounded-md bg-warning-soft/70 px-2 py-1 text-micro leading-snug text-warning [overflow-wrap:anywhere]">
          最近触发提示：{webhook.lastError}
        </p>
      )}

      <div className="flex items-center gap-1.5 pt-0.5">
        <button
          type="button"
          data-testid="cluster-webhook-test-btn"
          disabled={disabled}
          onClick={onTest}
          className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-border-strong bg-surface px-2 py-1 text-caption font-medium text-accent transition-colors hover:bg-accent-soft disabled:opacity-45"
        >
          <Play className="h-3 w-3" />
          <span>发送测试</span>
        </button>
        <button
          type="button"
          data-testid="cluster-webhook-rotate-btn"
          disabled={disabled}
          onClick={onRotateSecret}
          className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-2 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-45"
        >
          <RotateCcw className="h-3 w-3" />
          <span>重置密钥</span>
        </button>
        <button
          type="button"
          data-testid="cluster-webhook-delete-btn"
          disabled={disabled}
          onClick={onDelete}
          className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-2 py-1 text-caption font-medium text-danger transition-colors hover:bg-danger hover:text-danger-fg disabled:opacity-45"
        >
          <Trash2 className="h-3 w-3" />
          <span>关闭</span>
        </button>
      </div>
    </div>
  );
}

function WebhookCurlBlock({
  curlText,
  copied,
  onCopy,
}: {
  curlText: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-micro font-medium text-faint">cURL 示例</span>
        <button
          type="button"
          data-testid="cluster-webhook-copy-curl-btn"
          onClick={onCopy}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-micro font-medium text-accent hover:bg-accent-soft"
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? "已复制" : "复制命令"}</span>
        </button>
      </div>
      <pre
        data-testid="cluster-webhook-curl-example"
        className="overflow-x-auto rounded-lg border border-border bg-bg/70 p-2 font-mono text-micro leading-relaxed text-fg select-text"
      >
        {curlText}
      </pre>
    </div>
  );
}

function WebhookAdvancedDetails({
  webhook,
  fullUrl,
  needSecret,
  disabled,
  curlCopied,
  onCopyCurl,
  onSaveConfig,
}: {
  webhook: ClusterNodeWebhookInfo;
  fullUrl: string;
  needSecret: boolean;
  disabled: boolean;
  curlCopied: boolean;
  onCopyCurl: (curl: string) => void;
  onSaveConfig: (promptTemplate: string, cooldownSeconds: number) => Promise<void>;
}) {
  const [promptDraft, setPromptDraft] = useState(webhook.promptTemplate);
  const [cooldownDraft, setCooldownDraft] = useState(webhook.cooldownSeconds);

  useEffect(() => {
    setPromptDraft(webhook.promptTemplate);
    setCooldownDraft(webhook.cooldownSeconds);
  }, [webhook.promptTemplate, webhook.cooldownSeconds]);

  const curlText = buildWebhookCurlExample(fullUrl, needSecret);
  const hasChanges =
    promptDraft !== webhook.promptTemplate || cooldownDraft !== webhook.cooldownSeconds;

  return (
    <details className="rounded-lg border border-border bg-surface/75 px-2.5 py-2">
      <summary className="cursor-pointer select-none text-caption font-medium text-muted hover:text-fg">
        接入示例（cURL）与触发模板
      </summary>
      <div className="mt-2.5 space-y-2.5">
        <WebhookCurlBlock curlText={curlText} copied={curlCopied} onCopy={() => onCopyCurl(curlText)} />
        <div className="space-y-1">
          <label htmlFor="cluster-webhook-prompt" className="text-micro font-medium text-muted">
            触发提示词模板（支持 {"{{event}}"}、{"{{summary}}"} 等变量）
          </label>
          <textarea
            id="cluster-webhook-prompt"
            aria-label="Webhook 触发模板"
            rows={2}
            value={promptDraft}
            disabled={disabled}
            onChange={(e) => setPromptDraft(e.target.value)}
            placeholder="例如：收到 {{event}} 告警：{{summary}}，请核查并给出处理建议。"
            className="oc-field-control w-full resize-none rounded-lg px-2 py-1.5 text-caption text-fg outline-none"
          />
        </div>
        <div className="flex items-end justify-between gap-2">
          <div className="space-y-1">
            <label htmlFor="cluster-webhook-cooldown" className="text-micro font-medium text-muted">
              冷却时间（秒）
            </label>
            <input
              id="cluster-webhook-cooldown"
              aria-label="Webhook 冷却秒数"
              type="number"
              min={0}
              max={CLUSTER_WEBHOOK_MAX_COOLDOWN_SECONDS}
              value={cooldownDraft}
              disabled={disabled}
              onChange={(e) => setCooldownDraft(clampCooldownSeconds(Number(e.target.value)))}
              className="oc-field-control w-24 rounded-lg px-2 py-1 text-caption tabular-nums text-fg outline-none"
            />
          </div>
          <button
            type="button"
            disabled={disabled || !hasChanges}
            onClick={() => void onSaveConfig(promptDraft, clampCooldownSeconds(cooldownDraft))}
            className="rounded-lg bg-accent px-2.5 py-1.5 text-caption font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-45"
          >
            保存配置
          </button>
        </div>
      </div>
    </details>
  );
}

function WebhookEnabledCard(props: {
  webhook: ClusterNodeWebhookInfo;
  oneTimeSecret: string | null;
  copiedField: CopyField | null;
  disabled: boolean;
  onCopy: (field: CopyField, value: string) => void;
  onDismissSecret: () => void;
  onToggleSignature: (next: boolean) => void;
  onTest: () => void;
  onRotateSecret: () => void;
  onDelete: () => void;
  onSaveConfig: (promptTemplate: string, cooldownSeconds: number) => Promise<void>;
}) {
  const { webhook, oneTimeSecret, copiedField, disabled } = props;
  const fullUrl = buildWebhookFullUrl(webhook);
  const directMode = !webhook.ingressPath;
  const signatureRequired = directMode || webhook.requireSignature;
  const statusTone =
    webhook.lastStatus === "error"
      ? "failed"
      : webhook.lastStatus === "blocked"
        ? "attention"
        : "done";

  return (
    <section
      data-testid="cluster-node-webhook-section"
      className="space-y-2.5 rounded-xl border border-border bg-bg/60 p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-meta font-medium text-fg">
          <Webhook className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span>Webhook 事件唤醒</span>
          <StatusPill tone={statusTone} size="sm" decorative />
        </div>
        <span
          className="shrink-0 text-micro tabular-nums text-faint"
          title={webhook.lastFiredAt ? `最近触发：${formatClusterTime(webhook.lastFiredAt)}` : undefined}
        >
          已触发 {webhook.fireCount} 次
        </span>
      </div>

      <WebhookUrlRow fullUrl={fullUrl} copied={copiedField === "url"} onCopy={() => props.onCopy("url", fullUrl)} />

      {oneTimeSecret && (
        <WebhookOneTimeSecretBanner
          secret={oneTimeSecret}
          copied={copiedField === "secret"}
          onCopy={() => props.onCopy("secret", oneTimeSecret)}
          onDismiss={props.onDismissSecret}
        />
      )}

      <WebhookControlsBox
        webhook={webhook}
        directMode={directMode}
        signatureRequired={signatureRequired}
        disabled={disabled}
        onToggleSignature={props.onToggleSignature}
        onTest={props.onTest}
        onRotateSecret={props.onRotateSecret}
        onDelete={props.onDelete}
      />

      <WebhookAdvancedDetails
        webhook={webhook}
        fullUrl={fullUrl}
        needSecret={signatureRequired}
        disabled={disabled}
        curlCopied={copiedField === "curl"}
        onCopyCurl={(curl) => props.onCopy("curl", curl)}
        onSaveConfig={props.onSaveConfig}
      />
    </section>
  );
}

function useWebhookCopyFeedback(nodeId: string) {
  const [copiedField, setCopiedField] = useState<CopyField | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    void nodeId;
    setCopiedField(null);
  }, [nodeId]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const copyField = useCallback((field: CopyField, value: string) => {
    void copyTextSafe(value);
    setCopiedField(field);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopiedField(null);
      timerRef.current = null;
    }, COPY_FEEDBACK_DURATION_MS);
  }, []);

  return { copiedField, copyField };
}

function useWebhookActions(params: {
  auth: AuthSession | null;
  nodeId: string;
  onApplySnapshot: (snapshot: AssistantClusterSnapshot) => void;
  onShowToast: (message: string, tone?: ToastTone) => void;
}) {
  const { auth, nodeId, onApplySnapshot, onShowToast } = params;
  const [localBusy, setLocalBusy] = useState(false);
  const [oneTimeSecret, setOneTimeSecret] = useState<string | null>(null);

  useEffect(() => {
    void nodeId;
    setOneTimeSecret(null);
  }, [nodeId]);

  const runConfigure = useCallback(
    async (req: ConfigureClusterNodeWebhookRequest, okMessage: string) => {
      if (!auth) return;
      setLocalBusy(true);
      try {
        const res = await configureClusterNodeWebhook(auth, nodeId, req);
        if (res.snapshot) onApplySnapshot(res.snapshot);
        if (res.secret) setOneTimeSecret(res.secret);
        onShowToast(okMessage, "success");
      } catch (err) {
        onShowToast(extractWebhookError(err, "Webhook 设置保存失败"), "error");
      } finally {
        setLocalBusy(false);
      }
    },
    [auth, nodeId, onApplySnapshot, onShowToast],
  );

  const runTest = useCallback(async () => {
    if (!auth) return;
    setLocalBusy(true);
    try {
      const res = await testClusterNodeWebhook(auth, nodeId, {});
      if (res.snapshot) onApplySnapshot(res.snapshot);
      if (res.approvalPending) onShowToast("Webhook 测试事件等待审批，尚未派发", "warning");
      else onShowToast("已发送 Webhook 测试事件并唤醒节点", "success");
    } catch (err) {
      onShowToast(extractWebhookError(err, "发送 Webhook 测试失败"), "error");
    } finally {
      setLocalBusy(false);
    }
  }, [auth, nodeId, onApplySnapshot, onShowToast]);

  const runDelete = useCallback(async () => {
    if (!auth) return;
    setLocalBusy(true);
    try {
      const res = await deleteClusterNodeWebhook(auth, nodeId);
      if (res.snapshot) onApplySnapshot(res.snapshot);
      setOneTimeSecret(null);
      onShowToast("已关闭 Webhook 事件唤醒", "info");
    } catch (err) {
      onShowToast(extractWebhookError(err, "关闭 Webhook 失败"), "error");
    } finally {
      setLocalBusy(false);
    }
  }, [auth, nodeId, onApplySnapshot, onShowToast]);

  return {
    localBusy,
    oneTimeSecret,
    dismissSecret: () => setOneTimeSecret(null),
    runConfigure,
    runTest,
    runDelete,
  };
}

export interface ClusterNodeWebhookSectionProps {
  readonly auth: AuthSession | null;
  readonly node: ClusterNode;
  readonly busy: boolean;
  readonly onApplySnapshot: (snapshot: AssistantClusterSnapshot) => void;
  readonly onShowToast: (message: string, tone?: ToastTone) => void;
}

export function ClusterNodeWebhookSection({
  auth,
  node,
  busy,
  onApplySnapshot,
  onShowToast,
}: ClusterNodeWebhookSectionProps) {
  const [confirm, confirmElement] = useConfirm();
  const { copiedField, copyField } = useWebhookCopyFeedback(node.id);
  const actions = useWebhookActions({ auth, nodeId: node.id, onApplySnapshot, onShowToast });
  const disabled = busy || actions.localBusy || !auth;
  const webhook = node.webhook;

  if (!webhook || !webhook.enabled) {
    return (
      <WebhookDisabledCard
        disabled={disabled}
        onEnable={() => void actions.runConfigure({ enabled: true }, "已开启 Webhook 事件唤醒")}
      />
    );
  }

  return (
    <>{confirmElement}<WebhookEnabledCard
      webhook={webhook}
      oneTimeSecret={actions.oneTimeSecret}
      copiedField={copiedField}
      disabled={disabled}
      onCopy={copyField}
      onDismissSecret={actions.dismissSecret}
      onToggleSignature={(requireSignature) =>
        void actions.runConfigure(
          { requireSignature },
          requireSignature ? "已开启 Webhook 签名校验" : "已关闭 Webhook 签名校验",
        )
      }
      onTest={async () => {
        if (await confirm({ title: "试跑 Webhook？", confirmText: "确认试跑",
          body: "将实际唤醒当前岗位并计入今日次数。不更改正式事件的触发次数和冷却时间。" })) await actions.runTest();
      }}
      onRotateSecret={() =>
        void actions.runConfigure({ rotateSecret: true }, "已重置 Webhook 签名密钥")
      }
      onDelete={() => void actions.runDelete()}
      onSaveConfig={(promptTemplate, cooldownSeconds) =>
        actions.runConfigure({ promptTemplate, cooldownSeconds }, "Webhook 触发配置已保存")
      }
    /></>
  );
}
