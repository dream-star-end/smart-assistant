export const APP_MODE_MARKER = "[应用开发模式]";

export type UserContextChipKind = "website" | "app" | "plugin" | "skill" | "session" | "library";

export type UserContextChip = {
  kind: UserContextChipKind;
  label: string;
};

export type ParsedUserContext = {
  chips: UserContextChip[];
  body: string;
};

const WEBSITE_LINE_RE = /^\[网站构建模式\](?:\s+.*)?$/;
const SKILL_LINE_RE = /^\[使用技能\]\s*(.+)$/;
const SESSION_LINE_RE = /^\[引用最近(?:任务|会话)\]\s*(.+)$/;
const LIBRARY_LINE_RE = /^\[引用资料库文件\]\s*(.+)$/;

const SKILL_SUFFIX_RE = /\s*[—–-]\s*请按对应技能规范执行。?$/;
const PATH_LIKE_RE = /^(?:\/|\.\.?\/|~\/|https?:\/\/|file:\/\/|[A-Za-z]:[\\/])|[\\/]/;

function splitOutsideParens(input: string, sep = "、"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(" || ch === "（") depth += 1;
    else if ((ch === ")" || ch === "）") && depth > 0) depth -= 1;
    else if (depth === 0 && ch === sep) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function stripTrailingPathParen(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.endsWith(")")) return trimmed;
  let depth = 0;
  let openIdx = -1;
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const ch = trimmed[i];
    if (ch === ")") depth += 1;
    else if (ch === "(") {
      depth -= 1;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx <= 0) return trimmed;
  const inner = trimmed.slice(openIdx + 1, -1).trim();
  if (!inner || !PATH_LIKE_RE.test(inner)) return trimmed;
  const head = trimmed.slice(0, openIdx).trim();
  return head || trimmed;
}

function parseSessionItems(payload: string): UserContextChip[] {
  const chips: UserContextChip[] = [];
  const guillemetRe = /《([^》]+)》(?:\s*\(id:[^)]*\))?/g;
  let matchedAny = false;
  let m: RegExpExecArray | null = guillemetRe.exec(payload);
  while (m !== null) {
    matchedAny = true;
    const title = (m[1] ?? "").trim();
    if (title) chips.push({ kind: "session", label: title });
    m = guillemetRe.exec(payload);
  }
  if (matchedAny) return chips;

  for (const part of splitOutsideParens(payload)) {
    const cleaned = part.replace(/\s*\(id:[^)]*\)\s*$/i, "").trim();
    if (cleaned) chips.push({ kind: "session", label: cleaned });
  }
  return chips;
}

/** Editing a sent/queued message restores the mode independently of the draft.
 * Keep hand-written same-line text and other explicit context lines verbatim. */
export function appEditContent(text: string): { text: string; appMode?: boolean } {
  if (!text.startsWith(APP_MODE_MARKER)) return { text };
  const rest = text.slice(APP_MODE_MARKER.length);
  if (rest && !/^\r?\n/.test(rest)) return { text };
  return { appMode: true, text: rest.replace(/^(?:\r?\n){1,2}/, "") };
}

function parseContextLine(line: string): UserContextChip[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  if (WEBSITE_LINE_RE.test(trimmed)) {
    return [{ kind: "website", label: "网站构建模式" }];
  }

  const plugins = /^\[使用插件\] (.+) — 请优先使用上述插件工具完成本轮任务。$/.exec(trimmed);
  if (plugins) {
    return splitOutsideParens(plugins[1] ?? "").map(label => ({ kind: "plugin", label: label.trim() }));
  }

  const skillMatch = SKILL_LINE_RE.exec(trimmed);
  if (skillMatch) {
    const payload = (skillMatch[1] ?? "").replace(SKILL_SUFFIX_RE, "").trim();
    const chips: UserContextChip[] = [];
    for (const part of splitOutsideParens(payload)) {
      const label = part.trim();
      if (label) chips.push({ kind: "skill", label });
    }
    return chips.length > 0 ? chips : null;
  }

  const sessionMatch = SESSION_LINE_RE.exec(trimmed);
  if (sessionMatch) {
    const chips = parseSessionItems((sessionMatch[1] ?? "").trim());
    return chips.length > 0 ? chips : null;
  }

  const libraryMatch = LIBRARY_LINE_RE.exec(trimmed);
  if (libraryMatch) {
    const payload = (libraryMatch[1] ?? "").trim();
    const chips: UserContextChip[] = [];
    for (const part of splitOutsideParens(payload)) {
      const label = stripTrailingPathParen(part);
      if (label) chips.push({ kind: "library", label });
    }
    return chips.length > 0 ? chips : null;
  }

  return null;
}

/**
 * 解析由输入舱「+」菜单拼入消息顶部的结构化上下文前缀（应用开发 / 网站构建模式 / 技能 / 最近会话 / 资料库文件），
 * 剥离内部 `id:...` 与容器路径，返回清爽的只读引用 Chip 列表与纯净用户正文。
 * 保持对网关发送协议与历史回放消息的 100% 向后兼容。
 */
export function parseUserContextChips(text: string): ParsedUserContext {
  if (!text) return { chips: [], body: "" };

  const chips: UserContextChip[] = [];
  let cursor = 0;
  let matchedLines = 0;

  while (cursor < text.length) {
    const nlIdx = text.indexOf("\n", cursor);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    const rawLine = text.slice(cursor, lineEnd).replace(/\r$/, "");
    const parsed: UserContextChip[] | null = cursor === 0 && rawLine === APP_MODE_MARKER
      ? [{ kind: "app", label: "应用开发" }]
      : parseContextLine(rawLine);
    if (!parsed) break;
    chips.push(...parsed);
    matchedLines += 1;
    cursor = nlIdx === -1 ? text.length : nlIdx + 1;
  }

  if (matchedLines === 0) {
    return { chips: [], body: text };
  }

  // 跳过上下文前缀块与用户正文之间的分隔空行
  let bodyStart = cursor;
  while (bodyStart < text.length) {
    const nlIdx = text.indexOf("\n", bodyStart);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    const rawLine = text.slice(bodyStart, lineEnd).replace(/\r$/, "");
    if (rawLine.trim() !== "") break;
    bodyStart = nlIdx === -1 ? text.length : nlIdx + 1;
  }

  return {
    chips,
    body: bodyStart >= text.length ? "" : text.slice(bodyStart),
  };
}
