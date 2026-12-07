import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileCode2,
  Globe,
  Send,
  Sparkles,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../../lib/api";
import { type OpenApiPreviewResponse, remoteMcpApi } from "../../../lib/remoteMcpApi";
import type { AuthSession } from "../../../lib/types";
import { Alert, Badge, Button, Field, Input, Modal, SegmentedControl, Textarea, useToast } from "../../ui";
import { errText } from "./shared";

export interface OpenApiImportModalProps {
  auth: AuthSession;
  open: boolean;
  onClose: () => void;
  onPublished?: () => void;
}

type InputMode = "paste" | "url";

const MODE_OPTIONS: ReadonlyArray<{ value: InputMode; label: string }> = [
  { value: "paste", label: "粘贴 JSON / YAML" },
  { value: "url", label: "公开 OpenAPI URL" },
];

const METHOD_TONE: Record<string, "info" | "success" | "warning" | "danger" | "neutral"> = {
  GET: "info",
  POST: "success",
  PUT: "warning",
  PATCH: "warning",
  DELETE: "danger",
};

const RISK_LABEL: Record<"low" | "medium" | "high", { text: string; tone: "neutral" | "warning" | "danger" }> = {
  low: { text: "只读", tone: "neutral" },
  medium: { text: "写操作", tone: "warning" },
  high: { text: "高危删除", tone: "danger" },
};

const AUTH_LABEL: Record<OpenApiPreviewResponse["summary"]["detectedAuth"], string> = {
  bearer: "Bearer Token",
  "api-key": "API Key",
  "oauth2-auth-code": "OAuth 2.0",
  none: "无鉴权（默认补齐静态令牌）",
};

