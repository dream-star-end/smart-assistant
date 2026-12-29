import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENT } from "../../lib/agents";
import type { AuthSession } from "../../lib/types";
import { chatAppsApi, type AppBinding, type ChatNotificationPrefs } from "../../lib/api/chatApps";
import ChatAppsDialog from "./ChatAppsDialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const auth = { snapshot: () => ({ epoch: 1 }) } as AuthSession;
function open() {
  return render(<div style={{ width: 320 }}>
    <ChatAppsDialog embedded auth={auth} model="model-a" agents={[DEFAULT_AGENT]} />
  </div>);
}
const row: AppBinding = {
  platform: "feishu", revision: "1", agent: "main", model: "model-a",
  verified: true, state: "online", group: false, notify: false,
};
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const manage = async (name = "飞书") => {
  await screen.findByRole("button", { name: `管理${name}` });
  click(`管理${name}`);
};
const toggle = (name: string) => screen.getByRole("switch", { name });

it.each([
  ["飞书", "获取与上传图片或文件资源权限"],
  ["钉钉", "AI 卡片权限"],
  ["企业微信", "语音只接收转写文字"],
  ["微信", "完成本人授权"],
  ["QQ", "另需平台授权"],
])("在连接%s前展示权限，不需要输入凭据", async (name, hint) => {
  vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [] });
  open();
  fireEvent.click(await screen.findByRole("button", { name: `连接${name}` }));
  expect(screen.getByText(hint!, { exact: false })).toBeVisible();
});

it("自检只刷新绑定快照，不调用机器人；已连接并不等于五项都通过", async () => {
  const list = vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [row] });
  const mutation = vi.spyOn(chatAppsApi, "change");
  open();
  await manage();
  list.mockResolvedValue({ items: [{ ...row, health: { text: "ok", receive: "failed", send: "limited", stream: "ok" } }] });
  const before = list.mock.calls.length;
  click("一键自检");
  const panel = within(screen.getByRole("region", { name: "渠道自检" }));
  expect(await panel.findByText(/已更新/)).toBeVisible();
  expect(screen.getByText("已连接")).toBeVisible();
  for (const [feature, state] of Object.entries({
    文字回复: "最近成功", 收取附件: "最近失败", 发送附件: "受限", 流式回复: "最近成功", 主动通知: "未验证",
  })) {
    expect(panel.getByText(feature).parentElement).toHaveTextContent(state);
  }
  expect(panel.getByText(/附件格式和大小/)).toBeVisible();
  expect(list).toHaveBeenCalledTimes(before + 1);
  expect(mutation).not.toHaveBeenCalled();
});

it("提醒开关均立即独立保存，不回写其余设置，服务端未确认时不误报成功", async () => {
  let item: AppBinding = { ...row, platform: "qq", qqReminders: false };
  vi.spyOn(chatAppsApi, "list").mockImplementation(async () => ({ items: [item] }));
  const mutation = vi.spyOn(chatAppsApi, "change").mockImplementation(async (_a, _p, action, data) => {
    if (action === "notify") item = { ...item, notify: data.enabled === true };
    return { status: "ok" };
  });
  open();
  await manage("QQ");
  fireEvent.click(toggle("私聊提醒任务完成"));
  expect(await screen.findByText("任务完成提醒已开启。")).toBeVisible();
  expect(toggle("私聊提醒任务完成")).toBeChecked();
  expect(mutation).toHaveBeenCalledWith(auth, "qq", "notify", expect.objectContaining({ revision: row.revision, enabled: true }));
  expect(screen.queryByText("保存设置")).toBeNull();
  fireEvent.click(toggle("定时任务与提醒"));
  expect(await screen.findByRole("alert")).toHaveTextContent("提醒设置未确认");
  expect(toggle("定时任务与提醒")).not.toBeChecked();
  expect(toggle("私聊提醒任务完成")).toBeChecked();
  expect(mutation.mock.calls.map(call => call[2])).toEqual(["notify", "reminders"]);
});

