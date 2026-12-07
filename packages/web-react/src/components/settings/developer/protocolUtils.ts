import type {
  DeveloperApiModel,
  DeveloperApiModelsResponse,
  DeveloperApiProtocol,
} from "../../../lib/types";

export type QuickStartProtocol = "openai" | "anthropic" | "gemini";
export type SnippetLanguage = "curl" | "python" | "node";

export const DEFAULT_DEVELOPER_ENDPOINTS: DeveloperApiModelsResponse["endpoints"] = {
  openai_base_url: "/api/v1",
  anthropic_base_url: "/api",
  anthropic_legacy_base_url: "/api/anthropic",
  gemini_base_url: "/api",
};

export const PROTOCOL_BADGE_META: Record<
  DeveloperApiProtocol,
  { label: string; shortLabel: string; tone: "accent" | "info" | "warning" | "success" }
> = {
  openai_chat: { label: "OpenAI Chat", shortLabel: "OpenAI Chat", tone: "accent" },
  openai_responses: { label: "OpenAI Responses", shortLabel: "Responses", tone: "info" },
  anthropic: { label: "Anthropic", shortLabel: "Anthropic", tone: "warning" },
  gemini: { label: "Gemini", shortLabel: "Gemini", tone: "success" },
};

export function protocolMeta(protocol: string | null | undefined): {
  label: string;
  shortLabel: string;
  tone: "neutral" | "accent" | "info" | "warning" | "success";
} {
  if (!protocol) return { label: "—", shortLabel: "—", tone: "neutral" };
  const key = protocol as DeveloperApiProtocol;
  if (key in PROTOCOL_BADGE_META) return PROTOCOL_BADGE_META[key];
  return { label: protocol, shortLabel: protocol, tone: "neutral" };
}

export function formatKeyPrefix(keyPrefix: string): string {
  const trimmed = keyPrefix.trim();
  if (!trimmed) return "sk-oc.…";
  if (trimmed.startsWith("sk-oc.") || trimmed.startsWith("oc-cc.")) {
    return `${trimmed}…`;
  }
  return `sk-oc.${trimmed}…`;
}

export function isCompleteDeveloperApiKey(value: string): boolean {
  return /^(?:sk-oc|oc-cc)\.[a-z0-9]{6,16}\.[a-f0-9]{32,64}$/i.test(value.trim());
}

export function maskApiKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(".");
  if (parts.length >= 3) {
    return `${parts[0]}.${parts[1]}.••••••••`;
  }
  if (trimmed.length <= 12) return "••••••••";
  return `${trimmed.slice(0, 8)}••••••••${trimmed.slice(-4)}`;
}

export function resolveEndpoints(
  endpoints?: DeveloperApiModelsResponse["endpoints"] | null,
): DeveloperApiModelsResponse["endpoints"] {
  return {
    openai_base_url: endpoints?.openai_base_url || DEFAULT_DEVELOPER_ENDPOINTS.openai_base_url,
    anthropic_base_url:
      endpoints?.anthropic_base_url || DEFAULT_DEVELOPER_ENDPOINTS.anthropic_base_url,
    anthropic_legacy_base_url:
      endpoints?.anthropic_legacy_base_url || DEFAULT_DEVELOPER_ENDPOINTS.anthropic_legacy_base_url,
    gemini_base_url: endpoints?.gemini_base_url || DEFAULT_DEVELOPER_ENDPOINTS.gemini_base_url,
  };
}

export function pickModelForQuickStart(
  models: readonly DeveloperApiModel[],
  protocol: QuickStartProtocol,
): string {
  if (protocol === "openai") {
    return (
      models.find((m) => m.family === "gpt")?.id ??
      models.find(
        (m) => m.native_protocol === "openai_chat" || m.native_protocol === "openai_responses",
      )?.id ??
      models[0]?.id ??
      "gpt-5.4"
    );
  }
  if (protocol === "anthropic") {
    return (
      models.find((m) => m.family === "claude")?.id ??
      models.find((m) => m.native_protocol === "anthropic")?.id ??
      models[0]?.id ??
      "claude-sonnet-4-5"
    );
  }
  return (
    models.find((m) => m.family === "gemini")?.id ??
    models.find((m) => m.native_protocol === "gemini")?.id ??
    models[0]?.id ??
    "gemini-2.5-pro"
  );
}

export function formatContextWindow(tokens: number | null | undefined): string | null {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) {
    return null;
  }
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return String(tokens);
}

export function formatCreditPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (value >= 1000) return value.toLocaleString("en-US", { maximumFractionDigits: 1 });
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, "");
}

