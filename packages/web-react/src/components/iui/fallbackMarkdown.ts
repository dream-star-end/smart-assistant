import { neutralizeUiFenceLanguagesForRender } from "../../lib/uiFence";
import { LIMITS } from "./schemaValues";

const listKeys = [
  "items", "steps", "cards", "sections", "options", "rows", "fields",
  "tabs", "events", "stats", "metrics", "bars", "pairs",
] as const;

function scalar(value: unknown): string {
  if (typeof value === "boolean") return value ? "是" : "否";
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function formatFallbackEntry(entry: unknown): string {
  if (!entry || typeof entry !== "object") return scalar(entry);
  if (Array.isArray(entry)) return entry.map(scalar).filter(Boolean).join(" | ");
  return Object.values(entry)
    .map((v) => Array.isArray(v) ? v.map(scalar).filter(Boolean).join("、") : scalar(v))
    .filter(Boolean)
    .join(" —— ");
}

/** 未知类型 / 校验失败:兼容 items/rows/steps/cards/sections/options/body 等通用结构降级为干净 Markdown。 */
export function fallbackMarkdown(raw: Record<string, unknown>): string {
  if (raw.type === "system_action" || raw.type === "governance_approval" || raw.type === "browser_handoff") return "";
  const title = [raw.title, raw.heading, raw.question].map(scalar).find(Boolean);
  const blocks: string[] = [];
  const textBody = [raw.body, raw.content, raw.summary, raw.description, raw.text, raw.message]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  if (textBody.length > 0) blocks.push(textBody.join("\n\n"));

  for (const side of [raw.left, raw.right]) {
    const text = formatFallbackEntry(side);
    if (text) blocks.push(`- ${text}`);
  }
  for (const key of listKeys) {
    const arr = raw[key];
    if (!Array.isArray(arr) || arr.length === 0) continue;
    if (key === "rows" && Array.isArray(raw.columns) && raw.columns.length > 0) {
      const headers = raw.columns
        .map((c) => scalar(c && typeof c === "object" ? c.label : c).replace(/\|/g, "\\|"));
      if (headers.every(Boolean) && headers.length <= LIMITS.tableCols && arr.length <= LIMITS.tableRows) {
        const tableLines = [
          `| ${headers.join(" | ")} |`,
          `| ${headers.map(() => "---").join(" | ")} |`,
          ...arr.map((row) =>
            Array.isArray(row)
              ? `| ${headers.map((_, i) => scalar(row[i]).replace(/\|/g, "\\|")).join(" | ")} |`
              : `| ${formatFallbackEntry(row).replace(/\|/g, "\\|")} |`,
          ),
        ];
        blocks.push(tableLines.join("\n"));
        continue;
      }
    }
    const lines = arr
      .map((entry, idx) => {
        const text = formatFallbackEntry(entry);
        if (!text) return "";
        return key === "steps" ? `${idx + 1}. ${text}` : `- ${text}`;
      })
      .filter(Boolean);
    if (lines.length > 0) blocks.push(lines.join("\n"));
  }

  if (!blocks.length) return "";
  if (title) blocks.unshift(`**${title}**`);
  // 只做静态呈现，正文内容不能制造新的可交互围栏。
  return neutralizeUiFenceLanguagesForRender(blocks.join("\n\n"));
}
