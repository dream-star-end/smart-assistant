import {
  CheckCircle2,
  ChevronDown,
  ClipboardPaste,
  ExternalLink,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useUnsavedChangesGuard } from "../../../hooks/useUnsavedChangesGuard";
import {
  type RemoteMcpAuthType,
  type RemoteMcpProbeResult,
  type RemoteMcpServerView,
  type RemoteMcpTransport,
  remoteMcpApi,
} from "../../../lib/remoteMcpApi";
import {
  type RemoteMcpPreset,
  type RemoteMcpPresetAuthMode,
  detectTransportFromUrl,
} from "../../../lib/remoteMcpPresets";
import type { AuthSession } from "../../../lib/types";
import {
  Alert,
  Badge,
  Button,
  Field,
  Input,
  Modal,
  SegmentedControl,
  Textarea,
  useConfirm,
} from "../../ui";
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

function toApiAuthType(mode: RemoteMcpPresetAuthMode): RemoteMcpAuthType {
  return mode === "query-param" ? "none" : mode;
}

export interface ParsedRemoteMcpJsonConfig {
  name: string;
  url: string;
  transport: RemoteMcpTransport;
  authMode: RemoteMcpPresetAuthMode;
  bearerToken?: string;
  queryParamName?: string;
  queryParamValue?: string;
  headers?: Array<{ key: string; value: string }>;
}

export type ParseRemoteMcpJsonResult =
  | { ok: true; config: ParsedRemoteMcpJsonConfig; notice?: string }
  | { ok: false; isStdio?: boolean; error: string };

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json|jsonc)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/**
 * Parse common `{ mcpServers: { ... } }`, `{ servers: { ... } }`, or single-server MCP JSON
 * snippets into form fields, and explain clearly when a local stdio (`command`/`args`) config is pasted.
 */
