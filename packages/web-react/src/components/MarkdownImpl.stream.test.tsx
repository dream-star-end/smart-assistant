import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import MarkdownImpl from "./MarkdownImpl";

const parses = vi.hoisted(() => vi.fn());
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return {
    ...actual,
    default: (props: Parameters<typeof actual.default>[0]) => {
      parses();
      return <actual.default {...props} />;
    },
  };
});
afterEach(() => {
  cleanup();
  parses.mockClear();
});

const live = (source: string) => <MarkdownImpl live caret autoDetectCode={false}>{source}</MarkdownImpl>;
const head = "说明 **正文** 和 `行内`。\n\n```\n";

describe("settled streaming segments (OCV5-1694)", () => {
  test("finishing updates code controls and table rows without parsing a finished segment again", () => {
    const code = Array.from({ length: 45 }, (_, i) => `const n${i} = ${i};`).join("\n");
    const rows = Array.from({ length: 32 }, (_, i) => `| row${i} |`).join("\n");
    const segment = ["```js", code, "```", "", "| col |", "| --- |", rows].join("\n");
    const view = (live: boolean) => <MarkdownImpl live={live} bare autoDetectCode>{segment}</MarkdownImpl>;
    const { container, rerender } = render(view(true));
    const keyword = container.querySelector("pre .hljs-keyword");
    const table = container.querySelector("table");
    const initial = parses.mock.calls.length;
    expect(keyword).toHaveTextContent("const");
    expect(container.querySelector('[aria-label="收起代码块"]')).toBeNull();
    expect(table?.querySelectorAll("tbody tr")).toHaveLength(32);
    rerender(view(false));
    expect(container.querySelector('[aria-label="收起代码块"]')).toBeInTheDocument();
    expect(container.querySelector("pre .hljs-keyword")).toBe(keyword);
    expect(container.querySelector("table")).toBe(table);
    expect(table?.querySelectorAll("tbody tr")).toHaveLength(15);
    expect(parses).toHaveBeenCalledTimes(initial);
    rerender(view(true));
    expect(table?.querySelectorAll("tbody tr")).toHaveLength(32);
    expect(parses).toHaveBeenCalledTimes(initial);
  });

  test("a table that already fits does not schedule a redundant second commit", () => {
    const commits = vi.fn();
    const { container } = render(
      <Profiler id="table" onRender={commits}>
        <MarkdownImpl>{"| col |\n|---|\n| value |"}</MarkdownImpl>
      </Profiler>,
    );
    expect(container.querySelector("td")).toHaveTextContent("value");
    expect(commits).toHaveBeenCalledTimes(1);
  });

  test("a pending HTML preview still commits immediately when live ends", () => {
    const source = "```html\n<div>hello</div>\n```";
    const { container, rerender } = render(<MarkdownImpl live>{source}</MarkdownImpl>);
    expect(container.querySelector("iframe")).toBeNull();
    const initial = parses.mock.calls.length;
    rerender(<MarkdownImpl>{source}</MarkdownImpl>);
    expect(container.querySelector("iframe")).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
    expect(parses).toHaveBeenCalledTimes(initial);
  });
});

describe("open streaming code (OCV5-1680)", () => {
  test("appends text without reparsing the paragraph, then resumes the full parser on close", () => {
    let source = head + "first";
    const { container, rerender } = render(live(source));
    const code = container.querySelector("pre code")!;
    const initial = parses.mock.calls.length;
    expect(initial).toBeGreaterThan(0);
    for (const delta of [" line", "\n", "\n", "third", "\n  <b>中文</b>", "\n\tlast"]) {
      source += delta;
      rerender(live(source));
      const body = source.slice(head.length);
      expect(code.textContent).toBe(body.endsWith("\n") ? body : body + "\n");
      expect(code.querySelector("b")).toBeNull();
      expect(container.querySelector("p code")?.textContent).toBe("行内");
      expect(container.querySelectorAll("[data-live-caret]")).toHaveLength(1);
    }
    expect(parses).toHaveBeenCalledTimes(initial);
    rerender(live(source + "\n```\n\n**结尾**"));
    expect(parses.mock.calls.length).toBeGreaterThan(initial);
    expect(container.querySelector("pre code")).toBe(code);
    expect(container.querySelector("p:last-child strong")).toHaveTextContent("结尾");
  });

  test("a language, a changed prefix, CRLF or a final render cannot reuse stale source", () => {
    const { container, rerender } = render(live(head + "a"));
    rerender(live(head + "a\nnew"));
    expect(container.querySelector("pre code")).toHaveTextContent("new");
    rerender(live(head + "a\nnew\r\n```\r\n\r\n# done"));
    expect(container.querySelector("h1")).toHaveTextContent("done");
    rerender(live("```ts\nconst n = 42;"));
    expect(container.querySelector("pre .hljs-keyword")).toHaveTextContent("const");
    rerender(live(head + "import os"));
    rerender(live(head + "import os\nprint(os.name)"));
    rerender(<MarkdownImpl>{head + "import os\nprint(os.name)\n```"}</MarkdownImpl>);
    expect(container.querySelector("pre .hljs")).toHaveTextContent("print(os.name)");
    expect(container.querySelector("[data-live-caret]")).toBeNull();
  });
});
