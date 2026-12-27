import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuTrigger } from "../ui";
import { AccountMenuContent } from "./AccountMenuContent";

const originalUserAgent = navigator.userAgent;

function renderOpenAccountMenu() {
  return render(
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger asChild>
        <button type="button">账号</button>
      </DropdownMenuTrigger>
      <AccountMenuContent
        displayName="测试用户"
        email="tester@example.com"
        showSecondaryEmail
        theme="light"
        onSetTheme={() => {}}
        onOpenPreferences={() => {}}
        onLogout={() => {}}
      />
    </DropdownMenu>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
});

describe("AccountMenuContent desktop entries (U6)", () => {
  it("Web 浏览器用户不显示桌面端直达项（零变化）", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0",
      configurable: true,
    });
    renderOpenAccountMenu();
    expect(screen.queryByTestId("account-menu-desktop-downloads")).toBeNull();
    expect(screen.queryByTestId("account-menu-desktop-settings")).toBeNull();
  });

  it("Windows 桌面端只保留一个设置入口，下载记录仍可直达", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    renderOpenAccountMenu();

    const downloadsItem = screen.getByTestId("account-menu-desktop-downloads");
    expect(downloadsItem).toHaveTextContent("下载记录");
    expect(screen.getByTestId("account-menu-desktop-downloads-shortcut")).toHaveTextContent("Ctrl+J");
    fireEvent.click(downloadsItem);
    expect(openSpy).toHaveBeenCalledWith("/__desktop/downloads", "_blank");

    cleanup();
    renderOpenAccountMenu();
    expect(screen.queryByTestId("account-menu-desktop-settings")).toBeNull();
    expect(screen.getAllByRole("menuitem", { name: /设置/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("menuitem", { name: "设置" }));
    expect(openSpy).not.toHaveBeenCalledWith("/__desktop/settings", "_blank");
  });

  it("macOS 桌面端显示 ⌘J 下载快捷键", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron/43.0.0 ClarvyDesktop/0.5.0 (darwin; arm64)",
      configurable: true,
    });
    renderOpenAccountMenu();
    expect(screen.getByTestId("account-menu-desktop-downloads-shortcut")).toHaveTextContent("⌘J");
  });
});
