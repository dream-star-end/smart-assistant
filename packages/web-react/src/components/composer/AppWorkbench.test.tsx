import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { Composer } from "../Composer";
import { ToastProvider } from "../ui";
import { readEvidence } from "./appEvidence";

afterEach(() => { cleanup(); localStorage.clear(); });
async function openWorkbench() {
  const plus = screen.getByRole("button", { name: "更多选项" });
  fireEvent.pointerDown(plus, { button: 0, pointerType: "mouse" });
  fireEvent.click(plus);
  fireEvent.click(await screen.findByTestId("composer-menu-app-kit", {}, {timeout: 6000}));
  await waitFor(() => expect(screen.queryByTestId("composer-plus-menu-content")).not.toBeInTheDocument());
  expect(await screen.findByTestId("composer-app-mode-tray", {}, {timeout:6000})).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.pointerDown(plus, { button: 0, pointerType: "mouse" });
  fireEvent.click(plus);
  fireEvent.click(await screen.findByTestId("composer-menu-app-tools"));
  return screen.findByRole("button", { name: "加入对话草稿" }, {timeout: 6000});
}
test("只有主动打开开发者工具后才手动生成草稿，保留原文字且不擅自发送", async () => {
  const send = vi.fn();
  render(<ToastProvider><Composer draftKey="sample" onSend={send} /></ToastProvider>);
  const input = screen.getByLabelText("消息输入框");
  fireEvent.change(input, { target: { value: "已有需求" } });
  const confirm = await openWorkbench();
  expect(confirm).toBeDisabled();
  fireEvent.click(screen.getByRole("button", {name:"离线巡检示例"}));
  fireEvent.click(screen.getByRole("checkbox", {name:"Android"}));
  fireEvent.click(confirm);
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toContain("已有需求"));
  expect((input as HTMLTextAreaElement).value).toContain("原生鸿蒙、iOS / iPadOS");
  expect((input as HTMLTextAreaElement).value).toContain("appkit");
  expect((input as HTMLTextAreaElement).value).not.toContain("oc-memory skill-view");
  expect(send).not.toHaveBeenCalled();
}, 16000);

test("切换项目后不保留上一工作区的弹窗与记录", async () => {
  const send = vi.fn();
  const view = (id: string) => <ToastProvider><Composer draftKey={id} onSend={send} /></ToastProvider>;
  const tree = render(view("one"));
  await openWorkbench();
  tree.rerender(view("two"));
  expect(screen.queryByText("加入对话草稿")).not.toBeInTheDocument();
}, 16000);
test("状态白名单与产物摘要，拒绝伪字段和原型属性", () => {
  const read = (state: string, sha256 = "", target = "ios") => readEvidence(JSON.stringify({
    schema: "clarvy.app/1", results: [{state, target, action:"build", reason:"", sha256}]
  }));
  expect(() => read("built")).toThrow();
  expect(() => read("published")).toThrow();
  expect(() => read("blocked", "", "constructor")).toThrow();
  expect(read("built", "a".repeat(64))[0].state).toBe("已构建");
  expect(read("blocked")[0].state).toBe("缺少条件");
});
