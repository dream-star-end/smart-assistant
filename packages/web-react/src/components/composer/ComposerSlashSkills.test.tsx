import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Composer } from "../Composer";
import { ToastProvider } from "../ui";
import { notifySkillsCatalogChanged } from "../../lib/composerSkillsHelper";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubSkillsFetch(
  skillsProvider: () => Array<{
    name: string;
    description?: string;
    tags?: string[];
    agentIds?: string[];
    layer?: "shared" | "hub" | "legacy";
  }>,
) {
  const fetchMock = vi.fn(async (url: string) => {
    if (String(url).includes("/api/skills")) {
      return {
        ok: true,
        json: async () => ({ skills: skillsProvider() }),
      } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Composer `/` 实时联想已启技能与 activePlugins 透传", () => {
  test("键入 `/` 联想已启用技能（过滤已停用），支持中文/slug 实时过滤、方向键与 Enter 挂载胶囊", async () => {
    const onSend = vi.fn();
    stubSkillsFetch(() => [
      {
        name: "weekly-report",
        description: "整理本周进展并生成周报。输出结构化总结。",
        tags: ["办公", "周报"],
        agentIds: ["main"],
        layer: "shared",
      },
      {
        name: "deep-research",
        description: "多源深度调研与论文检索",
        tags: ["科研"],
        agentIds: ["main"],
        layer: "hub",
      },
      {
        name: "paused-skill",
        description: "已停用的草稿技能",
        agentIds: [],
        layer: "shared",
      },
    ]);

    render(
      <ToastProvider>
        <Composer onSend={onSend} auth={{ Authorization: "Bearer tok" }} />
      </ToastProvider>,
    );

    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.change(textarea, { target: { value: "/" } });

    const menu = await screen.findByTestId("composer-slash-menu");
    await waitFor(() => {
      expect(menu.querySelector('[data-slash-skill="weekly-report"]')).not.toBeNull();
      expect(menu.querySelector('[data-slash-skill="deep-research"]')).not.toBeNull();
    });
    // 已停用（agentIds: []）的技能不应出现在 `/` 联想中
    expect(menu.querySelector('[data-slash-skill="paused-skill"]')).toBeNull();

    // 展示中文标题、简介与 `/<slug>`
    const weeklyOpt = menu.querySelector('[data-slash-skill="weekly-report"]') as HTMLElement;
    expect(weeklyOpt).toHaveTextContent("整理本周进展并生成周报");
    expect(weeklyOpt).toHaveTextContent("/weekly-report");
    expect(weeklyOpt).toHaveTextContent("输出结构化总结");

    // 实时中文关键词过滤
    fireEvent.change(textarea, { target: { value: "/周报" } });
    await waitFor(() => {
      const opts = screen.getByTestId("composer-slash-menu").querySelectorAll("[data-slash-skill]");
      expect(opts).toHaveLength(1);
      expect(opts[0]).toHaveAttribute("data-slash-skill", "weekly-report");
    });

    // 键盘 Enter 选中挂载技能胶囊并清空输入框中的 `/周报`
    fireEvent.keyDown(textarea, { key: "Enter" });
    const chip = await screen.findByTestId("composer-skill-chip-weekly-report");
    expect(chip).toHaveTextContent("整理本周进展并生成周报");
    expect(chip).toHaveTextContent("/weekly-report");
    expect(textarea).toHaveValue("");

    // 发送时自动附带 `[使用技能] /weekly-report`
    fireEvent.change(textarea, { target: { value: "帮我整理这周研发进展" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    const sent = onSend.mock.calls[0]?.[0] as string;
    expect(sent).toContain("[使用技能] /weekly-report");
    expect(sent).toContain("帮我整理这周研发进展");
  });

  test("支持 ArrowDown/ArrowUp 切换联想项、点击插入，且监听技能变更事件自动刷新", async () => {
    let currentSkills = [
      { name: "alpha-writer", description: "写作润色助手", agentIds: ["main"] },
      { name: "beta-coder", description: "代码审查助手", agentIds: ["main"] },
    ];
    stubSkillsFetch(() => currentSkills);

    render(
      <ToastProvider>
        <Composer onSend={vi.fn()} auth={{ Authorization: "Bearer tok" }} />
      </ToastProvider>,
    );

    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.change(textarea, { target: { value: "/" } });

    const menu = await screen.findByTestId("composer-slash-menu");
    await waitFor(() => {
      expect(menu.querySelector('[data-slash-skill="alpha-writer"]')).not.toBeNull();
      expect(menu.querySelector('[data-slash-skill="beta-coder"]')).not.toBeNull();
    });

    // 方向键移动到第二项并按 Enter 选中
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    const betaOpt = menu.querySelector('[data-slash-skill="beta-coder"]') as HTMLElement;
    expect(betaOpt).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(await screen.findByTestId("composer-skill-chip-beta-coder")).toBeInTheDocument();

    // 模拟新安装技能并停用 beta-coder 后广播变更事件
    currentSkills = [
      { name: "alpha-writer", description: "写作润色助手", agentIds: ["main"] },
      { name: "beta-coder", description: "代码审查助手", agentIds: [] },
      { name: "gamma-chart", description: "可视化图表生成", agentIds: ["main"] },
    ];
    notifySkillsCatalogChanged();

    fireEvent.change(textarea, { target: { value: "/" } });
    const refreshedMenu = await screen.findByTestId("composer-slash-menu");
    await waitFor(() => {
      expect(refreshedMenu.querySelector('[data-slash-skill="gamma-chart"]')).not.toBeNull();
      expect(refreshedMenu.querySelector('[data-slash-skill="beta-coder"]')).toBeNull();
    });

    // 点击插入新技能
    fireEvent.click(refreshedMenu.querySelector('[data-slash-skill="gamma-chart"]') as HTMLElement);
    expect(await screen.findByTestId("composer-skill-chip-gamma-chart")).toBeInTheDocument();
  });

  test("activePlugins 收敛至「+ → 使用插件」二级面板，展示状态点并支持点选挂载为本轮插件胶囊", async () => {
    const onSend = vi.fn();
    render(
      <ToastProvider>
        <Composer
          onSend={onSend}
          auth={{ Authorization: "Bearer tok" }}
          activePlugins={[
            { id: "feishu-mcp", name: "飞书文档 MCP", kind: "mcp", status: "active", toolCount: 6 },
            { id: "notion-conn", name: "Notion 连接器", kind: "connector", status: "degraded", toolCount: 3 },
          ]}
        />
      </ToastProvider>,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: "更多选项" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });

    // 一级菜单不再平铺底部插件列表
    expect(screen.queryByTestId("composer-menu-active-plugins")).toBeNull();
    fireEvent.click(await screen.findByTestId("composer-menu-plugins"));

    const section = await screen.findByTestId("composer-menu-active-plugins");
    expect(within(section).getByText("飞书文档 MCP")).toBeInTheDocument();
    expect(within(section).getByText("6 工具")).toBeInTheDocument();
    const feishuBtn = screen.getByTestId("composer-active-plugin-feishu-mcp");
    expect(feishuBtn).toHaveAttribute("data-plugin-status", "active");
    expect(screen.getByTestId("composer-active-plugin-notion-conn")).toHaveAttribute("data-plugin-status", "degraded");

    // 点击插件后在输入框上方挂载插件胶囊，发送时附带 [使用插件] 提示并清空胶囊
    fireEvent.click(feishuBtn);
    const chip = await screen.findByTestId("composer-plugin-chip-feishu-mcp");
    expect(chip).toHaveTextContent("飞书文档 MCP");
    expect(chip).toHaveTextContent("MCP");

    fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "帮我查一下周报文档" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    const sent = onSend.mock.calls[0]?.[0] as string;
    expect(sent).toContain("[使用插件] 飞书文档 MCP (MCP)");
    expect(sent).toContain("帮我查一下周报文档");
    expect(screen.queryByTestId("composer-plugin-chip-feishu-mcp")).toBeNull();
  });
});