export function parseRemoteMcpJsonConfig(raw: string): ParseRemoteMcpJsonResult {
  const cleaned = stripJsonCodeFence(raw);
  if (!cleaned) {
    return { ok: false, error: "请先粘贴 MCP JSON 配置" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { ok: false, error: "JSON 格式不正确，请检查引号、逗号或括号是否完整" };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: "请粘贴 JSON 对象（如 {\"mcpServers\": { ... }}）" };
  }

  const candidates: Array<{ keyName: string; cfg: Record<string, unknown> }> = [];
  if (isPlainRecord(parsed.mcpServers)) {
    for (const [k, v] of Object.entries(parsed.mcpServers)) {
      if (isPlainRecord(v)) candidates.push({ keyName: k, cfg: v });
    }
  } else if (isPlainRecord(parsed.servers)) {
    for (const [k, v] of Object.entries(parsed.servers)) {
      if (isPlainRecord(v)) candidates.push({ keyName: k, cfg: v });
    }
  } else if (
    typeof parsed.url === "string" ||
    typeof parsed.serverUrl === "string" ||
    typeof parsed.endpoint === "string" ||
    typeof parsed.command === "string" ||
    Array.isArray(parsed.args)
  ) {
    candidates.push({
      keyName: typeof parsed.name === "string" ? parsed.name.trim() : "",
      cfg: parsed,
    });
  } else {
    for (const [k, v] of Object.entries(parsed)) {
      if (
        isPlainRecord(v) &&
        (typeof v.url === "string" ||
          typeof v.serverUrl === "string" ||
          typeof v.endpoint === "string" ||
          typeof v.command === "string" ||
          Array.isArray(v.args))
      ) {
        candidates.push({ keyName: k, cfg: v });
      }
    }
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      error: "未识别到有效的 MCP 服务配置（请包含 mcpServers 或 url 字段）",
    };
  }

  const remoteCandidates = candidates.filter(({ cfg }) => {
    const u = cfg.url ?? cfg.serverUrl ?? cfg.endpoint;
    const rawType = String(cfg.transport ?? cfg.type ?? "").toLowerCase();
    return typeof u === "string" && u.trim().length > 0 && rawType !== "stdio";
  });

  if (remoteCandidates.length === 0) {
    const hasStdio = candidates.some(
      ({ cfg }) =>
        typeof cfg.command === "string" ||
        Array.isArray(cfg.args) ||
        String(cfg.transport ?? cfg.type ?? "").toLowerCase() === "stdio",
    );
    if (hasStdio) {
      return {
        ok: false,
        isStdio: true,
        error:
          "检测到本地 stdio（command / args）配置：云端工作区仅支持远程 Streamable HTTP / SSE 服务，本地 stdio MCP 需通过网关或桌面端桥接后再填写远程地址接入。",
      };
    }
    return { ok: false, error: "未找到远程服务 URL（url 字段）" };
  }

  const first = remoteCandidates[0];
  const cfg = first.cfg;
  const rawUrl = String(cfg.url ?? cfg.serverUrl ?? cfg.endpoint ?? "").trim();
  const explicitName = typeof cfg.name === "string" ? cfg.name.trim() : "";
  const name = explicitName || first.keyName;

  const rawTransport = String(cfg.transport ?? cfg.type ?? "").toLowerCase();
  const transport: RemoteMcpTransport = rawTransport.includes("sse")
    ? "sse"
    : rawTransport.includes("http") || rawTransport.includes("streamable")
      ? "streamable-http"
      : (detectTransportFromUrl(rawUrl) ?? "streamable-http");

  let url = rawUrl;
  let authMode: RemoteMcpPresetAuthMode = "none";
  let bearerToken: string | undefined;
  let queryParamName: string | undefined;
  let queryParamValue: string | undefined;
  let headers: Array<{ key: string; value: string }> | undefined;

  if (isPlainRecord(cfg.headers)) {
    const headerEntries = Object.entries(cfg.headers)
      .filter(([k, v]) => k.trim().length > 0 && typeof v === "string" && v.trim().length > 0)
      .map(([k, v]) => ({ key: k.trim(), value: String(v).trim() }));
    if (
      headerEntries.length === 1 &&
      headerEntries[0].key.toLowerCase() === "authorization" &&
      /^bearer\s+/i.test(headerEntries[0].value)
    ) {
      authMode = "bearer";
      bearerToken = headerEntries[0].value.replace(/^bearer\s+/i, "").trim();
    } else if (headerEntries.length > 0) {
      authMode = "headers";
      headers = headerEntries;
    }
  }

  if (authMode === "none") {
    const tokenCandidate = cfg.bearerToken ?? cfg.token ?? cfg.apiKey;
    if (typeof tokenCandidate === "string" && tokenCandidate.trim().length > 0) {
      authMode = "bearer";
      bearerToken = tokenCandidate.trim();
    }
  }

  if (authMode === "none") {
    try {
      const parsedUrl = new URL(rawUrl);
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        if (/^(key|ak|api_?key|token|secret)$/i.test(k) && v.trim().length > 0) {
          authMode = "query-param";
          queryParamName = k;
          queryParamValue = v.trim();
          parsedUrl.searchParams.delete(k);
          url = parsedUrl.toString();
          break;
        }
      }
    } catch {
      // Keep rawUrl if URL constructor rejects placeholder strings
    }
  }

  const notice =
    candidates.length > 1
      ? `已识别「${name || url}」（共 ${candidates.length} 个配置，已填入第 1 个远程服务）`
      : `已自动识别并填入「${name || url}」`;

  return {
    ok: true,
    config: {
      name,
      url,
      transport,
      authMode,
      ...(bearerToken ? { bearerToken } : {}),
      ...(queryParamName && queryParamValue ? { queryParamName, queryParamValue } : {}),
      ...(headers ? { headers } : {}),
    },
    notice,
  };
}

