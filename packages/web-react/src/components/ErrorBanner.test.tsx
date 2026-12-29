import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { setDeveloperModeEnabled } from "../lib/developerMode";
import { ErrorBanner } from "./ErrorBanner";

afterEach(() => {
  cleanup();
  setDeveloperModeEnabled(false);
});

test("聊天错误条在窄屏把操作区换到下一行，且重试/关闭仍可用", () => {
  const onRetry = vi.fn();
  const onDismiss = vi.fn();
  render(
    <ErrorBanner
      error={{ message: "网络连接不可用，请检查网络后重试", requestId: "req-mobile", retryText: "原问题" }}
      onRetry={onRetry}
      onDismiss={onDismiss}
    />,
  );

  expect(screen.getByRole("alert")).toHaveClass("flex-wrap", "sm:flex-nowrap");
  // W3:追踪号收在「技术详情」里,默认不显示,展开后可复制。
  const trace = screen.getByText("追踪号：req-mobile");
  expect(trace).not.toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /技术详情/ }));
  expect(trace).toBeVisible();
  const retry = screen.getByRole("button", { name: "重新发送" });
  expect(retry.parentElement).toHaveClass("w-full", "sm:w-auto");
  expect(retry).toHaveClass("[@media(hover:none)]:h-11");
  fireEvent.click(retry);
  fireEvent.click(screen.getByRole("button", { name: "关闭错误提示" }));
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

test("有 onSwitchModel 且为模型相关错误时在重试右侧渲染切换模型，断网报错不误导切换模型", () => {
  const onSwitchModel = vi.fn();
  const { rerender } = render(
    <ErrorBanner
      error={{ message: "模型不可用", retryText: "原问题" }}
      onRetry={() => {}}
      onDismiss={() => {}}
      onSwitchModel={onSwitchModel}
    />,
  );
  const switchBtn = screen.getByRole("button", { name: "切换模型" });
  expect(switchBtn).toHaveClass("[@media(hover:none)]:h-11");
  fireEvent.click(switchBtn);
  expect(onSwitchModel).toHaveBeenCalledTimes(1);

  rerender(
    <ErrorBanner
      error={{ message: "网络连接不可用，请检查网络后重试", retryText: "原问题" }}
      onRetry={() => {}}
      onDismiss={() => {}}
      onSwitchModel={onSwitchModel}
    />,
  );
  expect(screen.queryByRole("button", { name: "切换模型" })).toBeNull();
});

test("无 requestId 但原始错误被兜底转换时，仍通过折叠技术详情暴露脱敏诊断文本；开发者模式默认展开", () => {
  render(
    <ErrorBanner
      error={{ message: "Failed to fetch", retryText: "原问题" }}
      onRetry={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(screen.getByText("消息未能发送，请稍后再试。")).toBeVisible();
  const diag = screen.getByText("诊断信息：Failed to fetch");
  expect(diag).not.toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /技术详情/ }));
  expect(diag).toBeVisible();

  cleanup();
  setDeveloperModeEnabled(true);
  render(
    <ErrorBanner
      error={{ message: "Failed to fetch", retryText: "原问题" }}
      onRetry={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(screen.getByText("诊断信息：Failed to fetch")).toBeVisible();
});

test("纯附件消息 retryText 为空时不渲染静默丢失的重新发送按钮，改为给出重选附件引导", () => {
  render(
    <ErrorBanner
      error={{ message: "网络错误", retryText: "" }}
      onRetry={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(screen.queryByRole("button", { name: "重新发送" })).toBeNull();
  expect(screen.getByText(/纯附件消息需在输入框重新选择附件后再发送/)).toBeVisible();
});

test("无 onSwitchModel 时不渲染切换模型", () => {
  render(
    <ErrorBanner
      error={{ message: "网络错误", retryText: "原问题" }}
      onRetry={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(screen.queryByRole("button", { name: "切换模型" })).toBeNull();
});
