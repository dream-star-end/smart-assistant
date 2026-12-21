import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import OpenUiBlock from "./OpenUiBlock";

describe("phase 8/9 host components", () => {
  it("switches a bounded scenario without exposing inactive views", () => {
    const code = [
      'root = Col([Scenario($view,"方案",["保守","进取"],[Metric("收益",10,"分"),Metric("收益",20,"分")])])',
      '$view = 1',
    ].join("\n");
    render(<OpenUiBlock code={code} />);
    expect(screen.getByText("当前：保守")).toBeTruthy();
    expect(screen.getByText("10分")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "进取" }));
    expect(screen.getByText("当前：进取")).toBeTruthy();
    expect(screen.getByText("20分")).toBeTruthy();
  });

  it("renders intent-based responsive layout using host classes", () => {
    const code = 'root = Col([AdaptiveLayout([Metric("左",1),Metric("右",2)],"split",2,"对比")])';
    render(<OpenUiBlock code={code} />);
    expect(screen.getByText("对比")).toBeTruthy();
    expect(document.querySelector('[data-oui-adaptive-layout="split"]')).not.toBeNull();
    expect(document.querySelector('[data-oui-adaptive-grid=""]')).not.toBeNull();
  });
});
