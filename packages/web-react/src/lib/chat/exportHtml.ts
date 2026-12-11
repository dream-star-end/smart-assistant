import { BRAND } from "../brand";
import { uiPlainText } from "../iuiPlainText";
import { sessionExportFilename } from "./exportFilename";
import { formatExportTime } from "./exportMarkdown";
import type { ChatMessage } from "./model";
import { publicArtifactText } from "./publicArtifactText";
import { selectExportMessages } from "./shareSelection";

export interface ExportHtmlMessage {
  role: "user" | "assistant";
  text: string;
  ts?: number;
  incomplete?: boolean;
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** 严格 HTML 转义，防止任意脚本或标签注入。 */
export function escapeHtml(input: string): string {
  return input.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/** 仅放行安全外链协议（http/https/mailto），拦截 javascript:/data:/vbscript: 等危险 URL。 */
export function sanitizeExportHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function renderInlineMarkdownSafe(raw: string): string {
  // 先抽出行内代码段，避免代码里的 * / [] 被误解析
  const tokens: string[] = [];
  const placeholder = (html: string) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000T${idx}\u0000`;
  };

  let s = raw.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    placeholder(`<code>${escapeHtml(code)}</code>`),
  );

  // Markdown 链接 [label](url)
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, label: string, href: string) => {
    const safe = sanitizeExportHref(href);
    const labelHtml = escapeHtml(label);
    if (!safe) return `${labelHtml} (${escapeHtml(href)})`;
    return placeholder(
      `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`,
    );
  });

  // 其余纯文本全部先做 HTML 转义
  s = escapeHtml(s);

  // 粗体 / 斜体 / 删除线（作用在已转义文本上）
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

  // 还原受保护的占位符
  return s.replace(/\u0000T(\d+)\u0000/g, (_m, idx: string) => tokens[Number(idx)] ?? "");
}

/** 将常见 Markdown 块安全转换为静态 HTML（零 raw HTML 透传）。 */
export function renderMarkdownToSafeHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let quote: string[] = [];
  let listItems: string[] = [];
  let listTag: "ul" | "ol" | null = null;

  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p>${para.map(renderInlineMarkdownSafe).join("<br />")}</p>`);
    para = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    out.push(`<blockquote>${quote.map((l) => `<p>${renderInlineMarkdownSafe(l)}</p>`).join("")}</blockquote>`);
    quote = [];
  };
  const flushList = () => {
    if (!listTag || !listItems.length) return;
    out.push(`<${listTag}>${listItems.map((item) => `<li>${renderInlineMarkdownSafe(item)}</li>`).join("")}</${listTag}>`);
    listItems = [];
    listTag = null;
  };
  const flushAll = () => {
    flushPara();
    flushQuote();
    flushList();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
    if (fence) {
      flushAll();
      const close = fence[1]!;
      const lang = fence[2] ?? "";
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith(close)) {
        body.push(lines[i]!);
        i += 1;
      }
      const langAttr = /^[A-Za-z0-9_+-]+$/.test(lang) ? ` data-lang="${escapeHtml(lang)}"` : "";
      out.push(`<pre${langAttr}><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    if (!line.trim()) {
      flushAll();
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushAll();
      const level = Math.min(6, heading[1]!.length);
      out.push(`<h${level}>${renderInlineMarkdownSafe(heading[2]!.replace(/\s+#+\s*$/, ""))}</h${level}>`);
      continue;
    }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushAll();
      out.push("<hr />");
      continue;
    }

    const bq = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (bq) {
      flushPara();
      flushList();
      quote.push(bq[1]!);
      continue;
    }

    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (ul) {
      flushPara();
      flushQuote();
      if (listTag !== "ul") {
        flushList();
        listTag = "ul";
      }
      listItems.push(ul[1]!);
      continue;
    }

    const ol = /^\s*\d{1,3}[.)]\s+(.*)$/.exec(line);
    if (ol) {
      flushPara();
      flushQuote();
      if (listTag !== "ol") {
        flushList();
        listTag = "ol";
      }
      listItems.push(ol[1]!);
      continue;
    }

    flushQuote();
    flushList();
    para.push(line);
  }
  flushAll();
  return out.join("\n");
}

const EXPORT_HTML_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 32px 20px 56px;
  background: hsl(60 11% 96%);
  color: hsl(240 6% 10%);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  line-height: 1.65;
  font-size: 15px;
}
.sheet {
  max-width: 820px;
  margin: 0 auto;
  background: hsl(0 0% 100%);
  border: 1px solid hsl(240 6% 90%);
  border-radius: 16px;
  padding: 32px 36px;
  box-shadow: 0 2px 12px hsl(0 0% 0% / 0.04);
}
header.doc-head {
  border-bottom: 1px solid hsl(240 6% 90%);
  padding-bottom: 16px;
  margin-bottom: 24px;
}
header.doc-head h1 {
  margin: 0 0 6px;
  font-size: 22px;
  line-height: 1.35;
}
.doc-meta {
  font-size: 12px;
  color: hsl(240 4% 46%);
}
.msg {
  margin-bottom: 20px;
  padding: 16px 18px;
  border-radius: 12px;
  border: 1px solid hsl(240 10% 93%);
}
.msg-user {
  background: hsl(220 20% 97%);
  border-color: hsl(223 14% 91%);
}
.msg-assistant {
  background: hsl(0 0% 100%);
}
.msg-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  margin-bottom: 8px;
  font-size: 12px;
  color: hsl(240 4% 46%);
}
.msg-role {
  font-weight: 600;
  color: hsl(240 6% 10%);
}
.msg-body > :first-child { margin-top: 0; }
.msg-body > :last-child { margin-bottom: 0; }
.msg-body p { margin: 0 0 10px; }
.msg-body h1, .msg-body h2, .msg-body h3, .msg-body h4 { margin: 14px 0 8px; line-height: 1.35; }
.msg-body pre {
  margin: 10px 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: hsl(240 11% 96%);
  border: 1px solid hsl(240 6% 90%);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
  line-height: 1.5;
}
.msg-body code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
  background: hsl(240 11% 96%);
  padding: 1px 5px;
  border-radius: 4px;
}
.msg-body pre code { background: transparent; padding: 0; }
.msg-body blockquote {
  margin: 10px 0;
  padding: 4px 12px;
  border-left: 3px solid hsl(240 5% 84%);
  color: hsl(240 5% 34%);
}
.msg-body ul, .msg-body ol { margin: 8px 0 10px; padding-left: 22px; }
.msg-body a { color: hsl(221 83% 53%); text-decoration: underline; word-break: break-all; }
.msg-body hr { border: 0; border-top: 1px solid hsl(240 6% 90%); margin: 14px 0; }
footer.doc-foot {
  margin-top: 28px;
  padding-top: 14px;
  border-top: 1px solid hsl(240 6% 90%);
  font-size: 12px;
  color: hsl(240 4% 46%);
  text-align: right;
}
@media print {
  @page { margin: 14mm; }
  body { background: hsl(0 0% 100%); padding: 0; font-size: 12pt; }
  .sheet { max-width: none; border: 0; border-radius: 0; padding: 0; box-shadow: none; }
  .msg { break-inside: avoid; page-break-inside: avoid; }
  .msg-body pre { white-space: pre-wrap; word-break: break-word; }
  a { color: inherit; text-decoration: none; }
}
`.trim();

/** 构造自包含单文件 HTML 文档（含内联排版样式与 @media print 规则，严格转义无 XSS）。 */
export function buildExportHtmlDocument(input: {
  title: string | null | undefined;
  agentName: string;
  messages: readonly ExportHtmlMessage[];
  exportedAt?: Date;
}): string {
  const safeTitle = (input.title ?? "").trim() || "新对话";
  const safeAgent = (input.agentName ?? "").trim() || "助手";
  const exported = formatExportTime((input.exportedAt ?? new Date()).getTime());

  const cards = input.messages
    .map((m) => {
      const roleLabel =
        m.role === "user"
          ? "用户"
          : `${safeAgent}${m.incomplete ? "（未完成）" : ""}`;
      const time = m.ts ? formatExportTime(m.ts) : "";
      const bodyHtml = renderMarkdownToSafeHtml(m.text);
      return `<article class="msg msg-${m.role}">
  <div class="msg-head"><span class="msg-role">${escapeHtml(roleLabel)}</span>${time ? `<time>${escapeHtml(time)}</time>` : ""}</div>
  <div class="msg-body">${bodyHtml}</div>
