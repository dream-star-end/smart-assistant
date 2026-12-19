import "@testing-library/jest-dom/vitest";
import type { HostMoveDrill, HostMovePreflight } from "@openclaude/protocol/selfhostGovernance";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getVisibleAdminGroups, getVisibleAdminPage, getSimpleAdminGroups } from "../../registry";
import { parseAdminHash } from "../../router";
import { ApiError } from "../../../lib/api/http";
import HostMovePage from "./index";

const inspect = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
const start = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/api/governanceApi", () => ({
  inspectHostMove: inspect, getHostMoveDrill: read, startHostMoveDrill: start,
}));

const ok = {
  result: "ok", fresh: true, passed: true, lastOkAt: "2026-12-18T10:01:20Z", receiptPresent: false,
} as const;
const report: HostMovePreflight = {
  domain: "oc-v5-source-preflight/v1", capturedAt: ok.lastOkAt, release: "7".repeat(40), scopeDigest: "b".repeat(64),
  issues: ["full", "full_receipt"], canCutover: false, databaseBytes: 2 ** 30, otherDatabases: 3,
  commercialBackupTimerActive: true, neverInstalled: 4, dockerFreeGiB: 11.5, localSqliteCandidates: 6,
  volumes: { installedUsers: 3, expected: 15, observed: 15, noActiveContainer: 2, excludedDeleted: 1, issues: {} },
  backup: { core: ok, coreOffsite: ok, full: { ...ok, result: "skipped_over_cap", passed: false, fresh: false } },
  logicalWal: false, identityGaps: 1,
  requires: ["dependencies", "registered_target", "isolated_restore", "single_writer_fence", "owner_approval"],
};

const idle: HostMoveDrill = {
  domain: "oc-v5-drill/v1", release: report.release, configured: true, synthetic: true, canCutover: false,
  state: "idle", phase: "none", runId: null, runRelease: null, updatedAt: null, reason: null, evidence: null,
  capacity: null,
};
const running: HostMoveDrill = {
  ...idle, state: "running", phase: "restore", runId: "b".repeat(32), runRelease: idle.release, updatedAt: ok.lastOkAt,
};
const passed: HostMoveDrill = {
  ...running, state: "passed", phase: "complete",
  evidence: {
    profiles: 2, cases: 4, volumes: 10, missed: 3, peakMiB: 512, peakTasks: 17,
    oom: 0, servicesStable: true, cleaned: true, sha256: "a".repeat(64),
  },
  capacity: {
    measuredAt: ok.lastOkAt, capBytes: 9_500_000_000, usedBytes: 8_113_000_000,
    coexistBytes: 16_144_000_000, shortfallBytes: 6_644_000_000,
  },
};
const action = () => screen.getByRole("button", { name: "一键隔离演练" });
const refresh = () => screen.getByRole("button", { name: "刷新状态" });

beforeEach(() => {
  read.mockResolvedValue(idle);
});

afterEach(() => {
  cleanup();
  inspect.mockReset();
  read.mockReset();
  start.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("navigation, quick search routes and deep links require the selfhost owner probe", () => {
  for (const enabled of [false, true]) {
    const opts = { selfhostGovernance: enabled };
    const expected = enabled ? "hostMove" : "dashboard";
    expect(parseAdminHash("#tab=hostMove", opts).tab).toBe(expected);
    expect(getVisibleAdminPage("hostMove", opts).key).toBe(expected);
    for (const groups of [getVisibleAdminGroups(opts), getSimpleAdminGroups(opts)]) {
      expect(groups.flatMap((g) => g.pages).filter((p) => p.key === "hostMove")).toHaveLength(enabled ? 1 : 0);
    }
  }
});

test("only explicit action inspects; stale report disappears if a new request fails", async () => {
  inspect.mockResolvedValueOnce(report).mockRejectedValueOnce(new ApiError({ status: 429, message: "internal" }));
  render(<HostMovePage />);
  expect(inspect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "一键预检" }));
  expect(await screen.findByText("源机有 2 项待处理")).toBeVisible();
  expect(screen.getByText("15 / 15")).toBeVisible();
  expect(screen.getByText(/2 户无活动容器/)).toBeVisible();
  expect(screen.getByText(/保留旧副本/)).toBeVisible();
  expect(screen.getByText(/精简备份不能替代全库/)).toBeVisible();
  expect(screen.getByText(/商业版备份调度/)).toBeVisible();
  expect(screen.getByText(/不满足快速复制条件/)).toBeVisible();
  expect(screen.getByRole("button", { name: "下载脱敏报告" })).toBeEnabled();
  expect(inspect).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("5 秒");
  expect(screen.queryByText(/下载脱敏报告|internal|15 \/ 15/)).toBeNull();
});

test("even a clean source is not permission to activate", async () => {
  inspect.mockResolvedValueOnce({ ...report, issues: [], backup: { ...report.backup, full: { ...ok, receiptPresent: true } } });
  render(<HostMovePage />);
  fireEvent.click(screen.getByRole("button", { name: "一键预检" }));
  expect(await screen.findByText(/这不是接管许可/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /启动|接管|切换|授权/ })).toBeNull();
});

