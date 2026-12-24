import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { AuthSession } from "../../lib/types";
import { api } from "../../lib/api";
import { DEFAULT_AGENT } from "../../lib/agents";
import { chatAppsApi, type AppBinding } from "../../lib/api/chatApps";
import ChatAppsDialog from "./ChatAppsDialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const auth = { snapshot: () => ({ epoch: 7 }) } as AuthSession;
const dialog = () =>
  render(
    <ChatAppsDialog auth={auth} model="model-a" agents={[DEFAULT_AGENT]} onClose={() => {}} />,
  );
describe("聊天应用", () => {
  it("展示五个入口并实际生成可扫描的本地二维码；退出后取消原操作", async () => {
    vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [] });
    const op = vi.spyOn(chatAppsApi, "change").mockResolvedValue({
      status: "scan",
      url: "https://liteapp.weixin.qq.com/q/test",
      interval: 50000,
      id: "owned",
    });
    dialog();
    for (const name of ["微信", "QQ", "企业微信", "飞书", "钉钉"])
      expect(await screen.findByRole("button", { name: "连接" + name })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "连接微信" }));
    fireEvent.click(screen.getByText("获取微信二维码"));
    expect(await screen.findByAltText("微信授权二维码")).toHaveAttribute(
      "src",
      expect.stringMatching(/^data:image\/gif/),
    );
    expect(screen.queryByText("已连接")).toBeNull();
    fireEvent.click(screen.getByText("取消扫码"));
    expect(op).toHaveBeenLastCalledWith(auth, "wechat", "cancel", { id: "owned" });
  });
  it("手动连接后必须私聊配对，凭证不留在界面；断开要求二次确认", async () => {
    let items: AppBinding[] = [];
    vi.spyOn(chatAppsApi, "list").mockImplementation(async () => ({ items }));
    const op = vi.spyOn(chatAppsApi, "change").mockImplementation(async (_auth, p, action) => {
      items =
        action === "manual"
          ? [
              {
                platform: p,
                revision: "v",
                agent: "main",
                model: "model-a",
                verified: false,
                group: false,
                notify: false,
                state: "online",
                code: "test-code",
                expires: Date.now() + 60000,
              },
            ]
          : [];
      return { status: action === "manual" ? "pending" : "ok" };
    });
    dialog();
    fireEvent.click(await screen.findByRole("button", { name: "连接钉钉" }));
    fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "ding" } });
    fireEvent.change(screen.getByLabelText("Client Secret"), { target: { value: "example-only" } });
    fireEvent.click(screen.getByText("连接并验证"));
    expect(await screen.findByText("test-code")).toBeVisible();
    expect(screen.queryByDisplayValue("example-only")).toBeNull();
    expect(screen.queryByText("已连接")).toBeNull();
    fireEvent.click(screen.getByText("断开连接"));
    expect(op).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("确认断开"));
    await waitFor(() => expect(screen.getByRole("button", { name: "连接钉钉" })).toBeVisible());
    expect(op).toHaveBeenLastCalledWith(
      auth,
      "dingtalk",
      "remove",
      expect.objectContaining({ revision: "v" }),
    );
  });
  it("后台出错不把未读取的连接显示成未连接", async () => {
    vi.spyOn(chatAppsApi, "list").mockRejectedValue(new Error("offline"));
    dialog();
    expect(await screen.findByRole("alert")).toHaveTextContent("未能连接");
    expect(screen.queryByText("连接")).toBeNull();
  });
  it("embedded 模式直接内嵌渲染消息渠道列表，不套额外弹窗且卸载时取消进行中的扫码", async () => {
    vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [] });
    const op = vi.spyOn(chatAppsApi, "change").mockResolvedValue({
      status: "scan",
      url: "https://liteapp.weixin.qq.com/q/embedded-test",
      interval: 50000,
      id: "embedded-scan",
    });
    const { unmount } = render(
      <ChatAppsDialog embedded auth={auth} model="model-a" agents={[DEFAULT_AGENT]} />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByRole("button", { name: "连接微信" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "连接微信" }));
    expect(screen.getByRole("button", { name: "返回消息渠道" })).toBeVisible();
    fireEvent.click(screen.getByText("获取微信二维码"));
    expect(await screen.findByAltText("微信授权二维码")).toBeVisible();
    unmount();
    expect(op).toHaveBeenLastCalledWith(auth, "wechat", "cancel", { id: "embedded-scan" });
  });
});

