import { describe, expect, it } from "vitest";
import {
  buildExportHtmlDocument,
  escapeHtml,
  exportSessionHtml,
  sanitizeExportHref,
  sessionHtmlFilename,
} from "./exportHtml";
import type { ChatMessage } from "./model";

describe("exportHtml", () => {
  it("escapes HTML metacharacters and blocks unsafe URL protocols", () => {
    expect(escapeHtml(`<script>alert("x&'y")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;",
    );
    expect(sanitizeExportHref("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(sanitizeExportHref("mailto:hi@example.com")).toBe("mailto:hi@example.com");
    expect(sanitizeExportHref("javascript:alert(1)")).toBeNull();
    expect(sanitizeExportHref("data:text/html,<script>alert(1)</script>")).toBeNull();
  });

  it("produces self-contained XSS-safe HTML with @media print styles", () => {
    const html = buildExportHtmlDocument({
      title: `报告 <img src=x onerror=alert(1)>`,
      agentName: `助手 "A"`,
      messages: [
        {
          role: "user",
          text: `请看 <script>evil()</script> 和 [点我](javascript:alert(1)) 以及 [安全链接](https://openclaude.ai)`,
          ts: 1_700_000_000_000,
        },
        {
          role: "assistant",
          text: "## 总结\n\n- **重点** `const x = <a>`\n\n```ts\nconst s = '<script>'\n```",
          ts: 1_700_000_010_000,
        },
      ],
    });

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("@media print");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(html).toContain('href="https://openclaude.ai"');
    expect(html).toContain("<h2>总结</h2>");
    expect(html).toContain("<strong>重点</strong>");
    expect(html).toContain("&lt;a&gt;");
  });

  it("exportSessionHtml excludes tool/process messages and generates .html filename", async () => {
    const messages: ChatMessage[] = [
      { id: "u1", role: "user", text: "整理方案", ts: 1000 },
      { id: "p1", role: "assistant", text: "SECRET_PROCESS", ts: 1001, _clientMessageId: "u1" },
      { id: "t1", role: "tool", text: "SECRET_TOOL", ts: 1002, _clientMessageId: "u1" },
      { id: "a1", role: "assistant", text: "最终结论：可行。", ts: 1003, _clientMessageId: "u1" },
    ];
    const { html, filename } = await exportSessionHtml(messages, "方案/评审", "全能助手", false);
    expect(filename).toBe("方案_评审.html");
    expect(sessionHtmlFilename("方案/评审")).toBe("方案_评审.html");
    expect(html).toContain("整理方案");
    expect(html).toContain("最终结论：可行。");
    expect(html).not.toContain("SECRET_PROCESS");
    expect(html).not.toContain("SECRET_TOOL");
  });
});
