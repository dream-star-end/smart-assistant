import { afterEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import {
  deviceRequests,
  extractDeviceReceipts,
  getAppDevicePreviewOpenState,
  getSessionWatermark,
  resetDevicePreviewStoreForTests,
  setAppDevicePreviewOpenState,
  stripDeviceReceiptLines,
  subscribeAppDevicePreviewState,
  subscribeAppDevicePreviewToggle,
  toggleAppDevicePreview,
} from "./appDeviceRequests";

afterEach(() => {
  resetDevicePreviewStoreForTests();
});

const digest = "a".repeat(64);
const line = "【设备预览：鸿蒙#" + digest + "】";
const initial = { since: 2 };
const row: ChatMessage = { id: "p", role: "assistant", ts: 5, text: line };
const tool: ChatMessage = {
  ...row,
  role: "tool",
  toolName: "Bash",
  inputJson: { command: 'python3 -I -B "$K/native_preview.py" --platform harmony --root "$PROJECT"' },
  error: false,
  _completed: true,
  output: "CLARVY_PREVIEW_V1 harmony " + digest,
};
const expected = [{ id: row.id, platform: "harmony", projectDigest: digest }];

test("only a complete standalone receipt outside examples suggests a project", () => {
  expect(deviceRequests([row], initial)).toEqual(expected);
  expect(deviceRequests([row], initial, row.id)).toEqual([]);
  expect(deviceRequests([{ ...row, text: "已构建\n" + line + "\r\n" }], initial, row.id)).toEqual(expected);
  for (const text of ["~~~\n" + line + "\n~~~", ">>> " + line, line + "。", "说明\n【设备预览：鸿蒙】"]) {
    expect(deviceRequests([{ ...row, text }], initial)).toEqual([]);
  }
  expect(deviceRequests([row, { ...row, role: "user" }], initial)).toEqual([]);
  expect(deviceRequests([{ ...row, _timelineRecord: true }], initial)).toEqual([]);
  // When returning to a session after a background build, timeline rows newer than the watermark are accepted.
  expect(deviceRequests([{ ...row, _timelineRecord: true }], initial, undefined, { includeTimeline: true })).toEqual(
    expected,
  );
  // Historical timeline rows older than the watermark are still ignored.
  expect(
    deviceRequests([{ ...row, ts: 1, _timelineRecord: true }], initial, undefined, { includeTimeline: true }),
  ).toEqual([]);
});

test("only successful live CLI calls can suggest an artifact, never the fixed demo", () => {
  expect(deviceRequests([tool], initial)).toEqual(expected);
  expect(
    deviceRequests(
      [
        {
          ...tool,
          toolName: "exec_command",
          inputJson: {
            cmd: "python3 -I -B /run/oc/platform/appkit-skills/current/coding-suite/scripts/appkit/native_preview.py --platform harmony --root ./app",
          },
        },
      ],
      initial,
    ),
  ).toEqual(expected);
  for (const patch of [
    { error: true },
    { _completed: false },
    { cancelled: true },
    { _source: "server" as const },
    { inputJson: { command: 'echo python3 "$K/native_preview.py" --platform harmony --root ./app' } },
    { toolName: "Read" },
    { inputJson: { command: 'python3 "$K/native_preview.py" --platform android --root ./app' } },
    { inputJson: { command: 'python3 "$K/native_preview.py" --capabilities' } },
    { output: "【设备预览：鸿蒙】" },
    { output: line },
    { output: "CLARVY_PREVIEW_V1 ios " + digest },
  ]) {
    expect(deviceRequests([{ ...tool, ...patch }], initial)).toEqual([]);
  }
});

test("extractDeviceReceipts and stripDeviceReceiptLines handle receipts outside code fences", () => {
  const androidDigest = "b".repeat(64);
  const fencedDigest = "c".repeat(64);
  const text = [
    line,
    `【设备预览：Android#${androidDigest}】`,
    "",
    "构建完成，请在右侧体验。",
    "```text",
    `【设备预览：鸿蒙#${fencedDigest}】`,
    "```",
  ].join("\n");

  expect(extractDeviceReceipts(text)).toEqual([
    { platform: "harmony", projectDigest: digest },
    { platform: "android", projectDigest: androidDigest },
  ]);
  expect(stripDeviceReceiptLines(text)).toBe(
    ["构建完成，请在右侧体验。", "```text", `【设备预览：鸿蒙#${fencedDigest}】`, "```"].join("\n"),
  );
  expect(extractDeviceReceipts("【设备预览：鸿蒙】\n正文")).toEqual([{ platform: "harmony" }]);
  expect(stripDeviceReceiptLines("【设备预览：鸿蒙】\n\n正文")).toBe("正文");
});

test("session watermark persists across session switches", () => {
  const w1 = getSessionWatermark("s-a", [{ id: "old-1", role: "assistant", text: "hi", ts: 100 }]);
  const w2 = getSessionWatermark("s-a", [
    { id: "old-1", role: "assistant", text: "hi", ts: 100 },
    { id: "new-2", role: "assistant", text: line, ts: Date.now() + 1000 },
  ]);
  expect(w2).toBe(w1);
  expect(w2.id).toBe("old-1");
});

test("toggleAppDevicePreview and open-state store notify subscribers accurately per session", () => {
  const toggled: Array<string | undefined> = [];
  const stateListener = vi.fn();
  const unsubToggle = subscribeAppDevicePreviewToggle((sid) => toggled.push(sid));
  const unsubState = subscribeAppDevicePreviewState(stateListener);

  expect(getAppDevicePreviewOpenState()).toBe(false);
  expect(getAppDevicePreviewOpenState("s-1")).toBe(false);

  toggleAppDevicePreview("s-1");
  toggleAppDevicePreview();
  expect(toggled).toEqual(["s-1", undefined]);

  setAppDevicePreviewOpenState("s-1", true);
  expect(getAppDevicePreviewOpenState("s-1")).toBe(true);
  expect(getAppDevicePreviewOpenState("s-2")).toBe(false);
  expect(getAppDevicePreviewOpenState()).toBe(true);
  expect(stateListener).toHaveBeenCalledTimes(1);

  // Duplicate state write is a no-op for subscriber notifications
  setAppDevicePreviewOpenState("s-1", true);
  expect(stateListener).toHaveBeenCalledTimes(1);

  setAppDevicePreviewOpenState("s-1", false);
  expect(getAppDevicePreviewOpenState("s-1")).toBe(false);
  expect(getAppDevicePreviewOpenState()).toBe(false);
  expect(stateListener).toHaveBeenCalledTimes(2);

  unsubToggle();
  unsubState();
});