describe("QQ 统一管理", () => {
  it("原有平台绑定从唯一的 QQ 管理入口打开，沿用关闭偏好，可更新并解绑", async () => {
    let bound = true,
      push = false;
    vi.spyOn(chatAppsApi, "list").mockImplementation(async () => ({
      items: [],
      qqShared: { available: true, bound, push, maskedOpenid: "••••9876" },
    }));
    vi.spyOn(api, "getQqBinding").mockImplementation(async () => ({ available: true, bound }));
    const patch = vi.spyOn(api, "patchPreferences").mockImplementation(async (_, args) => {
      push = args.qq_proactive_push === true;
      return { prefs: { qq_proactive_push: push } };
    });
    const unbind = vi.spyOn(api, "deleteQqBinding").mockImplementation(async () => {
      bound = false;
      return { ok: true as const, unbound: true };
    });
    dialog();
    fireEvent.click(await screen.findByRole("button", { name: "管理QQ" }));
    expect(await screen.findByText(/9876/)).toBeVisible();
    expect(screen.queryByText("获取QQ二维码")).toBeNull();
    const control = screen.getByRole("switch", { name: "主动推送到 QQ" });
    expect(control).not.toBeChecked();
    fireEvent.click(control);
    await waitFor(() => expect(control).toBeChecked());
    expect(patch).toHaveBeenCalledWith(auth, { qq_proactive_push: true });
    fireEvent.click(screen.getByRole("button", { name: "解绑" }));
    const confirm = await screen.findByRole("dialog", { name: /解绑 QQ/ });
    fireEvent.click(within(confirm).getByRole("button", { name: "解绑" }));
    await waitFor(() => expect(unbind).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("获取QQ二维码")).toBeVisible();
  });
  it("没有共享配置时只展示专属 QQ；定时提醒与网页任务完成通知彼此独立", async () => {
    let reminders = false;
    vi.spyOn(chatAppsApi, "list").mockImplementation(async () => ({
      items: [
        {
          platform: "qq",
          revision: "rev",
          agent: "main",
          model: "model-a",
          verified: true,
          state: "online",
          group: false,
          notify: false,
          qqReminders: reminders,
        },
      ],
    }));
    const change = vi
      .spyOn(chatAppsApi, "change")
      .mockImplementation(async (_auth, _p, _action, data) => {
        reminders = data.enabled === true;
        return { status: "ok" };
      });
    dialog();
    fireEvent.click(await screen.findByRole("button", { name: "管理QQ" }));
    expect(screen.queryByText(/尚未完成平台配置/)).toBeNull();
    expect(screen.queryByText("平台机器人")).toBeNull();
    const control = screen.getByRole("switch", { name: "定时任务与提醒" });
    expect(control).not.toBeChecked();
    fireEvent.click(control);
    await waitFor(() => expect(control).toBeChecked());
    expect(change).toHaveBeenCalledWith(
      auth,
      "qq",
      "reminders",
      expect.objectContaining({ enabled: true, revision: "rev" }),
    );
    expect(screen.getByRole("switch", { name: "私聊提醒任务完成" })).not.toBeChecked();
  });
  it("平台机器人离线也能管理旧绑定，不要求重绑", async () => {
    vi.spyOn(chatAppsApi, "list").mockResolvedValue({
      items: [],
      qqShared: { available: false, bound: true, push: false, maskedOpenid: "••••1357" },
    });
    dialog();
    fireEvent.click(await screen.findByRole("button", { name: "管理QQ" }));
    expect(await screen.findByText(/1357/)).toBeVisible();
    expect(screen.getByRole("button", { name: "解绑" })).toBeEnabled();
    expect(screen.getByRole("switch", { name: "主动推送到 QQ" })).toBeDisabled();
  });
});
