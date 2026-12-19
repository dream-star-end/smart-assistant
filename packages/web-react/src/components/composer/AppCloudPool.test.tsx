import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { Composer } from "../Composer";
import { ToastProvider } from "../ui";
import { AppCloudPool } from "./AppCloudPool";
import { poolBrief, readCloudPoolReport } from "./cloudPoolReport";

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
const kvm = {
  ...green, kind: "android-avd",
  checks: ["preflight", "kvm_api", "adb_server", "avd_boot", "kvm_active", "install", "launch", "foreground", "cleanup"]
    .map(id => ({ id, passed: true })),
};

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

test("仅在 Android 模拟器的有序运行检查通过后展示 KVM，不依据配置或单项预检", () => {
  const active = (row: typeof kvm) => read({ ...batch, state: row.state, results: [row] }).rows[0].kvmActive;
  expect(active(kvm)).toBe(true);
  expect(active({ ...kvm, checks: [...kvm.checks.slice(0, -1), { id: "capture", passed: true }, kvm.checks[8]] })).toBe(true);
  expect(active({ ...kvm, kind: "web" })).toBe(false);
  expect(active({ ...kvm, checks: kvm.checks.filter(c => !c.id.startsWith("kvm_")) })).toBe(false);
  expect(active({ ...kvm, checks: kvm.checks.filter(c => c.id !== "avd_boot") })).toBe(false);
  expect(active({ ...kvm, checks: [...kvm.checks].reverse() })).toBe(false);
  expect(active({ ...kvm, checks: [kvm.checks[4]] })).toBe(false);
  for (const id of ["kvm_api", "avd_boot", "kvm_active"]) {
    expect(active({ ...kvm, state: "blocked", code: "unverified",
      checks: kvm.checks.map(c => ({ ...c, passed: c.id !== id })) })).toBe(false);
  }
});

test("报告中的加速记录与后续应用启动失败分开展示", async () => {
  render(<AppCloudPool onDraft={vi.fn()} onClose={vi.fn()} />);
  const checks = [...kvm.checks.slice(0, 6), { id: "launch", passed: false }, kvm.checks[8]];
  chooseFile({ ...batch, results: [{ ...red, checks }] });
  await screen.findByText("报告记录：已使用 KVM 加速");
  expect(screen.getByText("批次失败")).toBeInTheDocument();
  expect(screen.getByText("test_failed")).toBeInTheDocument();
});

test("仅 AVD 目标出现 KVM 设置，手动取消后允许普通模式，重新选择恢复严格模式", () => {
  const onDraft = vi.fn();
  render(<AppCloudPool onDraft={onDraft} onClose={vi.fn()} />);
  const avd = screen.getByLabelText("Android AVD");
  const checkbox = "要求 KVM 硬件加速";
  expect(screen.queryByLabelText(checkbox)).toBeNull();
  fireEvent.click(screen.getByText("生成云测任务"));
  expect(onDraft.mock.calls[0][0]).not.toContain("KVM");
  fireEvent.click(avd);
  expect(screen.getByLabelText(checkbox)).toBeChecked();
  fireEvent.click(screen.getByLabelText(checkbox));
  fireEvent.click(screen.getByText("生成云测任务"));
  expect(onDraft.mock.calls[1][0]).toContain("不要求硬件加速");
  expect(onDraft.mock.calls[1][0]).not.toContain("--require-kvm");
  fireEvent.click(avd);
  fireEvent.click(avd);
  expect(screen.getByLabelText(checkbox)).toBeChecked();
});

