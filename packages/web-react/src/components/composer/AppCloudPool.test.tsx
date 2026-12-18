import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { Composer } from "../Composer";
import { ToastProvider } from "../ui";
import { AppCloudPool } from "./AppCloudPool";
import { readCloudPoolReport } from "./cloudPoolReport";

afterEach(() => { cleanup(); localStorage.clear(); });

const green = {
  slot: "mobile-01", kind: "web", state: "passed", code: "ok", clean: true, elapsedMs: 200,
  checks: [{ id: "render", passed: true }],
};
const red = {
  ...green, slot: "avd-02", kind: "android-avd", state: "failed", code: "test_failed",
  checks: [{ id: "launch", passed: false }],
};
const blocked = {
  ...green, slot: "phone-03", kind: "harmony-device", state: "blocked", code: "busy",
  checks: [], clean: false,
};
const batch = {
  schema: "clarvy.pool/1", state: "failed", parallel: 2, elapsedMs: 520, results: [green, red, blocked],
};
const read = (value: unknown) => readCloudPoolReport(JSON.stringify(value));

test("拒绝空报告、重复槽位、伪造成功、类型或状态矛盾及越界输入", () => {
  for (const row of [
    { ...green, kind: "constructor" }, { ...green, slot: "../secret" }, { ...green, elapsedMs: -1 },
    { ...green, clean: false }, { ...green, clean: 1 }, { ...green, checks: [] },
    { ...green, checks: red.checks }, { ...green, checks: [...green.checks, ...green.checks] },
    { ...green, checks: [{ id: "test", passed: "true" }] }, { ...green, code: "bad\nvalue" },
  ]) expect(() => read({ ...batch, state: "passed", results: [row] })).toThrow();
  for (const report of [
    { ...batch, results: [] }, { ...batch, state: "blocked" }, { ...batch, elapsedMs: 1.2 },
    { ...batch, results: [green, red, red] }, { ...batch, parallel: 0 }, { ...batch, parallel: 5 },
    { ...batch, results: [{ ...red, checks: green.checks }] }, { ...batch, constructor: "bad" },
    { ...batch, state: "blocked", results: Array.from({length: 13}, (_, i) => ({...blocked, slot: "s" + i})) },
  ]) expect(() => read(report)).toThrow();
  expect(() => readCloudPoolReport(" ".repeat(262145))).toThrow();
  expect(read({ ...batch, state: "blocked", results: [green, blocked] }).state).toBe("blocked");
  expect(read({ ...batch, state: "passed", results: [green] }).state).toBe("passed");
});

function chooseFile(value: unknown, size = 512) {
  const file = { size, text: vi.fn(async () => JSON.stringify(value)) };
  fireEvent.change(screen.getByLabelText("导入云测报告"), { target: { files: [file] } });
  return file;
}

test("独立展示已导入的结果与清理提示，不将外部数据传入对话", async () => {
  const onDraft = vi.fn();
  render(<AppCloudPool onDraft={onDraft} onClose={vi.fn()} />);
  chooseFile({ ...batch, rawLog: "private_log" });
  await screen.findByText("mobile-01");
  expect(screen.getByText("清理待核实 · 1")).toBeInTheDocument();
  expect(screen.getByText("并发上限 2")).toBeInTheDocument();
  expect(screen.queryByText("private_log")).toBeNull();
  expect(onDraft).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("生成云测任务"));
  expect(onDraft.mock.calls[0][0]).not.toMatch(/private_log|mobile-01|avd-02|phone-03|test_failed/);
});

test("超大文件不读取，迟到的旧结果不覆盖最新选择", async () => {
  render(<AppCloudPool onDraft={vi.fn()} onClose={vi.fn()} />);
  chooseFile(batch);
  expect(chooseFile(batch, 262145).text).not.toHaveBeenCalled();
  await screen.findByRole("alert");
  expect(screen.queryByText("mobile-01")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Web 手机" }));
  expect(screen.getByText("生成云测任务")).toBeDisabled();
});

test("Composer 真实菜单进入云端设备池，草稿保留原文且不会自动发送", async () => {
  const send = vi.fn();
  render(<ToastProvider><Composer draftKey="pool" onSend={send} /></ToastProvider>);
  const input = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "现有工程" } });
  const plus = screen.getByRole("button", { name: "更多选项" });
  fireEvent.pointerDown(plus, { button: 0, pointerType: "mouse" });
  fireEvent.click(plus);
  fireEvent.click(await screen.findByTestId("composer-menu-app-kit", {}, {timeout: 8000}));
  fireEvent.click(await screen.findByText("云端设备池", {}, {timeout: 8000}));
  fireEvent.click(screen.getByRole("checkbox", { name: "Android AVD" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "鸿蒙专属设备" }));
  fireEvent.click(screen.getByRole("button", { name: "并发 2" }));
  fireEvent.change(screen.getByLabelText("验证目标（可选）"), { target: { value: "检查保存后重启" } });
  fireEvent.click(screen.getByText("生成云测任务"));
  await waitFor(() => expect(input.value).toContain("scripts/appkit/device_pool"));
  for (const item of ["现有工程", "检查保存后重启", "390×844", "并发上限 2", "专属模板", "只读"]) {
    expect(input.value).toContain(item);
  }
  expect(send).not.toHaveBeenCalled();
}, 20000);
