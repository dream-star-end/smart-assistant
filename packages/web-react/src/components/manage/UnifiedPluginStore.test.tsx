import "@testing-library/jest-dom/vitest";
import type { CodexNativeAction, CodexNativePlugin, CodexNativeSkill } from "@openclaude/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import { api } from "../../lib/api";
import { remoteMcpApi } from "../../lib/remoteMcpApi";
import { ConnectorsTab } from "../settings/ConnectorsTab";
import { ToastProvider, TooltipProvider } from "../ui";
import { PluginsWorkspaceView } from "./PluginsWorkspaceView";

const plugin: CodexNativePlugin = {
  name: "site-kit", title: "Site Kit", category: "Tools", description: "界面与原型",
  installed: false, enabled: false, hasApps: false, hasMcp: false, hasSkills: true,
  version: "2", installedVersion: null, blocked: null,
};
const external: CodexNativePlugin = {
  ...plugin, name: "tools", title: "Remote Tools", description: "Cloud",
  hasSkills: false, hasApps: true, hasMcp: true, blocked: "需要专属账号授权",
};
const skill: CodexNativeSkill = {
  name: "site-kit:design", id: "skill-ref", scope: "plugin", enabled: true,
  description: "设计布局", toggleable: true, explicitOnly: true,
};
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const click = async (name: string | RegExp) => fireEvent.click(await button(name));
const entry = /Codex 原生插件与技能/;

function mount(params: {
  enabled?: boolean; installed?: boolean; failWrites?: boolean; delay?: Promise<void>;
  sample?: { plugin: CodexNativePlugin; skill: CodexNativeSkill };
} = {}) {
  const auth = createMemoryAuthSession(() => {}, "sample-token");
  const calls: string[] = [];
  const changes: CodexNativeAction[] = [];
  const source = params.sample?.plugin ?? plugin;
  let item = params.installed ? { ...source, installed: true, enabled: true, installedVersion: "1" } : source;
  let enabled = true;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const target = new URL(url, "https://example.org");
    if (target.pathname !== "/api/codex-native") throw new Error("unexpected route");
    if (init.method === "POST") {
      expect(new Headers(init.headers).get("content-type")).toBe("application/json");
      const body = JSON.parse(String(init.body)) as CodexNativeAction;
      changes.push(body);
      if (params.failWrites) return Response.json({ error: "状态过期" }, { status: 409 });
      if (body.action === "skill") enabled = body.enabled;
      else if (body.action === "uninstall") item = source;
      else if (body.action === "disable" || body.action === "enable") item = { ...item, enabled: body.action === "enable" };
      else item = { ...source, installed: true, enabled: true, installedVersion: "2" };
      return Response.json({ ok: true });
    }
    const view = target.searchParams.get("view") ?? "";
    calls.push(view);
    switch (view) {
      case "availability": return Response.json({ enabled: params.enabled !== false });
      case "catalog": return Response.json({
        plugins: [item, external, { ...plugin, name: "blocked", title: "Blocked", blocked: "受限" },
          { ...plugin, name: "mixed", title: "Mixed", hasApps: true }], skillErrors: 1,
        skills: [
          { ...skill, id: "system", name: "core", scope: "system", toggleable: false },
          { ...skill, id: "mine", name: "personal", scope: "user", enabled },
        ],
      });
      case "detail":
        if (target.searchParams.get("name") === external.name) {
          return Response.json({ plugin: external, skills: [], apps: ["Docs"], mcpServers: ["Cloud"], revision: "2" });
        }
        await params.delay;
        return Response.json({ plugin: item, skills: [{ ...(params.sample?.skill ?? skill), enabled }], apps: [], mcpServers: [], revision: "abc" });
      default: throw new Error("unexpected view");
    }
  }));
  vi.spyOn(api, "getConnectors").mockResolvedValue({ providers: [], connections: [] });
  vi.spyOn(api, "getDeclarativeManagement").mockResolvedValue({ connectors: [], connections: [] });
  vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
  vi.spyOn(api, "getLocalPlugins").mockResolvedValue({ plugins: [] });
  vi.spyOn(api, "getPreferences").mockResolvedValue({ prefs: {} });
  vi.spyOn(api, "searchMarketplace").mockResolvedValue({ results: [], method: "all" });
  vi.spyOn(api, "listMarketplaceMyPublishes").mockResolvedValue([]);
  vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
  render(
    <ToastProvider><TooltipProvider>
      <PluginsWorkspaceView auth={auth} ConnectorsComponent={ConnectorsTab} />
    </TooltipProvider></ToastProvider>,
  );
  return { auth, calls, changes };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const open = /Site Kit：.*打开详情/;

