import { diagnosticErrorText, userFacingError } from "../../../lib/userErrorView";
import { fetchWithExecutionGuard } from '../../../lib/api/browserTransport'
import { Brain, Check, Copy, Eye, EyeOff, Play, Square, Terminal } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  DeveloperApiModel,
  DeveloperApiModelsResponse,
  DeveloperApiProtocol,
} from "../../../lib/types";
import { Alert, Badge, Button, Input, Select, Switch, Textarea } from "../../ui";
import { resolveEndpoints } from "./protocolUtils";

export type PlaygroundPreset = {
  protocol: DeveloperApiProtocol;
  model: string;
  nonce: number;
};

type PlaygroundUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
};

type PlaygroundRunState = {
  running: boolean;
  httpStatus: number | null;
  aborted: boolean;
  ttftMs: number | null;
  durationMs: number | null;
  thinking: string;
  answer: string;
  usage: PlaygroundUsage;
  error: string | null;
};

const INITIAL_RUN: PlaygroundRunState = {
  running: false,
  httpStatus: null,
  aborted: false,
  ttftMs: null,
  durationMs: null,
  thinking: "",
  answer: "",
  usage: { inputTokens: null, outputTokens: null },
  error: null,
};

const PROTOCOL_SELECT_OPTIONS: { value: DeveloperApiProtocol; label: string }[] = [
  { value: "openai_chat", label: "OpenAI Chat (/v1/chat/completions)" },
  { value: "openai_responses", label: "OpenAI Responses (/v1/responses)" },
  { value: "anthropic", label: "Anthropic Messages (/v1/messages)" },
  { value: "gemini", label: "Google Gemini (/v1beta/models/...)" },
];

function shellSingleQuote(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

function buildPlaygroundRequest(opts: {
  protocol: DeveloperApiProtocol;
  model: string;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  stream: boolean;
  endpoints: DeveloperApiModelsResponse["endpoints"];
}): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const { protocol, model, apiKey, systemPrompt, userPrompt, stream, endpoints } = opts;
  const sys = systemPrompt.trim();

  if (protocol === "openai_chat") {
    const messages: { role: string; content: string }[] = [];
    if (sys) messages.push({ role: "system", content: sys });
    messages.push({ role: "user", content: userPrompt });
    return {
      url: `${endpoints.openai_base_url}/chat/completions`,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: {
        model,
        messages,
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
      },
    };
  }

  if (protocol === "openai_responses") {
    return {
      url: `${endpoints.openai_base_url}/responses`,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: {
        model,
        ...(sys ? { instructions: sys } : {}),
        input: userPrompt,
        stream,
      },
    };
  }

  if (protocol === "anthropic") {
    return {
      url: `${endpoints.anthropic_base_url}/v1/messages`,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: {
        model,
        max_tokens: 1024,
        ...(sys ? { system: sys } : {}),
        messages: [{ role: "user", content: userPrompt }],
        stream,
      },
    };
  }

  // Gemini
  const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  return {
    url: `${endpoints.gemini_base_url}/v1beta/models/${encodeURIComponent(model)}:${action}`,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: {
      ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    },
  };
}

