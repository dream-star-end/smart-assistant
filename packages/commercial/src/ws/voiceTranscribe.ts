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
import {
  buildPolishPrompt, buildStreamingPolishPrompt, extractContentText, extractDeepgramTranscript,
  joinTranscriptSegments, parseSseDeltaText, parseVoicePolishText, trimOneLine,
  type VoiceContextMessage, type VoicePolishResult,
} from "./voiceTranscriptText.js";

export { joinTranscriptSegments, parseVoicePolishText, type VoiceContextMessage, type VoicePolishResult };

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

export interface VoiceStartPayload {
  mimeType: string;
  context: VoiceContextMessage[];
  keyterms: string[];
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

function parseVoiceControl(data: RawData): Record<string, unknown> | null {
  let parsed: unknown;
  try { parsed = JSON.parse(rawDataToString(data)); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify(payload)); } catch { /* noop */ }
}

function sendErrorFrame(ws: WebSocket, code: string, message: string): void {
  sendJson(ws, { type: "error", code, message });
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
      if (input.signal.aborted) return null;
      // CR and LF may arrive in separate chunks, including the event delimiter.
      buffered = (buffered + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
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

// Reject the wait even when a resolver or a response body ignores abort.
function voiceDeadline(parent: AbortSignal, ms: number, onTimeout?: () => void) {
  parent.throwIfAborted();
  const timeout = new AbortController();
  const signal = AbortSignal.any([parent, timeout.signal]);
  const timer = setTimeout(() => {
    timeout.abort();
    onTimeout?.();
  }, ms);
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  const dispose = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  };
  return { signal, cancelled, dispose };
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
  const deadline = voiceDeadline(input.signal, 10_000);
  try {
    const request = { ...input, signal: deadline.signal };
    const streamed = await Promise.race([polishTranscriptStream(request), deadline.cancelled]);
    if (streamed) return streamed;
    deadline.signal.throwIfAborted();
    return await Promise.race([polishTranscriptOnce(request), deadline.cancelled]);
  } catch {
    // A failed optional polish must not strand a completed transcription.
    return { text: input.transcript, changed: false, confidence: 0, skipped: true };
  } finally {
    deadline.dispose();
  }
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
  const deadlineFor = (caller: AbortSignal) => voiceDeadline(caller, timeoutMs, () => {
    limits.enforce(LIM.openAiTranscribeTimeoutMs, timeoutMs + 1);
  });

  async function resolveSessionKey(caller: AbortSignal): Promise<string | null> {
    const deadline = deadlineFor(caller);
    try {
      return cleanVoiceSecret(await Promise.race([deps.resolveOpenAiApiKey?.(), deadline.cancelled]));
    } catch {
      // A failed lookup still permits Deepgram; distinguish timeout from no configuration.
      return deadline.signal.aborted ? null : "";
    } finally {
      deadline.dispose();
    }
  }

  // The same deadline covers both key selection and upload; cancellation
  // releases the slot even if a resolver or request ignores the signal.
  async function run(audio: Buffer, mimeType: string, caller: AbortSignal, key?: string, prompt?: string) {
    const { signal, cancelled, dispose } = deadlineFor(caller);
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
      dispose();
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
  return { run, resolveSessionKey, transcribeClip, shutdown: () => stopClips.abort() };
}

type TranscriptSegment = NonNullable<ReturnType<typeof extractDeepgramTranscript>>;

function createTranscript(ws: WebSocket) {
  let last = "";
  const segments = new Map<number, string>();
  const current = () => {
    const ordered = [...segments.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text);
    return (joinTranscriptSegments(ordered) || last).trim();
  };
  const append = ({ text, isFinal, speechFinal, confidence, start }: TranscriptSegment) => {
    if (!text) return;
    last = text;
    if (isFinal) segments.set(start ?? segments.size, text);
    sendJson(ws, { type: "transcript", text, finalText: current(), isFinal, speechFinal, confidence });
  };
  return { current, append };
}

// Keep upstream drain, timeout and downstream teardown mutually exclusive.
function connectDeepgram(input: {
  ws: WebSocket;
  deps: VoiceTranscribeDeps;
  payload: VoiceStartPayload;
  limits: typeof voiceTranscribeLimits;
  maxSeconds: number;
  finalWaitMs: number;
  ready(): void;
  fail(code: string, message: string, reason: string): void;
  append(segment: TranscriptSegment): void;
  finish(reason: "deepgram_close" | "timeout"): void;
}) {
  const { ws, deps, payload, limits } = input;
  const model = deps.asrModel || DEFAULT_ASR_MODEL;
  const language = deps.asrLanguage || DEFAULT_ASR_LANGUAGE;
  const url = buildDeepgramListenUrl({ model, language, keyterms: payload.keyterms });
  const create = deps.createDeepgramSocket ?? ((url, opts) => new WebSocket(url, opts));
  const socket = create(url, {
    headers: { Authorization: `Token ${deps.deepgramApiKey}`, "Content-Type": payload.mimeType },
  });
  let disposed = false;
  let stopping = false;
  let finalTimer: NodeJS.Timeout | undefined;
  const openMs = limits.resolve(LIM.deepgramOpenTimeoutMs);
  const openTimer = setTimeout(() => {
    limits.enforce(LIM.deepgramOpenTimeoutMs, openMs + 1);
    input.fail("VOICE_UPSTREAM_TIMEOUT", "语音识别服务连接超时", "voice upstream timeout");
    dispose();
  }, openMs);

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(openTimer);
    clearTimeout(finalTimer);
    if (socket.readyState < WebSocket.CLOSING) {
      try { socket.close(); } catch { socket.terminate(); }
    }
  }
  function scheduleFinalFallback() {
    clearTimeout(finalTimer);
    finalTimer = setTimeout(() => {
      dispose();
      input.finish("timeout");
    }, input.finalWaitMs);
  }
  function stop() {
    if (disposed || stopping) return;
    stopping = true;
    clearTimeout(openTimer);
    // Arm before sending: an immediate close must cancel rather than re-arm it.
    scheduleFinalFallback();
    if (socket.readyState === WebSocket.OPEN) {
      try { socket.send(JSON.stringify({ type: "CloseStream" })); } catch { /* Drain via the fallback. */ }
    }
  }
  socket.on("open", () => {
    if (disposed || stopping || ws.readyState !== WebSocket.OPEN) return;
    clearTimeout(openTimer);
    input.ready();
    sendJson(ws, { type: "ready", model, language, maxSeconds: input.maxSeconds });
  });
  socket.on("message", data => {
    if (disposed || ws.readyState !== WebSocket.OPEN) return;
    let parsed: unknown;
    try { parsed = JSON.parse(rawDataToString(data)); } catch { return; }
    const result = extractDeepgramTranscript(parsed);
    if (!result) return;
    input.append(result);
    if (stopping && result.isFinal) scheduleFinalFallback();
  });
  socket.on("close", () => {
    if (disposed) return;
    dispose();
    if (stopping) input.finish("deepgram_close");
    else input.fail("VOICE_UPSTREAM_CLOSED", "语音识别服务已断开", "voice upstream closed");
  });
  socket.on("error", () => {
    if (disposed || stopping) return;
    dispose();
    input.fail("VOICE_UPSTREAM_ERROR", "语音识别服务连接失败", "voice upstream error");
  });
  return { socket, stop, dispose };
}

export function createVoiceTranscribeHandler(deps: VoiceTranscribeDeps): VoiceTranscribeHandler {
  const {
    maxPerUser, maxGlobal, maxSeconds, maxAudioFrameBytes, openAiTranscribeTimeoutMs,
    noAudioTimeoutMs, pilotContinuousNoAudioTimeoutMs, limits,
  } = resolveVoiceTranscribeRuntimeLimits(deps);
  const finalWaitMs = clampInt(deps.finalWaitMs, DEFAULT_FINAL_WAIT_MS, 500, 15_000);
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxAudioFrameBytes });
  const sockets = new Set<WebSocket>();
  const log = deps.logger;
  const limiter = new ActiveVoiceLimiter(maxPerUser, maxGlobal, limits);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const buffered = createBufferedTranscriber(deps, limiter, limits, fetchImpl);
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
    const lifetime = new AbortController();
    const transcript = createTranscript(ws);
    let dg: ReturnType<typeof connectDeepgram> | undefined;
    let startTimer: NodeJS.Timeout | null = null;
    let maxTimer: NodeJS.Timeout | null = null;
    let noAudioTimer: NodeJS.Timeout | null = null;
    let receivedAudio = false;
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
    const audioChunks: Buffer[] = [];
    let audioBytes = 0;

    const releaseSlot = (): void => {
      if (slotReleased) return;
      slotReleased = true;
      limiter.release(uid);
    };

    const cleanup = (): void => {
      if (released) return;
      released = true;
      pilot?.dispose();
      releaseSlot();
      sockets.delete(ws);
      if (startTimer) clearTimeout(startTimer);
      if (maxTimer) clearTimeout(maxTimer);
      if (noAudioTimer) clearTimeout(noAudioTimer);
      lifetime.abort();
      dg?.dispose();
      audioChunks.length = 0;
      audioBytes = 0;
      openAiKey = "";
    };

    // A client may reopen immediately after seeing the terminal frame. Do not
    // retain its slot until the server receives the closing handshake.
    const fail = (code: string, message: string, reason: string, status: number = CLOSE_VOICE.INTERNAL) => {
      if (released || ws.readyState !== WebSocket.OPEN) return;
      sendErrorFrame(ws, code, message);
      try { ws.close(status, reason); } catch { ws.terminate(); }
      if (!stopping) dg?.stop();
      cleanup();
    };

    const finish = async (reason: "deepgram_close" | "timeout" | "client_close"): Promise<void> => {
      if (released || finalized || ws.readyState !== WebSocket.OPEN) return;
      finalized = true;
      const rawText = transcript.current();
      sendJson(ws, { type: "polish_start", rawText });
      const result = await polishTranscript({
        transcript: rawText,
        context: startPayload.context,
        keyterms: startPayload.keyterms,
        apiKey: deps.openCodeGoApiKey,
        model: deps.voicePolishModel || DEFAULT_POLISH_MODEL,
        fetchImpl,
        signal: lifetime.signal,
        onDelta: (text) => sendJson(ws, { type: "polish_delta", text, rawText }),
      });
      if (released || ws.readyState !== WebSocket.OPEN) return;
      sendJson(ws, {
        type: "polish",
        text: result.text,
        rawText,
        changed: result.changed,
        confidence: result.confidence,
        skipped: result.skipped === true,
        reason,
      });
      releaseSlot();
      try { ws.close(CLOSE_VOICE.NORMAL, "done"); } catch { ws.terminate(); }
    };

    const startMaxTimer = (): void => {
      if (maxTimer) return;
      maxTimer = setTimeout(() => {
        limits.enforce(LIM.sessionMaxSeconds, maxSeconds + 1);
        fail("VOICE_MAX_DURATION", "单次语音输入时间过长", "voice max duration", CLOSE_VOICE.POLICY);
      }, maxSeconds * 1000);
    };

    const armNoAudioTimeout = (): void => {
      const idleTimeoutMs = pilotContinuous ? pilotContinuousNoAudioTimeoutMs : noAudioTimeoutMs;
      const idleLimitId = pilotContinuous ? LIM.pilotContinuousNoAudioTimeoutMs : LIM.noAudioTimeoutMs;
      if (noAudioTimer) clearTimeout(noAudioTimer);
      noAudioTimer = setTimeout(() => {
        if (receivedAudio || stopping || finalized) return;
        limits.enforce(idleLimitId, idleTimeoutMs + 1);
        fail("VOICE_NO_AUDIO_TIMEOUT", "语音输入待机超时", "voice no audio timeout", CLOSE_VOICE.POLICY);
      }, idleTimeoutMs);
    };

    const stopOpenAi = async (): Promise<void> => {
      if (stopping || finalized) return;
      stopping = true;
      if (maxTimer) clearTimeout(maxTimer);
      if (noAudioTimer) clearTimeout(noAudioTimer);
      noAudioTimer = null;
      sendJson(ws, { type: "stopping", rawText: transcript.current() });
      if (!receivedAudio || audioBytes === 0) {
        await finish("client_close");
        return;
      }
      const audio = Buffer.concat(audioChunks, audioBytes);
      audioChunks.length = 0;
      audioBytes = 0;
      let text = "";
      try {
        text = await buffered.run(audio, startPayload.mimeType, lifetime.signal, openAiKey,
          openAiPromptFromKeyterms(startPayload.keyterms));
      } catch {
        if (finalized || released) return;
        log?.warn("voice-transcribe: openai transcription failed", {
          uid: uid.toString(),
          connId,
        });
        fail("VOICE_UPSTREAM_ERROR", "语音识别服务暂时不可用", "voice upstream error");
        return;
      }
      if (finalized || released || ws.readyState !== WebSocket.OPEN) return;
      transcript.append({ text: trimOneLine(text), start: 0, isFinal: true, speechFinal: true, confidence: null });
      await finish("client_close");
    };

    const upstreamFailed = () => fail("VOICE_UPSTREAM_ERROR", "语音识别服务暂时不可用", "voice upstream error");
    const finishStream = (reason: "deepgram_close" | "timeout" | "client_close") => {
      void finish(reason).catch(upstreamFailed);
    };
    const stopBuffered = () => { void stopOpenAi().catch(upstreamFailed); };

    const beginOpenAi = (key: string): void => {
      if (deferredStop) { stopBuffered(); return; }
      finishBufferedRecording = stopBuffered;
      openAiKey = key;
      armNoAudioTimeout();
      sendJson(ws, {
        type: "ready",
        model: DEFAULT_OPENAI_TRANSCRIBE_MODEL,
        language: deps.asrLanguage || DEFAULT_ASR_LANGUAGE,
        maxSeconds,
      });
    };

    const stopDeepgram = (): void => {
      if (stopping || finalized) return;
      stopping = true;
      if (maxTimer) clearTimeout(maxTimer);
      if (noAudioTimer) clearTimeout(noAudioTimer);
      sendJson(ws, { type: "stopping", rawText: transcript.current() });
      if (dg) dg.stop();
      else finishStream("client_close");
    };

    const failPilot = (timeout: boolean): void => {
      if (released || finalized) return;
      finalized = true;
      pilot?.dispose();
      if (timeout) limits.enforce(LIM.openAiTranscribeTimeoutMs, openAiTranscribeTimeoutMs + 1);
      fail(timeout ? "VOICE_UPSTREAM_TIMEOUT" : "VOICE_UPSTREAM_ERROR", "实时语音转写未完成", "pilot transcription failed");
    };
    const stopPilot = (): void => {
      if (released || stopping || finalized) return;
      if (!pilotReady) { deferredStop = true; return; }
      if (!receivedAudio) { failPilot(false); return; }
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
            if (deferredStop) { stopPilot(); return; }
            standbyStartedAt = Date.now();
            armNoAudioTimeout();
            sendJson(ws, {
              type: "ready",
              model: PILOT_LIVE_MODEL,
              format: PILOT_LIVE_FORMAT,
              maxSeconds,
              ...(pilotContinuous ? { keepaliveMs: Math.max(5_000, Math.floor(pilotContinuousNoAudioTimeoutMs / 2)) } : {}),
            });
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

    const chooseEngine = (key: string | null): void => {
      if (released || finalized || ws.readyState !== WebSocket.OPEN) return;
      // A stop before ready has no audio to transcribe.
      if (deferredStop) { stopBuffered(); return; }
      if (key) {
        if (pilotRequested) startPilot(key);
        else beginOpenAi(key);
        return;
      }
      if (!deps.deepgramApiKey) {
        if (key === null) fail("VOICE_UPSTREAM_TIMEOUT", "语音识别服务连接超时", "voice upstream timeout");
        else fail("VOICE_NOT_CONFIGURED", "语音识别服务未配置", "voice not configured");
        return;
      }
      try {
        dg = connectDeepgram({
          ws, deps, payload: startPayload, limits, maxSeconds, finalWaitMs,
          ready: armNoAudioTimeout, append: transcript.append, finish: finishStream, fail,
        });
      } catch {
        fail("VOICE_UPSTREAM_ERROR", "语音识别服务连接失败", "voice upstream error");
      }
    };

    const start = (msg: Record<string, unknown>): void => {
      if (started) { fail("BAD_SEQUENCE", "voice session already started", "bad sequence", CLOSE_VOICE.POLICY); return; }
      if (startTimer) clearTimeout(startTimer);
      started = true;
      pilotRequested = msg.pilotLive === PILOT_LIVE_FORMAT;
      pilotContinuous = pilotRequested && msg.continuous === true;
      startPayload = sanitizeVoiceStartPayload(msg, limits);
      if (!deps.resolveOpenAiApiKey) { chooseEngine(cleanVoiceSecret(deps.openAiApiKey)); return; }
      resolvingOpenAi = true;
      void buffered.resolveSessionKey(lifetime.signal).then(key => {
        resolvingOpenAi = false;
        chooseEngine(key);
      }).catch(upstreamFailed);
    };

    const handleTextFrame = (data: RawData): void => {
      const msg = parseVoiceControl(data);
      if (!msg) { fail("BAD_JSON", "invalid control frame", "bad json", CLOSE_VOICE.POLICY); return; }
      if (msg.type === "start") { start(msg); return; }
      if (msg.type === "stop") {
        if (pilot) { stopPilot(); return; }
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
          fail("VOICE_NO_AUDIO_TIMEOUT", "语音输入待机超时", "voice standby max duration", CLOSE_VOICE.POLICY);
          return;
        }
        armNoAudioTimeout();
        return;
      }
      if (msg.type === "cancel") {
        try { ws.close(CLOSE_VOICE.NORMAL, "cancel"); } catch { ws.terminate(); }
        if (!stopping) dg?.stop();
        cleanup();
        return;
      }
      sendErrorFrame(ws, "UNKNOWN_CONTROL", "unknown voice control frame");
    };

    const appendBuffered = (buf: Buffer): void => {
      if (pilot) {
        // PCM16 mono, 24kHz: cap actual audio duration as well as wall time.
        if (!pilotReady || !buf.length || buf.length % 2) { failPilot(false); return; }
        if (limits.enforce(LIM.sessionMaxSeconds, (audioBytes + buf.length) / 48000).exceeded) {
          pilot.dispose();
          fail("VOICE_MAX_DURATION", "单次语音输入时间过长", "voice max duration", CLOSE_VOICE.POLICY);
          return;
        }
        pilot.append(buf);
      } else audioChunks.push(buf);
      audioBytes += buf.length;
    };

    const handleMessage = (data: RawData, isBinary: boolean): void => {
      if (released || ws.readyState !== WebSocket.OPEN) return;
      if (!isBinary) { handleTextFrame(data); return; }
      if (!started || stopping || finalized) return;
      const buffering = finishBufferedRecording || pilot;
      if (!buffering && dg?.socket.readyState !== WebSocket.OPEN) return;
      const bytes = rawDataLen(data);
      if (limits.enforce(LIM.frameMaxBytes, bytes).exceeded) {
        fail("VOICE_FRAME_TOO_BIG", "audio frame too large", "audio frame too large", CLOSE_VOICE.TOO_BIG);
        return;
      }
      if (buffering && limits.enforce(LIM.bufferedAudioMaxBytes, audioBytes + bytes).exceeded) {
        fail("VOICE_AUDIO_TOO_LARGE", "语音过长", "voice audio too large", CLOSE_VOICE.POLICY);
        return;
      }
      if (!receivedAudio) {
        receivedAudio = true;
        if (noAudioTimer) clearTimeout(noAudioTimer);
        noAudioTimer = null;
        startMaxTimer();
      }
      const buf = rawDataToBuffer(data);
      if (buffering) { appendBuffered(buf); return; }
      try { dg?.socket.send(buf, { binary: true }); } catch { /* noop */ }
    };

    ws.on("message", handleMessage);
    ws.on("close", () => {
      if (started && !stopping) dg?.stop();
      cleanup();
    });
    ws.on("error", (err) => { recordWsMaxPayloadHit(err); cleanup(); });

    startTimer = setTimeout(() => {
      if (started) return;
      limits.enforce(LIM.startTimeoutMs, DEFAULT_START_TIMEOUT_MS + 1);
      fail("VOICE_START_TIMEOUT", "语音输入启动超时", "voice start timeout", CLOSE_VOICE.POLICY);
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
