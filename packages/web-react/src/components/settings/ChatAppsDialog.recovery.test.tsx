import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENT } from "../../lib/agents";
import { chatAppsApi, type AppBinding, type Step } from "../../lib/api/chatApps";
import type { AuthSession } from "../../lib/types";
import { quietUntil } from "./chatAppStatus";
import ChatAppsDialog from "./ChatAppsDialog";

const auth = { snapshot: () => ({ epoch: 3 }) } as AuthSession;
const row: AppBinding = {
  platform: "feishu", revision: "one", agent: "main", model: "old",
  verified: true, state: "online", group: true, notify: true,
};
const open = () => render(<ChatAppsDialog embedded auth={auth} model="current" agents={[DEFAULT_AGENT]} />);
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("手动连接失败只清空密钥，保留应用 ID 在当前表单，离开即忘", async () => {
  vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [] });
  vi.spyOn(chatAppsApi, "change").mockRejectedValue(new Error("offline"));
  open();
  fireEvent.click(await screen.findByRole("button", { name: "连接钉钉" }));
  fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "fixture" } });
  fireEvent.change(screen.getByLabelText("Client Secret"), { target: { value: "test-only" } });
  click("连接并验证");
  expect(await screen.findByRole("alert")).toHaveTextContent("未能连接");
  expect(screen.getByLabelText("Client ID")).toHaveValue("fixture");
  expect(screen.getByLabelText("Client Secret")).toHaveValue("");
  click("返回消息渠道");
  click("连接钉钉");
  expect(screen.getByLabelText("Client ID")).toHaveValue("");
});

async function scan() {
  vi.useFakeTimers();
  const list = vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [] });
  const op = vi.spyOn(chatAppsApi, "change").mockResolvedValueOnce({
    status: "scan", id: "fixture", url: "https://liteapp.weixin.qq.com/q/fixture",
    interval: 2000, expires: Date.now() + 60000,
  });
  await act(async () => { open(); });
  await act(async () => { click("连接微信"); });
  await act(async () => { click("获取微信二维码"); });
  expect(screen.getByAltText("微信授权二维码")).toBeVisible();
  return { op, list };
}

it("一次故障保留同一码，隐藏暂停，切回与网络恢复合为一次查询，配对无需重扫", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const { op, list } = await scan();
  const src = screen.getByAltText("微信授权二维码").getAttribute("src");
  let done!: (value: Step) => void;
  op.mockRejectedValueOnce(new Error("offline")).mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
  await advance(2000);
  expect(screen.getByText(/无需重新扫码/)).toBeVisible();
  expect(screen.getByAltText("微信授权二维码")).toHaveAttribute("src", src);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await advance(12000);
  expect(op).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("visible");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
  });
  expect(op.mock.calls.map((c) => c[2])).toEqual(["scan", "poll", "poll"]);
  expect(op.mock.calls[2]?.[3]).toEqual({ id: "fixture" });
  list.mockResolvedValue({ items: [{ ...row, platform: "wechat", verified: false, code: "test-only" }] });
  await act(async () => { done({ status: "pending" }); });
  expect(screen.queryByAltText("微信授权二维码")).toBeNull();
  expect(screen.getByText(/无需再点确认/)).toBeVisible();
  expect(screen.getByText("test-only")).toBeVisible();
});

it("连续故障有限退避，重查不换码，失效后才提示重新获取", async () => {
  const { op } = await scan();
  op.mockRejectedValue(new Error("offline"));
  await advance(35000);
  expect(op).toHaveBeenCalledTimes(5);
  await act(async () => { click("重新查询"); });
  expect(op.mock.calls[5]?.slice(2, 4)).toEqual(["poll", { id: "fixture" }]);
  await advance(25001);
  expect(screen.queryByAltText("微信授权二维码")).toBeNull();
  expect(screen.getByText(/二维码已过期/)).toBeVisible();
  expect(screen.getByRole("button", { name: "获取微信二维码" })).toBeEnabled();
  expect(op.mock.calls.filter((c) => c[2] === "scan")).toHaveLength(1);
});

it("取消后中止验码，迟到结果不能改写新页面", async () => {
  const { op } = await scan();
  let done!: (value: Step) => void;
  op.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; })).mockResolvedValue({ status: "cancelled" });
  await advance(2000);
  const signal = op.mock.calls[1]?.[4];
  click("取消扫码");
  expect(signal?.aborted).toBe(true);
  await act(async () => { done({ status: "expired" }); });
  expect(screen.queryByText(/二维码已过期/)).toBeNull();
  expect(op).toHaveBeenLastCalledWith(auth, "wechat", "cancel", { id: "fixture" });
});

it("失效助手显示真实占位，须重选再提交，已存私聊和群聊路由不随草稿改变", async () => {
  const item = { ...row, agent: "gone", pendingFiles: 2, recovering: true, healthAt: Date.now() };
  const list = vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [item], assistantSync: true });
  const op = vi.spyOn(chatAppsApi, "change").mockResolvedValue({ status: "ok" });
  open();
  fireEvent.click(await screen.findByRole("button", { name: "管理飞书" }));
  const select = screen.getByRole("combobox");
  expect(select).toHaveDisplayValue("原助手不可用");
  expect(select).toHaveValue("gone");
  expect(screen.getByRole("button", { name: "改用当前模型" })).toBeDisabled();
  expect(screen.getByText(/2 份文件可取回/)).toBeVisible();
  expect(screen.getByText(/有任务可查询/)).toBeVisible();
  expect(screen.getByText(/最近验证/)).toBeVisible();
  fireEvent.change(select, { target: { value: "main" } });
  expect(screen.getByText(/当前私聊：主助理.*群聊 @：原助手不可用/)).toBeVisible();
  expect(op).not.toHaveBeenCalled();
  list.mockResolvedValue({ items: [row], assistantSync: true });
  click("保存设置");
  expect(await screen.findByText(/已保存。新的消息/)).toBeVisible();
  expect(op).toHaveBeenCalledWith(auth, "feishu", "settings", expect.objectContaining({
    agent: "main", expected: { agent: "gone", model: "old", group: true },
  }));
  expect(screen.getByText(/当前私聊：主助理.*群聊 @：全能助手/)).toBeVisible();
});

it("提示按优先级只展示一条；同步状态未知时不把默认助手标为正在回答", async () => {
  vi.spyOn(chatAppsApi, "list").mockResolvedValue({
    items: [{ ...row, pendingFiles: 3, recovering: true, health: { receive: "failed" } }],
    preferences: { primary: "feishu" },
  });
  open();
  expect(await screen.findByText(/3 份文件可取回/)).toBeVisible();
  expect(screen.queryByText(/有任务可查询|上次收取附件失败|首选通知/)).toBeNull();
  click("管理飞书");
  expect(screen.getByText(/当前私聊：同步状态暂时未知/)).toBeVisible();
});

it("跨夜免打扰按渠道设置的时区判定，结束瞬间恢复提醒", () => {
  const quiet = { start: "22:00", end: "08:00", zone: "Asia/Taipei" };
  expect(quietUntil(quiet, new Date("2026-12-28T13:59Z"))).toBeUndefined();
  expect(quietUntil(quiet, new Date("2026-12-28T14:00Z"))).toContain("免打扰至 08:00");
  expect(quietUntil(quiet, new Date("2026-12-28T16:00Z"))).toContain("免打扰至 08:00");
  expect(quietUntil(quiet, new Date("2026-12-29T00:00Z"))).toBeUndefined();
  expect(quietUntil({ ...quiet, zone: "unknown" }, new Date())).toBeUndefined();
});
