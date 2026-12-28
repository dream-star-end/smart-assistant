import { ChevronDown, ExternalLink, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { getPluginStoreMeta } from "../../../lib/pluginStoreCatalog";
import {
  type RemoteMcpAuthType,
  type RemoteMcpServerView,
  type RemoteMcpTransport,
  type UpdateRemoteMcpInput,
  remoteMcpApi,
} from "../../../lib/remoteMcpApi";
import {
  type RemoteMcpPreset,
  type RemoteMcpPresetAuthMode,
  detectTransportFromUrl,
} from "../../../lib/remoteMcpPresets";
import type { AuthSession } from "../../../lib/types";
import { Alert, Button, Field, Input, Modal, SegmentedControl } from "../../ui";
import { PluginBrandIcon } from "./PluginBrandIcon";
import { errText, probeErrorText } from "./shared";

export interface SimplePresetConnectModalProps {
  auth: AuthSession;
  open: boolean;
  preset: RemoteMcpPreset | null;
  editingServer?: RemoteMcpServerView | null;
  onClose: () => void;
  /** Silent sync callback when a record is created/updated on the backend but still failing probe. */
  onServerChange?: (server: RemoteMcpServerView) => void;
  onSaved: (server: RemoteMcpServerView) => void;
}

const TRANSPORT_OPTIONS: ReadonlyArray<{ value: RemoteMcpTransport; label: string }> = [
  { value: "streamable-http", label: "Streamable HTTP" },
  { value: "sse", label: "SSE" },
];

function toApiAuthType(mode: RemoteMcpPresetAuthMode): RemoteMcpAuthType {
  return mode === "query-param" ? "none" : mode;
}

export function SimplePresetConnectModal({
  auth,
  open,
  preset,
  editingServer = null,
  onClose,
  onServerChange,
  onSaved,
}: SimplePresetConnectModalProps) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [mcpCode, setMcpCode] = useState("");
  const [transport, setTransport] = useState<RemoteMcpTransport>("streamable-http");
  const [queryParamName, setQueryParamName] = useState("key");
  const [credential, setCredential] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [activeServer, setActiveServer] = useState<RemoteMcpServerView | null>(null);
  const [probeWarning, setProbeWarning] = useState<string | null>(null);

  const storeMeta = preset ? getPluginStoreMeta(preset.slug) : null;

  useEffect(() => {
    if (!open || !preset) return;
    const meta = getPluginStoreMeta(preset.slug);
    if (editingServer) {
      setName(editingServer.name);
      setUrl(editingServer.url);
      setTransport(editingServer.transport);
      setQueryParamName(editingServer.queryParamKeys?.[0] ?? preset.queryParamName ?? "key");
      setMcpCode(preset.mcpCodeTemplate?.defaultCode ?? "");
    } else {
      setName(meta.serviceName ?? meta.displayName);
      setTransport(preset.transport);
      setQueryParamName(preset.queryParamName ?? "key");
      if (preset.mcpCodeTemplate) {
        setMcpCode(preset.mcpCodeTemplate.defaultCode);
        setUrl(preset.mcpCodeTemplate.buildUrl(preset.mcpCodeTemplate.defaultCode));
      } else {
        setMcpCode("");
        setUrl(preset.defaultUrl);
      }
    }
    setCredential("");
    setSaveErr(null);
    setActiveServer(null);
    setProbeWarning(null);
    setSaving(false);
  }, [open, preset, editingServer]);

  if (!preset || !storeMeta) {
    return null;
  }

  const effectiveServer = activeServer ?? editingServer;
  const existingQueryKeys = effectiveServer?.queryParamKeys ?? [];
  const canKeepExistingCreds = Boolean(
    effectiveServer?.hasCredentials &&
      ((preset.authMode === "bearer" && effectiveServer.authType === "bearer") ||
        (preset.authMode === "query-param" &&
          existingQueryKeys.length > 0 &&
          (queryParamName.trim() === "" || queryParamName.trim() === existingQueryKeys[0]))),
  );

  const needsCredential =
    preset.authMode === "bearer" || preset.authMode === "query-param";
  const hasCredentialInput =
    preset.authMode === "bearer"
      ? credential.trim().length > 0
      : preset.authMode === "query-param"
        ? queryParamName.trim().length > 0 && credential.trim().length > 0
        : true;

  const canSave =
    name.trim().length > 0 &&
    url.trim().length > 0 &&
    (!needsCredential || hasCredentialInput || canKeepExistingCreds);

  const handleUrlChange = (nextUrl: string) => {
    setUrl(nextUrl);
    if (preset.autoDetectSseFromUrl) {
      const detected = detectTransportFromUrl(nextUrl);
      if (detected) setTransport(detected);
    }
  };

  const handleProbeResult = (server: RemoteMcpServerView) => {
    if (server.lastProbeError) {
      onServerChange?.(server);
      setActiveServer(server);
      setProbeWarning(probeErrorText(server.lastProbeError));
      return;
    }
    setProbeWarning(null);
    onSaved(server);
    onClose();
  };

  const handleSubmit = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    setSaveErr(null);
    setProbeWarning(null);
    const authType = toApiAuthType(preset.authMode);

    try {
      if (effectiveServer) {
        const patch: UpdateRemoteMcpInput = {
          name: name.trim(),
          url: url.trim(),
          transport,
          authType,
        };
        if (preset.authMode === "bearer" && credential.trim()) {
          patch.bearerToken = credential.trim();
        } else if (
          preset.authMode === "query-param" &&
          queryParamName.trim() &&
          credential.trim()
        ) {
          patch.queryParams = { [queryParamName.trim()]: credential.trim() };
        }
        const connectionChanged =
          url.trim() !== effectiveServer.url ||
          transport !== effectiveServer.transport ||
          authType !== effectiveServer.authType ||
          patch.bearerToken !== undefined ||
          patch.queryParams !== undefined;
        const res = await remoteMcpApi.updateServer(auth, effectiveServer.id, patch);
        let savedServer = res.server;
        if (!connectionChanged && effectiveServer.lastProbeError) {
          try {
            const probed = await remoteMcpApi.probeServer(auth, res.server.id);
            savedServer = probed.server;
          } catch (probeErr) {
            savedServer = {
              ...res.server,
              lastProbeError: errText(probeErr, res.server.lastProbeError ?? "连接检测失败"),
            };
          }
        }
        handleProbeResult(savedServer);
      } else {
        const res = await remoteMcpApi.createServer(auth, {
          name: name.trim(),
          ...(!preset.allowMultiple ? { slug: preset.slug } : {}),
          url: url.trim(),
          transport,
          authType,
          ...(preset.authMode === "bearer" && credential.trim()
            ? { bearerToken: credential.trim() }
            : {}),
          ...(preset.authMode === "query-param" &&
          queryParamName.trim() &&
          credential.trim()
            ? { queryParams: { [queryParamName.trim()]: credential.trim() } }
            : {}),
          autoProbe: true,
        });
        handleProbeResult(res.server);
      }
    } catch (e) {
      setSaveErr(errText(e, "验证连接失败，请检查凭据或服务地址后重试"));
    } finally {
      setSaving(false);
    }
  };

  const credentialLabel =
    preset.authMode === "bearer"
      ? (preset.credentialLabel ?? "访问密钥 (API Key)")
      : (preset.credentialLabel ?? "服务密钥 (Key)");

  const submitLabel = probeWarning
    ? "重新验证并保存"
    : effectiveServer
      ? "保存更新"
      : "验证并安装";

  return (
    <Modal
      open={open && preset != null}
      size="md"
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title={
        <span className="flex items-center gap-3">
          <PluginBrandIcon
            slug={preset.slug}
            name={storeMeta.displayName}
            brandKey={storeMeta.brandKey}
            size="sm"
          />
          <span className="truncate">
            {effectiveServer ? `更新 ${storeMeta.displayName}` : `安装 ${storeMeta.displayName}`}
          </span>
        </span>
      }
      description="填写凭据后自动验证连接，密钥仅在服务端加密保存。"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          {probeWarning && activeServer && (
            <Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => {
                onSaved(activeServer);
                onClose();
              }}
            >
              仍先保留
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            loading={saving}
            disabled={!canSave}
            onClick={() => void handleSubmit()}
          >
            {submitLabel}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
      >
        <div
          data-testid="simple-preset-guide"
          className="rounded-xl border border-border bg-surface p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-meta font-semibold text-fg">两步完成接入</span>
            <a
              href={preset.consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-md text-meta font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>前往获取密钥</span>
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          </div>
          <ol className="mt-2 list-decimal space-y-1 pl-4 text-meta text-muted">
            <li>
              打开 {storeMeta.developer} 控制台，复制你的
              {preset.requiresCustomUrl && preset.authMode === "none"
                ? "专属服务地址"
                : "访问密钥"}
              。
            </li>
            <li>
              粘贴到下方输入框，点击「{submitLabel}」即可开始使用。
            </li>
          </ol>
        </div>

        {saveErr && (
          <Alert tone="danger" density="compact">
            {saveErr}
          </Alert>
        )}

        {probeWarning && (
          <Alert tone="warning" density="compact" data-testid="simple-preset-probe-error">
            连接验证失败：{probeWarning}。修改配置后可重新验证，也可点击「仍先保留」稍后再测。
          </Alert>
        )}

        {preset.requiresCustomUrl && (
          <Field
            label="服务地址"
            required
            hint="粘贴控制台生成的专属链接，系统会自动适配连接方式。"
          >
            <Input
              type="url"
              value={url}
              maxLength={1024}
              autoComplete="off"
              placeholder={preset.urlPlaceholder || "https://..."}
              onChange={(e) => handleUrlChange(e.target.value)}
            />
          </Field>
        )}

        {preset.mcpCodeTemplate && (
          <Field
            label={preset.mcpCodeTemplate.label}
            hint={preset.mcpCodeTemplate.hint}
          >
            <Input
              value={mcpCode}
              maxLength={120}
              autoComplete="off"
              placeholder={preset.mcpCodeTemplate.placeholder}
              onChange={(e) => {
                const nextCode = e.target.value;
                setMcpCode(nextCode);
                if (preset.mcpCodeTemplate) {
                  setUrl(preset.mcpCodeTemplate.buildUrl(nextCode));
                }
              }}
            />
          </Field>
        )}

        {needsCredential && (
          <Field
            label={credentialLabel}
            required={!canKeepExistingCreds}
            hint={
              canKeepExistingCreds
                ? "已安全托管原有密钥；留空保持不变，重新输入将覆盖。"
                : undefined
            }
          >
            <Input
              type="password"
              value={credential}
              maxLength={512}
              autoComplete="off"
              placeholder={
                canKeepExistingCreds
                  ? "••••••••（留空保留已有密钥）"
                  : preset.credentialPlaceholder || "粘贴你的访问密钥"
              }
              onChange={(e) => setCredential(e.target.value)}
            />
          </Field>
        )}

        <div className="flex items-center gap-2 rounded-xl bg-bg px-3 py-2 text-caption text-muted">
          <ShieldCheck size={14} className="shrink-0 text-accent" aria-hidden="true" />
          <span>密钥仅在服务端加密托管，不会以明文暴露给对话容器。</span>
        </div>

        <details className="group rounded-xl border border-border bg-bg/50">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-meta font-medium text-muted select-none transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
            <span>高级选项（自定义名称与连接地址）</span>
            <ChevronDown
              size={14}
              aria-hidden="true"
              className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180"
            />
          </summary>
          <div className="flex flex-col gap-3 border-t border-border px-3.5 pb-3.5 pt-3">
            <Field label="显示名称" required>
              <Input
                value={name}
                maxLength={120}
                placeholder={storeMeta.displayName}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>

            {!preset.requiresCustomUrl && (
              <Field label="连接地址" required>
                <Input
                  type="url"
                  value={url}
                  maxLength={1024}
                  autoComplete="off"
                  placeholder={preset.urlPlaceholder || preset.defaultUrl}
                  onChange={(e) => handleUrlChange(e.target.value)}
                />
              </Field>
            )}

            {preset.authMode === "query-param" && (
              <Field label="密钥参数名">
                <Input
                  value={queryParamName}
                  maxLength={64}
                  autoComplete="off"
                  placeholder="key"
                  onChange={(e) => setQueryParamName(e.target.value)}
                />
              </Field>
            )}

            <Field label="连接方式">
              <SegmentedControl
                aria-label="连接方式"
                value={transport}
                onValueChange={setTransport}
                options={TRANSPORT_OPTIONS}
                size="sm"
              />
            </Field>
          </div>
        </details>
      </form>
    </Modal>
  );
}