function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function parseSseDataFrame(
  protocol: DeveloperApiProtocol,
  eventName: string,
  payload: Record<string, unknown>,
): {
  thinkingDelta: string;
  textDelta: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  errorMessage?: string | null;
} {
  let thinkingDelta = "";
  let textDelta = "";
  let inputTokens: number | null | undefined;
  let outputTokens: number | null | undefined;
  let errorMessage: string | null | undefined;

  if (protocol === "openai_chat") {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    const delta = (first?.delta ?? {}) as Record<string, unknown>;
    if (typeof delta.reasoning_content === "string") thinkingDelta += delta.reasoning_content;
    else if (typeof delta.reasoning === "string") thinkingDelta += delta.reasoning;
    if (typeof delta.content === "string") textDelta += delta.content;
    const usage = payload.usage as Record<string, unknown> | undefined;
    if (usage) {
      inputTokens = asNum(usage.prompt_tokens) ?? asNum(usage.input_tokens);
      outputTokens = asNum(usage.completion_tokens) ?? asNum(usage.output_tokens);
    }
    const err = payload.error as Record<string, unknown> | undefined;
    if (typeof err?.message === "string") errorMessage = err.message;
  } else if (protocol === "openai_responses") {
    const type = typeof payload.type === "string" ? payload.type : eventName;
    if (type === "response.output_text.delta" && typeof payload.delta === "string") {
      textDelta += payload.delta;
    } else if (
      (type === "response.reasoning_summary_text.delta" ||
        type === "response.reasoning_text.delta" ||
        type === "response.reasoning.delta") &&
      typeof payload.delta === "string"
    ) {
      thinkingDelta += payload.delta;
    } else if (type === "response.completed" || type === "response.done") {
      const resp = payload.response as Record<string, unknown> | undefined;
      const usage = resp?.usage as Record<string, unknown> | undefined;
      if (usage) {
        inputTokens = asNum(usage.input_tokens);
        outputTokens = asNum(usage.output_tokens);
      }
    } else if (type === "error" || type === "response.failed") {
      const err = (payload.error ??
        (payload.response as Record<string, unknown> | undefined)?.error) as
        | Record<string, unknown>
        | undefined;
      if (typeof err?.message === "string") errorMessage = err.message;
    }
  } else if (protocol === "anthropic") {
    const type = typeof payload.type === "string" ? payload.type : eventName;
    if (type === "content_block_delta") {
      const delta = (payload.delta ?? {}) as Record<string, unknown>;
      if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        thinkingDelta += delta.thinking;
      } else if (delta.type === "text_delta" && typeof delta.text === "string") {
        textDelta += delta.text;
      }
    } else if (type === "message_start") {
      const msg = payload.message as Record<string, unknown> | undefined;
      const usage = msg?.usage as Record<string, unknown> | undefined;
      if (usage) inputTokens = asNum(usage.input_tokens);
    } else if (type === "message_delta") {
      const usage = payload.usage as Record<string, unknown> | undefined;
      if (usage) {
        const inTok = asNum(usage.input_tokens);
        const outTok = asNum(usage.output_tokens);
        if (inTok !== null) inputTokens = inTok;
        if (outTok !== null) outputTokens = outTok;
      }
    } else if (type === "error") {
      const err = payload.error as Record<string, unknown> | undefined;
      if (typeof err?.message === "string") errorMessage = err.message;
    }
  } else {
    // Gemini
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const first = candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const part of parts) {
      const p = part as Record<string, unknown>;
      if (typeof p.text !== "string") continue;
      if (p.thought === true) thinkingDelta += p.text;
      else textDelta += p.text;
    }
    const meta = payload.usageMetadata as Record<string, unknown> | undefined;
    if (meta) {
      inputTokens = asNum(meta.promptTokenCount);
      outputTokens = asNum(meta.candidatesTokenCount);
    }
    const err = payload.error as Record<string, unknown> | undefined;
    if (typeof err?.message === "string") errorMessage = err.message;
  }

  return { thinkingDelta, textDelta, inputTokens, outputTokens, errorMessage };
}

