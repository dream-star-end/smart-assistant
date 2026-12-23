import { Check, ChevronDown, Copy } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { BRAND } from "../../../lib/brand";
import type { DeveloperApiModel, DeveloperApiModelsResponse } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui";
import { maskApiKey, pickModelForQuickStart, resolveEndpoints } from "./protocolUtils";

type ClientGuideId =
  | "claude-code"
  | "codex-cli"
  | "gemini-cli"
  | "cherry-studio"
  | "cursor"
  | "cc-switch";

const CLIENT_TABS: { id: ClientGuideId; label: string }[] = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex-cli", label: "Codex CLI" },
  { id: "gemini-cli", label: "Gemini CLI" },
  { id: "cherry-studio", label: "Cherry Studio" },
  { id: "cursor", label: "Cursor" },
  { id: "cc-switch", label: "CC Switch" },
];

export function ClientConfigGuides({
  models,
  endpoints,
  sessionKey,
}: {
  models: readonly DeveloperApiModel[];
  endpoints?: DeveloperApiModelsResponse["endpoints"] | null;
  sessionKey: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeClient, setActiveClient] = useState<ClientGuideId>("claude-code");
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const resolved = useMemo(() => resolveEndpoints(endpoints), [endpoints]);
  const key = sessionKey.trim() || "sk-oc.<YOUR_API_KEY>";
  const openaiModel = pickModelForQuickStart(models, "openai");
  const claudeModel = pickModelForQuickStart(models, "anthropic");
  const geminiModel = pickModelForQuickStart(models, "gemini");

  const guide = useMemo(() => {
    const openaiBase = `${origin}${resolved.openai_base_url}`;
    const anthropicBase = `${origin}${resolved.anthropic_base_url}`;
    const geminiBase = `${origin}${resolved.gemini_base_url}`;

    switch (activeClient) {
      case "claude-code":
        return {
          title: "Claude Code",
          subtitle: "在终端设置环境变量，或写入 ~/.claude/settings.json 的 env 字段。",
          filename: "shell",
          snippet: [
            `export ANTHROPIC_BASE_URL="${anthropicBase}"`,
            `export ANTHROPIC_AUTH_TOKEN="${key}"`,
            `export ANTHROPIC_MODEL="${claudeModel}"`,
            "claude",
          ].join("\n"),
        };
      case "codex-cli":
        return {
          title: "Codex CLI",
          subtitle: "配置 OpenAI Responses / Chat 兼容端点，支持 ~/.codex/config.toml 或环境变量。",
          filename: "~/.codex/config.toml",
          snippet: [
            `model = "${openaiModel}"`,
            'model_provider = "clarvy"',
            "",
            "[model_providers.clarvy]",
            `name = "${BRAND.nameEn}"`,
            `base_url = "${openaiBase}"`,
            'env_key = "OPENAI_API_KEY"',
            'wire_api = "responses"',
            "",
            "# 终端环境变量：",
            `# export OPENAI_API_KEY="${key}"`,
          ].join("\n"),
        };
      case "gemini-cli":
        return {
          title: "Gemini CLI",
          subtitle: "通过官方 Gemini API Base URL 与密钥接入 v1beta 接口。",
          filename: "shell",
          snippet: [
            `export GOOGLE_GEMINI_BASE_URL="${geminiBase}"`,
            `export GEMINI_API_KEY="${key}"`,
            `gemini --model ${geminiModel}`,
          ].join("\n"),
        };
      case "cherry-studio":
        return {
          title: "Cherry Studio",
          subtitle: "在「模型服务」中添加自定义供应商，按所需协议填写对应 API 地址与密钥。",
          filename: "provider-config.txt",
          snippet: [
            "# OpenAI 兼容供应商",
            `API 地址: ${openaiBase}`,
            `API 密钥: ${key}`,
            `示例模型: ${openaiModel}`,
            "",
            "# Anthropic 兼容供应商",
            `API 地址: ${anthropicBase}`,
            `API 密钥: ${key}`,
            `示例模型: ${claudeModel}`,
            "",
            "# Gemini 兼容供应商",
            `API 地址: ${geminiBase}`,
            `API 密钥: ${key}`,
            `示例模型: ${geminiModel}`,
          ].join("\n"),
        };
      case "cursor":
        return {
          title: "Cursor",
          subtitle: "打开 Settings → Models → OpenAI API Key，开启 Override OpenAI Base URL。",
          filename: "cursor-settings.txt",
          snippet: [
            `OpenAI API Key: ${key}`,
            `Override OpenAI Base URL: ${openaiBase}`,
            `Custom Model ID: ${openaiModel}`,
          ].join("\n"),
        };
      case "cc-switch":
        return {
          title: "CC Switch",
          subtitle:
            "添加自定义供应商并粘贴以下 JSON 配置（名称建议使用英文），可按需切换协议端点。",
          filename: "settings.json",
          snippet: JSON.stringify(
            {
              env: {
                ANTHROPIC_BASE_URL: anthropicBase,
                ANTHROPIC_AUTH_TOKEN: key,
                ANTHROPIC_MODEL: claudeModel,
              },
            },
            null,
            2,
          ),
        };
    }
  }, [activeClient, origin, resolved, key, openaiModel, claudeModel, geminiModel]);

  const previewSnippet = useMemo(() => {
    const trimmed = sessionKey.trim();
    if (!trimmed) return guide.snippet;
    return guide.snippet.replaceAll(trimmed, maskApiKey(trimmed));
  }, [guide.snippet, sessionKey]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(guide.snippet);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      if (mountedRef.current) setCopied(false);
    }
  }

  return (
    <section className="oc-surface-card mt-5 rounded-2xl" data-testid="client-config-guides">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-hover/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-2xl"
      >
        <div>
          <div className="text-body font-semibold text-fg">常见客户端配置参考</div>
          <p className="mt-0.5 text-caption text-muted">
            Claude Code · Codex CLI · Gemini CLI · Cherry Studio · Cursor · CC Switch
          </p>
        </div>
        <ChevronDown
          size={16}
          strokeWidth={1.8}
          className={cn("shrink-0 text-muted transition-transform", open && "rotate-180")}
          aria-hidden
        />
      </button>

      {open && (
        <div className="border-t border-border px-4 pb-4 pt-3">
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="选择客户端">
            {CLIENT_TABS.map((client) => {
              const selected = activeClient === client.id;
              return (
                <button
                  key={client.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => {
                    setActiveClient(client.id);
                    setCopied(false);
                  }}
                  className={cn(
                    "rounded-lg border px-2.5 py-1 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg",
                  )}
                >
                  {client.label}
                </button>
              );
            })}
          </div>

          <p className="mt-3 text-caption text-muted">{guide.subtitle}</p>

          <div className="oc-code-shell mt-2.5">
            <div className="oc-code-shell-header flex items-center justify-between gap-2 px-3 py-1.5">
              <span className="font-mono text-caption text-faint">{guide.filename}</span>
              <Button type="button" variant="ghost" size="sm" onClick={() => void handleCopy()}>
                {copied ? (
                  <Check size={13} strokeWidth={2} />
                ) : (
                  <Copy size={13} strokeWidth={1.75} />
                )}
                {copied ? "已复制" : "复制"}
              </Button>
            </div>
            <pre
              className="overflow-x-auto px-3 py-2.5 font-mono text-caption leading-relaxed text-fg"
              data-testid="client-guide-snippet"
            >
              {previewSnippet}
            </pre>
          </div>
        </div>
      )}
    </section>
  );
}
