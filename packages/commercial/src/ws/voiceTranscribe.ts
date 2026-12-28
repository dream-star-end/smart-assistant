import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket, type RawData } from "ws";

import type { LimitHitEvent, LimitHitHandler } from "@openclaude/kernel";
import { verifyAccess, JwtError, type AccessClaims } from "../auth/jwt.js";
import type { Logger } from "../logging/logger.js";
import { audioDurationMs } from "../media-studio/music/audioLength.js";
import { fetchPlatformFlash } from "../http/proxy/shared.js";
import { directEgressDispatcher } from "../account-pool/egressDispatcher.js";
import { recordLimitHitEvent } from "../observability/systemEvalRegistry.js";
import { PILOT_LIVE_MODEL } from "../platformDefaults.js";
import { PILOT_LIVE_FORMAT, startPilotLive, type PilotLiveSession, type PilotSocketFactory } from "./pilotLiveTranscription.js";
import type { Dispatcher } from "undici";
import { ActiveVoiceLimiter, VOICE_TRANSCRIBE_LIMIT_IDS as LIM, resolveVoiceTranscribeRuntimeLimits, voiceTranscribeLimits } from "./voiceTranscribeLimits.js";

export const VOICE_WS_PATH = "/ws/voice-transcribe";

const DEFAULT_ASR_MODEL = "nova-3";
const DEFAULT_ASR_LANGUAGE = "zh-CN";
const DEFAULT_POLISH_MODEL = "deepseek-v4-flash";
const DEFAULT_MAX_CONTEXT_MESSAGES = voiceTranscribeLimits.resolve(LIM.contextMaxMessages);
const DEFAULT_MAX_CONTEXT_CHARS = voiceTranscribeLimits.resolve(LIM.contextMaxChars);
const DEFAULT_MAX_CONTEXT_ITEM_CHARS = voiceTranscribeLimits.resolve(LIM.contextMaxItemChars);
const DEFAULT_MAX_KEYTERMS = voiceTranscribeLimits.resolve(LIM.keytermsMaxCount);
const DEFAULT_MAX_KEYTERM_CHARS = voiceTranscribeLimits.resolve(LIM.keytermsMaxChars);
const DEFAULT_FINAL_WAIT_MS = 4_000;
const DEFAULT_START_TIMEOUT_MS = voiceTranscribeLimits.resolve(LIM.startTimeoutMs);
const DEFAULT_OPENAI_TRANSCRIBE_MODEL = "gpt-transcribe";
const OPENAI_TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";

const CLOSE_VOICE = {
  NORMAL: 1000,
  POLICY: 1008,
  TOO_BIG: 1009,
  INTERNAL: 1011,
  TRY_AGAIN_LATER: 1013,
} as const;

export interface VoiceContextMessage {
  role: "user" | "assistant" | "system";
  text: string;
}

export interface VoiceStartPayload {
  mimeType: string;
  context: VoiceContextMessage[];
  keyterms: string[];
}

export interface VoicePolishResult {
  text: string;
  changed: boolean;
  confidence: number;
  skipped?: boolean;
}

type FetchLike = typeof fetch;

type DeepgramSocketFactory = (url: string, options: { headers: Record<string, string> }) => WebSocket;

export interface VoiceTranscribeDeps {
  jwtSecret: string | Uint8Array;
  deepgramApiKey?: string;
  /** Test injection. Production resolves the pool/env key per session instead. */
  openAiApiKey?: string;
  /**
   * Lookup at start. A usable key selects gpt-transcribe and does not open Deepgram.
   * Null, blank, or a thrown lookup keeps the existing Deepgram path.
   */
  resolveOpenAiApiKey?: () => Promise<string | null>;
  maxBufferedAudioBytes?: number;
  openAiTranscribeTimeoutMs?: number;
  openCodeGoApiKey?: string;
  asrModel?: string;
  asrLanguage?: string;
  voicePolishModel?: string;
  maxSeconds?: number;
  maxPerUser?: number;
  maxGlobal?: number;
  maxAudioFrameBytes?: number;
  finalWaitMs?: number;
  deepgramOpenTimeoutMs?: number;
  noAudioTimeoutMs?: number;
  pilotContinuousNoAudioTimeoutMs?: number;
  pilotContinuousStandbyMaxMs?: number;
  logger?: Logger;
  fetchImpl?: FetchLike;
  createDeepgramSocket?: DeepgramSocketFactory;
  createPilotSocket?: PilotSocketFactory;
  onLimitHit?: LimitHitHandler;
}

export interface VoiceTranscribeHandler {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  shutdown(reason?: string): Promise<void>;
  activeCount(): number;
  /** Internal only: caller must validate the binding and pass its lifetime signal. */
  transcribeClip?(uid: bigint, audio: Buffer, mimeType: string, signal: AbortSignal): Promise<string | undefined>;
}

function parseWsUrl(req: IncomingMessage): URL | null {
  const raw = req.url ?? "/";
  try { return new URL(raw, "http://placeholder"); } catch { return null; }
}

function extractBearerToken(req: IncomingMessage): string {
  const protoHeader = req.headers["sec-websocket-protocol"];
  if (typeof protoHeader === "string") {
    const protos = protoHeader.split(",").map((s) => s.trim());
    if (protos.includes("bearer") && protos.length >= 2) {
      return protos[protos.length - 1] ?? "";
    }
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }
  return "";
}

function uidFromClaims(claims: AccessClaims): bigint {
  if (!/^[1-9][0-9]{0,19}$/.test(claims.sub)) {
    throw new TypeError(`bad uid in claims.sub: ${claims.sub}`);
  }
  return BigInt(claims.sub);
}

function rawDataLen(data: RawData): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (Buffer.isBuffer(data)) return data.length;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((acc, b) => acc + b.length, 0);
  return 0;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return "";
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  if (typeof data === "string") return Buffer.from(data);
  return Buffer.alloc(0);
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify(payload)); } catch { /* noop */ }
}

function sendErrorFrame(ws: WebSocket, code: string, message: string): void {
  sendJson(ws, { type: "error", code, message });
}

function safeNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  const n = Math.floor(value as number);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function normalizeMimeType(raw: unknown): string {
  if (typeof raw !== "string") return "audio/webm;codecs=opus";
  const v = raw.trim().toLowerCase();
  if (!v) return "audio/webm;codecs=opus";
  if (v.startsWith("audio/webm")) return "audio/webm;codecs=opus";
  if (v.startsWith("audio/ogg")) return "audio/ogg;codecs=opus";
  if (v.startsWith("audio/mp4")) return "audio/mp4";
  if (v.startsWith("audio/mpeg") || v.startsWith("audio/mp3")) return "audio/mpeg";
  return "audio/webm;codecs=opus";
}

function trimOneLine(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function isHanChar(ch: string): boolean {
  return /^[\u3400-\u9fff]$/.test(ch);
}

function shouldJoinWithoutSpace(prev: string, next: string): boolean {
  if (!prev || !next) return true;
  if (/\s$/.test(prev) || /^\s/.test(next)) return true;
  if (/^[,.;:!?，。！？；：、）)\]}】》]/.test(next)) return true;
  if (/[，。！？；：、]$/.test(prev)) return true;
  if (/[（([{【《]$/.test(prev)) return true;
  const a = prev.at(-1) || "";
  const b = next.at(0) || "";
  return isHanChar(a) && isHanChar(b);
}

export function joinTranscriptSegments(parts: string[]): string {
  let out = "";
  for (const raw of parts) {
    const text = trimOneLine(raw);
    if (!text) continue;
    if (!out) {
      out = text;
      continue;
    }
    out += shouldJoinWithoutSpace(out, text) ? text : ` ${text}`;
  }
  return out.trim();
}

export function sanitizeVoiceStartPayload(raw: unknown, limits = voiceTranscribeLimits): VoiceStartPayload {
  const src = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const context: VoiceContextMessage[] = [];
  let usedChars = 0;
  const rawContext = Array.isArray(src.context) ? src.context : [];
  limits.enforce(LIM.contextMaxMessages, rawContext.length);
  for (const item of rawContext.slice(-DEFAULT_MAX_CONTEXT_MESSAGES)) {
    if (!item || typeof item !== "object") continue;
    const msg = item as Record<string, unknown>;
    const role = msg.role === "user" || msg.role === "assistant" || msg.role === "system"
      ? msg.role
      : "user";
    const textRaw = typeof msg.text === "string" ? msg.text : "";
    const normalized = trimOneLine(textRaw);
    limits.enforce(LIM.contextMaxItemChars, normalized.length);
    const text = normalized.slice(0, DEFAULT_MAX_CONTEXT_ITEM_CHARS);
    if (!text) continue;
    if (limits.enforce(LIM.contextMaxChars, usedChars + text.length).exceeded) break;
    usedChars += text.length;
    context.push({ role, text });
  }

  const seen = new Set<string>();
  const keyterms: string[] = [];
  const rawKeyterms = Array.isArray(src.keyterms) ? src.keyterms : [];
  for (const item of rawKeyterms) {
    if (typeof item !== "string") continue;
    const normalized = trimOneLine(item);
    limits.enforce(LIM.keytermsMaxChars, normalized.length);
    const term = normalized.slice(0, DEFAULT_MAX_KEYTERM_CHARS);
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    if (keyterms.length >= DEFAULT_MAX_KEYTERMS) {
      limits.enforce(LIM.keytermsMaxCount, keyterms.length + 1);
      break;
    }
    seen.add(key);
    keyterms.push(term);
  }

  return {
    mimeType: normalizeMimeType(src.mimeType),
    context,
    keyterms,
  };
}

export function buildDeepgramListenUrl(opts: {
  model?: string;
  language?: string;
  keyterms?: string[];
}): string {
  const url = new URL("wss://api.deepgram.com/v1/listen");
  url.searchParams.set("model", opts.model || DEFAULT_ASR_MODEL);
  url.searchParams.set("language", opts.language || DEFAULT_ASR_LANGUAGE);
  url.searchParams.set("interim_results", "true");
  url.searchParams.set("smart_format", "true");
  url.searchParams.set("endpointing", "300");
  url.searchParams.set("utterance_end_ms", "1000");
  for (const term of opts.keyterms || []) {
    url.searchParams.append("keyterm", term);
  }
  return url.toString();
}

function extractDeepgramTranscript(raw: unknown): {
  text: string;
  isFinal: boolean;
  speechFinal: boolean;
  confidence: number | null;
  start: number | null;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== "Results") return null;
  const channel = msg.channel && typeof msg.channel === "object" ? msg.channel as Record<string, unknown> : null;
  const alternatives = Array.isArray(channel?.alternatives) ? channel.alternatives : [];
  const alt = alternatives[0] && typeof alternatives[0] === "object" ? alternatives[0] as Record<string, unknown> : null;
  const text = typeof alt?.transcript === "string" ? alt.transcript : "";
  return {
    text,
    isFinal: msg.is_final === true,
    speechFinal: msg.speech_final === true,
    confidence: safeNumber(alt?.confidence),
    start: safeNumber(msg.start),
  };
}

function extractContentText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const data = raw as Record<string, unknown>;
  if (!Array.isArray(data.content)) return "";
  return data.content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as Record<string, unknown>).text;
      return typeof text === "string" ? text : "";
    })
    .join("\n")
    .trim();
}