function parseNonStreamJson(
  protocol: DeveloperApiProtocol,
  payload: Record<string, unknown>,
): { thinking: string; answer: string; usage: PlaygroundUsage } {
  let thinking = "";
  let answer = "";
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;

  if (protocol === "openai_chat") {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const msg = (choices[0] as Record<string, unknown> | undefined)?.message as
      | Record<string, unknown>
      | undefined;
    if (typeof msg?.reasoning_content === "string") thinking = msg.reasoning_content;
    else if (typeof msg?.reasoning === "string") thinking = msg.reasoning;
    if (typeof msg?.content === "string") answer = msg.content;
    const usage = payload.usage as Record<string, unknown> | undefined;
    inputTokens = asNum(usage?.prompt_tokens) ?? asNum(usage?.input_tokens);
    outputTokens = asNum(usage?.completion_tokens) ?? asNum(usage?.output_tokens);
  } else if (protocol === "openai_responses") {
    if (typeof payload.output_text === "string") {
      answer = payload.output_text;
    }
    const output = Array.isArray(payload.output) ? payload.output : [];
    for (const item of output) {
      const o = item as Record<string, unknown>;
      if (o.type === "reasoning" && Array.isArray(o.summary)) {
        for (const s of o.summary) {
          const text = (s as Record<string, unknown>).text;
          if (typeof text === "string") thinking += text;
        }
      } else if (o.type === "message" && Array.isArray(o.content) && !answer) {
        for (const c of o.content) {
          const block = c as Record<string, unknown>;
          if (typeof block.text === "string") answer += block.text;
        }
      }
    }
    const usage = payload.usage as Record<string, unknown> | undefined;
    inputTokens = asNum(usage?.input_tokens);
    outputTokens = asNum(usage?.output_tokens);
  } else if (protocol === "anthropic") {
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    for (const b of blocks) {
      const block = b as Record<string, unknown>;
      if (block.type === "thinking" && typeof block.thinking === "string") {
        thinking += block.thinking;
      } else if (block.type === "text" && typeof block.text === "string") {
        answer += block.text;
      }
    }
    const usage = payload.usage as Record<string, unknown> | undefined;
    inputTokens = asNum(usage?.input_tokens);
    outputTokens = asNum(usage?.output_tokens);
  } else {
    const parsed = parseSseDataFrame("gemini", "", payload);
    thinking = parsed.thinkingDelta;
    answer = parsed.textDelta;
    inputTokens = parsed.inputTokens ?? null;
    outputTokens = parsed.outputTokens ?? null;
  }

  return { thinking, answer, usage: { inputTokens, outputTokens } };
}

function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

