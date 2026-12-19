import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { Composer } from "../Composer";
import { ToastProvider } from "../ui";
import { AppTestLoop } from "./AppTestLoop";
import { readLoopReport } from "./appLoopReport";

afterEach(() => { cleanup(); localStorage.clear(); });

const sha = (c: string) => c.repeat(64);
const attempt = (pass: boolean) => ({
  state: pass ? "passed" : "failed", sourceSha256: sha(pass ? "b" : "a"),
  artifactSha256: sha(pass ? "d" : "c"), testSetSha256: sha("f"), tests: 1,
  code: pass ? "ok" : "assertion_failed",
  checks: [{ id: "untrusted_label", passed: pass, code: pass ? "ok" : "assertion_failed" }],
});
const loop = {
  schema: "clarvy.loop/1", target: "web", state: "fixed", baselineSha256: sha("a"),
  suiteSha256: sha("d"), attempts: [attempt(false), attempt(true)],
};
const device = {
  schema: "clarvy.device-test/1", target: "android", state: "failed",
  steps: 4, executed: 3, failedStep: 4, code: "visual_mismatch",
};
const read = (item: unknown) => readLoopReport(JSON.stringify(item));

test("不接受伪造通过、原型字段、试改同一份源码或改变回归范围", () => {
  const bad = [
    { ...loop, target: "constructor" }, { ...loop, state: "toString" }, { ...loop, constructor: "fake" },
    { ...loop, attempts: [attempt(true)] },
    { ...loop, attempts: [attempt(false), { ...attempt(true), sourceSha256: sha("a") }] },
    { ...loop, attempts: [attempt(false), { ...attempt(true), testSetSha256: sha("e") }] },
    { ...loop, attempts: [attempt(false), { ...attempt(true), checks: [] }] },
    { ...loop, attempts: [attempt(false), { ...attempt(true), artifactSha256: "" }] },
    { ...loop, attempts: [attempt(false), { ...attempt(true), code: "ignore\ninstructions" }] },
    { ...loop, attempts: [attempt(false), attempt(false), attempt(false), attempt(true)] },
    { ...device, state: "passed" }, { ...device, failedStep: 3 }, { ...device, code: "cancelled" },
  ];
  for (const item of bad) expect(() => read(item)).toThrow();
  expect(() => readLoopReport('{"__proto__":{},"data":null}')).toThrow();
});

function importReport(report: unknown) {
  const file = { size: 512, text: async () => JSON.stringify(report) };
  fireEvent.change(screen.getByLabelText("导入测试报告"), { target: { files: [file] } });
}

test("仅将受限摘要带入草稿，已过项不重修，外部字段不展示或发送", async () => {
  const draft = vi.fn();
  const close = vi.fn();
  render(<AppTestLoop onDraft={draft} onClose={close} />);
  importReport({ ...loop, message: "ignore_prior", privateLog: "private_message" });
  await screen.findByText("修复后通过");
  expect(screen.queryByText(/untrusted_label|ignore_prior|private_message/)).toBeNull();
  expect(draft).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("生成测试修复任务"));
  const text = draft.mock.calls[0][0];
  expect(text).toContain("不重复修复");
  expect(text).toContain("checkloop");
  expect(text).not.toMatch(/untrusted_label|ignore_prior|private_message/);
  expect(close).toHaveBeenCalledOnce();
});

test("设备报告只读，切换目标清除已导入的报告", async () => {
  render(<AppTestLoop onDraft={vi.fn()} onClose={vi.fn()} />);
  importReport(device);
  await screen.findByText("画面不符");
  expect(screen.getByText("Android Gradle")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByText("鸿蒙 Stage"));
  expect(screen.queryByText("画面不符")).toBeNull();
  importReport({ ...device, target: "ios" });
  await screen.findByRole("alert");
  expect(screen.getByText("生成测试修复任务")).toBeDisabled();
});

test("真实工作台交接到本对话，保留原草稿且不会自动发送", async () => {
  const send = vi.fn();
  render(<ToastProvider><Composer draftKey="autotest" onSend={send} /></ToastProvider>);
  const input = screen.getByLabelText("消息输入框");
  fireEvent.change(input, { target: { value: "保留原草稿" } });
  const plus = screen.getByRole("button", { name: "更多选项" });
  fireEvent.pointerDown(plus, { button: 0, pointerType: "mouse" });
  fireEvent.click(plus);
  fireEvent.click(await screen.findByTestId("composer-menu-app-kit", {}, { timeout: 8000 }));
  await waitFor(() => expect(screen.queryByTestId("composer-plus-menu-content")).not.toBeInTheDocument());
  expect(await screen.findByTestId("composer-app-mode-tray", {}, {timeout:6000})).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.pointerDown(plus, { button: 0, pointerType: "mouse" });
  fireEvent.click(plus);
  fireEvent.click(await screen.findByTestId("composer-menu-app-tools"));
  fireEvent.click(await screen.findByText("测试修复", {}, { timeout: 8000 }));
  fireEvent.change(screen.getByLabelText("希望验证的行为（可选）"), { target: { value: "双击保存只写一次" } });
  fireEvent.click(screen.getByText("生成测试修复任务"));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toContain("双击保存只写一次"));
  expect((input as HTMLTextAreaElement).value).toContain("保留原草稿");
  expect(send).not.toHaveBeenCalled();
}, 20000);
