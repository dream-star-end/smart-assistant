import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ArrowLeft } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceBackToChatContext, WorkspacePageShell } from "./WorkspacePageShell";

afterEach(() => {
  cleanup();
});

describe("WorkspacePageShell 统一「返回对话」出口（A-P1-3）", () => {
  it("通过 WorkspaceBackToChatContext 注入返回对话回调并在有活跃会话/侧栏折叠时呈现按钮", () => {
    const onBackToChat = vi.fn();
    render(
      <WorkspaceBackToChatContext.Provider value={{ onBackToChat, hasActiveSession: true }}>
        <WorkspacePageShell title="专家" sidebarCollapsed={false}>
          <div>内容</div>
        </WorkspacePageShell>
      </WorkspaceBackToChatContext.Provider>,
    );

    const btn = screen.getByTestId("workspace-back-to-chat");
    expect(btn).toHaveAttribute("aria-label", "返回对话");
    expect(btn).toHaveAttribute("data-product-control");
    expect(btn).not.toHaveClass("md:hidden");
    fireEvent.click(btn);
    expect(onBackToChat).toHaveBeenCalledTimes(1);
  });

  it("桌面侧栏展开且无活跃会话时仅在移动端可见（md:hidden），侧栏折叠时全端可见", () => {
    const onBackToChat = vi.fn();
    const { rerender } = render(
      <WorkspaceBackToChatContext.Provider value={{ onBackToChat, hasActiveSession: false }}>
        <WorkspacePageShell title="插件" sidebarCollapsed={false}>
          <div>内容</div>
        </WorkspacePageShell>
      </WorkspaceBackToChatContext.Provider>,
    );

    expect(screen.getByTestId("workspace-back-to-chat")).toHaveClass("md:hidden");

    rerender(
      <WorkspaceBackToChatContext.Provider value={{ onBackToChat, hasActiveSession: false }}>
        <WorkspacePageShell title="插件" sidebarCollapsed>
          <div>内容</div>
        </WorkspacePageShell>
      </WorkspaceBackToChatContext.Provider>,
    );
    expect(screen.getByTestId("workspace-back-to-chat")).not.toHaveClass("md:hidden");
  });

  it("页面 title 或 headerLeft 已含返回按钮（如 LibraryWorkspaceView / 详情子页）时不重复渲染", () => {
    const onBackToChat = vi.fn();
    const { rerender } = render(
      <WorkspaceBackToChatContext.Provider value={{ onBackToChat, hasActiveSession: true }}>
        <WorkspacePageShell
          title={
            <>
              <button type="button" aria-label="返回对话" onClick={onBackToChat}>
                <ArrowLeft size={16} />
              </button>
              <h1>资料库</h1>
            </>
          }
        >
          <div>资料库内容</div>
        </WorkspacePageShell>
      </WorkspaceBackToChatContext.Provider>,
    );

    expect(screen.queryByTestId("workspace-back-to-chat")).toBeNull();
    expect(screen.getAllByLabelText("返回对话")).toHaveLength(1);

    rerender(
      <WorkspaceBackToChatContext.Provider value={{ onBackToChat, hasActiveSession: true }}>
        <WorkspacePageShell
          headerLeft={
            <button type="button" aria-label="返回专家列表">
              <ArrowLeft size={15} />
              <span>专家</span>
            </button>
          }
        >
          <div>详情内容</div>
        </WorkspacePageShell>
      </WorkspaceBackToChatContext.Provider>,
    );
    expect(screen.queryByTestId("workspace-back-to-chat")).toBeNull();
  });

  it("纵向滚动容器包含 overflow-x-hidden 与 min-w-0，防止移动端整页横向拖动（OCV5-1097）", () => {
    render(
      <WorkspacePageShell data-testid="shell-overflow-check" title="资料库">
        <div data-testid="shell-body-child">主体内容</div>
      </WorkspacePageShell>,
    );

    const root = screen.getByTestId("shell-overflow-check");
    expect(root.className).toContain("min-w-0");
    const bodyChild = screen.getByTestId("shell-body-child");
    const canvas = bodyChild.parentElement!;
    expect(canvas.className).toContain("min-w-0");
    const scroller = canvas.parentElement!;
    expect(scroller.className).toContain("overflow-y-auto");
    expect(scroller.className).toContain("overflow-x-hidden");
  });
});
