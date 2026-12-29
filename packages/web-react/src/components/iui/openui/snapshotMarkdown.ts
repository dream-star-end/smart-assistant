// Strict anti-injection Markdown sanitizer and serializer for OpenUI static snapshots.
// Zero React, DOM, or CSS dependencies.
import { cleanPlainText, type OpenUiSnapshot, type SnapshotBlock } from "./snapshotEval";

/**
 * Strict Markdown anti-injection sanitizer for strings extracted from OpenUI programs:
 * - Collapses newlines/controls so strings cannot open new Markdown blocks or fences.
 * - Escapes HTML angle brackets (`<`/`>`), backticks, tildes, links/images, GFM autolinks,
 *   pipes, emphasis `*`, and leading block markers (`#`, `-`, `+`, `1.`).
 */
export function sanitizeMarkdownText(raw: string, maxChars = 240): string {
  let s = cleanPlainText(raw, maxChars);
  if (!s) return "";
  // 1. Escape backslash first so user text cannot unescape subsequent guards.
  s = s.replace(/\\/g, "\\\\");
  // 2. Escape HTML angle brackets so no raw HTML tags or <autolinks> can form.
  s = s.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // 3. Neutralize code fences (``` / ~~~), inline code spans, and strikethrough.
  s = s.replace(/`/g, "\\`").replace(/~/g, "\\~");
  // 4. Neutralize Markdown images ![alt](url) and links [text](url) / [text][ref].
  s = s
    .replace(/!(?=\[)/g, "\\!")
    .replace(/\[/g, "\\[")
    .replace(/\]\(/g, "]\\(")
    .replace(/\]/g, "\\]");
  // 5. Neutralize GFM autolink literals (http(s)://, www., email@host) with U+200B so
  //    mdast-util-gfm-autolink-literal (which scans post-unescape text nodes) cannot turn them into <a>.
  s = s
    .replace(/:\/\//g, ":\u200B//")
    .replace(/\b(www)\./gi, "$1\u200B.")
    .replace(/([A-Za-z0-9._%+-])@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, "$1\u200B@$2");
  // 6. Escape GFM table pipe and emphasis `*` so cells and **bold** wrappers stay intact.
  s = s.replace(/\|/g, "\\|").replace(/\*/g, "\\*");
  // 7. Neutralize leading block syntax (# heading, -/+ list, 1. ordered list).
  s = s.replace(/^([#\-+])/, "\\$1").replace(/^(\d+)([.)])(\s)/, "$1\\$2$3");
  return s;
}

function mdTable(header: string[], rows: string[][], align: ("left" | "right")[]): string {
  const head = `| ${header.join(" | ")} |`;
  const sep = `| ${align.map((a) => (a === "right" ? "---:" : "---")).join(" | ")} |`;
  const body = rows.map((r) => `| ${r.join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}

function optionalParen(text: string | undefined): string {
  return text ? `（${sanitizeMarkdownText(text)}）` : "";
}

function renderSeriesMarkdown(block: Extract<SnapshotBlock, { kind: "series" }>): string {
  const s = (v: string, max = 240) => sanitizeMarkdownText(v, max);
  const hasShare = block.variant === "breakdown" && block.rows.some((r) => r.share !== undefined);
  const labelCol = block.variant === "trend" ? "节点" : block.variant === "breakdown" ? "分项" : "项目";
  const header = hasShare ? [labelCol, "数值", "占比"] : [labelCol, "数值"];
  const align: ("left" | "right")[] = hasShare ? ["left", "right", "right"] : ["left", "right"];
  const rows = block.rows.map((r) =>
    hasShare ? [s(r.label, 80), s(r.value, 64), s(r.share ?? "—", 24)] : [s(r.label, 80), s(r.value, 64)],
  );
  const parts = [
    ...(block.title ? [`**${s(block.title)}**`] : []),
    mdTable(header, rows, align),
    ...(block.note ? [s(block.note)] : []),
  ];
  return parts.join("\n");
}

function renderCompareMarkdown(block: Extract<SnapshotBlock, { kind: "compare" }>): string {
  const s = (v: string, max = 240) => sanitizeMarkdownText(v, max);
  const header = ["节点", s(block.first, 64), s(block.second, 64)];
  const rows = block.rows.map((r) => [s(r.label, 80), s(r.first, 64), s(r.second, 64)]);
  const parts = [
    ...(block.title ? [`**${s(block.title)}**`] : []),
    ...(block.activeLabel && block.activeFirst && block.activeSecond
      ? [
          `默认节点（${s(block.activeLabel, 80)}）：${s(block.first, 64)} ${s(block.activeFirst, 64)}；${s(block.second, 64)} ${s(block.activeSecond, 64)}`,
        ]
      : []),
    mdTable(header, rows, ["left", "right", "right"]),
  ];
  return parts.join("\n");
}

function renderStepMarkdown(block: Extract<SnapshotBlock, { kind: "step" }>): string {
  const s = (v: string, max = 240) => sanitizeMarkdownText(v, max);
  const head = `**${s(block.title)}**（默认第 ${block.step}/${block.total} 步：${s(block.label, 80)}）`;
  return block.detail ? `${head}\n> ${s(block.detail, 360)}` : head;
}

function renderBlockMarkdown(block: SnapshotBlock): { text: string; listItem?: boolean } {
  const s = (v: string, max = 240) => sanitizeMarkdownText(v, max);
  switch (block.kind) {
    case "title":
      return { text: `**${s(block.text)}**` };
    case "badge":
      return { text: `【${s(block.text)}】` };
    case "text":
    case "caption":
      return { text: s(block.text) };
    case "outcome":
      return { listItem: true, text: `- **${s(block.label)}**：**${s(block.value)}**${optionalParen(block.detail)}` };
    case "metric":
      return { listItem: true, text: `- **${s(block.label)}**：${s(block.value)}${optionalParen(block.note)}` };
    case "meter":
      return {
        listItem: true,
        text: `- **${s(block.label)}**：${s(block.reading)}${block.percent !== undefined ? `（${block.percent}%）` : ""}`,
      };
    case "series":
      return { text: renderSeriesMarkdown(block) };
    case "compare":
      return { text: renderCompareMarkdown(block) };
    case "step":
      return { text: renderStepMarkdown(block) };
    case "scenario": {
      const opts = block.options.map((o) => s(o, 80)).join(" / ");
      return { text: `**${s(block.title)}**（默认方案：${s(block.activeOption, 80)}；可选：${opts}）` };
    }
    case "visual":
      return { text: `**${s(block.title)}**${block.detail ? `：${s(block.detail, 240)}` : ""}` };
  }
}

export function openUiSnapshotToMarkdown(snapshot: OpenUiSnapshot): string {
  const chunks: string[] = [];
  if (snapshot.title) chunks.push(`**${sanitizeMarkdownText(snapshot.title)}**`);
  if (snapshot.params.length > 0) {
    const joined = snapshot.params
      .map((p) => `${sanitizeMarkdownText(p.label, 80)} ${sanitizeMarkdownText(p.value, 64)}`)
      .join("；");
    chunks.push(`默认参数：${joined}`);
  }
  let listBuf: string[] = [];
  const flushList = () => {
    if (!listBuf.length) return;
    chunks.push(listBuf.join("\n"));
    listBuf = [];
  };
  for (const block of snapshot.blocks) {
    const rendered = renderBlockMarkdown(block);
    if (!rendered.text) continue;
    if (rendered.listItem) {
      listBuf.push(rendered.text);
    } else {
      flushList();
      chunks.push(rendered.text);
    }
  }
  flushList();
  return chunks.join("\n\n");
}