describe("插件统一管理", () => {
  test("不支持的环境不读附加目录，原有商店可用", async () => {
    const { calls } = mount({ enabled: false });
    await button("打开我的插件");
    expect(calls).toEqual(["availability"]);
    expect(screen.queryByText(/Site Kit/)).toBeNull();
    expect(screen.queryByRole("button", { name: entry })).toBeNull();
  });

  test("同一推荐卡和搜索，过滤受限与 MCP 依赖并放开非阻断混合插件，安装需审核确认、开关点击即生效", async () => {
    const { calls, changes } = mount();
    await button(open);
    expect(screen.queryByRole("button", { name: entry })).toBeNull();
    expect(screen.queryByText(/Remote Tools|Blocked/)).toBeNull();
    expect(screen.getByRole("button", { name: /Mixed：.*打开详情/ })).toBeInTheDocument();
    expect(calls).toEqual(["availability", "catalog"]);
    const search = screen.getByLabelText("移动端搜索插件");
    fireEvent.change(search, { target: { value: "blocked" } });
    expect(screen.queryByText("Blocked")).toBeNull();
    fireEvent.change(search, { target: { value: "原型" } });
    await click("安装「Site Kit」");
    expect(await screen.findByText(/可执行脚本/)).toBeInTheDocument();
    await click("取消");
    // The button retains its name while the cancelled review releases its lock.
    await waitFor(() => {
      expect(screen.queryByText(/可执行脚本/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "安装「Site Kit」" })).toBeEnabled();
    });
    expect(calls).toEqual(["availability", "catalog", "detail"]);
    expect(changes).toEqual([]);
    await click("安装「Site Kit」");
    expect(await screen.findByText(/可执行脚本/)).toBeInTheDocument();
    await click("确认安装");
    await button("管理「Site Kit」");
    expect(changes).toEqual([{ action: "install", name: "site-kit", revision: "abc", confirmed: true }]);
    expect(calls).toEqual(["availability", "catalog", "detail", "detail", "catalog"]);
    fireEvent.change(search, { target: { value: "" } });
    await click("打开我的插件");
    expect(await screen.findByTestId("my-plugins-header-count")).toHaveTextContent("1");
    fireEvent.click(await screen.findByRole("switch", { name: "启用「Site Kit」" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await button(/Site Kit：已停用/);
    expect(changes[1]).toMatchObject({ action: "disable", revision: "abc", confirmed: true });
  });

  test("详情复用商店顶栏，启停与附带技能点击即生效，安装/卸载保留确认，返回同一列表", async () => {
    const { calls, changes } = mount();
    await click(open);
    await click("安装插件");
    await click("确认安装");
    await button("卸载插件");
    expect(screen.getByText("需点名使用")).toBeInTheDocument();
    expect(screen.getByText("$site-kit:design")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("switch", { name: "停用 site-kit:design" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await screen.findByRole("switch", { name: "启用 site-kit:design" });
    expect(changes[1]).toEqual({ action: "skill", id: "skill-ref", enabled: false, confirmed: true });
    fireEvent.click(screen.getByRole("switch", { name: "启用「Site Kit」" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await screen.findByText("已停用");
    expect(screen.queryByRole("switch", { name: /site-kit:design/ })).toBeNull();
    await waitFor(() => expect(screen.getByRole("switch", { name: "启用「Site Kit」" })).toBeEnabled());
    fireEvent.click(screen.getByRole("switch", { name: "启用「Site Kit」" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await screen.findByRole("switch", { name: "启用 site-kit:design" });
    await click("卸载插件");
    await click("确认卸载");
    await button("安装插件");
    expect(changes.map((c) => c.action)).toEqual(["install", "skill", "disable", "enable", "uninstall"]);
    expect(calls).not.toContain("connections");
    await click("返回插件列表");
    await button("安装「Site Kit」");
  });

  test("版本冲突不冒充更新成功，也不会自动重放", async () => {
    const { changes } = mount({ installed: true, failWrites: true });
    await click(open);
    await click("更新插件");
    await click("确认更新");
    expect(await screen.findByText(/核对最新内容/)).toBeInTheDocument();
    await button("更新插件");
    await click("刷新");
    await button("更新插件");
    expect(screen.queryByText(/核对最新内容/)).not.toBeInTheDocument();
    expect(changes).toEqual([{ action: "update", name: "site-kit", revision: "abc", confirmed: true }]);
  });

  test("附带技能预览、管理和确认都用中文，复制与操作仍用原始标识", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const { changes } = mount({ sample: {
        plugin: { ...plugin, name: "game-studio", title: "Game Studio" },
        skill: { ...skill, name: "game-studio:game-playtest", description: "Test the game in a browser." },
      } });
      await click(/(Game Studio|网页游戏工作室)：.*打开详情/);
      await screen.findByText("网页游戏试玩检查");
      expect(screen.getByText(/在浏览器中试玩游戏/)).toBeInTheDocument();
      expect(screen.queryByText(/Test the game|game-studio:game-playtest|复制指令/)).toBeNull();
      await click("安装插件");
      await click("确认安装");
      await click(/复制指令.*网页游戏试玩检查/);
      expect(writeText).toHaveBeenCalledWith("$game-studio:game-playtest");
      fireEvent.click(await screen.findByRole("switch", { name: "停用 网页游戏试玩检查" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      await screen.findByRole("switch", { name: "启用 网页游戏试玩检查" });
      expect(screen.queryByText(/复制指令/)).toBeNull();
      expect(screen.getByText(/在浏览器中试玩游戏/)).toBeInTheDocument();
      expect(changes).toEqual([
        { action: "install", name: "game-studio", revision: "abc", confirmed: true },
        { action: "skill", id: "skill-ref", enabled: false, confirmed: true },
      ]);
    } finally {
      if (previous) Object.defineProperty(navigator, "clipboard", previous);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test.each(["安装「Site Kit」", open])("旧账号操作 %s 晚到不会在新账号弹确认或提交", async (trigger) => {
    let resolve!: () => void;
    const delay = new Promise<void>((ready) => { resolve = ready; });
    const { auth, calls, changes } = mount({ delay });
    await click(trigger);
    await waitFor(() => expect(calls).toContain("detail"));
    await act(async () => {
      auth.commitToken(auth.beginIdentity(), "next-token");
      resolve();
    });
    await button(open);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("plugin-detail-bar")).toBeNull();
    expect(changes).toHaveLength(0);
    expect(calls.filter((v) => v === "availability")).toHaveLength(2);
  });
});