function firstJsonObject(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

export function parseVoicePolishText(raw: string, fallback: string): VoicePolishResult {
  try {
    const parsed = JSON.parse(firstJsonObject(raw)) as Record<string, unknown>;
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    if (!text) return { text: fallback, changed: false, confidence: 0, skipped: true };
    const confidence = typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
      ? Math.max(0, Math.min(1, parsed.confidence))
      : 0.5;
    return {
      text: text.slice(0, Math.max(4000, fallback.length * 2)),
      changed: parsed.changed === true && text !== fallback,
      confidence,
    };
  } catch {
    return { text: fallback, changed: false, confidence: 0, skipped: true };
  }
}

function buildPolishPrompt(input: {
  transcript: string;
  context: VoiceContextMessage[];
  keyterms: string[];
}): string {
  const context = input.context
    .map((m) => `${m.role}: ${m.text}`)
    .join("\n");
  const terms = input.keyterms.join("、");
  return [
    "你是从简的语音输入转写修正器。",
    "任务: 根据用户最近对话上下文和术语表，修正语音识别文本里的同音/近音错误、英文大小写、专业术语、数字格式和标点。",
    "严格规则:",
    "1. 不要改写用户意图，不要扩写，不要总结。",
    "2. 不要添加语音识别中完全缺失且无法从上下文高置信确认的信息。",
    "3. 保持中文自然口语输入，保留必要英文/缩写/产品名格式。",
    "4. 只输出 JSON，不要 Markdown。格式: {\"text\":\"修正后的文本\",\"changed\":true/false,\"confidence\":0到1}",
    "",
    `术语表: ${terms || "(无)"}`,
    "最近上下文:",
    context || "(无)",
    "",
    "语音识别原文:",
    input.transcript,
  ].join("\n");
}

function buildStreamingPolishPrompt(input: {
  transcript: string;
  context: VoiceContextMessage[];
  keyterms: string[];
}): string {
  const context = input.context
    .map((m) => `${m.role}: ${m.text}`)
    .join("\n");
  const terms = input.keyterms.join("、");
  return [
    "你是从简的语音输入转写修正器。",
    "根据最近上下文和术语表，修正语音识别文本里的同音/近音错误、英文大小写、专业术语、数字格式和标点。",
    "只输出修正后的最终文本本身，不要 JSON、不要 Markdown、不要解释。",
    "不要改写用户意图，不要扩写，不要总结。",
    "",
    `术语表: ${terms || "(无)"}`,
    "最近上下文:",
    context || "(无)",
    "",
    "语音识别原文:",
    input.transcript,
  ].join("\n");
}

function parseSseDeltaText(block: string): string {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  const data = dataLines.join("\n").trim();
  if (!data || data === "[DONE]") return "";
  let parsed: unknown;
  try { parsed = JSON.parse(data); } catch { return ""; }
  if (!parsed || typeof parsed !== "object") return "";
  const obj = parsed as Record<string, unknown>;
  const delta = obj.delta && typeof obj.delta === "object" ? obj.delta as Record<string, unknown> : null;
  const text = delta && typeof delta.text === "string" ? delta.text : "";
  return text;
}

async function polishTranscriptStream(input: {
  transcript: string;
  context: VoiceContextMessage[];
  keyterms: string[];
  apiKey?: string;
  model: string;
  fetchImpl: FetchLike;
  signal: AbortSignal;
  onDelta?: (text: string) => void;
}): Promise<VoicePolishResult | null> {
  const transcript = input.transcript.trim();
  if (!transcript || !input.apiKey) return null;

  const body = {
    model: input.model,
    max_tokens: 512,
    temperature: 0,
    thinking: { type: "disabled" },
    stream: true,
    system: "你只输出修正后的最终文本，不输出 JSON、Markdown 或解释。",
    messages: [
      { role: "user", content: buildStreamingPolishPrompt(input) },
    ],
  };

  let res: Response;
  try {
    res = await fetchPlatformFlash(input.fetchImpl, {
      goKey: input.apiKey,
      body,
      accept: "text/event-stream",
      init: {
        signal: input.signal,
        // 显式直连(Go 与 DeepSeek 回落同),绕开 gateway 全局 EnvHttpProxyAgent(给 Anthropic 出海的日本节点)。
        dispatcher: directEgressDispatcher(),
      } as RequestInit & { dispatcher: Dispatcher },
    });
  } catch {
    return null;
  }
  if (!res.ok || !res.body) return null;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let accumulated = "";
  let lastSent = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx = buffered.indexOf("\n\n");
      while (idx >= 0) {
        const block = buffered.slice(0, idx);
        buffered = buffered.slice(idx + 2);
        const delta = parseSseDeltaText(block);
        if (delta) {
          accumulated += delta;
          const visible = accumulated.replace(/^\s+/, "");
          if (visible && visible !== lastSent) {
            lastSent = visible;
            input.onDelta?.(visible);
          }
        }
        idx = buffered.indexOf("\n\n");
      }
    }
    const tail = decoder.decode().replace(/\r\n/g, "\n");
    if (tail) buffered += tail;
    if (buffered.trim()) {
      const delta = parseSseDeltaText(buffered);
      if (delta) accumulated += delta;
    }
  } catch {
    return null;
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }

  const text = trimOneLine(accumulated);
  if (!text) return null;
  return {
    text: text.slice(0, Math.max(4000, transcript.length * 2)),
    changed: text !== transcript,
    confidence: 0.5,
  };
}

async function polishTranscriptOnce(input: {
  transcript: string;
  context: VoiceContextMessage[];
  keyterms: string[];
  apiKey?: string;
  model: string;
  fetchImpl: FetchLike;
  signal: AbortSignal;
}): Promise<VoicePolishResult> {
  const transcript = input.transcript.trim();
  if (!transcript) return { text: "", changed: false, confidence: 0, skipped: true };
  if (!input.apiKey) return { text: transcript, changed: false, confidence: 0, skipped: true };

  const body = {
    model: input.model,
    max_tokens: 512,
    temperature: 0,
    thinking: { type: "disabled" },
    system: "你只返回 JSON，不返回解释。",
    messages: [
      { role: "user", content: buildPolishPrompt(input) },
    ],
  };

  let res: Response;
  try {
    res = await fetchPlatformFlash(input.fetchImpl, {
      goKey: input.apiKey,
      body,
      init: {
        signal: input.signal,
        // 显式直连,绕开 gateway 全局 EnvHttpProxyAgent(日本),理由同上。
        dispatcher: directEgressDispatcher(),
      } as RequestInit & { dispatcher: Dispatcher },
    });
  } catch {
    return { text: transcript, changed: false, confidence: 0, skipped: true };
  }
  if (!res.ok) return { text: transcript, changed: false, confidence: 0, skipped: true };
  const json = await res.json().catch(() => null);
  const text = extractContentText(json);
  if (!text) return { text: transcript, changed: false, confidence: 0, skipped: true };
  return parseVoicePolishText(text, transcript);
}

function cleanVoiceSecret(value: string | null | undefined): string {
  const key = (value ?? "").trim();
  if (!key || /[\r\n\0]/.test(key)) return "";
  return key;
}

