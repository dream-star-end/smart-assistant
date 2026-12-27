import "@testing-library/jest-dom/vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import MarkdownImpl from "./MarkdownImpl";
import { MediaSignProvider } from "./chat/media";

// Count the actual rehype-highlight traversals without replacing tokenization.
const highlight = vi.hoisted(() => ({ create: vi.fn(), visit: vi.fn() }));
vi.mock("rehype-highlight", async (importOriginal) => {
  const { default: create } = await importOriginal<typeof import("rehype-highlight")>();
  return {
    default: (options: Parameters<typeof create>[0]) => {
      highlight.create();
      const transform = create(options);
      return (...args: Parameters<typeof transform>) => {
        highlight.visit();
        return transform(...args);
      };
    },
  };
});

afterEach(() => {
  cleanup();
  highlight.create.mockClear();
  highlight.visit.mockClear();
});

describe("Markdown tree pruning (OCV5-1684)", () => {
  test("plain history and remounts preserve GFM, details, breaks and inline code without a highlight pass", () => {
    const source = [
      "说明：`inline`",
      "| 列 | 值 |\n|---|---|\n| 第一行<br>第二行 | **数字** |",
      "<details><summary>更多</summary>\n\n- 完整内容\n\n</details>",
    ].join("\n\n");
    for (let i = 0; i < 2; i++) {
      const { container, unmount } = render(<MarkdownImpl signMedia>{source}</MarkdownImpl>);
      expect(container.querySelector("p code")).toHaveTextContent("inline");
      expect(container.querySelector("td br")).toBeInTheDocument();
      expect(container.querySelector("td strong")).toHaveTextContent("数字");
      expect(container.querySelector("details li")).toHaveTextContent("完整内容");
      unmount();
    }
    expect(highlight.create).not.toHaveBeenCalled();
    expect(highlight.visit).not.toHaveBeenCalled();
  });

  test("live unlabelled code skips tokenization but a nested explicit language still highlights", () => {
    const plain = "    const a = 1;\n\n其他正文\n\n```\nconst b = 2;\n```";
    const live = (text: string) => <MarkdownImpl live caret autoDetectCode={false}>{text}</MarkdownImpl>;
    const { container, rerender } = render(live(plain));
    expect(container.querySelectorAll("pre code")).toHaveLength(2);
    expect(highlight.visit).not.toHaveBeenCalled();
    rerender(live(plain + "\n\n> ~~~ts\n> const c = 3;\n> ~~~"));
    expect(highlight.visit).toHaveBeenCalledTimes(1);
    expect(container.querySelector("blockquote pre .hljs-keyword")).toHaveTextContent("const");
    expect(container.querySelectorAll("pre .hljs")).toHaveLength(1);
    expect(container.querySelectorAll("[data-live-caret]")).toHaveLength(1);
  });

  test("rich-only and mixed blocks retain the preview versus read-only distinction", () => {
    const html = "```html\n<b>正文</b>\n```";
    const { container, rerender } = render(<MarkdownImpl>{html}</MarkdownImpl>);
    expect(container.querySelector("iframe")).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
    expect(highlight.visit).not.toHaveBeenCalled();
    rerender(<MarkdownImpl>{html + "\n\n```js\nconst x = 1;\n```"}</MarkdownImpl>);
    expect(highlight.visit).toHaveBeenCalledTimes(1);
    expect(container.querySelector("iframe")).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
    expect(container.querySelector("pre .hljs-keyword")).toHaveTextContent("const");
    rerender(<MarkdownImpl readOnly>{html}</MarkdownImpl>);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("pre .hljs")).toHaveTextContent("<b>正文</b>");
  });

  test("entity-encoded media paths still reach the signing provider", async () => {
    const path = "/home/agent/.openclaude/generated/entity-report.csv";
    const sign = vi.fn(async (paths: string[]) => Object.fromEntries(paths.map((p) => [p, "/api/media?fixture=1"])));
    render(
      <MediaSignProvider authKey="ocv5-1684" sign={sign}>
        <MarkdownImpl signMedia>{path.replaceAll("/", "&#47;")}</MarkdownImpl>
      </MediaSignProvider>,
    );
    await waitFor(() => expect(sign).toHaveBeenCalledWith([path]));
  });
});
