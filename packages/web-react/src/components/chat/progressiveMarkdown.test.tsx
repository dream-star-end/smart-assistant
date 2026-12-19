// OCV5-421 (Codex r1/r2): chunked live Markdown must never remount content that is already on
// screen — a stateful block (option card) keeps its exact DOM node while the text grows, when a
// footnote definition arrives, and when streaming ends.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, test } from "vitest";
import { loadBeforeAll } from "../../test/moduleLoad";
import { prefetchMarkdownImpl } from "../Markdown";
import { ProgressiveMarkdown } from "./cards";

afterEach(cleanup);
loadBeforeAll(() => prefetchMarkdownImpl());

const options = '```options\n{"question":"风格?","options":[{"label":"正式"},{"label":"轻松"}]}\n```';
const para = (n: number) => `段落 ${n}：${"这是正文内容。".repeat(30)}`;

describe("ProgressiveMarkdown chunked live render (OCV5-421)", () => {
  test("rewriting or truncating one stream keeps a sibling's settled DOM intact in StrictMode", async () => {
    const pair = (left: string, right: string) => (
      <StrictMode>
        <ProgressiveMarkdown text={left} live />
        <ProgressiveMarkdown text={right} live />
      </StrictMode>
    );
    const head = "甲".repeat(1250);
    const sibling = `右侧开头${"乙".repeat(1250)}\n\n右侧尾段\n`;
    const { rerender } = render(pair(`${head}\n\n初稿\n`, sibling));
    const settled = await screen.findByText(/^右侧开头/);
    expect(screen.getByText("初稿")).toBeInTheDocument();
    // Same length, but the blank line is gone: the old cut would split a single paragraph.
    rerender(pair(`修订${head}结论\n`, `${sibling}追加`));
    expect(screen.getByText(/^修订甲+结论$/)).toBeInTheDocument();
    rerender(pair("精简版", `${sibling}追加完成\n`));
    expect(screen.getByText("精简版")).toBeInTheDocument();
    expect(screen.getByText(/^右侧开头/)).toBe(settled);
  });

  test("option card keeps its DOM node through growth, a late definition and stream end", async () => {
    const head = `${"x".repeat(1250)}\n\n${options}\n\n`;
    const { rerender } = render(<ProgressiveMarkdown text={head} live caret />);
    const before = await screen.findByRole("button", { name: /正式/ });
    let text = head;
    for (let i = 1; i <= 4; i++) {
      text += `${para(i)}\n\n`;
      rerender(<ProgressiveMarkdown text={text} live caret />);
    }
    text += "结论[^1]。\n\n[^1]: 来源\n";
    rerender(<ProgressiveMarkdown text={text} live caret />);
    rerender(<ProgressiveMarkdown text={text} live={false} caret={false} />);
    const after = await screen.findByRole("button", { name: /正式/ });
    expect(after).toBe(before);
    expect(before.isConnected).toBe(true);
  });

  test("without stateful blocks, a message with footnotes renders them resolved after the stream", async () => {
    let text = "";
    const { rerender, container } = render(<ProgressiveMarkdown text={text} live caret />);
    for (let i = 1; i <= 5; i++) {
      text += `${para(i)}\n\n`;
      rerender(<ProgressiveMarkdown text={text} live caret />);
    }
    text += "结论[^1]。\n\n[^1]: 来源说明\n";
    rerender(<ProgressiveMarkdown text={text} live={false} caret={false} />);
    await screen.findByText(/来源说明/);
    expect(container.querySelector('a[href^="#user-content-fn-"]')).not.toBeNull();
  });
  // Codex r3: option cards inside a blockquote or a list item are stateful too.
  test.each([
    ["blockquote", options.split("\n").map((l) => `> ${l}`).join("\n")],
    ["list item", `- 请选择：\n\n${options.split("\n").map((l) => `    ${l}`).join("\n")}`],
  ])("an option card in a %s keeps its DOM node at stream end with a late definition", async (_kind, card) => {
    const head = `${"x".repeat(1250)}\n\n第二段。\n\n${card}\n\n`;
    const { rerender } = render(<ProgressiveMarkdown text={head} live caret />);
    const before = await screen.findByRole("button", { name: /正式/ });
    const text = `${head}${para(1)}\n\n${para(2)}\n\n结论[^1]。\n\n[^1]: 来源\n`;
    rerender(<ProgressiveMarkdown text={text} live caret />);
    rerender(<ProgressiveMarkdown text={text} live={false} caret={false} />);
    expect(await screen.findByRole("button", { name: /正式/ })).toBe(before);
  });

  test("<details> drawer expanded during streaming keeps its DOM node and open state through stream end and footnotes", async () => {
    const details = `<details> <summary>技术细节</summary>\n\n${para(1)}\n\n${para(2)}\n</details>`;
    const head = `${"x".repeat(1250)}\n\n${details}\n\n`;
    const { rerender } = render(<ProgressiveMarkdown text={head} live caret />);
    const summaryText = await screen.findByText("技术细节");
    const summary = summaryText.closest("summary")!;
    const drawer = summary.closest("details")!;
    fireEvent.click(summary);
    expect(drawer).toHaveAttribute("open");

    const text = `${head}${para(3)}\n\n结论[^1]。\n\n[^1]: 来源\n`;
    rerender(<ProgressiveMarkdown text={text} live caret />);
    rerender(<ProgressiveMarkdown text={text} live={false} caret={false} />);
    const afterDrawer = (await screen.findByText("技术细节")).closest("details")!;
    expect(afterDrawer).toBe(drawer);
    expect(afterDrawer).toHaveAttribute("open");
  });
});
