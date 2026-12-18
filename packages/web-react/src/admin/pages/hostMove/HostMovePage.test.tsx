import "@testing-library/jest-dom/vitest";
import type { HostMovePreflight } from "@openclaude/protocol/selfhostGovernance";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { getVisibleAdminGroups, getVisibleAdminPage, getSimpleAdminGroups } from "../../registry";
import { parseAdminHash } from "../../router";
import { ApiError } from "../../../lib/api/http";
import HostMovePage from "./index";

const inspect = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/api/governanceApi", () => ({ inspectHostMove: inspect }));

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

afterEach(() => {
  cleanup();
  inspect.mockReset();
  vi.restoreAllMocks();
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