function openAiLanguageCode(raw: string | undefined): string | undefined {
  const primary = (raw ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return /^[a-z]{2}$/.test(primary) ? primary : undefined;
}

function audioUploadName(mime: string): string {
  if (mime.startsWith("audio/ogg")) return "audio.ogg";
  if (mime.startsWith("audio/mp4")) return "audio.mp4";
  if (mime.startsWith("audio/mpeg")) return "audio.mp3";
  if (mime.startsWith("audio/wav")) return "audio.wav";
  return "audio.webm";
}

function openAiPromptFromKeyterms(terms: string[]): string | undefined {
  if (terms.length === 0) return undefined;
  const prompt = terms.join(", ").slice(0, 800);
  return prompt || undefined;
}

async function transcribeWithOpenAi(input: {
  audio: Buffer;
  mimeType: string;
  apiKey: string;
  model: string;
  language?: string;
  prompt?: string;
  fetchImpl: FetchLike;
  signal: AbortSignal;
}): Promise<string> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(input.audio)], { type: input.mimeType }),
    audioUploadName(input.mimeType),
  );
  form.append("model", input.model);
  form.append("response_format", "json");
  if (input.language) form.append("language", input.language);
  if (input.prompt) form.append("prompt", input.prompt);
  // Key travels only in this header. Callers must not log the request or the key.
  const res = await input.fetchImpl(OPENAI_TRANSCRIBE_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${input.apiKey}` },
    body: form,
    signal: input.signal,
    dispatcher: directEgressDispatcher(),
  } as RequestInit & { dispatcher: Dispatcher });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* noop */ }
    throw new Error("openai_transcribe_http");
  }
  const json = await res.json().catch(() => null) as { text?: unknown } | null;
  if (!json || typeof json.text !== "string") throw new Error("openai_transcribe_body");
  return json.text;
}

async function polishTranscript(input: {
  transcript: string;
  context: VoiceContextMessage[];
  keyterms: string[];
  apiKey?: string;
  model: string;
  fetchImpl: FetchLike;
  signal: AbortSignal;
  onDelta?: (text: string) => void;
}): Promise<VoicePolishResult> {
  const streamed = await polishTranscriptStream(input);
  if (streamed) return streamed;
  return polishTranscriptOnce(input);
}

// Single Ogg Opus stream only. RFC 7845 §4: decoded position is the
// end-page granule minus pre-skip, in 48 kHz samples (even for mono).
function opusDurationMs(b: Buffer): number | null {
  if (b.length < 47 || b[5] !== 2 || b[26] !== 1 || b[27]! < 19 ||
      b.toString("latin1", 28, 36) !== "OpusHead") return null;
  const serial = b.readUInt32LE(14);
  const skip = b.readUInt16LE(38);
  let offset = 0;
  let seq = 0;
  while (offset + 27 <= b.length) {
    if (b.toString("latin1", offset, offset + 5) !== "OggS\0" ||
        b.readUInt32LE(offset + 14) !== serial || b.readUInt32LE(offset + 18) !== seq++) return null;
    const end = offset + 27 + b[offset + 26]!;
    if (end > b.length) return null;
    let next = end;
    for (let i = offset + 27; i < end; i++) next += b[i]!;
    if (b[offset + 5]! & 4) {
      if (next !== b.length || seq < 3 || b.readUInt32LE(offset + 10)) return null;
      const samples = b.readUInt32LE(offset + 6) - skip;
      return samples > 0 ? samples / 48 : null;
    }
    offset = next;
  }
  return null;
}

function createBufferedTranscriber(deps: VoiceTranscribeDeps, limiter: ActiveVoiceLimiter,
  limits: typeof voiceTranscribeLimits, fetchImpl: FetchLike) {
  const stopClips = new AbortController();
  const timeoutMs = limits.resolve(LIM.openAiTranscribeTimeoutMs);

  // The same deadline covers both key selection and upload; cancellation
  // releases the slot even if a resolver or request ignores the signal.
  async function run(audio: Buffer, mimeType: string, caller: AbortSignal, key?: string, prompt?: string) {
    const timeout = new AbortController();
    const signal = AbortSignal.any([caller, timeout.signal]);
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      limits.enforce(LIM.openAiTranscribeTimeoutMs, timeoutMs + 1);
      timeout.abort();
    }, timeoutMs);
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    try {
      const apiKey = key ?? cleanVoiceSecret(deps.resolveOpenAiApiKey
        ? await Promise.race([deps.resolveOpenAiApiKey(), cancelled]) : deps.openAiApiKey);
      if (!apiKey) return "";
      signal.throwIfAborted();
      return await Promise.race([transcribeWithOpenAi({
        audio, mimeType, apiKey, model: DEFAULT_OPENAI_TRANSCRIBE_MODEL,
        language: openAiLanguageCode(deps.asrLanguage || DEFAULT_ASR_LANGUAGE),
        prompt, fetchImpl, signal,
      }), cancelled]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function transcribeClip(uid: bigint, audio: Buffer, mime: string, caller: AbortSignal) {
    if (uid <= 0n || caller.aborted || stopClips.signal.aborted || !audio.length ||
        limits.enforce(LIM.bufferedAudioMaxBytes, audio.length).exceeded || !limiter.tryAcquire(uid)) return;
    try {
      // Do not guess WebM for unrecognized uploads (e.g. SILK/AMR), or
      // bypass the recording duration budget with compressed audio.
      const type = mime.split(";", 1)[0]!.trim().toLowerCase();
      const mimeType = type === "audio/opus" ? "audio/ogg" : type === "audio/mp3" ? "audio/mpeg" : type;
      const ms = mimeType === "audio/ogg" ? opusDurationMs(audio) : audioDurationMs(mimeType, audio);
      if (!ms || limits.enforce(LIM.sessionMaxSeconds, ms / 1000).exceeded) return;
      const signal = AbortSignal.any([caller, stopClips.signal]);
      const text = await run(audio, mimeType, signal);
      if (!signal.aborted) return trimOneLine(text) || undefined;
    } catch {
      // The caller keeps the original clip; don't expose the request or try another provider.
      return undefined;
    } finally {
      limiter.release(uid);
    }
  }
  return { run, transcribeClip, shutdown: () => stopClips.abort() };
}

export function createVoiceTranscribeHandler(deps: VoiceTranscribeDeps): VoiceTranscribeHandler {
  const {
    maxPerUser, maxGlobal, maxSeconds, maxAudioFrameBytes, openAiTranscribeTimeoutMs,
    deepgramOpenTimeoutMs, noAudioTimeoutMs, pilotContinuousNoAudioTimeoutMs, pilotContinuousStandbyMaxMs, limits,
  } = resolveVoiceTranscribeRuntimeLimits(deps);
  const finalWaitMs = clampInt(deps.finalWaitMs, DEFAULT_FINAL_WAIT_MS, 500, 15_000);
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxAudioFrameBytes });
  const sockets = new Set<WebSocket>();
  const log = deps.logger;
  const limiter = new ActiveVoiceLimiter(maxPerUser, maxGlobal, limits);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const buffered = createBufferedTranscriber(deps, limiter, limits, fetchImpl);
  const createDeepgramSocket = deps.createDeepgramSocket ?? ((url, options) => new WebSocket(url, options));
  const recordWsMaxPayloadHit = (err: unknown): void => {
    if ((err as { code?: string } | null)?.code !== "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") return;
    const ev: LimitHitEvent = {
      event: "limit.hit", limitId: "voice_transcribe.ws.max_payload_bytes", domain: "voice_transcribe.frame",
      tier: "L1_protocol", unit: "bytes", actual: Number.NaN, cap: maxAudioFrameBytes,
      actionTaken: "fail_loud", timestamp: new Date().toISOString(),
    };
    recordLimitHitEvent(ev);
    if (deps.onLimitHit) queueMicrotask(() => { try { void Promise.resolve(deps.onLimitHit?.(ev)).catch(() => {}); } catch { /* noop */ } });
  };

  const shutdown = async (reason = "shutdown"): Promise<void> => {
    buffered.shutdown();
    for (const ws of [...sockets]) {
      try { ws.close(CLOSE_VOICE.INTERNAL, reason); } catch { /* noop */ }
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  };

  const handleAuthenticated = (ws: WebSocket, req: IncomingMessage, uid: bigint, pendingMessages: Array<{ data: RawData; isBinary: boolean }>): void => {
    const connId = randomUUID();
    sockets.add(ws);
    let released = false;
    let started = false;
    let stopping = false;
    let finalized = false;
    let startPayload: VoiceStartPayload = { mimeType: "audio/webm;codecs=opus", context: [], keyterms: [] };
    let dg: WebSocket | null = null;
    let startTimer: NodeJS.Timeout | null = null;
    let openTimer: NodeJS.Timeout | null = null;
    let maxTimer: NodeJS.Timeout | null = null;
    let finalTimer: NodeJS.Timeout | null = null;
    let noAudioTimer: NodeJS.Timeout | null = null;
    let polishAbort: AbortController | null = null;
    let lastTranscript = "";
    let receivedAudio = false;
    let noAudioTimedOut = false;
    // A buffered stream provides its own finalizer; streaming sessions forward frames directly.
    let finishBufferedRecording: (() => void) | null = null;
    let pilotRequested = false;
    let pilotContinuous = false;
    let standbyStartedAt = 0;
    let slotReleased = false;
    let pilot: PilotLiveSession | undefined;
    let pilotReady = false;
    let resolvingOpenAi = false;
    let deferredStop = false;
    let openAiKey = "";
    let transcribeAbort: AbortController | null = null;
    const audioChunks: Buffer[] = [];
    let audioBytes = 0;
    const finalSegments = new Map<number, string>();

    const releaseSlot = (): void => {
      if (slotReleased) return;
      slotReleased = true;
      limiter.release(uid);
    };

    const currentFinalText = (): string => {
      const segments = [...finalSegments.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, text]) => text)
        .filter(Boolean);
      return (joinTranscriptSegments(segments) || lastTranscript).trim();
    };

    const cleanup = (): void => {
      if (released) return;
      released = true;
      pilot?.dispose();
      releaseSlot();
      sockets.delete(ws);
      if (startTimer) clearTimeout(startTimer);
      if (openTimer) clearTimeout(openTimer);
      if (maxTimer) clearTimeout(maxTimer);
      if (finalTimer) clearTimeout(finalTimer);
      if (noAudioTimer) clearTimeout(noAudioTimer);
      try { transcribeAbort?.abort(); } catch { /* noop */ }
      try { polishAbort?.abort(); } catch { /* noop */ }
      audioChunks.length = 0;
      audioBytes = 0;
      openAiKey = "";
      if (dg && dg.readyState < WebSocket.CLOSING) {
        try { dg.close(); } catch { /* noop */ }
      }
    };

    const finish = async (reason: "deepgram_close" | "timeout" | "client_close"): Promise<void> => {
      if (finalized) return;
      finalized = true;
      if (finalTimer) clearTimeout(finalTimer);
      const rawText = currentFinalText();
      sendJson(ws, { type: "polish_start", rawText });
      polishAbort = new AbortController();
      const timeout = setTimeout(() => polishAbort?.abort(), 10_000);
      const result = await polishTranscript({
        transcript: rawText,
        context: startPayload.context,
        keyterms: startPayload.keyterms,
        apiKey: deps.openCodeGoApiKey,
        model: deps.voicePolishModel || DEFAULT_POLISH_MODEL,
        fetchImpl,
        signal: polishAbort.signal,
        onDelta: (text) => sendJson(ws, { type: "polish_delta", text, rawText }),
      }).finally(() => clearTimeout(timeout));
      sendJson(ws, {
        type: "polish",
        text: result.text,
        rawText,
        changed: result.changed,
        confidence: result.confidence,
        skipped: result.skipped === true,
        reason,
      });
      try { ws.close(CLOSE_VOICE.NORMAL, "done"); } catch { /* noop */ }
    };

    const startMaxTimer = (): void => {
      if (maxTimer) return;
      maxTimer = setTimeout(() => {
        limits.enforce(LIM.sessionMaxSeconds, maxSeconds + 1);
        sendErrorFrame(ws, "VOICE_MAX_DURATION", "单次语音输入时间过长");
        try { ws.close(CLOSE_VOICE.POLICY, "voice max duration"); } catch { /* noop */ }
        if (dg && dg.readyState === WebSocket.OPEN) {
          try { dg.send(JSON.stringify({ type: "CloseStream" })); } catch { /* noop */ }
        }
      }, maxSeconds * 1000);
    };

    const scheduleFinalFallback = (): void => {
      if (finalTimer) clearTimeout(finalTimer);
      finalTimer = setTimeout(() => {
        void finish("timeout");
        if (dg && dg.readyState < WebSocket.CLOSING) {
          try { dg.close(); } catch { /* noop */ }
        }
      }, finalWaitMs);
    };

    const armNoAudioTimeout = (): void => {
      const idleTimeoutMs = pilotContinuous ? pilotContinuousNoAudioTimeoutMs : noAudioTimeoutMs;
      const idleLimitId = pilotContinuous ? LIM.pilotContinuousNoAudioTimeoutMs : LIM.noAudioTimeoutMs;
      if (noAudioTimer) clearTimeout(noAudioTimer);
      noAudioTimer = setTimeout(() => {
        if (receivedAudio || stopping || finalized) return;
        noAudioTimedOut = true;
        limits.enforce(idleLimitId, idleTimeoutMs + 1);
        sendErrorFrame(ws, "VOICE_NO_AUDIO_TIMEOUT", "语音输入待机超时");
        try { ws.close(CLOSE_VOICE.POLICY, "voice no audio timeout"); } catch { /* noop */ }
        if (dg && dg.readyState < WebSocket.CLOSING) {
          try { dg.close(); } catch { /* noop */ }
        }
      }, idleTimeoutMs);
    };

    const stopOpenAi = async (): Promise<void> => {
      if (stopping || finalized) return;
      stopping = true;
      if (maxTimer) clearTimeout(maxTimer);
      if (noAudioTimer) clearTimeout(noAudioTimer);
      noAudioTimer = null;
      sendJson(ws, { type: "stopping", rawText: currentFinalText() });
      if (!receivedAudio || audioBytes === 0) {
        await finish("client_close");
        return;
      }
      const audio = Buffer.concat(audioChunks, audioBytes);
      audioChunks.length = 0;
      audioBytes = 0;
      const key = openAiKey;
      const ac = new AbortController();
      transcribeAbort = ac;
      let text = "";
      try {
        text = await buffered.run(audio, startPayload.mimeType, ac.signal, key,
          openAiPromptFromKeyterms(startPayload.keyterms));
      } catch {
        if (finalized || released) return;
        log?.warn("voice-transcribe: openai transcription failed", {
          uid: uid.toString(),
          connId,
        });
        sendErrorFrame(ws, "VOICE_UPSTREAM_ERROR", "语音识别服务暂时不可用");
        try { ws.close(CLOSE_VOICE.INTERNAL, "voice upstream error"); } catch { /* noop */ }
        return;
      } finally {
        if (transcribeAbort === ac) transcribeAbort = null;
      }
      if (finalized || released) return;
      const trimmed = trimOneLine(text);
      if (trimmed) {
        lastTranscript = trimmed;
        finalSegments.set(0, trimmed);
        sendJson(ws, {
          type: "transcript",
          text: trimmed,
          finalText: trimmed,
          isFinal: true,
          speechFinal: true,
          confidence: null,
        });
      }
      await finish("client_close");
    };

    const failOpenAiStop = (): void => {
      void stopOpenAi().catch(() => {
        if (finalized || released) return;
        sendErrorFrame(ws, "VOICE_UPSTREAM_ERROR", "语音识别服务暂时不可用");
        try { ws.close(CLOSE_VOICE.INTERNAL, "voice upstream error"); } catch { /* noop */ }
      });
    };

    const beginOpenAi = (key: string): void => {
      finishBufferedRecording = failOpenAiStop;
      openAiKey = key;
      armNoAudioTimeout();
      sendJson(ws, {
        type: "ready",
        model: DEFAULT_OPENAI_TRANSCRIBE_MODEL,
        language: deps.asrLanguage || DEFAULT_ASR_LANGUAGE,
        maxSeconds,
      });
      if (deferredStop) failOpenAiStop();
    };

    const openDeepgram = (): void => {
      finishBufferedRecording = null;
      const url = buildDeepgramListenUrl({
        model: deps.asrModel || DEFAULT_ASR_MODEL,
        language: deps.asrLanguage || DEFAULT_ASR_LANGUAGE,
        keyterms: startPayload.keyterms,
      });
      dg = createDeepgramSocket(url, {
        headers: {
          "Authorization": `Token ${deps.deepgramApiKey}`,
          "Content-Type": startPayload.mimeType,
        },
      });
      openTimer = setTimeout(() => {
        limits.enforce(LIM.deepgramOpenTimeoutMs, deepgramOpenTimeoutMs + 1);
        sendErrorFrame(ws, "VOICE_UPSTREAM_TIMEOUT", "语音识别服务连接超时");
        try { ws.close(CLOSE_VOICE.INTERNAL, "voice upstream timeout"); } catch { /* noop */ }
      }, deepgramOpenTimeoutMs);

      dg.on("open", () => {
        if (openTimer) clearTimeout(openTimer);
        armNoAudioTimeout();
        sendJson(ws, {
          type: "ready",
          model: deps.asrModel || DEFAULT_ASR_MODEL,
          language: deps.asrLanguage || DEFAULT_ASR_LANGUAGE,
          maxSeconds,
        });
      });

      dg.on("message", (data) => {
        let parsed: unknown;
        try { parsed = JSON.parse(rawDataToString(data)); } catch { return; }
        const result = extractDeepgramTranscript(parsed);
        if (!result) return;
        if (result.text) lastTranscript = result.text;
        if (result.isFinal && result.text) {
          finalSegments.set(result.start ?? finalSegments.size, result.text);
        }
        if (result.text) {
          sendJson(ws, {
            type: "transcript",
            text: result.text,
            finalText: currentFinalText(),
            isFinal: result.isFinal,
            speechFinal: result.speechFinal,
            confidence: result.confidence,
          });
        }
        if (stopping && result.isFinal) scheduleFinalFallback();
      });

      dg.on("close", () => {
        if (noAudioTimedOut) return;
        if (stopping) void finish("deepgram_close");
        else if (!finalized) {
          sendErrorFrame(ws, "VOICE_UPSTREAM_CLOSED", "语音识别服务已断开");
          try { ws.close(CLOSE_VOICE.INTERNAL, "voice upstream closed"); } catch { /* noop */ }
        }
      });
      dg.on("error", () => {
        if (!stopping && !finalized) {
          sendErrorFrame(ws, "VOICE_UPSTREAM_ERROR", "语音识别服务连接失败");
          try { ws.close(CLOSE_VOICE.INTERNAL, "voice upstream error"); } catch { /* noop */ }
        }
      });
    };

    const stopDeepgram = (): void => {
      if (stopping) return;
      stopping = true;
      if (maxTimer) clearTimeout(maxTimer);
      if (noAudioTimer) clearTimeout(noAudioTimer);
      noAudioTimer = null;
      sendJson(ws, { type: "stopping", rawText: currentFinalText() });
      if (dg?.readyState === WebSocket.OPEN) {
        try { dg.send(JSON.stringify({ type: "CloseStream" })); } catch { /* noop */ }
      }
      scheduleFinalFallback();
    };

    const failPilot = (timeout: boolean): void => {
      if (released || finalized) return;
      finalized = true;
      pilot?.dispose();
      if (timeout) limits.enforce(LIM.openAiTranscribeTimeoutMs, openAiTranscribeTimeoutMs + 1);
      sendErrorFrame(ws, timeout ? "VOICE_UPSTREAM_TIMEOUT" : "VOICE_UPSTREAM_ERROR", "实时语音转写未完成");
      ws.close(CLOSE_VOICE.INTERNAL, "pilot transcription failed");
    };
    const stopPilot = (): void => {
      if (released || stopping || finalized) return;
      if (!pilotReady) { deferredStop = true; return; }
      if (!receivedAudio) return failPilot(false);
      stopping = true;
      if (maxTimer) clearTimeout(maxTimer);
      if (noAudioTimer) clearTimeout(noAudioTimer);
      pilot?.commit();
    };
    const startPilot = (key: string): void => {
      const connectMs = limits.resolve(LIM.pilotConnectMs);
      const fallback = (timeout = false): void => {
        if (timeout) limits.enforce(LIM.pilotConnectMs, connectMs + 1);
        if (released || finalized || ws.readyState !== WebSocket.OPEN) return;
        pilot = undefined;
        beginOpenAi(key);
      };
      try {
        pilot = startPilotLive({
          key, factory: deps.createPilotSocket, timeoutMs: openAiTranscribeTimeoutMs,
          connectMs, frameBudget: maxAudioFrameBytes,
          textAllowed: chars => !limits.enforce(LIM.pilotTextChars, chars).exceeded,
          ready() {
            if (released || finalized || ws.readyState !== WebSocket.OPEN) return;
            pilotReady = true;
            standbyStartedAt = Date.now();
            armNoAudioTimeout();
            sendJson(ws, {
              type: "ready",
              model: PILOT_LIVE_MODEL,
              format: PILOT_LIVE_FORMAT,
              maxSeconds,
              ...(pilotContinuous ? { keepaliveMs: Math.max(5_000, Math.floor(pilotContinuousNoAudioTimeoutMs / 2)) } : {}),
            });
            if (deferredStop) stopPilot();
          },
          partial(text) {
            if (!released && !finalized) sendJson(ws, { type: "transcript", isFinal: false, text });
          },
          final(text) {
            if (released || finalized || !stopping) return;
            finalized = true;
            // Only the committed utterance can trigger a desktop command. No
            // generative polishing or second model call in this protocol.
            sendJson(ws, { type: "pilot_final", text });
            releaseSlot();
            ws.close(CLOSE_VOICE.NORMAL, "transcribed");
          },
          unavailable: fallback,
          failed: failPilot,
        });
      } catch { fallback(); }
    };

    const chooseEngine = (key: string): void => {
      if (pilotRequested && key && !deferredStop) return startPilot(key);
      if (key) {
        beginOpenAi(key);
        return;
      }
      if (!deps.deepgramApiKey) {
        sendErrorFrame(ws, "VOICE_NOT_CONFIGURED", "语音识别服务未配置");
        try { ws.close(CLOSE_VOICE.INTERNAL, "voice not configured"); } catch { /* noop */ }
        return;
      }
      if (deferredStop) {
        stopDeepgram();
        return;
      }
      openDeepgram();
    };

    const handleTextFrame = (data: RawData): void => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(rawDataToString(data)) as Record<string, unknown>; }
      catch {
        sendErrorFrame(ws, "BAD_JSON", "invalid control frame");
        try { ws.close(CLOSE_VOICE.POLICY, "bad json"); } catch { /* noop */ }
        return;
      }
      if (msg.type === "start") {
        if (started) {
          sendErrorFrame(ws, "BAD_SEQUENCE", "voice session already started");
          try { ws.close(CLOSE_VOICE.POLICY, "bad sequence"); } catch { /* noop */ }
          return;
        }
        pilotRequested = msg.pilotLive === PILOT_LIVE_FORMAT;
        pilotContinuous = pilotRequested && msg.continuous === true;
        const staticOpenAiKey = cleanVoiceSecret(deps.openAiApiKey);
        // No OpenAI key and no per-session lookup: Deepgram path, unchanged.
        if (!deps.resolveOpenAiApiKey && !staticOpenAiKey) {
          if (!deps.deepgramApiKey) {
            sendErrorFrame(ws, "VOICE_NOT_CONFIGURED", "语音识别服务未配置");
            try { ws.close(CLOSE_VOICE.INTERNAL, "voice not configured"); } catch { /* noop */ }
            return;
          }
          if (startTimer) clearTimeout(startTimer);
          started = true;
          startPayload = sanitizeVoiceStartPayload(msg, limits);
          openDeepgram();
          return;
        }
        if (startTimer) clearTimeout(startTimer);
        started = true;
        startPayload = sanitizeVoiceStartPayload(msg, limits);
        if (!deps.resolveOpenAiApiKey) {
          chooseEngine(staticOpenAiKey);
          return;
        }
        resolvingOpenAi = true;
        void (async () => {
          let key = "";
          try { key = cleanVoiceSecret(await deps.resolveOpenAiApiKey?.()); }
          catch { key = ""; }
          resolvingOpenAi = false;
          if (released || finalized || ws.readyState !== WebSocket.OPEN) return;
          chooseEngine(key);
        })();
        return;
      }
      if (msg.type === "stop") {
        if (pilot) return stopPilot();
        if (finishBufferedRecording) {
          finishBufferedRecording();
          return;
        }
        if (resolvingOpenAi) {
          deferredStop = true;
          return;
        }
        stopDeepgram();
        return;
      }
      if (msg.type === "keepalive") {
        if (!started || !pilotContinuous || !pilotReady || receivedAudio || stopping || finalized) return;
        const standbyElapsed = Date.now() - standbyStartedAt;
        if (limits.enforce(LIM.pilotContinuousStandbyMaxMs, standbyElapsed).exceeded) {
          noAudioTimedOut = true;
          sendErrorFrame(ws, "VOICE_NO_AUDIO_TIMEOUT", "语音输入待机超时");
          try { ws.close(CLOSE_VOICE.POLICY, "voice standby max duration"); } catch { /* Socket may already be closing after standby timeout. */ }
          return;
        }
        armNoAudioTimeout();
        return;
      }
      if (msg.type === "cancel") {
        pilot?.dispose();
        try { ws.close(CLOSE_VOICE.NORMAL, "cancel"); } catch { /* noop */ }
        return;
      }
      sendErrorFrame(ws, "UNKNOWN_CONTROL", "unknown voice control frame");
    };

    const handleMessage = (data: RawData, isBinary: boolean): void => {
      if (isBinary) {
        if (!started || stopping || released || finalized || ws.readyState !== WebSocket.OPEN) return;
        if (finishBufferedRecording || pilot) {
          const buf = rawDataToBuffer(data);
          if (limits.enforce(LIM.frameMaxBytes, buf.length).exceeded) {
            sendErrorFrame(ws, "VOICE_FRAME_TOO_BIG", "audio frame too large");
            try { ws.close(CLOSE_VOICE.TOO_BIG, "audio frame too large"); } catch { /* noop */ }
            return;
          }
          if (limits.enforce(LIM.bufferedAudioMaxBytes, audioBytes + buf.length).exceeded) {
            sendErrorFrame(ws, "VOICE_AUDIO_TOO_LARGE", "语音过长");
            try { ws.close(CLOSE_VOICE.POLICY, "voice audio too large"); } catch { /* noop */ }
            return;
          }
          if (!receivedAudio) {
            receivedAudio = true;
            if (noAudioTimer) clearTimeout(noAudioTimer);
            noAudioTimer = null;
            startMaxTimer();
          }
          if (pilot) {
            // PCM16 mono, 24kHz: also cap actual audio duration, not just
            // wall time. A fast client cannot upload minutes in one burst.
            if (!pilotReady || !buf.length || buf.length % 2) return failPilot(false);
            if (limits.enforce(LIM.sessionMaxSeconds, (audioBytes + buf.length) / 48000).exceeded) {
              pilot.dispose();
              sendErrorFrame(ws, "VOICE_MAX_DURATION", "单次语音输入时间过长");
              ws.close(CLOSE_VOICE.POLICY, "voice max duration");
              return;
            }
            pilot.append(buf);
          } else audioChunks.push(buf);
          audioBytes += buf.length;
          return;
        }
        if (!dg || dg.readyState !== WebSocket.OPEN) return;
        const bytes = rawDataLen(data);
        if (limits.enforce(LIM.frameMaxBytes, bytes).exceeded) {
          sendErrorFrame(ws, "VOICE_FRAME_TOO_BIG", "audio frame too large");
          try { ws.close(CLOSE_VOICE.TOO_BIG, "audio frame too large"); } catch { /* noop */ }
          return;
        }
        if (!receivedAudio) {
          receivedAudio = true;
          if (noAudioTimer) clearTimeout(noAudioTimer);
          noAudioTimer = null;
          startMaxTimer();
        }
        try { dg.send(rawDataToBuffer(data), { binary: true }); } catch { /* noop */ }
        return;
      }
      handleTextFrame(data);
    };

    ws.on("message", handleMessage);
    ws.on("close", () => {
      if (started && !stopping && dg?.readyState === WebSocket.OPEN) {
        try { dg.send(JSON.stringify({ type: "CloseStream" })); } catch { /* noop */ }
      }
      cleanup();
    });
    ws.on("error", (err) => { recordWsMaxPayloadHit(err); cleanup(); });

    startTimer = setTimeout(() => {
      if (started) return;
      limits.enforce(LIM.startTimeoutMs, DEFAULT_START_TIMEOUT_MS + 1);
      sendErrorFrame(ws, "VOICE_START_TIMEOUT", "语音输入启动超时");
      try { ws.close(CLOSE_VOICE.POLICY, "voice start timeout"); } catch { /* noop */ }
    }, DEFAULT_START_TIMEOUT_MS);

    for (const m of pendingMessages) handleMessage(m.data, m.isBinary);
    log?.info("voice-transcribe: connected", { uid: uid.toString(), connId });
  };

  return {
    handleUpgrade(req, socket, head) {
      const url = parseWsUrl(req);
      if (!url || url.pathname !== VOICE_WS_PATH) return false;

      wss.handleUpgrade(req, socket, head, (ws) => {
        const pendingMessages: Array<{ data: RawData; isBinary: boolean }> = [];
        const onEarlyMessage = (data: RawData, isBinary: boolean): void => { pendingMessages.push({ data, isBinary }); };
        ws.on("message", onEarlyMessage);
        ws.on("error", recordWsMaxPayloadHit);

        void (async () => {
          const token = extractBearerToken(req);
          if (!token) {
            sendErrorFrame(ws, "UNAUTHORIZED", "missing token (bearer protocol or Authorization header)");
            try { ws.close(CLOSE_VOICE.POLICY, "unauthorized"); } catch { /* noop */ }
            return;
          }
          let claims: AccessClaims;
          try {
            claims = await verifyAccess(token, deps.jwtSecret);
          } catch (err) {
            if (err instanceof JwtError) sendErrorFrame(ws, "UNAUTHORIZED", "invalid or expired token");
            else sendErrorFrame(ws, "ERR_INTERNAL", "auth failure");
            try { ws.close(CLOSE_VOICE.POLICY, "unauthorized"); } catch { /* noop */ }
            return;
          }
          let uid: bigint;
          try { uid = uidFromClaims(claims); }
          catch {
            sendErrorFrame(ws, "UNAUTHORIZED", "bad uid in token");
            try { ws.close(CLOSE_VOICE.POLICY, "unauthorized"); } catch { /* noop */ }
            return;
          }
          if (ws.readyState >= WebSocket.CLOSING) return;
          if (!limiter.tryAcquire(uid)) {
            sendErrorFrame(ws, "VOICE_BUSY", "语音识别连接数过多，请稍后再试");
            try { ws.close(CLOSE_VOICE.TRY_AGAIN_LATER, "voice busy"); } catch { /* noop */ }
            return;
          }
          ws.off("message", onEarlyMessage);
          ws.off("error", recordWsMaxPayloadHit);
          handleAuthenticated(ws, req, uid, pendingMessages);
        })();
      });
      return true;
    },
    shutdown,
    activeCount: () => limiter.count(),
    transcribeClip: buffered.transcribeClip,
  };
}