function shellSingleQuote(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

export function buildQuickStartSnippet(opts: {
  protocol: QuickStartProtocol;
  lang: SnippetLanguage;
  origin: string;
  endpoints: DeveloperApiModelsResponse["endpoints"];
  model: string;
  apiKey?: string | null;
}): string {
  const key = opts.apiKey?.trim() || "sk-oc.<YOUR_API_KEY>";
  const openaiBase = `${opts.origin}${opts.endpoints.openai_base_url}`;
  const anthropicBase = `${opts.origin}${opts.endpoints.anthropic_base_url}`;
  const geminiBase = `${opts.origin}${opts.endpoints.gemini_base_url}`;
  const model = opts.model;

  if (opts.protocol === "openai") {
    if (opts.lang === "curl") {
      return [
        `curl ${openaiBase}/chat/completions \\`,
        '  -H "Content-Type: application/json" \\',
        `  -H "Authorization: Bearer ${shellSingleQuote(key)}" \\`,
        "  -d '{",
        `    "model": "${model}",`,
        '    "messages": [',
        '      {"role": "user", "content": "Hello! Introduce yourself in one sentence."}',
        "    ],",
        '    "stream": true',
        "  }'",
      ].join("\n");
    }
    if (opts.lang === "python") {
      return [
        "from openai import OpenAI",
        "",
        "client = OpenAI(",
        `    base_url="${openaiBase}",`,
        `    api_key="${key}",`,
        ")",
        "",
        "resp = client.chat.completions.create(",
        `    model="${model}",`,
        '    messages=[{"role": "user", "content": "Hello!"}],',
        ")",
        "print(resp.choices[0].message.content)",
      ].join("\n");
    }
    return [
      'import OpenAI from "openai";',
      "",
      "const client = new OpenAI({",
      `  baseURL: "${openaiBase}",`,
      `  apiKey: "${key}",`,
      "});",
      "",
      "const resp = await client.chat.completions.create({",
      `  model: "${model}",`,
      '  messages: [{ role: "user", content: "Hello!" }],',
      "});",
      "console.log(resp.choices[0].message.content);",
    ].join("\n");
  }

  if (opts.protocol === "anthropic") {
    if (opts.lang === "curl") {
      return [
        `curl ${anthropicBase}/v1/messages \\`,
        '  -H "Content-Type: application/json" \\',
        `  -H "x-api-key: ${shellSingleQuote(key)}" \\`,
        '  -H "anthropic-version: 2023-06-01" \\',
        "  -d '{",
        `    "model": "${model}",`,
        '    "max_tokens": 1024,',
        '    "messages": [',
        '      {"role": "user", "content": "Hello! Introduce yourself in one sentence."}',
        "    ],",
        '    "stream": true',
        "  }'",
      ].join("\n");
    }
    if (opts.lang === "python") {
      return [
        "import anthropic",
        "",
        "client = anthropic.Anthropic(",
        `    base_url="${anthropicBase}",`,
        `    api_key="${key}",`,
        ")",
        "",
        "msg = client.messages.create(",
        `    model="${model}",`,
        "    max_tokens=1024,",
        '    messages=[{"role": "user", "content": "Hello!"}],',
        ")",
        "print(msg.content[0].text)",
      ].join("\n");
    }
    return [
      'import Anthropic from "@anthropic-ai/sdk";',
      "",
      "const client = new Anthropic({",
      `  baseURL: "${anthropicBase}",`,
      `  apiKey: "${key}",`,
      "});",
      "",
      "const msg = await client.messages.create({",
      `  model: "${model}",`,
      "  max_tokens: 1024,",
      '  messages: [{ role: "user", content: "Hello!" }],',
      "});",
      "console.log(msg.content);",
    ].join("\n");
  }

  // Gemini
  if (opts.lang === "curl") {
    return [
      `curl "${geminiBase}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse" \\`,
      '  -H "Content-Type: application/json" \\',
      `  -H "x-goog-api-key: ${shellSingleQuote(key)}" \\`,
      "  -d '{",
      '    "contents": [',
      '      {"role": "user", "parts": [{"text": "Hello! Introduce yourself in one sentence."}]}',
      "    ]",
      "  }'",
    ].join("\n");
  }
  if (opts.lang === "python") {
    return [
      "from google import genai",
      "from google.genai import types",
      "",
      "client = genai.Client(",
      `    api_key="${key}",`,
      `    http_options=types.HttpOptions(base_url="${geminiBase}"),`,
      ")",
      "",
      "resp = client.models.generate_content(",
      `    model="${model}",`,
      '    contents="Hello!",',
      ")",
      "print(resp.text)",
    ].join("\n");
  }
  return [
    'import { GoogleGenAI } from "@google/genai";',
    "",
    "const ai = new GoogleGenAI({",
    `  apiKey: "${key}",`,
    `  httpOptions: { baseUrl: "${geminiBase}" },`,
    "});",
    "",
    "const resp = await ai.models.generateContent({",
    `  model: "${model}",`,
    '  contents: "Hello!",',
    "});",
    "console.log(resp.text);",
  ].join("\n");
}
