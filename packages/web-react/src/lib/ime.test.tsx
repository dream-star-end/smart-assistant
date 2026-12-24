import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SidebarSearchHeader } from "../components/sidebar/SidebarSearchHeader";
import { isImeComposingKeyEvent } from "./ime";

afterEach(cleanup);

describe("isImeComposingKeyEvent", () => {
  test("识别 nativeEvent.isComposing / isComposing / keyCode=229 / key=Process", () => {
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: true }, keyCode: 13 })).toBe(true);
    expect(isImeComposingKeyEvent({ isComposing: true, key: "Enter" })).toBe(true);
    expect(isImeComposingKeyEvent({ keyCode: 229, key: "Enter" })).toBe(true);
    expect(isImeComposingKeyEvent({ nativeEvent: { keyCode: 229 }, key: "Escape" })).toBe(true);
    expect(isImeComposingKeyEvent({ key: "Process" })).toBe(true);
  });

  test("普通按键返回 false", () => {
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: false }, keyCode: 13, key: "Enter" })).toBe(false);
    expect(isImeComposingKeyEvent({ isComposing: false, keyCode: 27, key: "Escape" })).toBe(false);
    expect(isImeComposingKeyEvent({ key: ",", keyCode: 188 })).toBe(false);
  });
});

describe("A4: SidebarSearchHeader IME Escape 守卫", () => {
  test("中文输入法组词期按 Escape 不清空已输入搜索词也不收起搜索条", () => {
    const setQ = vi.fn();
    const setSearchOpen = vi.fn();
    render(
      <SidebarSearchHeader
        q="中文"
        setQ={setQ}
        setSearchOpen={setSearchOpen}
        searchOpen
        showViewBar={false}
        canBatch={false}
        multiSelect={false}
        onEnterMultiSelect={vi.fn()}
        collapseLabel="收起侧边栏"
        onNew={vi.fn()}
        isMobileNav={false}
        navSectionsCollapsed={{ projects: false }}
      />,
    );

    const searchInput = screen.getByRole("textbox", { name: "搜索标题或消息" });
    fireEvent.keyDown(searchInput, { key: "Escape", isComposing: true });
    fireEvent.keyDown(searchInput, { key: "Escape", keyCode: 229 });
    expect(setQ).not.toHaveBeenCalled();
    expect(setSearchOpen).not.toHaveBeenCalled();

    // 非组词态按 Escape 正常清空
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(setQ).toHaveBeenCalledWith("");
  });
});
