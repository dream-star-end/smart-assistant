import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { AuthSession } from "../../lib/types";
import { readReleaseNotices } from "../../lib/api/releaseNotices";
import ReleaseNoticeCard from "./ReleaseNoticeCard";
vi.mock("../../lib/api/releaseNotices", () => ({ readReleaseNotices: vi.fn() }));
const auth = { snapshot: () => ({ epoch: 1 }) } as unknown as AuthSession;
const props = { auth, userId: "3", session: "original", agent: "main", project: "demo" };
const row = { revision: 19, id: "ls-1", recorded: "2026-12-13T05:14:09Z", policy: "verify" as const, phase: "satisfied", ticket: "OCV5-1239" };

afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });

test("busy session receives a separate card; ordered reconnect cannot roll it back", async () => {
  vi.useFakeTimers();
  const load = vi.mocked(readReleaseNotices);
  load.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row, revision: 21, phase: "busy" }, row]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  expect(screen.getByText("主服务已切换，待确认运行版本和业务效果", { selector: "summary span" })).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(load.mock.calls[1]?.[2]).toBe(19);
  expect(screen.getByText("主服务已切换 · 等待新版本生效或会话空闲", { selector: "summary span" })).toBeVisible();
  expect(document.querySelectorAll("li")).toHaveLength(2);
});

