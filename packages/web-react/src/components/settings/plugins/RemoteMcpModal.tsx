import {
  CheckCircle2,
  ExternalLink,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  type RemoteMcpAuthType,
  type RemoteMcpProbeResult,
  type RemoteMcpServerView,
  type RemoteMcpTransport,
  remoteMcpApi,
} from "../../../lib/remoteMcpApi";
import {
  MODAL_QUICK_PRESET_SLUGS,
  REMOTE_MCP_PRESETS,
  type RemoteMcpPreset,
  type RemoteMcpPresetAuthMode,
  detectTransportFromUrl,
} from "../../../lib/remoteMcpPresets";
import type { AuthSession } from "../../../lib/types";
import { Alert, Badge, Button, Chip, Field, Input, Modal, SegmentedControl } from "../../ui";
import { errText } from "./shared";

interface HeaderRow {
  id: number;
  key: string;
  value: string;
}

export interface RemoteMcpModalProps {
  auth: AuthSession;
  open: boolean;
  editing: RemoteMcpServerView | null;
  preset?: RemoteMcpPreset | null;
  onClose: () => void;
  onSaved: (server: RemoteMcpServerView) => void;
}

const TRANSPORT_OPTIONS: ReadonlyArray<{ value: RemoteMcpTransport; label: string }> = [
  { value: "streamable-http", label: "Streamable HTTP" },
  { value: "sse", label: "SSE" },
];

const AUTH_OPTIONS: ReadonlyArray<{ value: RemoteMcpPresetAuthMode; label: string }> = [
  { value: "none", label: "无鉴权" },
  { value: "bearer", label: "Bearer Token" },
  { value: "query-param", label: "Query 密钥" },
  { value: "headers", label: "自定义 Headers" },
];

const QUICK_MODAL_PRESETS: readonly RemoteMcpPreset[] = MODAL_QUICK_PRESET_SLUGS.map((slug) =>
  REMOTE_MCP_PRESETS.find((p) => p.slug === slug),
).filter((p): p is RemoteMcpPreset => Boolean(p));

function toApiAuthType(mode: RemoteMcpPresetAuthMode): RemoteMcpAuthType {
  return mode === "query-param" ? "none" : mode;
}

