import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { AppModePreviewRail } from "./AppModePreviewRail";

vi.mock("./HarmonySimulator", () => ({
  HarmonySimulator: ({ embedded, autoStart }: { embedded?: boolean; autoStart?: boolean }) => (
    <div data-testid="mock-harmony-simulator">{String(embedded)}:{String(autoStart)}</div>
  ),
}));

test("应用开发模式把鸿蒙预览固定在右侧工作台并启用按需拉起策略", () => {
  render(<AppModePreviewRail />);
  expect(screen.getByRole("complementary", { name: "应用开发右侧预览工作台" })).toBeInTheDocument();
  expect(screen.getByTestId("mock-harmony-simulator")).toHaveTextContent("true:true");
  expect(screen.getByRole("region", { name: "运行状态" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Agent 控制" })).toBeInTheDocument();
});