it("返回前保护未保存草稿，开启群消息先确认可见范围", async () => {
  let item = row;
  vi.spyOn(chatAppsApi, "list").mockImplementation(async () => ({ items: [item] }));
  const mutation = vi.spyOn(chatAppsApi, "change").mockImplementation(async (_a, _p, _action, data) => {
    item = { ...item, group: data.group === true };
    return { status: "ok" };
  });
  open();
  await manage();
  fireEvent.click(toggle("群聊中回复我的 @"));
  expect(screen.getByText("设置尚未保存")).toBeVisible();
  click("返回消息渠道");
  expect(await screen.findByRole("dialog", { name: "放弃未保存的修改？" })).toBeVisible();
  click("继续编辑");
  expect(toggle("群聊中回复我的 @")).toBeChecked();
  click("保存设置");
  expect(await screen.findByRole("dialog", { name: "允许在群里回复？" })).toBeVisible();
  expect(mutation).not.toHaveBeenCalled();
  click("允许并保存");
  expect(await screen.findByText(/已保存。新的消息/)).toBeVisible();
  expect(mutation).toHaveBeenCalledWith(auth, "feishu", "settings", {
    revision: "1", group: true, agent: "main", model: "model-a",
    expected: { group: false, agent: "main", model: "model-a" },
  });
  expect(screen.getByText(/推送标题、结果正文与原会话链接.*直接推送结果正文/)).toBeVisible();
  expect(toggle("群聊中回复我的 @")).toBeChecked();
  expect(screen.queryByText("设置尚未保存")).toBeNull();
});

it("首选和备用只含不同的已配对渠道，跨夜免打扰保存并回读，支持恢复原设置", async () => {
  let preferences: ChatNotificationPrefs = {};
  const items: AppBinding[] = [row, { ...row, platform: "qq" }, { ...row, platform: "wechat", verified: false }];
  vi.spyOn(chatAppsApi, "list").mockImplementation(async () => ({ items, preferences }));
  const mutation = vi.spyOn(chatAppsApi, "change").mockImplementation(async (_a, _p, _action, data) => {
    preferences = data.preferences as ChatNotificationPrefs;
    return { status: "ok" };
  });
  open();
  fireEvent.click(await screen.findByRole("button", { name: /通知偏好/ }));
  expect(screen.getByLabelText("备用渠道")).toBeDisabled();
  expect(screen.queryByRole("option", { name: "微信" })).toBeNull();
  const select = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
  select("首选渠道", "feishu");
  expect(within(screen.getByLabelText("备用渠道")).queryByRole("option", { name: "飞书" })).toBeNull();
  select("备用渠道", "qq");
  fireEvent.click(toggle("免打扰"));
  select("开始时间", "07:00");
  select("结束时间", "07:00");
  expect(screen.getByRole("button", { name: "保存通知偏好" })).toBeDisabled();
  select("开始时间", "23:00");
  expect(screen.getByText(/次日结束/)).toBeVisible();
  click("保存通知偏好");
  expect(await screen.findByText("通知偏好已保存。")).toBeVisible();
  expect(mutation).toHaveBeenCalledWith(auth, "feishu", "preferences", { expected: {}, preferences: {
    primary: "feishu", backup: "qq", quiet: { start: "23:00", end: "07:00", zone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  } });
  expect(screen.getByText(/首选飞书，备用QQ/)).toBeVisible();
  select("首选渠道", "");
  expect(screen.getByLabelText("备用渠道")).toHaveValue("");
  fireEvent.click(toggle("免打扰"));
  click("保存通知偏好");
  await waitFor(() => expect(screen.getByText("按各渠道原有设置")).toBeVisible());
  expect(JSON.stringify(preferences)).toBe("{}");
});

it("偏好读取失败不丢弃草稿，恢复前不可写；回读失败不误报已保存", async () => {
  const list = vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [row], preferences: null });
  const mutation = vi.spyOn(chatAppsApi, "change").mockResolvedValue({ status: "ok" });
  open();
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法读取通知偏好");
  const initial = { items: [row], preferences: { primary: row.platform } };
  list.mockResolvedValue(initial);
  click("重试");
  fireEvent.click(await screen.findByRole("button", { name: /通知偏好/ }));
  fireEvent.click(toggle("免打扰"));
  list.mockResolvedValue({ items: [row], preferences: null });
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(screen.getByRole("alert")).toHaveTextContent("草稿已保留");
  expect(screen.getByLabelText("首选渠道")).toHaveValue("feishu");
  expect(toggle("免打扰")).toBeChecked();
  expect(toggle("免打扰")).toBeDisabled();
  expect(screen.getByRole("button", { name: "保存通知偏好" })).toBeDisabled();
  expect(mutation).not.toHaveBeenCalled();
  list.mockResolvedValue(initial);
  click("重试");
  await waitFor(() => expect(toggle("免打扰")).toBeEnabled());
  list.mockResolvedValue({ items: [row], preferences: null });
  click("保存通知偏好");
  expect(await screen.findByRole("alert")).toHaveTextContent("草稿已保留");
  expect(screen.queryByText("通知偏好已保存。")).toBeNull();
  expect(toggle("免打扰")).toBeChecked();
  expect(mutation).toHaveBeenCalledWith(auth, "feishu", "preferences", {
    expected: initial.preferences, preferences: expect.objectContaining({ quiet: expect.anything() }),
  });
});