</article>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="robots" content="noindex, nofollow" />
<title>${escapeHtml(safeTitle)} - ${escapeHtml(BRAND.name)}</title>
<style>${EXPORT_HTML_CSS}</style>
</head>
<body>
<main class="sheet">
  <header class="doc-head">
    <h1>${escapeHtml(safeTitle)}</h1>
    <div class="doc-meta">由 ${escapeHtml(BRAND.name)} (${escapeHtml(BRAND.nameEn)}) 导出${exported ? ` · ${escapeHtml(exported)}` : ""}</div>
  </header>
  ${cards || '<p class="doc-meta">该会话暂无可导出的对话内容。</p>'}
  <footer class="doc-foot">${escapeHtml(BRAND.name)} · 只读归档副本</footer>
</main>
</body>
</html>
`;
}

export function sessionHtmlFilename(title: string | null | undefined): string {
  return sessionExportFilename(title).replace(/\.md$/, ".html");
}

/** 异步准备并生成单文件 HTML 导出内容（复用与 Markdown 导出一致的脱敏选区）。 */
export async function exportSessionHtml(
  messages: readonly ChatMessage[],
  title: string | null | undefined,
  agentName: string,
  sending = false,
): Promise<{ html: string; filename: string }> {
  const prepared: ExportHtmlMessage[] = [];
  for (const m of selectExportMessages(messages, sending)) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text =
      m.role === "assistant"
        ? await publicArtifactText(await uiPlainText(m.text ?? ""))
        : (m.text ?? "");
    prepared.push({
      role: m.role,
      text,
      ts: m.ts,
      incomplete: m.exportIncomplete,
    });
  }
  return {
    html: buildExportHtmlDocument({ title, agentName, messages: prepared }),
    filename: sessionHtmlFilename(title),
  };
}

/** 通过隐藏 iframe 触发浏览器打印 / 另存为 PDF（无需后端）。 */
export function printHtmlDocument(html: string): boolean {
  if (typeof document === "undefined") return false;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  iframe.style.visibility = "hidden";
  document.body.appendChild(iframe);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    iframe.remove();
  };

  const triggerPrint = () => {
    const win = iframe.contentWindow;
    if (!win) {
      cleanup();
      return;
    }
    win.addEventListener("afterprint", cleanup, { once: true });
    win.focus();
    win.print();
    window.setTimeout(cleanup, 60_000);
  };

  const doc = iframe.contentDocument;
  if (doc) {
    doc.open();
    doc.write(html);
    doc.close();
    window.setTimeout(triggerPrint, 50);
    return true;
  }

  iframe.onload = triggerPrint;
  iframe.srcdoc = html;
  return true;
}
