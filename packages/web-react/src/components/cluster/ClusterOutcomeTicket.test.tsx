// @vitest-environment jsdom
import type { ClusterOutcome } from "@openclaude/protocol/browser";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import { type Project, type Ticket, taskboardApi } from "../../lib/taskboard";
import * as features from "../../lib/taskboardFeature";
import { ClusterOutcomeTicket } from "./ClusterOutcomeTicket";

const outcome: ClusterOutcome = {
  id: "evt-1",
  version: 2,
  topic: "disk",
  title: "存储告警",
  summary: "占用上涨",
  nextStep: "确认回收范围",
  evidence: "检查记录 A",
  state: "following",
  kind: "alert",
  ownerNodeId: "ops",
  nodeIds: ["ops"],
  latestNodeId: "ops",
  latestRunId: "run-7",
  firstAt: 1,
  updatedAt: 10,
  count: 3,
  merged: 1,
  history: [],
};
const project: Project = {
  id: "project",
  key: "OPS",
  name: "运维",
  description: null,
  workspace: null,
  labels: [],
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};
const created = { ok: true, ticket: { identifier: "OPS-23", status: "backlog" } as Ticket };
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
function setup() {
  const auth = createMemoryAuthSession(() => {}, "fixture");
  const onLink = vi.fn(async (_value: string) => true);
  const list = vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([project]);
  const post = vi.spyOn(taskboardApi, "createTicket").mockResolvedValue(created);
  const props = { auth, onLink, outcome };
  return { ...render(<ClusterOutcomeTicket {...props} />), props, list, post, onLink, auth };
}

beforeEach(() => {
  vi.spyOn(features, "isTaskboardEnabled").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("requires an explicit project and editable draft confirmation before creating only a backlog task", async () => {
  const { auth, list, post, onLink } = setup();
  expect(list).not.toHaveBeenCalled();
  list.mockResolvedValue([
    project,
    { ...project, id: "other", key: "DEV", name: "研发" },
    { ...project, id: "old", name: "已归档", archivedAt: 5 },
  ]);
  click("创建任务");
  const select = await screen.findByLabelText("所属项目");
  expect(select).toHaveValue("");
  expect(screen.queryByText(/已归档/)).toBeNull();
  expect(button("创建并关联")).toBeDisabled();
  expect(screen.getByLabelText("任务标题")).toHaveValue(outcome.title);
  expect(screen.getByLabelText("影响与证据")).toHaveValue(
    "占用上涨\n检查记录 A\n下一步：确认回收范围",
  );
  fireEvent.change(select, { target: { value: "other" } });
  fireEvent.change(screen.getByLabelText("任务标题"), { target: { value: "核查磁盘" } });
  fireEvent.change(screen.getByLabelText("验收要求"), { target: { value: "附复验截图" } });
  expect(post).not.toHaveBeenCalled();
  const submit = button("创建并关联");
  act(() => {
    fireEvent.click(submit);
    fireEvent.click(submit);
  });
  await waitFor(() => expect(onLink).toHaveBeenCalledWith("OPS-23"));
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(auth, {
    projectId: "other",
    type: "chore",
    title: "核查磁盘",
    status: "backlog",
    body: expect.stringMatching(/占用上涨[\s\S]*附复验截图[\s\S]*disk[\s\S]*run-7/),
  });
});

it("preserves the assigned number after failed linking and sheet reopen, then retries only linking", async () => {
  const { props, post, onLink, unmount } = setup();
  onLink.mockResolvedValueOnce(false);
  click("创建任务");
  await screen.findByLabelText("所属项目");
  click("创建并关联");
  await screen.findByText(/已创建 OPS-23 · 待关联/);
  unmount();
  render(<ClusterOutcomeTicket {...props} outcome={{ ...outcome, version: 3 }} />);
  expect(screen.queryByRole("button", { name: "创建任务" })).toBeNull();
  click("重试关联");
  await waitFor(() => expect(onLink).toHaveBeenCalledTimes(2));
  expect(onLink.mock.calls).toEqual([["OPS-23"], ["OPS-23"]]);
  expect(post).toHaveBeenCalledTimes(1);
});

it("an uncertain create result never resends; the user can bind the recovered number", async () => {
  const { post, onLink } = setup();
  post.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
  click("创建任务");
  await screen.findByLabelText("所属项目");
  click("创建并关联");
  await screen.findByText(/创建结果未确认/);
  expect(onLink).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "创建并关联" })).toBeNull();
  fireEvent.change(screen.getByLabelText("任务编号"), { target: { value: " OPS-37 " } });
  click("确认关联");
  await waitFor(() => expect(onLink).toHaveBeenCalledWith("OPS-37"));
  expect(post).toHaveBeenCalledTimes(1);
});

it("fences late creation against account changes, including a new epoch on the same auth object", async () => {
  const { auth, onLink, post } = setup();
  let complete!: (value: typeof created) => void;
  post.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  click("创建任务");
  await screen.findByLabelText("所属项目");
  click("创建并关联");
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  act(() => {
    auth.commitToken(auth.beginIdentity(), "another-fixture");
  });
  await act(async () => complete(created));
  expect(onLink).not.toHaveBeenCalled();
  expect(screen.queryByText(/OPS-23/)).toBeNull();
  expect(button("创建任务")).toBeEnabled();
});

it("fences a stale draft, supports linking existing tasks, and honors the board gate", async () => {
  const { post, props, onLink, rerender } = setup();
  click("创建任务");
  await screen.findByLabelText("所属项目");
  rerender(<ClusterOutcomeTicket {...props} outcome={{ ...outcome, version: 3 }} />);
  expect(screen.getByText(/事件已有更新/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "创建并关联" })).toBeNull();
  click("取消");
  click("关联已有任务");
  fireEvent.change(screen.getByLabelText("任务编号"), { target: { value: "../bad" } });
  expect(button("确认关联")).toBeDisabled();
  fireEvent.change(screen.getByLabelText("任务编号"), { target: { value: "OPS-80" } });
  click("确认关联");
  await waitFor(() => expect(onLink).toHaveBeenCalledWith("OPS-80"));
  expect(post).not.toHaveBeenCalled();
  vi.mocked(features.isTaskboardEnabled).mockReturnValue(false);
  rerender(<ClusterOutcomeTicket {...props} />);
  expect(screen.queryByRole("button")).toBeNull();
});

it("a pending POST remains guarded across detail reopen; its late result never invokes a stale onLink", async () => {
  const { props, post, onLink, unmount } = setup();
  let complete!: (value: typeof created) => void;
  post.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  click("创建任务");
  await screen.findByLabelText("所属项目");
  click("创建并关联");
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  unmount();
  const fresh = vi.fn(async () => true);
  render(<ClusterOutcomeTicket {...props} onLink={fresh} />);
  expect(screen.getByText(/正在创建任务/)).toBeVisible();
  await act(async () => complete(created));
  expect(onLink).not.toHaveBeenCalled();
  expect(fresh).not.toHaveBeenCalled();
  click("重试关联");
  await waitFor(() => expect(fresh).toHaveBeenCalledWith("OPS-23"));
  expect(post).toHaveBeenCalledTimes(1);
});

it("ignores archived projects, allows read retries, and never posts without a valid project", async () => {
  const { list, post } = setup();
  list
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce([{ ...project, archivedAt: 1 }]);
  click("创建任务");
  await screen.findByText(/未能读取项目/);
  click("重新载入");
  await screen.findByText(/请先在任务面板创建项目/);
  expect(screen.queryByRole("button", { name: "创建并关联" })).toBeNull();
  expect(post).not.toHaveBeenCalled();
});
