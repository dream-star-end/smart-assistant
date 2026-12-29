// Pure transcript normalization, segment joining and polish message codecs.
export interface VoiceContextMessage {
  role: "user" | "assistant" | "system";
  text: string;
}

export interface VoicePolishResult {
  text: string;
  changed: boolean;
  confidence: number;
  skipped?: boolean;
}

function safeNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

export function trimOneLine(s: string): string {
  // Strip ASCII controls (C0 and DEL), not C1 or Unicode formatting marks.
  return s.replace(/(?:\s|(?=\p{ASCII})\p{Cc})+/gu, " ").trim();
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

export function extractDeepgramTranscript(raw: unknown): {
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

export function extractContentText(raw: unknown): string {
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

export function buildPolishPrompt(input: {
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

export function buildStreamingPolishPrompt(input: {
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

export function parseSseDeltaText(block: string): string {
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
