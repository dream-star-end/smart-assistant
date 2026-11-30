import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import MarkdownImpl from "../MarkdownImpl";

afterEach(cleanup);

describe("MarkdownImpl <details>/<summary> 安全折叠抽屉 (OCV5-941)", () => {
  test("用户截图场景：同行 <details> <summary>...</summary> + 空行 + 列表与行内代码默认折叠，点击展开且不泄露裸标签", () => {
    const source = [
      "- **关键提醒**：商业版上线后安全重建一次容器。",
      "",
      "<details> <summary>核验证据与技术细节（点击展开）</summary>",
      "",
      "1. **个人版 selfhost 只读核验（全过）**",
      "",
      "   - **版本与切流**：`lease ls-20261128T234051Z-af2d3559f9cf`（`satisfied`）",
      "</details>",
    ].join("\n");

    const { container } = render(<MarkdownImpl>{source}</MarkdownImpl>);
    expect(container.textContent).not.toContain("<details>");
    expect(container.textContent).not.toContain("<summary>");
    expect(container.textContent).not.toContain("</details>");

    const details = container.querySelector("details[data-oc-details='true']");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");

    const summary = screen.getByText("核验证据与技术细节（点击展开）").closest("summary");
    expect(summary).not.toBeNull();
    expect(summary).toHaveAttribute("aria-expanded", "false");
    expect(summary).toHaveClass("min-h-11", "list-none");

    // 内部 Markdown 列表与行内代码均已完整解析而非纯文本。
    expect(details?.querySelector("ol li")).toHaveTextContent("个人版 selfhost 只读核验（全过）");
    expect(details?.querySelector("code")).toHaveTextContent("lease ls-20261128T234051Z-af2d3559f9cf");

    fireEvent.click(summary!);
    expect(details).toHaveAttribute("open");
    expect(summary).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(summary!, { key: "Enter" });
    expect(details).not.toHaveAttribute("open");
    expect(summary).toHaveAttribute("aria-expanded", "false");
  });

  test("无空行紧凑写法、<details open> 默认展开、无 <summary> 兜底文案与摘要内富文本均正常渲染", () => {
    const source = [
      "<details open>",
      "<summary>**核验摘要**（`OCV5-941`）</summary>",
      "- 第一项 **加粗**",
      "- 第二项 `code`",
      "</details>",
      "",
      "<details>",
      "仅正文无摘要的隐藏详情",
      "</details>",
    ].join("\n");

    const { container } = render(<MarkdownImpl>{source}</MarkdownImpl>);
    const allDetails = container.querySelectorAll("details[data-oc-details='true']");
    expect(allDetails).toHaveLength(2);
    expect(allDetails[0]).toHaveAttribute("open");
    expect(allDetails[0].querySelector("summary strong")).toHaveTextContent("核验摘要");
    expect(allDetails[0].querySelector("summary code")).toHaveTextContent("OCV5-941");
    expect(allDetails[0].querySelectorAll("ul li")).toHaveLength(2);

    expect(allDetails[1]).not.toHaveAttribute("open");
    expect(allDetails[1].querySelector("summary")).toHaveTextContent("展开详情");
    expect(allDetails[1]).toHaveTextContent("仅正文无摘要的隐藏详情");
  });

  test("安全边界：丢弃危险属性且绝不开启任意 HTML 注入；代码块/行内代码/普通提问里的孤立 <details> 原样保留", () => {
    const source = [
      "<details>这些显示是啥",
      "",
      "行内提及 `<details> <summary>示例</summary>` 不应变成折叠框。",
      "",
      "```tsx",
      "const raw = `<details><summary>代码块里的标签</summary></details>`;",
      "```",
      "",
      '<details onclick="window.__xss=1" style="position:fixed">',
      '<summary onmouseover="window.__xss=2">安全抽屉</summary>',
      "",
      "<script>window.__xss = 3</script>",
      '<img src="x" onerror="window.__xss=4">',
      "",
      "```tsx",
      "const tpl = `<details><summary>抽屉内部代码块里的闭合标签不应提前截断外层抽屉</summary></details>`;",
      "```",
      "",
      "抽屉尾部说明。",
      "</details>",
    ].join("\n");

    const { container } = render(<MarkdownImpl>{source}</MarkdownImpl>);
    const drawers = container.querySelectorAll("details[data-oc-details='true']");
    expect(drawers).toHaveLength(1);

    const drawer = drawers[0]!;
    expect(drawer).not.toHaveAttribute("onclick");
    expect(drawer).not.toHaveAttribute("style");
    expect(drawer.querySelector("summary")).not.toHaveAttribute("onmouseover");
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img[onerror]")).toBeNull();
    expect(drawer).toHaveTextContent("抽屉尾部说明。");
    expect(drawer.querySelector("pre code")).toHaveTextContent("抽屉内部代码块里的闭合标签不应提前截断外层抽屉");

    cleanup();
    const standalone = render(<MarkdownImpl>{"<details>这些显示是啥"}</MarkdownImpl>);
    expect(standalone.container.querySelector("details")).toBeNull();
    expect(standalone.container.textContent).toContain("这些显示是啥");
  });

  test("支持嵌套 <details> 独立开合，内层点击不冒泡误关外层", () => {
    const source = [
      "<details open>",
      "<summary>外层抽屉</summary>",
      "",
      "<details>",
      "<summary>内层抽屉</summary>",
      "内层正文",
      "</details>",
      "</details>",
    ].join("\n");

    const { container } = render(<MarkdownImpl>{source}</MarkdownImpl>);
    const allDetails = container.querySelectorAll("details[data-oc-details='true']");
    expect(allDetails).toHaveLength(2);
    const [outer, inner] = [allDetails[0]!, allDetails[1]!];
    expect(outer).toHaveAttribute("open");
    expect(inner).not.toHaveAttribute("open");

    const innerSummary = screen.getByText("内层抽屉").closest("summary")!;
    fireEvent.click(innerSummary);
    expect(inner).toHaveAttribute("open");
    expect(outer).toHaveAttribute("open");
  });

  test("流式生成(live=true)：未闭合的 <details>/<summary> 不露裸标签，且流式期间用户手动展开的状态在闭合与结束时保持", () => {
    const step1 = "结论先行。\n\n<details> <summary>核验证据";
    const step2 = "结论先行。\n\n<details> <summary>核验证据</summary>\n\n1. 正在输出第一条";
    const step3 = `${step2}\n2. 第二条\n</details>`;

    const { container, rerender } = render(<MarkdownImpl live caret>{step1}</MarkdownImpl>);
    expect(container.textContent).not.toContain("<details>");
    expect(container.textContent).not.toContain("<summary>");
    const drawer = container.querySelector("details[data-oc-details='true']")!;
    expect(drawer).not.toBeNull();
    expect(drawer).not.toHaveAttribute("open");

    rerender(<MarkdownImpl live caret>{step2}</MarkdownImpl>);
    const summary = screen.getByText("核验证据").closest("summary")!;
    fireEvent.click(summary);
    expect(drawer).toHaveAttribute("open");

    rerender(<MarkdownImpl live caret>{step3}</MarkdownImpl>);
    rerender(<MarkdownImpl live={false} caret={false}>{step3}</MarkdownImpl>);
    expect(container.querySelector("details[data-oc-details='true']")).toBe(drawer);
    expect(drawer).toHaveAttribute("open");
    expect(drawer).toHaveTextContent("第二条");
  });
});
