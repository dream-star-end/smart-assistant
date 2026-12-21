import { expect, test } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { deviceRequests } from "./appDeviceRequests";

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
});

test("only successful live CLI calls can suggest an artifact, never the fixed demo", () => {
  expect(deviceRequests([tool], initial)).toEqual(expected);
  expect(deviceRequests([{ ...tool, toolName: "exec_command", inputJson: {
    cmd: "python3 -I -B /run/oc/platform/appkit-skills/current/coding-suite/scripts/appkit/native_preview.py --platform harmony --root ./app",
  } }], initial)).toEqual(expected);
  for (const patch of [
    { error: true }, { _completed: false }, { cancelled: true }, { _source: "server" as const },
    { inputJson: { command: 'echo python3 "$K/native_preview.py" --platform harmony --root ./app' } }, { toolName: "Read" },
    { inputJson: { command: 'python3 "$K/native_preview.py" --platform android --root ./app' } },
    { inputJson: { command: 'python3 "$K/native_preview.py" --capabilities' } },
    { output: "【设备预览：鸿蒙】" }, { output: line }, { output: "CLARVY_PREVIEW_V1 ios " + digest },
  ]) expect(deviceRequests([{ ...tool, ...patch }], initial)).toEqual([]);
});
