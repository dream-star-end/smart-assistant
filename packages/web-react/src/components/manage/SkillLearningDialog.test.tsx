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
const reply = (revision: number, enabled: boolean, items: SkillLearningItem[], autoMaintain?: boolean) =>
  Response.json({ revision, enabled, items, autoMaintain });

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
  expect(screen.queryByRole("switch", { name: "自动创建和维护个人技能" })).not.toBeInTheDocument();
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

test("个人版只有一个技能学习开关，初始状态以服务端为准，关闭与重开无需第二次操作", async () => {
  const { fetcher, open } = setup();
  const unified = (revision: number, enabled: boolean) =>
    Response.json({ revision, enabled, autoMaintain: enabled, unified: true, items: [] });
  fetcher.mockResolvedValueOnce(unified(0, true))
    .mockResolvedValueOnce(unified(1, false))
    .mockResolvedValueOnce(unified(2, true));
  await open();
  const learning = await screen.findByRole("switch", { name: "技能学习" });
  expect(learning).toBeChecked();
  expect(screen.getByText(/默认开启.*自动保存为个人技能/)).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(1);
  for (const checked of [false, true]) {
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    fireEvent.click(learning);
    await waitFor(() => expect(learning).toHaveAttribute("aria-checked", String(checked)));
  }
  expect(screen.getAllByRole("switch")).toHaveLength(1);
  expect(fetcher.mock.calls.slice(1).map(([, opts]) => JSON.parse(String(opts?.body)))).toEqual([
    { action: "disable", revision: 0 }, { action: "enable", revision: 1 },
  ]);
});

test("个人版尊重已关闭状态，响应中的学习与维护状态冲突时不宣称开启", async () => {
  const { fetcher, open } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ revision: 7, enabled: false, autoMaintain: false, unified: true, items: [] }))
    .mockResolvedValueOnce(Response.json({ revision: 8, enabled: true, autoMaintain: false, unified: true, items: [] }));
  await open();
  const learning = await screen.findByRole("switch", { name: "技能学习" });
  expect(learning).not.toBeChecked();
  fireEvent.click(learning);
  expect(await screen.findByText(/暂时无法确认更改结果/)).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test("旧网关保留独立的自动维护选项，关闭学习后重开也不恢复授权", async () => {
  const { fetcher, open } = setup();
  const name = "自动创建和维护个人技能";
  fetcher.mockResolvedValueOnce(reply(1, false, []))
    .mockResolvedValueOnce(reply(2, true, [], false))
    .mockResolvedValueOnce(reply(3, true, [], true))
    .mockResolvedValueOnce(reply(4, true, [], false))
    .mockResolvedValueOnce(reply(5, true, [], true))
    .mockResolvedValueOnce(reply(6, false, []))
    .mockResolvedValueOnce(reply(7, true, [], false));
  await open();
  const learning = await screen.findByRole("switch", { name: "允许本地学习" });
  expect(screen.queryByRole("switch", { name })).not.toBeInTheDocument();
  fireEvent.click(learning);
  const auto = await screen.findByRole("switch", { name });
  expect(auto).not.toBeChecked();
  expect(screen.getByText(/不会覆盖你手写的内容/)).toBeVisible();
  expect(screen.queryByText(/不改原文/)).not.toBeInTheDocument();
  for (const checked of [true, false, true]) {
    fireEvent.click(auto);
    await waitFor(() => expect(auto).toHaveAttribute("aria-checked", String(checked)));
    expect(learning).toBeChecked();
  }
  fireEvent.click(learning);
  await waitFor(() => expect(screen.queryByRole("switch", { name })).not.toBeInTheDocument());
  fireEvent.click(learning);
  expect(await screen.findByRole("switch", { name })).not.toBeChecked();
  expect(fetcher.mock.calls.slice(1).map(([, opts]) => JSON.parse(String(opts?.body)))).toEqual([
    { action: "enable", revision: 1 }, { action: "enable-auto", revision: 2 },
    { action: "disable-auto", revision: 3 }, { action: "enable-auto", revision: 4 },
    { action: "disable", revision: 5 }, { action: "enable", revision: 6 },
  ]);
});

test("启用自动维护却收到旧版无授权字段回应时，不宣称已开启或重试", async () => {
  const { fetcher, open } = setup();
  fetcher.mockResolvedValueOnce(reply(4, true, [], false)).mockResolvedValueOnce(reply(5, true, []));
  await open();
  fireEvent.click(await screen.findByRole("switch", { name: "自动创建和维护个人技能" }));
  expect(await screen.findByText(/暂时无法确认更改结果/)).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(2);
});
