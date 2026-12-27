import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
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
