import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { OutputsCompactBar } from "./OutputsCompactBar";
import type { TurnOutputs } from "./workbench";

afterEach(cleanup);

function twoFiles(): TurnOutputs {
  return {
    files: [
      { path: "/workspace/report-2026-final.md", name: "report-2026-final.md", kind: "markdown" },
      { path: "/workspace/index.html", name: "index.html", kind: "html" },
    ],
    media: [],
    links: [],
    sources: [],
  };
}

describe("OutputsCompactBar (OCV5-997 移动端紧凑态防挤压)", () => {
  test("移动端非 desktopUnified 模式容器具备 min-h-11 与 flex-wrap，文件名保底宽度且视图切换靠右换行", () => {
    const onChangeView = vi.fn();
    render(
      <OutputsCompactBar
        turnIndex={0}
        turnTotal={2}
        onPrevTurn={() => {}}
        onNextTurn={() => {}}
        outputs={twoFiles()}
        hero={{ type: "file", path: "/workspace/report-2026-final.md" }}
        heroName="report-2026-final.md"
        onPick={() => {}}
        onBackToList={() => {}}
        view="preview"
        viewOptions={[
          { value: "preview", label: "预览" },
          { value: "source", label: "源码" },
          { value: "changes", label: "改动" },
        ]}
        onChangeView={onChangeView}
      />,
    );

    const strip = screen.getByTestId("outputs-compact-strip");
    expect(strip).not.toHaveAttribute("data-desktop-unified");
    expect(strip.className).toContain("min-h-11");
    expect(strip.className).toContain("flex-wrap");

    const heroName = screen.getByTestId("outputs-hero-name");
    expect(heroName.parentElement?.className).toContain("min-w-[7.5rem]");

    const viewGroup = screen.getByRole("group", { name: "查看方式" });
    expect(viewGroup.className).toContain("ml-auto");

    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    expect(onChangeView).toHaveBeenCalledWith("source");
  });

  test("desktopUnified 模式保持单层清爽顶栏（不加 flex-wrap，保留 min-h-13）", () => {
    render(
      <OutputsCompactBar
        turnIndex={0}
        turnTotal={1}
        onPrevTurn={() => {}}
        onNextTurn={() => {}}
        outputs={twoFiles()}
        hero={{ type: "file", path: "/workspace/report-2026-final.md" }}
        heroName="report-2026-final.md"
        onPick={() => {}}
        onBackToList={() => {}}
        desktopUnified
        view="preview"
        viewOptions={[
          { value: "preview", label: "预览" },
          { value: "source", label: "源码" },
        ]}
        onChangeView={() => {}}
      />,
    );

    const strip = screen.getByTestId("outputs-compact-strip");
    expect(strip).toHaveAttribute("data-desktop-unified", "true");
    expect(strip.className).toContain("min-h-13");
    expect(strip.className).not.toContain("flex-wrap");
  });
});
