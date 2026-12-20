import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import OpenUiBlock from "./OpenUiBlock";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("plays a bounded linked experiment with pause, next frame and reset", async () => {
  const code = [
    "root = Col([play,metric,reset])", "$i = 1",
    'play = Playback($i,"实验",["起点","中段","终点"],["尚未移动","经过中点","到达目标"],240)',
    'metric = Metric("帧",$i)',
    'reset = ResetButton("重置")',
  ].join("\n");
  render(<OpenUiBlock code={code} />);
  expect(screen.getByText("尚未移动")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "播放动画" }));
  expect(screen.getByRole("button", { name: "暂停播放" })).toBeVisible();
  await waitFor(() => expect(screen.getByText("经过中点")).toBeVisible());
  fireEvent.click(screen.getByRole("button", { name: "暂停播放" }));
  fireEvent.click(screen.getByRole("button", { name: "下一帧" }));
  expect(screen.getByText("到达目标")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "播放动画" }));
  expect(screen.getByRole("button", { name: "播放动画" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "重置" }));
  expect(screen.getByText("尚未移动")).toBeVisible();
});

it("shows a safe fallback for invalid frame details", () => {
  const code = [
    "root = Col([play])", "$i = 1",
    'play = Playback($i,"实验",["起点","终点"],["只有一帧"])',
  ].join("\n");
  render(<OpenUiBlock code={code} />);
  expect(screen.getByText(/播放帧与说明不匹配/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "播放动画" })).toBeNull();
});

it("disables automatic playback when reduced motion is requested", () => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  });
  const code = [
    "root = Col([play])", "$i = 1",
    'play = Playback($i,"实验",["起点","终点"],["尚未移动","到达目标"])',
  ].join("\n");
  render(<OpenUiBlock code={code} />);
  fireEvent.click(screen.getByRole("button", { name: "播放动画" }));
  expect(screen.getByText("已关闭自动动画")).toBeVisible();
  expect(screen.getByRole("button", { name: "播放动画" })).toBeVisible();
});