export function OpenApiImportModal({
  auth,
  open,
  onClose,
  onPublished,
}: OpenApiImportModalProps) {
  const toast = useToast();
  const [mode, setMode] = useState<InputMode>("paste");
  const [specText, setSpecText] = useState("");
  const [specUrl, setSpecUrl] = useState("");
  const [slugOverride, setSlugOverride] = useState("");
  const [nameOverride, setNameOverride] = useState("");
  const [baseUrlOverride, setBaseUrlOverride] = useState("");

  const [parsing, setParsing] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [preview, setPreview] = useState<OpenApiPreviewResponse | null>(null);

  useEffect(() => {
    if (!open) return;
    setErr(null);
    setParsing(false);
    setPublishing(false);
  }, [open]);

  const canParse = mode === "paste" ? specText.trim().length > 0 : specUrl.trim().length > 0;

  const handleParse = async () => {
    if (!canParse || parsing) return;
    setParsing(true);
    setErr(null);
    setPreview(null);
    try {
      const overrides = {
        ...(slugOverride.trim() ? { slug: slugOverride.trim() } : {}),
        ...(nameOverride.trim() ? { name: nameOverride.trim() } : {}),
        ...(baseUrlOverride.trim() ? { baseUrl: baseUrlOverride.trim() } : {}),
      };
      const result = await remoteMcpApi.previewOpenApi(auth, {
        ...(mode === "paste" ? { specText: specText.trim() } : { url: specUrl.trim() }),
        ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      });
      setPreview(result);
    } catch (e) {
      setErr(errText(e, "解析 OpenAPI 文档失败，请检查格式或地址"));
    } finally {
      setParsing(false);
    }
  };

  const handleCopyBlueprint = async () => {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(preview.blueprint, null, 2));
      toast("已复制插件配置 JSON", "success");
    } catch {
      toast("复制失败，请手动下载 JSON", "error");
    }
  };

  const handleDownloadBlueprint = () => {
    if (!preview) return;
    const slug = String(preview.blueprint.slug ?? "openapi-plugin");
    const blob = new Blob([JSON.stringify(preview.blueprint, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = `${slug}.blueprint.json`;
    a.click();
    URL.revokeObjectURL(objUrl);
  };

  const handlePublishDraft = async () => {
    if (!preview?.compiledPublishBody || publishing) return;
    setPublishing(true);
    setErr(null);
    try {
      const rawBody = preview.compiledPublishBody;
      const fallbackCategory =
        typeof preview.blueprint.category === "string" && preview.blueprint.category.trim()
          ? preview.blueprint.category.trim()
          : "coding-dev";
      const fallbackUseCases =
        Array.isArray(preview.blueprint.useCases) && preview.blueprint.useCases.length > 0
          ? preview.blueprint.useCases
          : [`通过 ${preview.summary.title} API 自动查询与处理外部业务数据`];
      const payload: Record<string, unknown> = {
        ...rawBody,
        ...(typeof rawBody.category === "string" && rawBody.category.trim()
          ? {}
          : { category: fallbackCategory }),
        ...(Array.isArray(rawBody.useCases) && rawBody.useCases.length > 0
          ? {}
          : { useCases: fallbackUseCases }),
        ...(Array.isArray(rawBody.tags) ? {} : { tags: ["API插件", "OpenAPI"] }),
      };
      await api.publishMarketplaceConnector(
        auth,
        payload as Parameters<typeof api.publishMarketplaceConnector>[1],
      );
      toast("已提交为自定义插件草稿，进入安全编译审核流程", "success");
      onPublished?.();
      onClose();
    } catch (e) {
      setErr(errText(e, "提交插件草稿失败，可先复制配置 JSON 微调后发布"));
    } finally {
      setPublishing(false);
    }
  };

  return (
    <Modal
      open={open}
      size="xl"
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title="导入 OpenAPI 3.x / Swagger"
      description="自动解析 OpenAPI JSON/YAML，提取服务域名、鉴权配置与全部操作并生成合规的自定义插件配置草稿。"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
          {preview && (
            <>
              <Button variant="secondary" size="sm" onClick={() => void handleCopyBlueprint()}>
                <Copy size={14} aria-hidden="true" />
                <span>复制配置 JSON</span>
              </Button>
              <Button variant="secondary" size="sm" onClick={handleDownloadBlueprint}>
                <Download size={14} aria-hidden="true" />
                <span>下载 JSON</span>
              </Button>
              {preview.summary.validForPublish && preview.compiledPublishBody && (
                <Button
                  variant="primary"
                  size="sm"
                  loading={publishing}
                  onClick={() => void handlePublishDraft()}
                >
                  <Send size={14} aria-hidden="true" />
                  <span>发布插件草稿</span>
                </Button>
              )}
            </>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl
            aria-label="OpenAPI 输入方式"
            value={mode}
            onValueChange={(next) => {
              setMode(next);
              setErr(null);
            }}
            options={MODE_OPTIONS}
            size="sm"
          />
          <Button
            variant="primary"
            size="sm"
            loading={parsing}
            disabled={!canParse}
            onClick={() => void handleParse()}
          >
            <Sparkles size={14} aria-hidden="true" />
            <span>解析并预览</span>
          </Button>
        </div>

        {mode === "paste" ? (
          <Field
            label="OpenAPI 3.x / Swagger 文档（JSON 或 YAML）"
            required
          >
            <Textarea
              rows={7}
              value={specText}
              placeholder={'openapi: "3.0.3"\ninfo:\n  title: Linear API\n  version: "1.0.0"\nservers:\n  - url: https://api.linear.app\npaths:\n  /v1/me:\n    get:\n      operationId: getMe\n      summary: 获取当前用户'}
              className="font-mono text-caption"
              onChange={(e) => setSpecText(e.target.value)}
            />
          </Field>
        ) : (
          <Field
            label="公开 OpenAPI 文档地址（HTTPS）"
            required
            hint="服务端将通过 SSRF 校验拉取该文档（仅允许公网 https:// 地址）。"
          >
            <Input
              type="url"
              value={specUrl}
              placeholder="https://api.example.com/openapi.json"
              autoComplete="off"
              onChange={(e) => setSpecUrl(e.target.value)}
            />
          </Field>
        )}

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <Field label="插件名称（可选覆盖）">
            <Input
              value={nameOverride}
              placeholder="留空自动取 info.title"
              onChange={(e) => setNameOverride(e.target.value)}
            />
          </Field>
          <Field label="Slug（可选覆盖）">
            <Input
              value={slugOverride}
              placeholder="例如：linear-api"
              onChange={(e) => setSlugOverride(e.target.value)}
            />
          </Field>
          <Field label="Base URL（可选覆盖）">
            <Input
              value={baseUrlOverride}
              placeholder="https://api.example.com"
              onChange={(e) => setBaseUrlOverride(e.target.value)}
            />
          </Field>
        </div>

        {err && (
          <Alert tone="danger" density="compact">
            {err}
          </Alert>
        )}

        {preview && (
          <div
            data-testid="openapi-preview-result"
            className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2.5">
              <div className="flex items-center gap-2">
                <FileCode2 size={16} className="text-accent" aria-hidden="true" />
                <span className="text-section font-semibold text-fg">
                  {preview.summary.title}
                </span>
                <Badge tone="neutral" size="sm">
                  {preview.summary.specVersion}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {preview.summary.validForPublish ? (
                  <Badge tone="success" size="sm">
                    <CheckCircle2 size={12} aria-hidden="true" />
                    <span>插件配置校验通过</span>
                  </Badge>
                ) : (
                  <Badge tone="danger" size="sm">
                    <AlertTriangle size={12} aria-hidden="true" />
                    <span>存在 {preview.validationErrors.length} 项校验错误</span>
                  </Badge>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 text-meta sm:grid-cols-3">
              <div className="rounded-lg bg-hover/50 px-2.5 py-2">
                <div className="text-caption text-muted">识别域名</div>
                <div className="mt-0.5 flex items-center gap-1 font-mono text-caption font-medium text-fg">
                  <Globe size={12} className="shrink-0 text-muted" aria-hidden="true" />
                  <span className="truncate">{preview.summary.apiOrigin}</span>
                </div>
              </div>
              <div className="rounded-lg bg-hover/50 px-2.5 py-2">
                <div className="text-caption text-muted">鉴权方式</div>
                <div className="mt-0.5 text-caption font-medium text-fg">
                  {AUTH_LABEL[preview.summary.detectedAuth]}
                </div>
              </div>
              <div className="rounded-lg bg-hover/50 px-2.5 py-2">
                <div className="text-caption text-muted">提取动作统计</div>
                <div className="mt-0.5 text-caption font-medium text-fg">
                  共 {preview.summary.importedActions} 个（只读 {preview.summary.readActions} / 写{" "}
                  {preview.summary.writeActions}）
                </div>
              </div>
            </div>

            {preview.validationErrors.length > 0 && (
              <Alert tone="danger" density="compact">
                <ul className="list-disc space-y-0.5 pl-4 text-caption">
                  {preview.validationErrors.map((vErr, i) => (
                    <li key={`${i}-${vErr}`}>{vErr}</li>
                  ))}
                </ul>
              </Alert>
            )}

            {preview.warnings.length > 0 && (
              <Alert tone="warning" density="compact">
                <ul className="max-h-24 list-disc space-y-0.5 overflow-y-auto pl-4 text-caption">
                  {preview.warnings.map((w, i) => (
                    <li key={`${i}-${w}`}>{w}</li>
                  ))}
                </ul>
              </Alert>
            )}

            <div>
              <div className="mb-1.5 text-caption font-semibold text-muted">
                提取动作列表（{preview.actionsPreview.length}）
              </div>
              <ul
                data-testid="openapi-actions-list"
                className="max-h-52 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70"
              >
                {preview.actionsPreview.map((action) => {
                  const risk = RISK_LABEL[action.riskLevel];
                  return (
                    <li
                      key={action.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-meta"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <Badge tone={METHOD_TONE[action.method] ?? "neutral"} size="sm">
                          {action.method}
                        </Badge>
                        <span className="truncate font-mono text-caption font-semibold text-fg">
                          {action.id}
                        </span>
                        <span className="truncate font-mono text-caption text-muted">
                          {action.path}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Badge tone={risk.tone} size="sm">
                          {risk.text}
                        </Badge>
                      </div>
                      {action.description && (
                        <div className="w-full truncate text-caption text-muted">
                          {action.description}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
