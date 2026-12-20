/**
 * 聊天过程折叠角色判定与交付物证据提取（F2 `web-state` 纯逻辑）。
 *
 * 下沉自 `components/chat/ProcessDisclosure.tsx`，供 `lib/chat/shareSelection.ts`（F2）与
 * `ProcessDisclosure.tsx`（F4）共用，彻底消除 F2 → F4 向上依赖，并保持单一权威口径。
 */
import type { ChatMessage } from "./model";

const WORK_ROLES = new Set<ChatMessage["role"]>([
  "tool",
  "thinking",
  "plan",
  "agent-group",
  "delegate-progress",
]);

export function isFoldableWorkRole(message: ChatMessage): boolean {
  return WORK_ROLES.has(message.role);
}

const MD_IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;
const GENERATED_PREFIX = "/home/agent/.openclaude/generated/";
const GENERATED_PREFIX_RE = /^\/(?:home\/agent|root)\/\.openclaude\/generated\//;
const GENERATED_PATH_RE = /\/(?:home\/agent|root)\/\.openclaude\/generated\/\S+/g;
const FENCED_CODE_BLOCK_RE =
  /(^|\r?\n)[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:\r?\n[ \t]*\2[ \t]*(?=\r?\n|$)|$)/g;
const INLINE_CODE_SPAN_RE = /`([^`\r\n]+)`/g;
/** Prose/markdown closers only. `+`, `=`, `@`, and interior dots stay — they occur in real names. */
export const TRAILING_PATH_JUNK = /[),.;:，。；"'`\]}>]+$/u;
const VALID_ARTIFACT_EXT_RE = /^.+?\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const ARTIFACT_SHELL_RE = /[\r\n;&|<>`$]|\s--?[A-Za-z]/;

function dedupe(keys: string[]): string[] {
  return [...new Set(keys)];
}

function stableTextId(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/** Query/hash and trailing punctuation come off generated paths; directories & commands are rejected. */
function normalizeGeneratedPath(raw: string): string {
  const match = GENERATED_PREFIX_RE.exec(raw.trim().replace(/^file:\/\//i, ""));
  let value: string;
  if (match) {
    value = raw.trim().replace(/^file:\/\//i, "");
  } else {
    const start = raw.indexOf(GENERATED_PREFIX);
    if (start < 0) return "";
    value = raw.slice(start);
  }
  value = value.replace(TRAILING_PATH_JUNK, "");
  const cut = value.search(/[?#]/);
  if (cut >= 0) value = value.slice(0, cut);
  value = value.replace(TRAILING_PATH_JUNK, "").trim();
  if (!GENERATED_PREFIX_RE.test(value)) return "";
  if (value.endsWith("/") || ARTIFACT_SHELL_RE.test(value)) return "";
  const parts = value.split("/");
  if (parts.some((seg) => seg === "." || seg === "..")) return "";
  const basename = parts[parts.length - 1] ?? "";
  if (!VALID_ARTIFACT_EXT_RE.test(basename)) return "";
  return value;
}

export function generatedFileKey(raw: string): string | null {
  const normalized = normalizeGeneratedPath(raw);
  return normalized ? `file:${normalized}` : null;
}

function htmlStableId(info: string, code: string): string | null {
  const idMatch = /(?:^|[\s,])id=(?:"([^"]+)"|'([^']+)'|([^\s]+))/i.exec(info);
  const explicit = (idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3] ?? "").trim();
  if (explicit) return `id:${explicit}`;
  const body = code.trim();
  if (!body) return null;
  return `b:${stableTextId(body)}`;
}

/** One key per real preview. Same body or same explicit id collapses; different previews do not. */
function htmlEvidenceKeys(text: string): string[] {
  const keys: string[] = [];
  const openRe = /```(?:htmlpreview|html)\b([^\n]*)/gi;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(text))) {
    const info = match[1] ?? "";
    let codeStart = match.index + match[0].length;
    if (text[codeStart] === "\r") codeStart += 1;
    if (text[codeStart] === "\n") codeStart += 1;
    const rest = text.slice(codeStart);
    const close = /\r?\n```[ \t]*(?:\r?\n|$)/.exec(rest);
    const code = close ? rest.slice(0, close.index) : rest;
    const id = htmlStableId(info, code);
    if (id) keys.push(`html:${id}`);
    if (!close) break;
    openRe.lastIndex = codeStart + close.index + close[0].length;
  }
  return keys;
}

function evidenceKeyForLocator(raw: string): string | null {
  const generated = generatedFileKey(raw);
  if (generated) return generated;
  const cleaned = raw.trim().replace(TRAILING_PATH_JUNK, "");
  return cleaned ? `img:${cleaned}` : null;
}

// Streamed deltas replace text in place. Cache just the latest revision per live
// message, not thousands of increasingly long snapshots of the same answer.
const artifactKeysCache = new WeakMap<object, { text: string; keys: readonly string[] }>();
const textOnlySlot = {}; // Direct string callers share one slot, not a transcript.
const NO_ARTIFACTS: readonly string[] = Object.freeze([]);

/** Stable keys for a real preview, image, or generated file. Tool names are not keys. */
export function artifactEvidenceKeys(source: string | ChatMessage): readonly string[] {
  const owner = typeof source === "string" ? textOnlySlot : source;
  const text = typeof source === "string" ? source : source.text ?? "";
  const cached = artifactKeysCache.get(owner);
  if (cached && cached.text === text) return cached.keys;
  const keys = computeArtifactEvidenceKeys(text);
  artifactKeysCache.set(owner, { text, keys });
  return keys;
}

function computeArtifactEvidenceKeys(text: string): readonly string[] {
  // Required literal for each of the three parsers, not a substitute for parsing.
  if (!text.includes("![") && !text.includes("/.openclaude/generated/") && !text.includes("```")) {
    return NO_ARTIFACTS;
  }
  MD_IMAGE_RE.lastIndex = 0;
  GENERATED_PATH_RE.lastIndex = 0;
  const keys = htmlEvidenceKeys(text);
  // Strip fenced code blocks so shell commands or example paths inside ```...``` do not false-trigger.
  const withoutFences = text.replace(FENCED_CODE_BLOCK_RE, "\n");
  for (const match of withoutFences.matchAll(MD_IMAGE_RE)) {
    const key = evidenceKeyForLocator(match[1] ?? "");
    if (key) keys.push(key);
  }
  // Extract inline backtick-wrapped generated file paths (supporting spaces & CJK filenames).
  const withoutInlineCode = withoutFences.replace(INLINE_CODE_SPAN_RE, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (GENERATED_PREFIX_RE.test(trimmed.replace(/^file:\/\//i, ""))) {
      const key = generatedFileKey(trimmed);
      if (key) keys.push(key);
    }
    return " ";
  });
  for (const match of withoutInlineCode.matchAll(GENERATED_PATH_RE)) {
    const key = generatedFileKey(match[0]);
    if (key) keys.push(key);
  }
  return Object.freeze(dedupe(keys));
}

/** Preview, image, or generated-file assistant rows stay beside the answer. */
export function assistantCarriesDeliverable(message: ChatMessage): boolean {
  if (message.role !== "assistant" || message._hideUnpublishedFallback === true) return false;
  const text = message.text ?? "";
  if (!text.trim()) return false;
  return artifactEvidenceKeys(message).length > 0;
}