test("no duplicate work, and unmount aborts the pending request", () => {
  inspect.mockReturnValue(new Promise(() => {}));
  const page = render(<HostMovePage />);
  fireEvent.click(screen.getByRole("button", { name: "一键预检" }));
  const busy = screen.getByRole("button", { name: "正在检查" });
  expect(busy).toBeDisabled();
  fireEvent.click(busy);
  expect(inspect).toHaveBeenCalledTimes(1);
  const signal = inspect.mock.calls[0]![1] as AbortSignal;
  expect(signal.aborted).toBe(false);
  page.unmount();
  expect(signal.aborted).toBe(true);
});

test("drill reads status only on mount, submits once and refreshes without resubmitting", async () => {
  start.mockResolvedValueOnce(running);
  render(<HostMovePage />);
  expect(await screen.findByText("待演练")).toBeVisible();
  expect(start).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
  fireEvent.click(action());
  expect(action()).toBeDisabled();
  expect(refresh()).toBeDisabled();
  fireEvent.click(action());
  expect(await screen.findByText("演练中")).toBeVisible();
  expect(action()).toBeDisabled();
  expect(screen.getByText(/正在恢复与核对/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /下载演练/ })).toBeNull();
  read.mockResolvedValueOnce(passed);
  fireEvent.click(refresh());
  expect(await screen.findByText("合成演练通过")).toBeVisible();
  expect(screen.getByText(/两版各检出 3 次漏触发/)).toBeVisible();
  expect(screen.getByText(/还缺 6.644 GB/)).toBeVisible();
  expect(screen.getByRole("button", { name: "下载演练报告" })).toBeEnabled();
  expect(read).toHaveBeenCalledTimes(2);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start.mock.calls[0]).toHaveLength(2);
  expect(start.mock.calls[0]![1]).toBeInstanceOf(AbortSignal);
});

test("an unpaired host or a response that permits cutover cannot enable the drill", async () => {
  read.mockResolvedValueOnce({ ...idle, configured: false, state: "unconfigured" })
    .mockResolvedValueOnce({ ...passed, canCutover: true });
  render(<HostMovePage />);
  expect(await screen.findByText("未配置")).toBeVisible();
  expect(action()).toBeDisabled();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(refresh());
  expect(await screen.findByRole("alert")).toHaveTextContent("无法读取");
  expect(action()).toBeDisabled();
  expect(screen.queryByText("合成演练通过")).toBeNull();
  expect(start).not.toHaveBeenCalled();
});

test("older release is historical, a duplicate run is explicit, and failed refresh removes stale evidence", async () => {
  const old = { ...passed, runRelease: "a".repeat(40) };
  read.mockResolvedValueOnce(old).mockRejectedValueOnce(new Error("private diagnostic"));
  start.mockResolvedValueOnce(old);
  render(<HostMovePage />);
  expect(await screen.findByText("历史记录")).toBeVisible();
  expect(screen.queryByText("合成演练通过")).toBeNull();
  expect(screen.getByText(/不能验证当前版本/)).toBeVisible();
  expect(screen.getByRole("button", { name: "下载历史演练报告" })).toBeEnabled();
  fireEvent.click(action());
  expect(await screen.findByText(/未重复启动/)).toBeVisible();
  fireEvent.click(refresh());
  expect(await screen.findByRole("alert")).toHaveTextContent("无法读取");
  expect(screen.queryByText(/历史演练报告|6.644 GB|private diagnostic/)).toBeNull();
  expect(action()).toBeDisabled();
});

test("lost submission response requires a read before another attempt, and unmount aborts", async () => {
  start.mockRejectedValueOnce(new Error("private diagnostic"));
  render(<HostMovePage />);
  await screen.findByText("待演练");
  fireEvent.click(action());
  expect(await screen.findByRole("alert")).toHaveTextContent("先刷新状态");
  expect(action()).toBeDisabled();
  read.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(refresh());
  const signal = read.mock.calls[1]![1] as AbortSignal;
  expect(signal.aborted).toBe(false);
  cleanup();
  expect(signal.aborted).toBe(true);
  expect(start).toHaveBeenCalledTimes(1);
});

test("only an explicit download exports the allow-listed drill report, never diagnostic fields", async () => {
  read.mockResolvedValueOnce({ ...passed, target: "sensitive", evidence: { ...passed.evidence, command: "private" } });
  const make = vi.fn((_blob: Blob) => "blob:drill");
  const revoke = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: make, revokeObjectURL: revoke }));
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  render(<HostMovePage />);
  const button = await screen.findByRole("button", { name: "下载演练报告" });
  expect(make).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(click).toHaveBeenCalledTimes(1);
  const reader = new FileReader();
  reader.readAsText(make.mock.calls[0]![0]);
  await waitFor(() => expect(reader.readyState).toBe(FileReader.DONE));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:drill"), { timeout: 2500 });
  expect(JSON.parse(String(reader.result))).toEqual(passed);
  expect(start).not.toHaveBeenCalled();
});
