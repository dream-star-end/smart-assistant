import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { AuthSession } from "../../lib/types";
import { api } from "../../lib/api";
import { DEFAULT_AGENT } from "../../lib/agents";
import { chatAppsApi, type AppBinding } from "../../lib/api/chatApps";
import ChatAppsDialog from "./ChatAppsDialog";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
    expect(screen.queryByText(/^附件：/)).toBeNull();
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

describe("消息渠道回复与连接进度", () => {
  const bound: AppBinding = {
    platform: "feishu",
    revision: "first",
    agent: "main",
    model: "model-a",
    verified: true,
    state: "online",
    group: false,
    notify: false,
  };
  it.each([
    ["wechat", "微信", "正在输入", "图片、文件、语音和视频", "音频按文件发回"],
    ["qq", "QQ", "同一条 QQ 消息", "限时入口", "领取入口过期后"],
    ["wecom", "企业微信", "同一条消息", "语音只接收转写文字", "单个文件上限 20 MB"],
    ["feishu", "飞书", "同一张飞书卡片", "获取与上传图片或文件资源", "消息读取权限"],
    ["dingtalk", "钉钉", "开通 AI 卡片权限", "群聊请 @ 机器人发文字或图片", "企业 API 基本权限"],
  ] as const)("%s 默认折叠使用说明与限制，展开后显示回复、附件能力和指令", async (platform, name, expected, media, tip) => {
    vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [{ ...bound, platform }] });
    dialog();
    const manage = await screen.findByRole("button", { name: "管理" + name });
    expect(screen.queryByText(/回复方式/)).toBeNull();
    expect(screen.queryByText(/使用说明与限制/)).toBeNull();
    expect(screen.getByText(/开启助理同步后/)).toBeVisible();
    fireEvent.click(manage);
    const toggle = screen.getByText("使用说明与限制");
    const mode = screen.getByText(/回复方式：/);
    const limits = screen.getByText(/每条最多 5 个/);
    expect(mode).not.toBeVisible();
    expect(limits).not.toBeVisible();
    fireEvent.click(toggle);
    expect(mode).toBeVisible();
    expect(mode.parentElement).toHaveTextContent(expected);
    expect(mode.parentElement).toHaveTextContent(platform === "wechat" ? "一次发出" : "普通消息");
    expect(limits).toBeVisible();
    expect(limits).toHaveTextContent(media);
    expect(limits).toHaveTextContent(/5 个.*50 MB.*10 MB.*20 MB.*以平台为准/);
    expect(limits).toHaveTextContent(tip);
    expect(screen.getByText("/ping")).toBeVisible();
    fireEvent.click(toggle);
    expect(limits).not.toBeVisible();
  });

  it.each(["online", "paused"] as const)("窄屏内嵌 %s 详情可查看限制，返回后不残留", async (state) => {
    vi.spyOn(chatAppsApi, "list").mockResolvedValue({ items: [{ ...bound, state }] });
    render(
      <div style={{ width: 320 }}>
        <ChatAppsDialog embedded auth={auth} model="model-a" agents={[DEFAULT_AGENT]} />
      </div>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "管理飞书" }));
    expect(screen.getByText(/回复与附件群内可见/)).toBeVisible();
    fireEvent.click(screen.getByText("使用说明与限制"));
    expect(screen.getByText(/每条最多 5 个/)).toBeVisible();
    expect(screen.getByRole("button", { name: state === "paused" ? "恢复连接" : "暂停连接" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "返回消息渠道" }));
    expect(screen.queryByText(/使用说明与限制/)).toBeNull();
    expect(screen.queryByText(/附件能力：/)).toBeNull();
  });

  it("列表只轮询过渡状态，后台暂停，回到前台立即刷新，稳定后停止", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const list = vi
      .spyOn(chatAppsApi, "list")
      .mockResolvedValueOnce({ items: [{ ...bound, verified: false }] })
      .mockResolvedValueOnce({ items: [{ ...bound, state: "retrying" }] })
      .mockResolvedValue({ items: [bound] });
    await act(async () => { dialog(); });
    expect(screen.getByText("待配对")).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(screen.getByText("正在重连")).toBeVisible();
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(list).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(screen.getByText("已连接")).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("恢复重连保留当前设置草稿，换绑后不会把草稿写给另一个机器人", async () => {
    vi.useFakeTimers();
    const list = vi
      .spyOn(chatAppsApi, "list")
      .mockResolvedValue({ items: [{ ...bound, state: "connecting" }] });
    await act(async () => { dialog(); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "管理飞书" })); });
    const toggle = () => screen.getByRole("switch", { name: "群聊中回复我的 @" });
    fireEvent.click(toggle());
    expect(toggle()).toBeChecked();
    list.mockResolvedValueOnce({ items: [bound] });
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(screen.getByText("已连接")).toBeVisible();
    expect(toggle()).toBeChecked();
    list.mockResolvedValue({ items: [{ ...bound, revision: "second" }] });
    await act(async () => { fireEvent.click(screen.getByText("刷新")); });
    expect(toggle()).not.toBeChecked();
    expect(screen.queryByText("保存设置")).toBeNull();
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
    expect(screen.queryByText(/回复方式/)).toBeNull();
    expect(screen.queryByText(/^附件：/)).toBeNull();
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
