import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { SkillLearningItem } from "../../lib/api/skillLearning";
import { createMemoryAuthSession } from "../../lib/authSession";
import { MySkillsManageMenu } from "./SkillsWorkspaceDialogs";

const item: SkillLearningItem = {
  id: "activity-1",
  name: "月结复核",
  reason: "检索未命中后按原名找回",
  kind: "hint",
  status: "active",
  views: 4,
  issues: 2,
  verified: 1,
  unknown: 3,
};
const reply = (revision: number, enabled: boolean, items: SkillLearningItem[]) =>
  Response.json({ revision, enabled, items });

function setup() {
  const auth = createMemoryAuthSession(() => {}, "session-a");
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  render(
    <MySkillsManageMenu
      auth={auth}
      hasAskInChat={false}
      onAiAssist={vi.fn()}
      onOpenPublishNew={vi.fn()}
      onOpenCreate={vi.fn()}
      onOpenArchive={vi.fn()}
    />,
  );
  const open = async () => {
    fireEvent.pointerDown(screen.getByTestId("my-skills-manage-trigger"), {
      button: 0, ctrlKey: false, pointerType: "mouse",
    });
    const entry = await screen.findByTestId("skills-menu-learning");
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(entry);
  };
  return { auth, fetcher, open };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("打开个人管理项才读取；关闭保持记录，重开不会自动恢复暂停项", async () => {
  const { fetcher, open } = setup();
  const paused = { ...item, status: "paused" as const };
  fetcher.mockResolvedValueOnce(reply(3, true, [item]))
    .mockResolvedValueOnce(reply(4, false, [paused]))
    .mockResolvedValueOnce(reply(5, true, [paused]))
    .mockResolvedValueOnce(reply(6, true, [item]));
  await open();
  const toggle = await screen.findByRole("switch", { name: "允许本地学习" });
  expect(fetcher.mock.calls[0][0]).toBe("/api/skills/lifecycle/settings");
  expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({ Authorization: "Bearer session-a" });
  expect(screen.getByText("查读会话 4")).toBeVisible();
  expect(screen.getByText("已核实找回 1")).toBeVisible();
  expect(screen.getByText("结果未确认 3")).toBeVisible();
  fireEvent.click(toggle);
  expect(await screen.findByRole("button", { name: "恢复" })).toBeDisabled();
  expect(screen.getByText(item.name)).toBeVisible();
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.getByRole("button", { name: "恢复" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "恢复" }));
  expect(await screen.findByText("生效中")).toBeVisible();
  expect(fetcher.mock.calls.slice(1).map(([, opts]) => JSON.parse(String(opts?.body)))).toEqual([
    { action: "disable", revision: 3 },
    { action: "enable", revision: 4 },
    { action: "resume", revision: 5, id: item.id },
  ]);
});

test("改动只发一次，版本冲突只刷新，不重复提交", async () => {
  const { fetcher, open } = setup();
  let finish!: (response: Response) => void;
  fetcher.mockResolvedValueOnce(reply(6, true, [item]))
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(reply(7, false, []));
  await open();
  const pause = await screen.findByRole("button", { name: "暂停" });
  fireEvent.click(pause);
  fireEvent.click(pause);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1][1]).toMatchObject({
    method: "POST",
    headers: { "content-type": "application/json" },
  });
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ action: "pause", revision: 6, id: item.id });
  finish(Response.json({ error: "conflict" }, { status: 409 }));
  expect(await screen.findByText("记录已有更新，请刷新后再操作。")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  expect(await screen.findByText("暂无学习记录。")).toBeVisible();
  expect(fetcher.mock.calls.filter(([, opts]) => opts?.method === "POST")).toHaveLength(1);
});

test("撤销候选和清空记录分开确认；清空不改变开关", async () => {
  const { fetcher, open } = setup();
  const observed = { ...item, name: "待核对", id: "second", status: "observed" as const };
  fetcher.mockResolvedValueOnce(reply(7, false, [{ ...item, status: "candidate" }, observed]))
    .mockResolvedValueOnce(reply(8, false, [observed]))
    .mockResolvedValueOnce(reply(9, false, []));
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "撤销" }));
  expect(fetcher).toHaveBeenCalledTimes(1);
  fireEvent.click(await screen.findByRole("button", { name: "确认撤销" }));
  await waitFor(() => expect(screen.queryByText(item.name)).not.toBeInTheDocument());
  expect(screen.getByText(observed.name)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "清空记录" }));
  expect(fetcher).toHaveBeenCalledTimes(2);
  fireEvent.click(await screen.findByRole("button", { name: "确认清空" }));
  expect(await screen.findByText("暂无学习记录。")).toBeVisible();
  expect(screen.getByRole("switch")).not.toBeChecked();
  expect(fetcher.mock.calls.slice(1).map(([, opts]) => JSON.parse(String(opts?.body)))).toEqual([
    { action: "revert", id: item.id, revision: 7 },
    { action: "clear", revision: 8 },
  ]);
});

test("异常和版本冲突暂停后只能撤销，不能误点恢复", async () => {
  const { fetcher, open } = setup();
  fetcher.mockResolvedValueOnce(reply(9, true, [{ ...item, status: "paused", locked: true }]));
  await open();
  expect(await screen.findByText("已暂停")).toBeVisible();
  expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "撤销" })).toBeEnabled();
});

test("切换账号后卸载并丢弃旧响应", async () => {
  const { fetcher, auth, open } = setup();
  let finish!: (response: Response) => void;
  fetcher.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await open();
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  act(() => { auth.beginIdentity(); });
  expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => { finish(reply(1, true, [item])); });
  expect(screen.queryByText(item.name)).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("旧网关未支持时不展示伪造状态或启用开关", async () => {
  const { fetcher, open } = setup();
  fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await open();
  expect(await screen.findByText(/当前版本暂不支持技能学习/)).toBeVisible();
  expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
