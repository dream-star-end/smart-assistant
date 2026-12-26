import "@testing-library/jest-dom/vitest";
import type { CodexNativeAction, CodexNativePlugin, CodexNativeSkill } from "@openclaude/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import { TooltipProvider } from "../ui";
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

function mount(params: { enabled?: boolean; installed?: boolean; failWrites?: boolean; delay?: Promise<void> } = {}) {
  const auth = createMemoryAuthSession(() => {}, "sample-token");
  const calls: string[] = [];
  const changes: CodexNativeAction[] = [];
  let item = params.installed ? { ...plugin, installed: true, enabled: true, installedVersion: "1" } : plugin;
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
      else if (body.action === "uninstall") item = plugin;
      else if (body.action === "disable" || body.action === "enable") item = { ...item, enabled: body.action === "enable" };
      else item = { ...plugin, installed: true, enabled: true, installedVersion: "2" };
      return Response.json({ ok: true });
    }
    const view = target.searchParams.get("view") ?? "";
    calls.push(view);
    switch (view) {
      case "availability": return Response.json({ enabled: params.enabled !== false });
      case "catalog": return Response.json({
        plugins: [item, external], skillErrors: 1,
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
        return Response.json({ plugin: item, skills: [{ ...skill, enabled }], apps: [], mcpServers: [], revision: "abc" });
      case "connections":
        return Response.json({
          remote: "unavailable", message: "本地目录仍可使用", toolCount: null,
          apps: [{ name: "Cloud", enabled: true, callable: false }],
        });
      default: throw new Error("unexpected view");
    }
  }));
  render(<TooltipProvider><PluginsWorkspaceView auth={auth} /></TooltipProvider>);
  return { auth, calls, changes };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("个人版 Codex 管理入口", () => {
  test("未获准时不出现，不加载目录", async () => {
    const { calls } = mount({ enabled: false });
    await act(async () => {});
    expect(calls).toEqual(["availability"]);
    expect(screen.queryByRole("button", { name: entry })).not.toBeInTheDocument();
  });

  test("按需查询、搜索，确认后才安装；撤销确认不写入，变更后回读", async () => {
    const { calls, changes } = mount();
    const open = await button(entry);
    expect(calls).toEqual(["availability"]);
    fireEvent.click(open);
    await button(/Site Kit/);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索 Codex 目录" }), { target: { value: "原型" } });
    expect(screen.queryByRole("button", { name: /Remote Tools/ })).not.toBeInTheDocument();
    expect(calls).toEqual(["availability", "catalog"]);
    await click(/Site Kit/);
    await click("安装插件");
    expect(await screen.findByText(/插件可能提供工作指引/)).toBeInTheDocument();
    await click("取消");
    expect(changes).toEqual([]);
    await click("安装插件");
    await click("确认安装");
    await button("卸载插件");
    expect(changes).toEqual([{ action: "install", name: "site-kit", revision: "abc", confirmed: true }]);
    expect(screen.getByText("需点名使用")).toBeInTheDocument();
    expect(screen.getByText("$site-kit:design")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("switch", { name: "停用 site-kit:design" }));
    await click("确认停用");
    await screen.findByRole("switch", { name: "启用 site-kit:design" });
    expect(changes[1]).toEqual({ action: "skill", id: "skill-ref", enabled: false, confirmed: true });
    await click("卸载插件");
    await click("确认卸载");
    await button("安装插件");
    expect(changes[2]).toEqual({ action: "uninstall", name: "site-kit", revision: "abc", confirmed: true });
    expect(calls).not.toContain("connections");
    expect(calls.filter((v) => v === "catalog")).toHaveLength(1);
    await click("返回插件列表");
    await button(/Site Kit/);
    expect(calls.filter((v) => v === "catalog")).toHaveLength(2);
  });

  test("插件可整包停用和恢复，停用状态不提供技能写入", async () => {
    const { changes } = mount({ installed: true });
    await click(entry);
    await click(/Site Kit/);
    await click("停用插件");
    await click("确认停用");
    await button("启用插件");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    await click("启用插件");
    await click("确认启用");
    await button("停用插件");
    expect(changes.map((a) => a.action)).toEqual(["disable", "enable"]);
  });

  test("版本冲突不冒充更新成功，也不会自动重放", async () => {
    const { changes } = mount({ installed: true, failWrites: true });
    await click(entry);
    await click(/Site Kit/);
    await click("更新插件");
    await click("确认更新");
    expect(await screen.findByText(/核对最新内容/)).toBeInTheDocument();
    await button("更新插件");
    await click("刷新");
    await button("更新插件");
    expect(screen.queryByText(/核对最新内容/)).not.toBeInTheDocument();
    expect(changes).toEqual([{ action: "update", name: "site-kit", revision: "abc", confirmed: true }]);
  });

  test("被阻塞的 App 说明原因；连接状态按需查询且未知不当成零", async () => {
    const { calls } = mount();
    await click(entry);
    await click(/Remote Tools/);
    expect(await screen.findByText("需要专属账号授权")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "安装插件" })).not.toBeInTheDocument();
    expect(calls).not.toContain("connections");
    await click("返回插件列表");
    await click("连接状态");
    expect(await screen.findByText(/原生 MCP 工具：暂无法核实/)).toBeInTheDocument();
    expect(screen.getByText("已启用，暂不可调用")).toBeInTheDocument();
    expect(calls.at(-1)).toBe("connections");
    await click("管理从简 MCP");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("系统技能不可修改，个人技能可停用；提示未加载项", async () => {
    const { changes } = mount();
    await click(entry);
    await click("独立技能");
    expect(await screen.findByText("$core")).toBeInTheDocument();
    expect(screen.getByText(/项技能未能读取/)).toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    fireEvent.click(await screen.findByRole("switch", { name: "停用 personal" }));
    await click("确认停用");
    await screen.findByRole("switch", { name: "启用 personal" });
    expect(changes[0]).toEqual({ action: "skill", id: "mine", enabled: false, confirmed: true });
  });

  test("旧账号详情晚到不能复用到换号后的界面", async () => {
    let resolve!: () => void;
    const delay = new Promise<void>((ready) => { resolve = ready; });
    const { auth, calls, changes } = mount({ delay });
    await click(entry);
    await click(/Site Kit/);
    await waitFor(() => expect(calls).toContain("detail"));
    await act(async () => {
      auth.commitToken(auth.beginIdentity(), "next-token");
      resolve();
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(changes).toHaveLength(0);
    expect(calls.filter((v) => v === "availability")).toHaveLength(2);
  });
});