test("串流强制单个 KVM 模拟器，只看、手动、AI 互斥，关闭后恢复原选项", () => {
  const onDraft = vi.fn();
  render(<AppCloudPool onDraft={onDraft} onClose={vi.fn()} />);
  const click = (label: string) => fireEvent.click(screen.getByLabelText(label));
  const draft = screen.getByRole("button", { name: "生成云测任务" });
  expect(screen.queryByLabelText("实时串流")).toBeNull();
  click("Android AVD");
  click("要求 KVM 硬件加速");
  fireEvent.click(screen.getByRole("button", { name: "并发 2" }));
  click("实时串流");
  expect(screen.getByLabelText("只看画面")).toBeChecked();
  expect(screen.getByLabelText("Web 手机")).toBeDisabled();
  expect(screen.getByLabelText("Web 手机")).not.toBeChecked();
  expect(screen.getByLabelText("要求 KVM 硬件加速")).toBeChecked();
  expect(screen.getByLabelText("要求 KVM 硬件加速")).toBeDisabled();
  expect(screen.getByRole("button", { name: "并发 2" })).toBeDisabled();
  fireEvent.click(draft);
  const view = onDraft.mock.calls[0][0];
  for (const part of ["并发上限 1", "--require-kvm", "--live-dir", "preview", "内置预览", "只看", "须事先获准安装"]) {
    expect(view).toContain(part);
  }
  expect(view).not.toMatch(/--allow-control|--plan|Web 手机/);
  click("手动触控");
  fireEvent.click(draft);
  expect(onDraft.mock.calls[1][0]).toContain("--allow-control");
  expect(onDraft.mock.calls[1][0]).not.toContain("--plan");
  click("AI 操作");
  expect(draft).toBeDisabled();
  fireEvent.change(screen.getByLabelText("AI 操作目标（必填）"), { target: { value: "检查保存回执" } });
  fireEvent.click(draft);
  for (const part of ["检查保存回执", "--plan ", "--plan-digest", "核对动作", "点击执行一次"]) {
    expect(onDraft.mock.calls[2][0]).toContain(part);
  }
  expect(onDraft.mock.calls[2][0]).not.toContain("--allow-control");
  click("实时串流");
  expect(screen.getByLabelText("Web 手机")).toBeChecked();
  expect(screen.getByLabelText("要求 KVM 硬件加速")).not.toBeChecked();
  expect(screen.getByRole("button", { name: "并发 2" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(draft);
  expect(onDraft.mock.calls[3][0]).not.toMatch(/--live-dir|--allow-control|--plan/);
  click("实时串流");
  expect(screen.getByLabelText("只看画面")).toBeChecked();
  click("Android AVD");
  expect(screen.queryByLabelText("实时串流")).toBeNull();
  expect(screen.getByLabelText("Web 手机")).toBeEnabled();
  expect(() => poolBrief(["android-avd", "phone"], 1, "", true, "watch")).toThrow();
  expect(() => poolBrief(["android-avd"], 2, "", true, "manual")).toThrow();
  expect(() => poolBrief(["android-avd"], 1, "", false, "watch")).toThrow();
});

const cast = (...ids: string[]) => ({
  ...kvm, checks: [...kvm.checks.slice(0, -1), ...ids.map(id => ({ id, passed: true })), kvm.checks[8]],
});
const liveReport = { ...batch, state: "passed", parallel: 1, results: [cast("capture", "stream", "autopilot", "interaction")] };

test("串流、AI 断言和清理各自有据；拒绝错序、缺失首帧、并发或伪造前缀", () => {
  const one = (row: typeof kvm) => read({ ...liveReport, results: [row] }).rows[0];
  expect(one(cast("stream", "interaction"))).toMatchObject({ kvmActive: true, stream: true, autopilot: undefined, interaction: true });
  expect(one({ ...cast("stream"), kind: "web" }).stream).toBeUndefined();
  expect(one(kvm).autopilot).toBeUndefined();
  for (const row of [cast("autopilot"), cast("interaction"), cast("stream", "capture"),
    cast("stream", "interaction", "autopilot"), { ...kvm, checks: cast("stream").checks.slice(1) }]) {
    expect(() => one(row)).toThrow();
  }
  expect(() => read({ ...liveReport, parallel: 2 })).toThrow();
  expect(() => read({ ...liveReport, results: [cast("stream"), { ...green, slot: "web" }] })).toThrow();
  const checks = cast("stream", "autopilot").checks.map(c => ({ ...c, passed: c.id !== "autopilot" }));
  expect(read({ ...liveReport, state: "failed", results: [{ ...red, checks }] }).rows[0])
    .toMatchObject({ kvmActive: true, stream: true, autopilot: false, interaction: undefined });
});

test("探索模式要求目标，串流和操作仅进入授权草稿", () => {
  const draft = vi.fn();
  render(<AppCloudPool onDraft={draft} onClose={vi.fn()} />);
  for (const label of ["Android AVD", "实时串流", "高帧率模式", "自主探索"]) fireEvent.click(screen.getByLabelText(label));
  expect(screen.getByText("生成云测任务")).toBeDisabled();
  fireEvent.change(screen.getByLabelText("探索目标（必填）"), { target: { value: "验证每个分类入口" } });
  fireEvent.click(screen.getByText("生成云测任务"));
  const prompt = draft.mock.calls[0][0];
  for (const k of ["--stream-fps 24", "--sdk-stream", "--explore", "按钮白名单", "--plan-digest", "分类入口"]) expect(prompt).toContain(k);
  expect(prompt).not.toContain("--allow-control");
});

test("探索报告拒绝超预算、目标未齐伪报通过和混用固定计划", () => {
  const info = { states: 3, steps: 3, limit: 6, reached: 2, targets: 2 };
  const report = { ...liveReport, results: [cast("stream","exploration","interaction")], exploration: info };
  expect(read(report).rows[0].exploration).toEqual(info);
  for (const bad of [{ steps: 7 }, { reached: 1 }, { states: 9 }, { limit: 13 }])
    expect(() => read({ ...report, exploration: { ...info, ...bad } })).toThrow();
  expect(() => read({ ...report, results: [cast("stream","autopilot","exploration")] })).toThrow();
});

test("WebRTC 默认选择动态帧，保留用户的低负载选择，不自动申请操作权限", () => {
  const draft = vi.fn();
  render(<AppCloudPool onDraft={draft} onClose={vi.fn()} />);
  const toggle = (label: string) => fireEvent.click(screen.getByLabelText(label));
  toggle("Android AVD");
  toggle("实时串流");
  const fast = screen.getByLabelText("高帧率模式");
  expect(fast).not.toBeChecked();
  toggle("WebRTC 视频");
  expect(fast).toBeChecked();
  expect(draft).not.toHaveBeenCalled();
  const button = screen.getByText("生成云测任务");
  fireEvent.click(button);
  const prompt = draft.mock.calls[0][0];
  for (const part of ["--sdk-stream --stream-fps 24", "--webrtc", "实际显示帧率", "授权"]) {
    expect(prompt).toContain(part);
  }
  expect(prompt).not.toMatch(/--allow-control|--capture/);
  toggle("WebRTC 视频");
  expect(fast).not.toBeChecked();
  toggle("WebRTC 视频");
  toggle("高帧率模式");
  toggle("WebRTC 视频");
  toggle("WebRTC 视频");
  expect(fast).not.toBeChecked();
  fireEvent.click(button);
  expect(draft.mock.calls[1][0]).toContain("--webrtc");
  expect(draft.mock.calls[1][0]).not.toMatch(/--sdk-stream|--stream-fps/);
});

test("WebRTC 和视觉检查可分开请求，不从视频帧做验收", () => {
  const draft=vi.fn();
  render(<AppCloudPool onDraft={draft} onClose={vi.fn()} />);
  const click=(name:string)=>fireEvent.click(screen.getByLabelText(name));
  click("Android AVD");
  click("AI 视觉回归");
  const send=screen.getByText("生成云测任务");
  fireEvent.click(send);
  expect(draft.mock.calls[0][0]).toContain("checkloop/visual.py");
  expect(draft.mock.calls[0][0]).not.toContain("--webrtc");
  click("实时串流"); click("WebRTC 视频"); fireEvent.click(send);
  for(const value of ["preview --webrtc", "--capture", "原始 PNG", "--require-kvm"]) expect(draft.mock.calls[1][0]).toContain(value);
  click("实时串流"); click("AI 视觉回归"); fireEvent.click(send);
  expect(draft.mock.calls[2][0]).not.toMatch(/--webrtc|--capture/);
});

test("导入串流成功记录不授予操作权限", async () => {
  render(<AppCloudPool onDraft={vi.fn()} onClose={vi.fn()} />);
  chooseFile(liveReport);
  await screen.findByText("串流首帧已核实");
  expect(screen.getByText("AI 目标断言通过")).toBeInTheDocument();
  expect(screen.getByText("会话正常结束")).toBeInTheDocument();
  expect(screen.queryByLabelText("手动触控")).toBeNull();
});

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
  await waitFor(() => expect(screen.queryByTestId("composer-plus-menu-content")).not.toBeInTheDocument());
  expect(await screen.findByTestId("composer-app-mode-tray", {}, {timeout:6000})).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.pointerDown(plus, { button: 0, pointerType: "mouse" });
  fireEvent.click(plus);
  fireEvent.click(await screen.findByTestId("composer-menu-app-tools"));
  fireEvent.click(await screen.findByText("云端设备池", {}, {timeout: 8000}));
  fireEvent.click(screen.getByRole("checkbox", { name: "Android AVD" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "鸿蒙专属设备" }));
  fireEvent.click(screen.getByRole("button", { name: "并发 2" }));
  fireEvent.change(screen.getByLabelText("验证目标（可选）"), { target: { value: "检查保存后重启" } });
  fireEvent.click(screen.getByText("生成云测任务"));
  await waitFor(() => expect(input.value).toContain("scripts/appkit/device_pool"));
  for (const item of ["现有工程", "检查保存后重启", "390×844", "并发上限 2", "专属模板", "只读",
    "accel=kvm", "--require-kvm", "禁止回退", "不得给日常会话容器提权", "须事先获准安装"]) {
    expect(input.value).toContain(item);
  }
  expect(send).not.toHaveBeenCalled();
}, 20000);

test("仅在双次检查一致且更换候选后展示视觉修复通过", async () => {
  render(<AppCloudPool onDraft={vi.fn()} onClose={vi.fn()} />);
  const hash=(i:number)=>i.toString(16).padStart(64,"0");
  const attempt=(i:number, ok:boolean)=>({
    sourceSha256:hash(10*i),apkSha256:hash(10*i+1),state:ok?"passed":"failed",
    samples:[2,3].map(j=>({batchSha256:hash(10*i+j),imageSha256:hash(20*i),
      checks:[{id:"button",pixels:100,changed:ok?0:10,maxBps:0,passed:ok}]}))
  });
  const data={schema:"clarvy.visual/1",specSha256:hash(1),referenceSha256:hash(2),
    state:"passed",attempts:[attempt(1,false),attempt(2,true)]};
  chooseFile(data);
  await screen.findByText("视觉修复复验通过");
  data.attempts[1].samples[1].checks[0].changed=1;
  chooseFile(data);
  await screen.findByRole("alert");
  expect(screen.queryByText("视觉修复复验通过")).toBeNull();
});

test("WebRTC 只读草稿区分实显、解码和节点耗时，低负载模式不要求 SDK 指标", () => {
  const video = poolBrief(["android-avd"], 1, "", true, "watch", true, true);
  for (const text of ["浏览器解码帧率", "实际显示帧率", "静态保活不算动态帧", "SDK 帧入队", "前台核验通过",
    "发送端取图", "不可相加", "不代表端到端延迟", "暂无数据"]) {
    expect(video).toContain(text);
  }
  expect(video).not.toMatch(/--capture|--allow-control|--plan|--explore/);
  expect(poolBrief(["android-avd"], 1, "", true, "watch", false, true)).not.toContain("发送端取图");
  expect(poolBrief(["android-avd"], 1, "", true, "watch", true, false)).not.toContain("发送端取图");
});

const interrupted = {
  ...cast("stream", "interaction"), state: "blocked", code: "stream_focus_lost", clean: false,
  cleanupIssue: "focus_process",
  checks: cast("stream", "interaction").checks.map(c => ({ ...c, passed: !["interaction", "cleanup"].includes(c.id) })),
};
const interruptedReport = { ...liveReport, state: "blocked", results: [interrupted] };

test("已串流后失焦且清理未确认，分开提示，不触发自动重试或申请权限", async () => {
  const draft = vi.fn();
  render(<AppCloudPool onDraft={draft} onClose={vi.fn()} />);
  chooseFile(interruptedReport);
  await screen.findByText(/无法确认目标应用仍在前台/);
  expect(screen.getByText("串流首帧已核实")).toBeVisible();
  expect(screen.getByText("会话异常结束")).toBeVisible();
  expect(screen.getByText("待核查：前台核验进程")).toBeVisible();
  expect(screen.getByText(/人工核查/)).toBeVisible();
  expect(draft).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("生成云测任务"));
  expect(draft.mock.calls[0][0]).not.toMatch(/前台核验进程|focus_process|stream_focus_lost/);
});

test("仅模拟器阻塞且明确未清理时显示白名单提示，未知内容不进入解析结果", () => {
  const report = (change: Record<string, unknown>) => read({ ...interruptedReport,
    state: change.state ?? interrupted.state, results: [{ ...interrupted, ...change }] });
  expect(report({ cleanupIssue: "sdk_reader" }).rows[0].cleanupHint).toBe("SDK 取帧进程");
  for (const change of [
    { clean: true }, { state: "failed" }, { kind: "web" }, { checks: [] },
    { checks: cast("stream", "interaction").checks },
    { cleanupIssue: "constructor" }, { cleanupIssue: ["private_listeners"] },
  ]) expect(report(change).rows[0].cleanupHint).toBeUndefined();
  expect(JSON.stringify(report({ cleanupIssue: "foreign-value" }))).not.toContain("foreign-value");
});
