import { Check, Copy, KeyRound, Terminal, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DeveloperApiModel, DeveloperApiModelsResponse } from "../../../lib/types";
import { Button, Input, SegmentedControl } from "../../ui";
import {
  type QuickStartProtocol,
  type SnippetLanguage,
  buildQuickStartSnippet,
  maskApiKey,
  pickModelForQuickStart,
  resolveEndpoints,
} from "./protocolUtils";

const PROTOCOL_OPTIONS: { value: QuickStartProtocol; label: string }[] = [
  { value: "openai", label: "OpenAI (GPT)" },
  { value: "anthropic", label: "Anthropic (Claude)" },
  { value: "gemini", label: "Google (Gemini)" },
];

const LANG_OPTIONS: { value: SnippetLanguage; label: string }[] = [
  { value: "curl", label: "cURL" },
  { value: "python", label: "Python SDK" },
  { value: "node", label: "Node.js SDK" },
];

export function ProtocolQuickStartCard({
  models,
  endpoints,
  sessionKey,
  onSessionKeyChange,
}: {
  models: readonly DeveloperApiModel[];
  endpoints?: DeveloperApiModelsResponse["endpoints"] | null;
  sessionKey: string;
  onSessionKeyChange?: (next: string) => void;
}) {
  const [protocol, setProtocol] = useState<QuickStartProtocol>("openai");
  const [lang, setLang] = useState<SnippetLanguage>("curl");
  const [showKeyInput, setShowKeyInput] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<"url" | "snippet" | null>(null);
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

  const protocolMeta = useMemo(() => {
    if (protocol === "openai") {
      return {
        baseUrl: `${origin}${resolved.openai_base_url}`,
        authHeader: "Authorization: Bearer <API_KEY>",
        routesHint: "POST /chat/completions · POST /responses · GET /models",
      };
    }
    if (protocol === "anthropic") {
      return {
        baseUrl: `${origin}${resolved.anthropic_base_url}`,
        authHeader: "x-api-key: <API_KEY>",
        routesHint: "POST /v1/messages · POST /v1/messages/count_tokens",
      };
    }
    return {
      baseUrl: `${origin}${resolved.gemini_base_url}`,
      authHeader: "x-goog-api-key: <API_KEY>",
      routesHint: "POST /v1beta/models/{model}:generateContent · :streamGenerateContent",
    };
  }, [origin, protocol, resolved]);

  const sampleModel = useMemo(() => pickModelForQuickStart(models, protocol), [models, protocol]);

  const rawSnippet = useMemo(
    () =>
      buildQuickStartSnippet({
        protocol,
        lang,
        origin,
        endpoints: resolved,
        model: sampleModel,
        apiKey: sessionKey.trim() || null,
      }),
    [protocol, lang, origin, resolved, sampleModel, sessionKey],
  );

  const displaySnippet = useMemo(() => {
    const trimmed = sessionKey.trim();
    if (!trimmed) return rawSnippet;
    return rawSnippet.replaceAll(trimmed, maskApiKey(trimmed));
  }, [rawSnippet, sessionKey]);

  async function copyText(target: "url" | "snippet", text: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopiedTarget(target);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedTarget((curr) => (curr === target ? null : curr));
      }, 1800);
    } catch {
      if (mountedRef.current) setCopiedTarget(null);
    }
  }

  const hasSessionKey = sessionKey.trim().length > 0;

  return (
    <section
      className="oc-surface-card rounded-2xl p-4 sm:p-5"
      data-testid="protocol-quickstart-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-md" aria-hidden>
              <Terminal size={14} strokeWidth={1.8} />
            </span>
            <h3 className="text-section font-semibold text-fg">快速接入</h3>
          </div>
          <p className="mt-1 text-caption text-muted">
            一个 API Key 通用 OpenAI / Anthropic / Google Gemini 标准协议与官方
            SDK，按站内积分统一计费。
          </p>
        </div>

        <SegmentedControl<QuickStartProtocol>
          aria-label="选择 API 协议"
          size="sm"
          value={protocol}
          onValueChange={(next) => {
            setProtocol(next);
            setCopiedTarget(null);
          }}
          options={PROTOCOL_OPTIONS}
        />
      </div>

      {/* Base URL + Auth Header */}
      <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="oc-surface-recessed flex min-w-0 flex-col gap-1 rounded-xl px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption font-medium text-faint">Base URL</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="复制 Base URL"
              className="h-6 px-2 text-caption"
              onClick={() => void copyText("url", protocolMeta.baseUrl)}
            >
              {copiedTarget === "url" ? (
                <Check size={12} strokeWidth={2} />
              ) : (
                <Copy size={12} strokeWidth={1.75} />
              )}
              {copiedTarget === "url" ? "已复制" : "复制"}
            </Button>
          </div>
          <code
            className="select-all truncate font-mono text-meta text-fg"
            data-testid="quickstart-base-url"
          >
            {protocolMeta.baseUrl}
          </code>
          <span className="truncate font-mono text-caption text-faint">
            {protocolMeta.routesHint}
          </span>
        </div>

        <div className="oc-surface-recessed flex min-w-0 flex-col gap-1 rounded-xl px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption font-medium text-faint">鉴权请求头</span>
            {onSessionKeyChange && (
              <button
                type="button"
                onClick={() => setShowKeyInput((v) => !v)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-caption font-medium text-accent transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <KeyRound size={11} strokeWidth={1.8} />
                {hasSessionKey ? "已填入临时密钥" : "填入临时密钥"}
              </button>
            )}
          </div>
          <code
            className="select-all truncate font-mono text-meta text-fg"
            data-testid="quickstart-auth-header"
          >
            {protocolMeta.authHeader}
          </code>
          <span className="truncate text-caption text-faint">
            {hasSessionKey
              ? "复制代码时自动带入本次会话密钥（预览已脱敏）"
              : "创建密钥后将自动带入下方示例，仅保存在当前内存"}
          </span>
        </div>
      </div>

      {showKeyInput && onSessionKeyChange && (
        <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-border bg-bg/60 px-3 py-2">
          <Input
            type="password"
            value={sessionKey}
            onChange={(e) => onSessionKeyChange(e.target.value)}
            placeholder="粘贴 sk-oc. 开头的完整密钥（仅当前会话内存使用，刷新即清除）"
            aria-label="临时会话 API Key"
            autoComplete="off"
            spellCheck={false}
            className="h-8 flex-1 bg-surface font-mono text-caption"
          />
          {hasSessionKey && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="清除临时密钥"
              onClick={() => onSessionKeyChange("")}
            >
              <X size={13} />
              清除
            </Button>
          )}
        </div>
      )}

      {/* Runnable code snippet */}
      <div className="oc-code-shell mt-3.5">
        <div className="oc-code-shell-header flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
          <div className="flex items-center gap-1" role="tablist" aria-label="示例代码语言">
            {LANG_OPTIONS.map((item) => {
              const active = lang === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setLang(item.value);
                    setCopiedTarget(null);
                  }}
                  className={
                    active
                      ? "rounded-md bg-surface px-2.5 py-1 text-caption font-medium text-fg shadow-xs"
                      : "rounded-md px-2.5 py-1 text-caption font-medium text-muted transition-colors hover:text-fg"
                  }
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="复制示例代码"
            onClick={() => void copyText("snippet", rawSnippet)}
          >
            {copiedTarget === "snippet" ? (
              <Check size={13} strokeWidth={2} />
            ) : (
              <Copy size={13} strokeWidth={1.75} />
            )}
            {copiedTarget === "snippet" ? "已复制" : "复制代码"}
          </Button>
        </div>
        <pre
          className="overflow-x-auto px-3.5 py-3 font-mono text-caption leading-relaxed text-fg"
          data-testid="quickstart-snippet"
        >
          {displaySnippet}
        </pre>
      </div>
    </section>
  );
}
