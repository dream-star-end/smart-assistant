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
  expect(screen.getByText("已上线，待业务验证", { selector: "summary span" })).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(load.mock.calls[1]?.[2]).toBe(19);
  expect(screen.getByText("已上线，探针通过 · 等待本会话空闲", { selector: "summary span" })).toBeVisible();
  expect(document.querySelectorAll("li")).toHaveLength(2);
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
