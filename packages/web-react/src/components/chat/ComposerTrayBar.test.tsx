import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ComposerTrayBar } from "./ComposerTrayBar";
import { COMPOSER_TRAY_PRIORITY, type ComposerTrayItem } from "./composerTray";

afterEach(cleanup);

describe("ComposerTrayBar", () => {
  test("空列表时返回 null，不渲染托盘容器", () => {
    const { container } = render(<ComposerTrayBar items={[]} />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("composer-tray-header")).toBeNull();
  });

  test("单条渲染：语义色调图标、主副文案、点击回调、action 按钮与 dismiss 按钮（且无按钮嵌套）", () => {
    const onClick = vi.fn();
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    const item: ComposerTrayItem = {
      id: "swarm-mode",
      priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
      tone: "accent",
      icon: <svg data-testid="tray-icon" />,
      label: "蜂群模式",
      detail: "多成员并行协作",
      ariaLabel: "蜂群模式详情",
      onClick,
      action: {
        label: "剧本模板",
        onClick: onAction,
        testId: "tray-action-btn",
      },
      onDismiss,
    };

    render(<ComposerTrayBar items={[item]} />);

    const header = screen.getByTestId("composer-tray-header");
    expect(header).toBeInTheDocument();
    expect(screen.queryByTestId("composer-tray-overflow-toggle")).toBeNull();

    const mainBtn = screen.getByTestId("composer-tray-item-swarm-mode");
    expect(mainBtn.tagName).toBe("BUTTON");
    expect(mainBtn).toHaveAttribute("aria-label", "蜂群模式详情");
    expect(mainBtn).toHaveAttribute("data-tone", "accent");
    expect(mainBtn).toHaveTextContent("蜂群模式");
    expect(mainBtn).toHaveTextContent("多成员并行协作");
    expect(screen.getByTestId("tray-icon")).toBeInTheDocument();

    const actionBtn = screen.getByTestId("tray-action-btn");
    const dismissBtn = screen.getByRole("button", { name: "关闭 蜂群模式" });

    // 右侧 action / dismiss 与主点击区为同级，绝不出现 button 嵌套 button
    expect(mainBtn).not.toContainElement(actionBtn);
    expect(mainBtn).not.toContainElement(dismissBtn);

    fireEvent.click(mainBtn);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onAction).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(actionBtn);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledTimes(1);

    fireEvent.click(dismissBtn);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  test("支持自定义 dismissLabel、禁用态 action 与 custom render 逃生口", () => {
    const onDismiss = vi.fn();
    const onAction = vi.fn();
    render(
      <ComposerTrayBar
        maxVisible={2}
        items={[
          {
            id: "website-mode",
            priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 5,
            tone: "info",
            label: "网站构建模式",
            detail: "按站点工程规范构建与预览",
            action: { label: "预览中", onClick: onAction, disabled: true, testId: "disabled-action" },
            onDismiss,
            dismissLabel: "关闭网站构建模式",
            testId: "custom-website-tray",
          },
          {
            id: "repo",
            priority: COMPOSER_TRAY_PRIORITY.CONTEXT,
            label: "GitHub 仓库",
            render: () => <span data-testid="custom-repo-node">acme/openclaude</span>,
          },
        ]}
      />,
    );

    expect(screen.getByTestId("custom-website-tray")).toHaveAttribute("data-tone", "info");
    expect(screen.getByTestId("disabled-action")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "关闭网站构建模式" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    expect(screen.getByTestId("custom-repo-node")).toHaveTextContent("acme/openclaude");
  });

  test("按 priority 降序稳定排序并折叠多余条目，支持 +N 展开/收起及缩减后自动复位", () => {
    const low: ComposerTrayItem = {
      id: "repo",
      priority: COMPOSER_TRAY_PRIORITY.CONTEXT,
      label: "仓库绑定",
    };
    const mid: ComposerTrayItem = {
      id: "goal",
      priority: COMPOSER_TRAY_PRIORITY.GOAL,
      tone: "warning",
      label: "会话目标",
      detail: "已启用",
    };
    const high: ComposerTrayItem = {
      id: "alert",
      priority: COMPOSER_TRAY_PRIORITY.ALERT,
      tone: "danger",
      label: "系统告警",
    };

    const { rerender } = render(<ComposerTrayBar items={[low, mid, high]} />);

    // 默认 maxVisible = 1：仅展示最高优先级条目 + 「+2」折叠胶囊
    expect(screen.getByTestId("composer-tray-item-alert")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-tray-item-goal")).toBeNull();
    expect(screen.queryByTestId("composer-tray-item-repo")).toBeNull();

    const toggle = screen.getByTestId("composer-tray-overflow-toggle");
    expect(toggle).toHaveTextContent("+2");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    // 点击展开：按 priority 降序依次呈现全部 3 条，按钮变为「收起」
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent("收起");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const alertEl = screen.getByTestId("composer-tray-item-alert");
    const goalEl = screen.getByTestId("composer-tray-item-goal");
    const repoEl = screen.getByTestId("composer-tray-item-repo");
    expect(alertEl.compareDocumentPosition(goalEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(goalEl.compareDocumentPosition(repoEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 点击收起：回到仅主行
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent("+2");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("composer-tray-item-goal")).toBeNull();

    // 再次展开后若条目缩减到 <= maxVisible，自动复位 expanded=false；后续再增多时保持收起态
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    rerender(<ComposerTrayBar items={[high]} />);
    expect(screen.queryByTestId("composer-tray-overflow-toggle")).toBeNull();

    rerender(<ComposerTrayBar items={[high, mid]} />);
    const reopenedToggle = screen.getByTestId("composer-tray-overflow-toggle");
    expect(reopenedToggle).toHaveTextContent("+1");
    expect(reopenedToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("composer-tray-item-goal")).toBeNull();
  });

  test("移动端视觉精巧守卫：action 胶囊保持紧凑高度并用伪元素扩充触屏热区，主标签优先不被副文案挤压", () => {
    render(
      <ComposerTrayBar
        items={[
          {
            id: "swarm-mode",
            priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
            tone: "accent",
            label: "蜂群模式",
            detail: "多成员并行协作说明文案非常长时也不应截断主标签",
            action: {
              label: "剧本模板",
              onClick: vi.fn(),
              testId: "compact-action-btn",
            },
            onDismiss: vi.fn(),
          },
        ]}
      />,
    );

    const actionBtn = screen.getByTestId("compact-action-btn");
    expect(actionBtn.className).toContain("h-6");
    expect(actionBtn.className).not.toContain("[@media(hover:none)]:min-h-9");
    expect(actionBtn.className).toContain("[@media(hover:none)]:before:-inset-y-1.5");

    const labelEl = screen.getByText("蜂群模式");
    expect(labelEl.className).toContain("shrink-0");
  });

  test("OCV5-1102: 蜂群/协作托盘图标与操作胶囊融入中性暖灰极简体系，不使用突兀蓝字/蓝边/蓝底", () => {
    render(
      <ComposerTrayBar
        items={[
          {
            id: "swarm-mode",
            priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
            tone: "accent",
            icon: <svg data-testid="swarm-tray-icon" />,
            label: "蜂群模式",
            detail: "多成员并行协作",
            action: {
              label: "剧本模板",
              onClick: vi.fn(),
              testId: "swarm-playbook-action",
            },
            onDismiss: vi.fn(),
          },
        ]}
      />,
    );

    const iconBadge = screen.getByTestId("swarm-tray-icon").parentElement;
    expect(iconBadge).not.toBeNull();
    expect(iconBadge?.className).toContain("bg-surface");
    expect(iconBadge?.className).toContain("text-fg");
    expect(iconBadge?.className).not.toContain("bg-accent");
    expect(iconBadge?.className).not.toContain("text-accent");

    const actionBtn = screen.getByTestId("swarm-playbook-action");
    expect(actionBtn.className).toContain("border-border");
    expect(actionBtn.className).toContain("text-fg/85");
    expect(actionBtn.className).not.toContain("border-accent");
    expect(actionBtn.className).not.toContain("text-accent");
  });
});