export function RemoteMcpModal({
  auth,
  open,
  editing,
  preset = null,
  onClose,
  onSaved,
}: RemoteMcpModalProps) {
  const [activePreset, setActivePreset] = useState<RemoteMcpPreset | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [mcpCode, setMcpCode] = useState("");
  const [transport, setTransport] = useState<RemoteMcpTransport>("streamable-http");
  const [authMode, setAuthMode] = useState<RemoteMcpPresetAuthMode>("none");
  const [bearerToken, setBearerToken] = useState("");
  const [queryParamName, setQueryParamName] = useState("key");
  const [queryParamValue, setQueryParamValue] = useState("");
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>([{ id: 1, key: "", value: "" }]);
  const [nextRowId, setNextRowId] = useState(2);

  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<RemoteMcpProbeResult | null>(null);
  const [probeErr, setProbeErr] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  const applyPresetToForm = (target: RemoteMcpPreset | null) => {
    setActivePreset(target);
    setBearerToken("");
    setQueryParamValue("");
    setHeaderRows([{ id: 1, key: "", value: "" }]);
    setNextRowId(2);
    setProbeResult(null);
    setProbeErr(null);
    setSaveErr(null);

    if (target) {
      setName(target.name);
      setTransport(target.transport);
      setAuthMode(target.authMode);
      setQueryParamName(target.queryParamName ?? "key");
      if (target.mcpCodeTemplate) {
        setMcpCode(target.mcpCodeTemplate.defaultCode);
        setUrl(target.mcpCodeTemplate.buildUrl(target.mcpCodeTemplate.defaultCode));
      } else {
        setMcpCode("");
        setUrl(target.defaultUrl);
      }
    } else {
      setName("");
      setUrl("");
      setMcpCode("");
      setTransport("streamable-http");
      setAuthMode("none");
      setQueryParamName("key");
    }
  };

  useEffect(() => {
    if (!open) return;
    if (editing) {
      const existingQueryKeys = editing.queryParamKeys ?? [];
      const initialMode: RemoteMcpPresetAuthMode =
        editing.authType === "bearer"
          ? "bearer"
          : editing.authType === "headers"
            ? "headers"
            : existingQueryKeys.length > 0
              ? "query-param"
              : "none";

      setActivePreset(null);
      setName(editing.name);
      setUrl(editing.url);
      setMcpCode("");
      setTransport(editing.transport);
      setAuthMode(initialMode);
      setBearerToken("");
      setQueryParamName(existingQueryKeys[0] ?? "key");
      setQueryParamValue("");
      setHeaderRows(
        editing.authType === "headers" && editing.headerKeys.length > 0
          ? editing.headerKeys.map((k, idx) => ({ id: idx + 1, key: k, value: "" }))
          : [{ id: 1, key: "", value: "" }],
      );
      setNextRowId(Math.max(2, editing.headerKeys.length + 2));
    } else if (preset) {
      applyPresetToForm(preset);
    } else {
      applyPresetToForm(null);
    }
    setProbeResult(null);
    setProbeErr(null);
    setSaveErr(null);
    setProbing(false);
    setSaving(false);
  }, [open, editing, preset]);

  const collectHeaders = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const row of headerRows) {
      const k = row.key.trim();
      const v = row.value.trim();
      if (k && v) out[k] = v;
    }
    return out;
  };

  const collectQueryParams = (): Record<string, string> => {
    const k = queryParamName.trim();
    const v = queryParamValue.trim();
    return k && v ? { [k]: v } : {};
  };

  const hasAuthInput = (): boolean => {
    if (authMode === "none") return true;
    if (authMode === "bearer") return bearerToken.trim().length > 0;
    if (authMode === "query-param") {
      return queryParamName.trim().length > 0 && queryParamValue.trim().length > 0;
    }
    return Object.keys(collectHeaders()).length > 0;
  };

  const existingQueryKeys = editing?.queryParamKeys ?? [];
  const canKeepExistingCreds = Boolean(
    editing &&
      editing.hasCredentials &&
      ((authMode === "bearer" && editing.authType === "bearer") ||
        (authMode === "headers" && editing.authType === "headers") ||
        (authMode === "query-param" &&
          existingQueryKeys.length > 0 &&
          (queryParamName.trim() === "" || queryParamName.trim() === existingQueryKeys[0]))),
  );

  const canProbePreview =
    url.trim().length > 0 && (authMode === "none" || hasAuthInput());

  const canSave =
    name.trim().length > 0 &&
    url.trim().length > 0 &&
    (authMode === "none" || hasAuthInput() || canKeepExistingCreds);

  const handleProbePreview = async () => {
    if (!canProbePreview || probing) return;
    setProbing(true);
    setProbeErr(null);
    setProbeResult(null);
    try {
      const result = await remoteMcpApi.probePreview(auth, {
        url: url.trim(),
        transport,
        authType: toApiAuthType(authMode),
        ...(authMode === "bearer" ? { bearerToken: bearerToken.trim() } : {}),
        ...(authMode === "headers" ? { headers: collectHeaders() } : {}),
        ...(authMode === "query-param" ? { queryParams: collectQueryParams() } : {}),
      });
      setProbeResult(result);
    } catch (e) {
      setProbeErr(errText(e, "连接测试失败，请检查地址与鉴权配置"));
    } finally {
      setProbing(false);
    }
  };

  const handleSave = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    setSaveErr(null);
    try {
      if (editing) {
        const hadQueryCreds = existingQueryKeys.length > 0;
        const patch: Parameters<typeof remoteMcpApi.updateServer>[2] = {
          name: name.trim(),
          url: url.trim(),
          transport,
          authType: toApiAuthType(authMode),
        };
        if (authMode === "bearer" && bearerToken.trim()) {
          patch.bearerToken = bearerToken.trim();
        } else if (authMode === "headers" && Object.keys(collectHeaders()).length > 0) {
          patch.headers = collectHeaders();
        } else if (authMode === "query-param") {
          const qp = collectQueryParams();
          if (Object.keys(qp).length > 0) {
            patch.queryParams = qp;
          }
        } else if (authMode === "none" && hadQueryCreds) {
          patch.clearCredentials = true;
        }
        const res = await remoteMcpApi.updateServer(auth, editing.id, patch);
        onSaved(res.server);
      } else {
        const res = await remoteMcpApi.createServer(auth, {
          name: name.trim(),
          ...(activePreset && !activePreset.allowMultiple ? { slug: activePreset.slug } : {}),
          url: url.trim(),
          transport,
          authType: toApiAuthType(authMode),
          ...(authMode === "bearer" ? { bearerToken: bearerToken.trim() } : {}),
          ...(authMode === "headers" ? { headers: collectHeaders() } : {}),
          ...(authMode === "query-param" ? { queryParams: collectQueryParams() } : {}),
          autoProbe: true,
        });
        onSaved(res.server);
      }
      onClose();
    } catch (e) {
      setSaveErr(errText(e, "保存 Remote MCP 服务失败"));
    } finally {
      setSaving(false);
    }
  };

  const showQuickPresetBar = !editing && !preset;
  const modalTitle = editing
    ? `编辑 MCP 服务：${editing.name}`
    : activePreset
      ? `接入 ${activePreset.name}`
      : "添加自定义 MCP 服务（Remote MCP）";

  return (
    <Modal
      open={open}
      size="lg"
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title={modalTitle}
      description="支持标准 Streamable HTTP / SSE MCP 协议，动态拉取 tools/list；凭据经服务端 KMS 加密托管，永不进入容器。"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={probing}
            disabled={!canProbePreview}
            onClick={() => void handleProbePreview()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>测试连接并拉取工具</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            loading={saving}
            disabled={!canSave}
            onClick={() => void handleSave()}
          >
            {editing ? "保存修改" : "保存服务"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5">
        <div className="oc-callout oc-callout-info flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-meta text-muted">
          <ShieldCheck size={16} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
          <span>
            凭据仅保存在 Master 加密存储中，工具调用由 Master 代发并注入请求头或 Query 参数，Agent 容器无法读取明文密钥。
          </span>
        </div>

        {showQuickPresetBar && (
          <div
            data-testid="remote-mcp-modal-quick-presets"
            className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border/80 bg-bg/50 px-3 py-2"
          >
            <span className="mr-1 text-caption font-medium text-muted">快捷模板</span>
            {QUICK_MODAL_PRESETS.map((item) => {
              const selected = activePreset?.slug === item.slug;
              return (
                <Chip
                  key={item.slug}
                  size="sm"
                  selected={selected}
                  onClick={() => applyPresetToForm(selected ? null : item)}
                >
                  {item.shortName}
                </Chip>
              );
            })}
            {activePreset && (
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                onClick={() => applyPresetToForm(null)}
              >
                <X size={13} aria-hidden="true" />
                <span>清除</span>
              </Button>
            )}
          </div>
        )}

        {activePreset && (
          <div
            data-testid="remote-mcp-preset-guide"
            className="rounded-xl border border-border bg-bg/50 px-3.5 py-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-meta font-medium text-fg">
                <Badge tone="neutral" size="sm">
                  {activePreset.vendor}
                </Badge>
                <span>接入指引</span>
              </div>
              <a
                href={activePreset.consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-caption font-medium text-accent hover:underline"
              >
                <span>{activePreset.consoleLabel}</span>
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </div>
            <ol className="mt-1.5 list-decimal space-y-0.5 pl-4 text-caption text-muted">
              {activePreset.setupSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        )}

        {saveErr && (
          <Alert tone="danger" density="compact">
            {saveErr}
          </Alert>
        )}

        <Field label="服务名称" required>
          <Input
            value={name}
            maxLength={120}
            placeholder="例如：GNSS-X 地学工具"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>

        {activePreset?.mcpCodeTemplate && (
          <Field
            label={activePreset.mcpCodeTemplate.label}
            hint={activePreset.mcpCodeTemplate.hint}
          >
            <Input
              value={mcpCode}
              maxLength={120}
              placeholder={activePreset.mcpCodeTemplate.placeholder}
              autoComplete="off"
              onChange={(e) => {
                const nextCode = e.target.value;
                setMcpCode(nextCode);
                if (activePreset.mcpCodeTemplate) {
                  setUrl(activePreset.mcpCodeTemplate.buildUrl(nextCode));
                }
              }}
            />
          </Field>
        )}

        <Field
          label="Server URL"
          required
          hint={
            authMode === "query-param"
              ? "仅填写基础端点，无需将密钥拼入 URL；服务端将安全追加加密 Query 参数。"
              : "仅支持公网 https:// 端点，内置 SSRF 与私网 IP 防护。"
          }
        >
          <Input
            type="url"
            value={url}
            maxLength={1024}
            placeholder={activePreset?.urlPlaceholder || "https://mcp.gnss-x.ac.cn/rpc"}
            autoComplete="off"
            onChange={(e) => {
              const nextUrl = e.target.value;
              setUrl(nextUrl);
              if (activePreset?.autoDetectSseFromUrl) {
                const detected = detectTransportFromUrl(nextUrl);
                if (detected) setTransport(detected);
              }
            }}
          />
        </Field>

        <div className="flex flex-col gap-3">
          <Field label="传输方式">
            <SegmentedControl
              aria-label="MCP 传输方式"
              value={transport}
              onValueChange={setTransport}
              options={TRANSPORT_OPTIONS}
              size="sm"
            />
          </Field>

          <Field label="鉴权方式">
            <SegmentedControl
              aria-label="MCP 鉴权方式"
              value={authMode}
              onValueChange={(next) => {
                setAuthMode(next);
                setProbeErr(null);
              }}
              options={AUTH_OPTIONS}
              size="sm"
            />
          </Field>
        </div>

        {authMode === "bearer" && (
          <Field
            label={activePreset?.credentialLabel || "Bearer Token"}
            required={!canKeepExistingCreds}
            hint={
              canKeepExistingCreds
                ? "已安全存储加密 Token；留空则保持原有凭据不变，重新输入将覆盖。"
                : activePreset?.credentialHint ||
                  "服务端请求时将自动注入 Authorization: Bearer <token>。"
            }
          >
            <Input
              type="password"
              value={bearerToken}
              autoComplete="off"
              placeholder={
                canKeepExistingCreds
                  ? "••••••••（留空保留已有 Token）"
                  : activePreset?.credentialPlaceholder || "输入访问令牌"
              }
              onChange={(e) => setBearerToken(e.target.value)}
            />
          </Field>
        )}

        {authMode === "query-param" && (
          <Field
            label={activePreset?.credentialLabel || "Query 参数密钥"}
            required={!canKeepExistingCreds}
            hint={
              canKeepExistingCreds
                ? `已加密托管 Query 参数：${existingQueryKeys.join(", ")}。留空保持原有密钥不变，重新输入将覆盖。`
                : activePreset?.credentialHint ||
                  "密钥仅在服务端加密存储，调用时自动以 ?参数名=密钥 注入，不写入 URL 明文。"
            }
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                value={queryParamName}
                maxLength={64}
                aria-label="Query 参数名"
                placeholder="参数名（如 key / ak）"
                autoComplete="off"
                className="sm:w-36 sm:shrink-0"
                onChange={(e) => setQueryParamName(e.target.value)}
              />
              <Input
                type="password"
                value={queryParamValue}
                maxLength={512}
                aria-label={activePreset?.credentialLabel || "Query 密钥值"}
                placeholder={
                  canKeepExistingCreds
                    ? "••••••••（留空保留已有密钥）"
                    : activePreset?.credentialPlaceholder || "输入 Query 密钥值"
                }
                autoComplete="off"
                className="flex-1"
                onChange={(e) => setQueryParamValue(e.target.value)}
              />
            </div>
          </Field>
        )}

        {authMode === "headers" && (
          <Field
            label="自定义 Headers"
            required={!canKeepExistingCreds}
            hint={
              canKeepExistingCreds
                ? `已加密存储 Header 键：${editing?.headerKeys.join(", ") || "—"}。留空保留原值，填写将整体更新。`
                : activePreset?.credentialHint ||
                  "自定义请求头键值对（例如 X-API-Key）。值仅在服务端加密存储，不回显。"
            }
          >
            <div className="flex flex-col gap-2">
              {headerRows.map((row) => (
                <div key={row.id} className="flex items-center gap-2">
                  <Input
                    value={row.key}
                    placeholder="Header 名称（如 X-API-Key）"
                    autoComplete="off"
                    className="flex-1"
                    onChange={(e) =>
                      setHeaderRows((prev) =>
                        prev.map((item) =>
                          item.id === row.id ? { ...item, key: e.target.value } : item,
                        ),
                      )
                    }
                  />
                  <Input
                    type="password"
                    value={row.value}
                    placeholder="Header 值"
                    autoComplete="off"
                    className="flex-1"
                    onChange={(e) =>
                      setHeaderRows((prev) =>
                        prev.map((item) =>
                          item.id === row.id ? { ...item, value: e.target.value } : item,
                        ),
                      )
                    }
                  />
                  {headerRows.length > 1 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label="删除 Header"
                      onClick={() =>
                        setHeaderRows((prev) => prev.filter((item) => item.id !== row.id))
                      }
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </Button>
                  )}
                </div>
              ))}
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setHeaderRows((prev) => [...prev, { id: nextRowId, key: "", value: "" }]);
                    setNextRowId((n) => n + 1);
                  }}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>添加 Header</span>
                </Button>
              </div>
            </div>
          </Field>
        )}

        {probeErr && (
          <Alert tone="danger" density="compact">
            {probeErr}
          </Alert>
        )}

        {probeResult && (
          <div
            data-testid="remote-mcp-probe-preview"
            className="rounded-xl border border-border bg-surface p-3"
          >
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-body font-medium text-fg">
                <CheckCircle2 size={15} className="text-success" aria-hidden="true" />
                <span>
                  连接成功
                  {probeResult.serverInfo?.name ? ` · ${probeResult.serverInfo.name}` : ""}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Badge tone="success" size="sm">
                  发现 {probeResult.tools.length} 个工具
                </Badge>
                <Badge tone="neutral" size="sm">
                  {probeResult.latencyMs}ms
                </Badge>
              </div>
            </div>
            {probeResult.tools.length === 0 ? (
              <p className="text-meta text-muted">远端服务握手成功，但暂未返回任何工具定义。</p>
            ) : (
              <ul className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                {probeResult.tools.map((tool) => (
                  <li
                    key={tool.name}
                    className="flex items-start gap-2 rounded-lg bg-hover/60 px-2.5 py-1.5 text-meta"
                  >
                    <Wrench size={13} className="mt-0.5 shrink-0 text-muted" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-caption font-semibold text-fg">
                        {tool.name}
                      </div>
                      {tool.description && (
                        <div className="line-clamp-2 text-caption text-muted">
                          {tool.description}
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
