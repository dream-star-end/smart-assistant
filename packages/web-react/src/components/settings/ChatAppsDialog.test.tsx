import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { AuthSession } from "../../lib/types";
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
});
