import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BuiltinHotkeysTable } from "./BuiltinHotkeysTable";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OCV5-1484 BuiltinHotkeysTable Windows/Linux 冲突提示", () => {
  it("非 Mac 平台对 mod+shift+o 与 mod+shift+l 展示浏览器/扩展冲突提示", () => {
    const origPlatform = navigator.platform;
    Object.defineProperty(navigator, "platform", { configurable: true, value: "Win32" });
    try {
      render(<BuiltinHotkeysTable />);
      const newHint = screen.getByTestId("hotkey-browser-hint-new");
      expect(newHint).toHaveTextContent("书签管理器");
      expect(newHint).toHaveClass("text-warning");
      expect(newHint).not.toHaveClass("text-warning-fg");
      expect(screen.getByTestId("hotkey-browser-hint-copyLink")).toHaveTextContent("密码管理器");

      // 清除后冲突提示消失
      fireEvent.click(screen.getByRole("button", { name: "清除 新建会话" }));
      expect(screen.queryByTestId("hotkey-browser-hint-new")).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, "platform", { configurable: true, value: origPlatform });
    }
  });
});