function RemoteMcpProbePreviewCard({ probeResult }: { probeResult: RemoteMcpProbeResult }) {
  return (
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
  );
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

  const [jsonPasteOpen, setJsonPasteOpen] = useState(false);
  const [jsonPasteText, setJsonPasteText] = useState("");
  const [jsonPasteFeedback, setJsonPasteFeedback] = useState<{
    tone: "success" | "warning" | "danger";
    text: string;
  } | null>(null);
  const [formDirty, setFormDirty] = useState(false);
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const guardClose = useUnsavedChangesGuard(open && formDirty, confirmDialog, {
    title: "放弃未保存的插件配置？",
    body: "当前自定义插件配置尚未保存，关闭后将丢失已填写内容。",
  });

  const handleRequestClose = useCallback(() => {
    if (saving) return;
    void guardClose(() => {
      setFormDirty(false);
      onClose();
    });
  }, [guardClose, onClose, saving]);

  const applyPresetToForm = useCallback((target: RemoteMcpPreset | null) => {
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
  }, []);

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
    setJsonPasteOpen(false);
    setJsonPasteText("");
    setJsonPasteFeedback(null);
    setFormDirty(false);
  }, [open, editing, preset, applyPresetToForm]);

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
    editing?.hasCredentials &&
      ((authMode === "bearer" && editing.authType === "bearer") ||
        (authMode === "headers" && editing.authType === "headers") ||
        (authMode === "query-param" &&
          existingQueryKeys.length > 0 &&
          (queryParamName.trim() === "" || queryParamName.trim() === existingQueryKeys[0]))),
  );

  const canProbePreview =
    url.trim().length > 0 && (authMode === "none" || hasAuthInput() || canKeepExistingCreds);

  const canSave =
    name.trim().length > 0 &&
    url.trim().length > 0 &&
    (authMode === "none" || hasAuthInput() || canKeepExistingCreds);

  const handleApplyJsonPaste = () => {
    const parsed = parseRemoteMcpJsonConfig(jsonPasteText);
    if (!parsed.ok) {
      setJsonPasteFeedback({
        tone: parsed.isStdio ? "warning" : "danger",
        text: parsed.error,
      });
      return;
    }
    const cfg = parsed.config;
    setActivePreset(null);
    if (cfg.name) setName(cfg.name);
    setUrl(cfg.url);
    setMcpCode("");
    setTransport(cfg.transport);
    setAuthMode(cfg.authMode);
    setBearerToken(cfg.bearerToken ?? "");
    setQueryParamName(cfg.queryParamName ?? "key");
    setQueryParamValue(cfg.queryParamValue ?? "");
    if (cfg.headers && cfg.headers.length > 0) {
      setHeaderRows(cfg.headers.map((h, i) => ({ id: nextRowId + i, key: h.key, value: h.value })));
      setNextRowId((n) => n + cfg.headers!.length);
    } else {
      setHeaderRows([{ id: nextRowId, key: "", value: "" }]);
      setNextRowId((n) => n + 1);
    }
    setProbeResult(null);
    setProbeErr(null);
    setSaveErr(null);
    setJsonPasteFeedback({
      tone: "success",
      text: parsed.notice ?? "已自动识别并填入服务配置",
    });
  };

  const handleProbePreview = async () => {
    if (!canProbePreview || probing) return;
    setProbing(true);
    setProbeErr(null);
    setProbeResult(null);
    try {
      const result = await remoteMcpApi.probePreview(auth, {
        ...(editing && canKeepExistingCreds ? { serverId: editing.id } : {}),
        url: url.trim(),
        transport,
        authType: toApiAuthType(authMode),
        ...(authMode === "bearer" && bearerToken.trim()
          ? { bearerToken: bearerToken.trim() }
          : {}),
        ...(authMode === "headers" && Object.keys(collectHeaders()).length > 0
          ? { headers: collectHeaders() }
          : {}),
        ...(authMode === "query-param" && Object.keys(collectQueryParams()).length > 0
          ? { queryParams: collectQueryParams() }
          : {}),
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
      setFormDirty(false);
      onClose();
    } catch (e) {
      setSaveErr(errText(e, "保存自定义插件失败"));
    } finally {
      setSaving(false);
    }
  };

  const showJsonPasteEntry = !editing && !preset;
  const modalTitle = editing
    ? `编辑自定义插件：${editing.name}`
    : activePreset
      ? `接入 ${activePreset.name}`
      : "粘贴 MCP 地址或配置";

  return (
    <>
      {confirmDialogEl}
      <Modal
        open={open}
        size="lg"
        mobile="sheet"
        onOpenChange={(isOpen) => !isOpen && handleRequestClose()}
        title={modalTitle}
        description="粘贴标准 MCP 配置 JSON 自动填表，或直接输入服务名称与远程地址连接。"
        footer={
          <>
            <Button variant="ghost" size="sm" disabled={saving} onClick={handleRequestClose}>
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
        <div
          className="flex flex-col gap-3.5"
          onInput={() => setFormDirty(true)}
          onChange={() => setFormDirty(true)}
        >
        {showJsonPasteEntry && (
          <div className="rounded-xl border border-border bg-bg/50">
            <button
              type="button"
              data-testid="remote-mcp-json-paste-toggle"
              aria-expanded={jsonPasteOpen}
              onClick={() => setJsonPasteOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left transition-colors hover:bg-hover/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-accent shadow-xs"
                >
                  <ClipboardPaste size={14} />
                </span>
                <span className="min-w-0">
                  <span className="block text-body font-medium text-fg">
                    粘贴 MCP JSON 一键自动识别
                  </span>
                  <span className="block truncate text-caption text-muted">
                    支持常见 mcpServers 配置片段，自动提取地址、协议与鉴权
                  </span>
                </span>
              </span>
              <ChevronDown
                size={15}
                aria-hidden="true"
                className={
                  jsonPasteOpen
                    ? "shrink-0 rotate-180 text-muted transition-transform duration-150"
                    : "shrink-0 text-muted transition-transform duration-150"
                }
              />
            </button>

            {jsonPasteOpen && (
              <div
                data-testid="remote-mcp-json-paste-panel"
                className="flex flex-col gap-2 border-t border-border/80 px-3.5 pb-3.5 pt-3"
              >
                <Textarea
                  rows={4}
                  value={jsonPasteText}
                  aria-label="MCP JSON 配置"
                  placeholder={
                    '{\n  "mcpServers": {\n    "my-mcp": {\n      "url": "https://example.com/mcp",\n      "headers": { "Authorization": "Bearer sk-..." }\n    }\n  }\n}'
                  }
                  className="font-mono text-caption"
                  onChange={(e) => setJsonPasteText(e.target.value)}
                />
                {jsonPasteFeedback && (
                  <Alert
                    tone={jsonPasteFeedback.tone}
                    density="compact"
                    data-testid="remote-mcp-json-paste-feedback"
                  >
                    {jsonPasteFeedback.text}
                  </Alert>
                )}
                <div className="flex justify-end gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="remote-mcp-json-paste-apply"
                    disabled={!jsonPasteText.trim()}
                    onClick={handleApplyJsonPaste}
                  >
                    识别并填入
                  </Button>
                </div>
              </div>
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

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="服务名称" required>
            <Input
              value={name}
              maxLength={120}
              placeholder="例如：Linear MCP"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          <Field
            label="Server URL"
            required
            hint={
              authMode === "query-param"
                ? "仅填基础地址，密钥在下方单独填写。"
                : "公网 https:// 端点，自动识别 /sse 或 /mcp。"
            }
          >
            <Input
              type="url"
              value={url}
              maxLength={1024}
              placeholder={activePreset?.urlPlaceholder || "https://mcp.example.com/mcp"}
              autoComplete="off"
              onChange={(e) => {
                const nextUrl = e.target.value;
                setUrl(nextUrl);
                const detected = detectTransportFromUrl(nextUrl);
                if (detected) setTransport(detected);
              }}
            />
          </Field>
        </div>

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

        <div className="flex flex-col gap-3 rounded-xl border border-border/75 bg-bg/35 p-3.5">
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

          {authMode === "bearer" && (
            <Field
              label={activePreset?.credentialLabel || "Bearer Token"}
              required={!canKeepExistingCreds}
              hint={
                canKeepExistingCreds
                  ? "已安全存储加密 Token；留空保持不变，重新输入将覆盖。"
                  : activePreset?.credentialHint ||
                    "请求时自动注入 Authorization: Bearer <token>。"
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
                  ? `已加密托管 Query 参数：${existingQueryKeys.join(", ")}。留空保持原密钥不变。`
                  : activePreset?.credentialHint ||
                    "调用时由服务端安全追加 ?参数名=密钥，不写入 URL 明文。"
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
                  ? `已加密存储 Header 键：${editing?.headerKeys.join(", ") || "—"}。留空保留原值。`
                  : activePreset?.credentialHint ||
                    "自定义请求头键值对（如 X-API-Key），值仅在服务端加密存储。"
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

          <Field label="传输方式">
            <SegmentedControl
              aria-label="MCP 传输方式"
              value={transport}
              onValueChange={setTransport}
              options={TRANSPORT_OPTIONS}
              size="sm"
            />
          </Field>
        </div>

        <div className="flex items-center gap-2 text-caption text-muted">
          <ShieldCheck size={14} className="shrink-0 text-accent" aria-hidden="true" />
          <span>凭据仅在服务端加密托管，工具调用由服务端代发，Agent 容器无法读取明文密钥。</span>
        </div>

        {probeErr && (
          <Alert tone="danger" density="compact">
            {probeErr}
          </Alert>
        )}

        {probeResult && <RemoteMcpProbePreviewCard probeResult={probeResult} />}
      </div>
    </Modal>
    </>
  );
}