export function DeveloperPlaygroundPanel({
  models,
  endpoints,
  sessionKey,
  onSessionKeyChange,
  preset,
}: {
  models: readonly DeveloperApiModel[];
  endpoints?: DeveloperApiModelsResponse["endpoints"] | null;
  sessionKey: string;
  onSessionKeyChange: (next: string) => void;
  preset?: PlaygroundPreset | null;
}) {
  const [protocol, setProtocol] = useState<DeveloperApiProtocol>(
    preset?.protocol ?? models[0]?.native_protocol ?? "openai_chat",
  );
  const [modelId, setModelId] = useState<string>(preset?.model ?? models[0]?.id ?? "");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [userPrompt, setUserPrompt] = useState("用一句话介绍你自己。");
  const [stream, setStream] = useState(true);
  const [showKey, setShowKey] = useState(false);
  const [curlCopied, setCurlCopied] = useState(false);
  const [run, setRun] = useState<PlaygroundRunState>(INITIAL_RUN);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const lastPresetNonceRef = useRef<number | null>(preset?.nonce ?? null);
  const keyInputId = useId();
  const sysInputId = useId();
  const promptInputId = useId();

  const resolvedEndpoints = useMemo(() => resolveEndpoints(endpoints), [endpoints]);

  // Apply incoming preset when user clicks "在线调试" from Models tab
  useEffect(() => {
    if (!preset || preset.nonce === lastPresetNonceRef.current) return;
    lastPresetNonceRef.current = preset.nonce;
    setProtocol(preset.protocol);
    setModelId(preset.model);
  }, [preset]);

  // Ensure a default model is selected once live models arrive
  useEffect(() => {
    if (!modelId && models.length > 0) {
      setModelId(models[0].id);
      setProtocol(models[0].native_protocol);
    }
  }, [modelId, models]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const modelOptions = useMemo(() => {
    const opts = models.map((m) => ({
      value: m.id,
      label: m.display_name !== m.id ? `${m.display_name} (${m.id})` : m.id,
    }));
    if (modelId && !opts.some((o) => o.value === modelId)) {
      opts.unshift({ value: modelId, label: modelId });
    }
    return opts;
  }, [models, modelId]);

  const effectiveModel = modelId.trim() || models[0]?.id || "gpt-5.4";

  const curlCommand = useMemo(() => {
    const origin = typeof window === "undefined" ? "" : window.location.origin;
    const req = buildPlaygroundRequest({
      protocol,
      model: effectiveModel,
      apiKey: sessionKey.trim() || "sk-oc.<YOUR_API_KEY>",
      systemPrompt,
      userPrompt: userPrompt.trim() || "Hello!",
      stream,
      endpoints: resolvedEndpoints,
    });
    const headerLines = Object.entries(req.headers).map(
      ([k, v]) => `  -H "${k}: ${shellSingleQuote(v)}" \\`,
    );
    const bodyJson = JSON.stringify(req.body, null, 2);
    return [
      `curl "${origin}${req.url}" \\`,
      ...headerLines,
      `  -d '${shellSingleQuote(bodyJson)}'`,
    ].join("\n");
  }, [protocol, effectiveModel, sessionKey, systemPrompt, userPrompt, stream, resolvedEndpoints]);

  async function copyCurl() {
    try {
      await navigator.clipboard.writeText(curlCommand);
      if (!mountedRef.current) return;
      setCurlCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCurlCopied(false);
      }, 1800);
    } catch {
      if (mountedRef.current) setCurlCopied(false);
    }
  }

  function stopRequest() {
    abortRef.current?.abort();
  }

  async function sendRequest() {
    const key = sessionKey.trim();
    const prompt = userPrompt.trim();
    if (!key || !prompt || !effectiveModel || run.running) return;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    const req = buildPlaygroundRequest({
      protocol,
      model: effectiveModel,
      apiKey: key,
      systemPrompt,
      userPrompt: prompt,
      stream,
      endpoints: resolvedEndpoints,
    });

    const startedAt = performance.now();
    let firstTokenAt: number | null = null;
    let thinkingAcc = "";
    let answerAcc = "";
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;

    setRun({
      running: true,
      httpStatus: null,
      aborted: false,
      ttftMs: null,
      durationMs: null,
      thinking: "",
      answer: "",
      usage: { inputTokens: null, outputTokens: null },
      error: null,
    });

    try {
      const res = await fetchWithExecutionGuard(req.url, {
        method: "POST",
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal: ac.signal,
      });

      const status = res.status;
      if (!res.ok) {
        const rawText = await res.text().catch(() => "");
        let errMsg = status === 401 ? "未通过身份验证，请检查 API Key。"
          : status === 403 ? "当前密钥没有访问权限，请检查授权范围。"
          : status === 429 ? "请求过于频繁，请稍后再试。"
          : "请求未完成，请检查模型和请求参数。";
        try {
          const parsed = JSON.parse(rawText) as {
            error?: { message?: string; code?: string; type?: string };
            message?: string;
          };
          const code = parsed.error?.code ?? parsed.error?.type;
          const detail = parsed.error?.message ?? parsed.message;
          const combined = detail ? (code && !detail.includes(code) ? `[${code}] ${detail}` : detail) : code;
          errMsg = diagnosticErrorText(combined, errMsg);
        } catch {
          errMsg = diagnosticErrorText(rawText, errMsg);
        }
        setRun((prev) => ({
          ...prev,
          running: false,
          httpStatus: status,
          durationMs: performance.now() - startedAt,
          error: errMsg,
        }));
        return;
      }

      if (!stream || !res.body) {
        const json = (await res.json()) as Record<string, unknown>;
        const parsed = parseNonStreamJson(protocol, json);
        const total = performance.now() - startedAt;
        setRun({
          running: false,
          httpStatus: status,
          aborted: false,
          ttftMs: total,
          durationMs: total,
          thinking: parsed.thinking,
          answer: parsed.answer,
          usage: parsed.usage,
          error: null,
        });
        return;
      }

      setRun((prev) => ({ ...prev, httpStatus: status }));

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "";
      let streamErr: string | null = null;

      const processLine = (rawLine: string) => {
        const line = rawLine.replace(/\r$/, "");
        if (line === "") {
          currentEvent = "";
          return;
        }
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
          return;
        }
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") return;
        try {
          const payload = JSON.parse(data) as Record<string, unknown>;
          const parsed = parseSseDataFrame(protocol, currentEvent, payload);
          if (parsed.errorMessage) {
            streamErr = diagnosticErrorText(parsed.errorMessage, "响应中断，请检查模型和请求参数。");
          }
          if (parsed.thinkingDelta) {
            if (firstTokenAt === null) firstTokenAt = performance.now() - startedAt;
            thinkingAcc += parsed.thinkingDelta;
          }
          if (parsed.textDelta) {
            if (firstTokenAt === null) firstTokenAt = performance.now() - startedAt;
            answerAcc += parsed.textDelta;
          }
          if (parsed.inputTokens !== undefined && parsed.inputTokens !== null) {
            inputTokens = parsed.inputTokens;
          }
          if (parsed.outputTokens !== undefined && parsed.outputTokens !== null) {
            outputTokens = parsed.outputTokens;
          }
          setRun((prev) => ({
            ...prev,
            ttftMs: firstTokenAt,
            thinking: thinkingAcc,
            answer: answerAcc,
            usage: { inputTokens, outputTokens },
            error: streamErr ?? prev.error,
          }));
        } catch {
          // Ignore malformed keepalive or non-JSON comment lines
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          processLine(line);
          newlineIdx = buffer.indexOf("\n");
        }
      }
      const tail = buffer + decoder.decode();
      if (tail.trim()) {
        for (const line of tail.split("\n")) processLine(line);
      }

      setRun((prev) => ({
        ...prev,
        running: false,
        durationMs: performance.now() - startedAt,
      }));
    } catch (e) {
      const isAbort = ac.signal.aborted || (e instanceof DOMException && e.name === "AbortError");
      setRun((prev) => ({
        ...prev,
        running: false,
        aborted: isAbort,
        durationMs: performance.now() - startedAt,
        error: isAbort
          ? null
          : userFacingError(e, "请求失败，请检查网络或 API Key 后重试。"),
      }));
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
    }
  }

  const canSend =
    !run.running &&
    sessionKey.trim().length > 0 &&
    effectiveModel.length > 0 &&
    userPrompt.trim().length > 0;

  return (
    <div className="min-w-0 px-5 py-4 md:px-7" data-testid="developer-playground-panel">
      <div className="oc-surface-card rounded-2xl p-4 sm:p-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <div className="mb-1 text-caption font-medium text-muted">请求协议</div>
            <Select
              aria-label="调试协议"
              value={protocol}
              onValueChange={(v) => setProtocol(v as DeveloperApiProtocol)}
              options={PROTOCOL_SELECT_OPTIONS}
              inputSize="sm"
            />
          </div>

          <div>
            <div className="mb-1 text-caption font-medium text-muted">目标模型</div>
            {modelOptions.length > 0 ? (
              <Select
                aria-label="调试模型"
                value={effectiveModel}
                onValueChange={setModelId}
                options={modelOptions}
                inputSize="sm"
              />
            ) : (
              <Input
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
                placeholder="输入模型 ID（如 gpt-5.4）"
                aria-label="调试模型"
                inputSize="sm"
                className="font-mono"
              />
            )}
          </div>
        </div>

        {/* API Key input (memory-only, never persisted) */}
        <div className="mt-3">
          <div className="mb-1 flex items-center justify-between gap-2">
            <label htmlFor={keyInputId} className="text-caption font-medium text-muted">
              API Key
            </label>
            <span className="text-caption text-faint">仅保存在当前页面内存，刷新即清除</span>
          </div>
          <div className="flex items-center gap-2">
            <Input
              id={keyInputId}
              type={showKey ? "text" : "password"}
              value={sessionKey}
              onChange={(e) => onSessionKeyChange(e.target.value)}
              placeholder="粘贴 sk-oc. 开头的完整密钥，或在「密钥与快速接入」中新建"
              autoComplete="off"
              spellCheck={false}
              inputSize="sm"
              className="flex-1 font-mono"
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
              onClick={() => setShowKey((v) => !v)}
              className="shrink-0"
            >
              {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
            </Button>
          </div>
        </div>

        {/* System prompt & User prompt */}
        <div className="mt-3 space-y-2.5">
          <div>
            <label htmlFor={sysInputId} className="mb-1 block text-caption font-medium text-muted">
              System Prompt（可选）
            </label>
            <Textarea
              id={sysInputId}
              rows={2}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="设定系统角色或回复约束…"
              className="text-body"
            />
          </div>

          <div>
            <label
              htmlFor={promptInputId}
              className="mb-1 block text-caption font-medium text-muted"
            >
              User Prompt
            </label>
            <Textarea
              id={promptInputId}
              rows={3}
              value={userPrompt}
              onChange={(e) => setUserPrompt(e.target.value)}
              placeholder="输入测试消息（Cmd/Ctrl + Enter 发送）…"
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSend) {
                  e.preventDefault();
                  void sendRequest();
                }
              }}
              className="text-body"
            />
          </div>
        </div>

        {/* Controls Footer */}
        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3">
          <span className="flex items-center gap-2 text-caption text-muted">
            <Switch
              aria-label="流式输出"
              checked={stream}
              onCheckedChange={(on) => setStream(on === true)}
              disabled={run.running}
            />
            流式输出 (SSE)
          </span>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => void copyCurl()}
              data-testid="playground-copy-curl"
            >
              {curlCopied ? (
                <Check size={13} strokeWidth={2} />
              ) : (
                <Copy size={13} strokeWidth={1.75} />
              )}
              {curlCopied ? "已复制 cURL" : "复制 cURL"}
            </Button>

            {run.running ? (
              <Button
                type="button"
                size="sm"
                variant="danger"
                onClick={stopRequest}
                data-testid="playground-abort"
              >
                <Square size={12} strokeWidth={2} />
                停止
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={!canSend}
                onClick={() => void sendRequest()}
                data-testid="playground-send"
              >
                <Play size={12} strokeWidth={2} />
                发送请求
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Response output panel */}
      <section
        className="oc-surface-card mt-4 rounded-2xl p-4 sm:p-5"
        aria-label="调试响应结果"
        data-testid="playground-output"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2.5">
          <div className="flex items-center gap-2">
            <Terminal size={14} strokeWidth={1.8} className="text-muted" aria-hidden />
            <span className="text-body font-semibold text-fg">响应输出</span>
            {run.running && (
              <Badge tone="accent" size="sm">
                流式接收中…
              </Badge>
            )}
            {!run.running && run.aborted && (
              <Badge tone="neutral" size="sm">
                已中止
              </Badge>
            )}
            {run.httpStatus !== null && (
              <Badge
                tone={run.httpStatus >= 200 && run.httpStatus < 300 ? "success" : "danger"}
                size="sm"
                data-testid="playground-http-status"
              >
                HTTP {run.httpStatus}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-caption tabular-nums text-muted">
            {run.ttftMs !== null && (
              <span data-testid="playground-ttft">TTFT {formatMs(run.ttftMs)}</span>
            )}
            {run.durationMs !== null && (
              <span data-testid="playground-duration">耗时 {formatMs(run.durationMs)}</span>
            )}
            {(run.usage.inputTokens !== null || run.usage.outputTokens !== null) && (
              <span data-testid="playground-usage">
                Token {run.usage.inputTokens ?? "—"} / {run.usage.outputTokens ?? "—"}
              </span>
            )}
          </div>
        </div>

        {run.error && (
          <Alert tone="danger" className="mt-3 text-meta" data-testid="playground-error">
            {run.error}
          </Alert>
        )}

        {run.thinking && (
          <details
            className="oc-surface-recessed mt-3 rounded-xl px-3.5 py-2.5 text-caption"
            data-testid="playground-thinking"
          >
            <summary className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-muted">
              <Brain size={13} strokeWidth={1.8} />
              思考过程（{run.thinking.length} 字）
            </summary>
            <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-caption leading-relaxed text-muted">
              {run.thinking}
            </pre>
          </details>
        )}

        {run.answer ? (
          <pre
            className="mt-3 whitespace-pre-wrap break-words font-sans text-body leading-relaxed text-fg"
            data-testid="playground-answer"
          >
            {run.answer}
          </pre>
        ) : !run.error && !run.running && !run.thinking ? (
          <p className="mt-4 text-center text-caption text-faint">
            选择协议与模型、填入 API Key
            后点击「发送请求」，即可直接验证真实外部接口的流式返回与延迟。
          </p>
        ) : null}
      </section>
    </div>
  );
}