it("后台更新不覆盖通知草稿基准，取消再编辑使用新的服务端偏好", async () => {
  const items: AppBinding[] = [row, { ...row, platform: "qq" }];
  const list = vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items, preferences: { primary: "feishu" } });
  const mutation = vi.spyOn(chatAppsApi, "change").mockImplementation(async (_a, _p, _action, data) => {
    list.mockResolvedValue({ items, preferences: data.preferences as ChatNotificationPrefs });
    return { status: "ok" };
  });
  open();
  fireEvent.click(await screen.findByRole("button", { name: /通知偏好/ }));
  fireEvent.click(toggle("免打扰"));
  list.mockResolvedValue({ items, preferences: { primary: "qq" } });
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(screen.getByRole("alert")).toHaveTextContent("通知偏好已在别处更新");
  expect(screen.getByLabelText("首选渠道")).toHaveValue("feishu");
  expect(screen.getByRole("button", { name: "保存通知偏好" })).toBeDisabled();
  click("取消修改");
  expect(screen.getByLabelText("首选渠道")).toHaveValue("qq");
  fireEvent.click(toggle("免打扰"));
  click("保存通知偏好");
  expect(await screen.findByText("通知偏好已保存。")).toBeVisible();
  expect(mutation).toHaveBeenCalledWith(auth, "feishu", "preferences", {
    expected: { primary: "qq" }, preferences: expect.objectContaining({ primary: "qq", quiet: expect.anything() }),
  });
});

it("账号切换后丢弃旧提醒回执与草稿", async () => {
  let epoch = 1;
  const session = { snapshot: () => ({ epoch }) } as AuthSession;
  const view = () => <ChatAppsDialog embedded auth={session} model="model-a" agents={[DEFAULT_AGENT]} />;
  const list = vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [row], preferences: {} });
  let resolve!: () => void;
  vi.spyOn(chatAppsApi, "change").mockImplementation(() => new Promise((done) => { resolve = () => done({ status: "ok" }); }));
  const { rerender } = render(view());
  await manage();
  fireEvent.click(toggle("私聊提醒任务完成"));
  epoch++;
  list.mockResolvedValue({ items: [] });
  rerender(view());
  await act(async () => { resolve(); });
  expect(await screen.findByRole("button", { name: "连接飞书" })).toBeVisible();
  expect(screen.queryByText("任务完成提醒已开启。")).toBeNull();
});