test("runtime wait and queued verification keep the master receipt time, without claiming delivery", async () => {
  vi.useFakeTimers();
  const busy = { ...row, phase: "busy", revision: 20, recorded: "2026-12-13T07:45:00Z" };
  vi.mocked(readReleaseNotices)
    .mockResolvedValueOnce([row, { ...busy, wait: "runtime_handoff" }])
    .mockResolvedValueOnce([{ ...busy, revision: 21, wait: "awaiting_start" }]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  const summary = document.querySelector("summary");
  expect(summary).toHaveTextContent("主服务已切换 · 等待运行环境切换，现有任务继续执行");
  expect(summary?.querySelector("time")).toHaveAttribute("datetime", row.recorded);
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(summary).toHaveTextContent("回调已排队，等待确认启动");
  expect(summary).not.toHaveTextContent(/已送达|验收完成/);
});

test("late response after account, project or session change never paints", async () => {
  const load = vi.mocked(readReleaseNotices);
  let late!: () => void;
  load.mockImplementationOnce(() => new Promise(resolve => { late = () => resolve([row]); })).mockResolvedValue([]);
  const ui = render(<ReleaseNoticeCard {...props} />);
  ui.rerender(<ReleaseNoticeCard {...props} userId="4" project="other" session="new" />);
  expect(load.mock.calls[0]?.[3].aborted).toBe(true);
  await act(async () => late());
  expect(ui.container).toBeEmptyDOMElement();
});

test("queue reasons and build never announce successful activation", async () => {
  vi.useFakeTimers();
  const load = vi.mocked(readReleaseNotices);
  load.mockResolvedValueOnce([{ ...row, phase: "blocked:host-budget" }])
    .mockResolvedValueOnce([{ ...row, revision: 20, phase: "train-started" }])
    .mockResolvedValueOnce([{ ...row, revision: 21 }, { ...row, revision: 22, phase: "accepted" }]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  expect(screen.getByText("等待宿主释放构建资源", { selector: "summary span" })).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(screen.getByText("正在构建和检查，尚未切换", { selector: "summary span" })).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(screen.getByText("主服务已切换 · 验收回调已送达", { selector: "summary span" })).toBeVisible();
  expect(document.body.textContent).not.toMatch(/验收完成|业务验证通过/);
});

test("older verification receipts cannot replace a newer blocked or deferred release", async () => {
  vi.useFakeTimers();
  const current = { ...row, id: "ls-2", ticket: "OCV5-1493" };
  vi.mocked(readReleaseNotices)
    .mockResolvedValueOnce([row, { ...current, revision: 20, phase: "train-deferred" },
      { ...row, revision: 21, phase: "accepted" }])
    .mockResolvedValueOnce([{ ...current, revision: 22, phase: "blocked:strict-journal" },
      { ...row, revision: 23, phase: "fallback" }]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  expect(screen.getByText("切换条件暂未满足，仍在队列中", { selector: "summary span" })).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(screen.getByText("等待账务记录核对完成", { selector: "summary span" })).toBeVisible();
  expect(document.querySelector("summary")?.textContent).toContain("OCV5-1493");
  expect(document.querySelectorAll("li")).toHaveLength(5);
});

test("an unresolved remote binding keeps the release queued even after a late callback", async () => {
  vi.useFakeTimers();
  vi.mocked(readReleaseNotices)
    .mockResolvedValueOnce([{ ...row, phase: "blocked:strict-binding" }, { ...row, revision: 20, phase: "accepted" }])
    .mockResolvedValueOnce([{ ...row, revision: 21, phase: "train-started" }]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  expect(screen.getByText("远端任务绑定待核实，发布仍在排队", { selector: "summary span" })).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(screen.getByText("正在构建和检查，尚未切换", { selector: "summary span" })).toBeVisible();
});

test.each([
  ["accepted", "会话已收到回调"],
  ["fallback", "会话未接单，转交工单中"],
])("a pending retry preserves the CI failure, then yields to %s", async (phase, label) => {
  vi.useFakeTimers();
  vi.mocked(readReleaseNotices)
    .mockResolvedValueOnce([{ ...row, phase: "ci-failed" }, { ...row, revision: 20, phase: "retry-pending" }])
    .mockResolvedValueOnce([{ ...row, revision: 21, phase }]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  const summary = document.querySelector("summary");
  expect(summary).toHaveTextContent("代码检查未通过 · 已安排重新通知会话");
  expect(summary).not.toHaveTextContent(/已收到|已送达|已切换/);
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(summary).toHaveTextContent("代码检查未通过 · " + label);
  expect(summary).not.toHaveTextContent("已安排重新通知会话");
  expect(screen.getByText("已安排重新通知会话", { selector: "li span" })).toBeInTheDocument();
});

test.each(["accepted", "retry-pending"])("a late CI alert %s cannot override a relock", async (phase) => {
  vi.mocked(readReleaseNotices).mockResolvedValueOnce([
    { ...row, phase: "ci-failed" }, { ...row, revision: 20, phase: "pr-automerge-relocked" },
    { ...row, revision: 21, phase },
  ]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  expect(screen.getByText("已更新待合并版本", { selector: "summary span" })).toBeVisible();
});

test("dual-slot recovery lock displays an explicit pause reason instead of host-budget or unverified", async () => {
  vi.mocked(readReleaseNotices).mockResolvedValueOnce([
    { ...row, revision: 20, phase: "blocked:recovery-lock" },
  ]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  expect(screen.getByText("发布队列因回滚保护锁暂停，待核验恢复", { selector: "summary span" })).toBeVisible();
});

const feature = {
  ...row, phase: "feature", revision: 20, feature: "预览", scope: "网页端", version: 4,
  generation: 3, seq: 1, code: "contained", activation: "active", acceptance: "unverified",
  source: "runtime",
} as const;

test("only current scoped withdrawals reach the headline; history and sibling scopes survive", async () => {
  vi.useFakeTimers();
  const off = { ...feature, revision: 21, seq: 2, activation: "disabled", source: "flag" } as const;
  const peer = { ...feature, revision: 22, scope: "桌面端" };
  vi.mocked(readReleaseNotices)
    .mockResolvedValueOnce([peer, off, row, feature, off, { ...row, revision: 23, phase: "accepted" }])
    .mockResolvedValueOnce([{ ...feature, revision: 24, version: 6, generation: 4, activation: "unverified" },
      { ...off, revision: 25 }]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  const summary = document.querySelector("summary");
  expect(summary).toHaveTextContent(/预览.*网页端.*第3代.*撤回.*开关/);
  expect(summary).not.toHaveTextContent(/桌面端.*撤回|验收通过|回调已送达/);
  expect(document.querySelectorAll("li")).toHaveLength(5);
  expect(document.querySelector("ol")).toHaveTextContent(/桌面端.*已激活/);
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(summary).toHaveTextContent(/范围.*网页端.*未核实/);
  expect(summary).not.toHaveTextContent("撤回");
  expect(document.querySelector("ol")).toHaveTextContent("撤回");
});

test.each([
  ["absent", "unverified", "代码覆盖已撤回"],
  ["contained", "reverted", "反向变更"],
  ["contained", "unverified", "激活与验收未核实"],
] as const)("scope text for %s %s is not a global verdict", async (code, activation, text) => {
  vi.mocked(readReleaseNotices).mockResolvedValueOnce([row, { ...feature, code, activation }]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  const title = document.querySelector("summary");
  expect(title).toHaveTextContent(text);
  expect(title).toHaveTextContent("网页端");
  expect(title).not.toHaveTextContent("验收通过");
});

test("a late feature withdrawal does not replace a newer ride", async () => {
  vi.mocked(readReleaseNotices).mockResolvedValueOnce([row, { ...row, id: "other", phase: "registered", revision: 20 },
    { ...feature, revision: 21, activation: "disabled" }]);
  await act(async () => { render(<ReleaseNoticeCard {...props} />); });
  expect(document.querySelector("summary")).toHaveTextContent("等待发布");
  expect(document.querySelector("ol")).toHaveTextContent("撤回");
});
