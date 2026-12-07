import { describe, expect, test } from "vitest";
import { MAIN_AGENT, PRESET_STARTERS, agentFromApiRow } from "./agents";
import {
  findStarterPlaceholderRange,
  resolveNewSessionStarters,
  type StarterCategory,
} from "./newSessionStarters";

function assertValidCategories(categories: readonly StarterCategory[]) {
  expect(categories.length).toBeGreaterThanOrEqual(3);
  const categoryIds = new Set<string>();
  const templateIds = new Set<string>();
  for (const cat of categories) {
    expect(categoryIds.has(cat.id)).toBe(false);
    categoryIds.add(cat.id);
    expect(cat.label.trim().length).toBeGreaterThan(0);
    expect(cat.mobileHint.trim().length).toBeGreaterThan(0);
    expect(cat.templates.length).toBeGreaterThanOrEqual(3);
    for (const tpl of cat.templates) {
      expect(templateIds.has(tpl.id)).toBe(false);
      templateIds.add(tpl.id);
      expect(tpl.tag.length).toBeGreaterThanOrEqual(2);
      expect(tpl.tag.length).toBeLessThanOrEqual(4);
      const range = findStarterPlaceholderRange(tpl.prompt);
      expect(range, `template ${tpl.id} must include a selectable [placeholder]`).not.toBeNull();
      if (range) {
        const token = tpl.prompt.slice(range[0], range[1]);
        expect(token.startsWith("[")).toBe(true);
        expect(token.endsWith("]")).toBe(true);
      }
    }
  }
}

describe("findStarterPlaceholderRange", () => {
  test("命中首个合法中括号占位符并返回包含中括号的区间", () => {
    const prompt = "定位并修复 [报错日志或接口路径] 的根因，给出最小改动方案并补单测验证。";
    const range = findStarterPlaceholderRange(prompt);
    expect(range).not.toBeNull();
    expect(range && prompt.slice(range[0], range[1])).toBe("[报错日志或接口路径]");
  });

  test("存在多个占位符时仅命中第一个，并忽略未闭合前括号", () => {
    const multi = "对比 [方案 A] 与 [方案 B] 的成本。";
    const r1 = findStarterPlaceholderRange(multi);
    expect(r1 && multi.slice(r1[0], r1[1])).toBe("[方案 A]");

    const unclosed = "说明 [未闭合 [目标模块] 的边界";
    const r2 = findStarterPlaceholderRange(unclosed);
    expect(r2 && unclosed.slice(r2[0], r2[1])).toBe("[目标模块]");
  });

  test("跳过 markdown checkbox、单字符、纯空白、跨行或超长中括号", () => {
    expect(findStarterPlaceholderRange("- [ ] 待办事项")).toBeNull();
    expect(findStarterPlaceholderRange("- [x] 已完成事项")).toBeNull();
    expect(findStarterPlaceholderRange("- [  ] 空白占位")).toBeNull();
    expect(findStarterPlaceholderRange("单字 [a] 不应选中")).toBeNull();
    expect(findStarterPlaceholderRange("跨行 [第一行\n第二行] 不应选中")).toBeNull();
    expect(findStarterPlaceholderRange(`[${"长".repeat(41)}]`)).toBeNull();
    expect(findStarterPlaceholderRange("没有中括号的普通文本")).toBeNull();

    const mixed = "- [ ] 先处理 [接口路径] 再回归";
    const range = findStarterPlaceholderRange(mixed);
    expect(range && mixed.slice(range[0], range[1])).toBe("[接口路径]");
  });
});

describe("resolveNewSessionStarters", () => {
  test("默认 MAIN_AGENT 返回 4 大高频场景分类与可执行模板，且不再包含低价值旧样例", () => {
    expect(MAIN_AGENT.starters).toHaveLength(3);
    for (const s of MAIN_AGENT.starters ?? []) {
      expect(s).not.toContain("整理成表格");
      expect(s).not.toContain("请假邮件");
      expect(s).not.toContain("new Set");
    }

    const model = resolveNewSessionStarters(MAIN_AGENT);
    expect(model.mode).toBe("categories");
    if (model.mode !== "categories") return;
    expect(model.subtitle).toBe("工程 · 科研 · 深度交付，随时直达");
    expect(model.categories.map((c) => c.id)).toEqual(["code", "research", "doc", "site"]);
    assertValidCategories(model.categories);

    // 未传 starters 或浅拷贝默认 starters 时同样返回 categories
    const omitted = resolveNewSessionStarters({
      id: "main",
      name: "全能助手",
      description: "",
    });
    expect(omitted.mode).toBe("categories");

    const cloned = resolveNewSessionStarters({
      ...MAIN_AGENT,
      starters: [...(MAIN_AGENT.starters ?? [])],
    });
    expect(cloned.mode).toBe("categories");
  });

  test("调用方对 main 或预设助手显式覆写自定义 starters 时返回 custom 模式", () => {
    const mainOverride = resolveNewSessionStarters({
      id: "main",
      name: "全能助手",
      description: MAIN_AGENT.description,
      starters: ["自定义起步 1", "自定义起步 2"],
    });
    expect(mainOverride).toEqual({
      mode: "custom",
      subtitle: "工程 · 科研 · 深度交付，随时直达",
      starters: ["自定义起步 1", "自定义起步 2"],
    });

    const codingOverride = resolveNewSessionStarters({
      id: "coding-assistant",
      name: "编程助手",
      description: "编程",
      starters: ["只跑 lint"],
    });
    expect(codingOverride).toEqual({
      mode: "custom",
      subtitle: "读仓 · 定位 · 改码 · 跑测闭环",
      starters: ["只跑 lint"],
    });
  });

  test("4 个平台预设助手默认返回各自专属分类与副标题", () => {
    const expectedSubtitles: Record<string, string> = {
      "coding-assistant": "读仓 · 定位 · 改码 · 跑测闭环",
      "research-assistant": "检索 · 溯源 · 精读 · 论证交付",
      "office-assistant": "周报 · 方案 · 表格 · 纪要直出",
      "general-assistant": "任务拆解 · 调研 · 文档 · 交付",
    };

    for (const [id, subtitle] of Object.entries(expectedSubtitles)) {
      expect(PRESET_STARTERS[id]).toHaveLength(3);
      const agent = agentFromApiRow({ id, name: id, preset: true });
      const model = resolveNewSessionStarters(agent);
      expect(model.mode).toBe("categories");
      if (model.mode !== "categories") continue;
      expect(model.subtitle).toBe(subtitle);
      assertValidCategories(model.categories);
    }
  });

  test("未知/自定义市场智能体：有 starters 走 custom，无 starters 回落精炼通用分类", () => {
    const withCustom = resolveNewSessionStarters({
      id: "patent-advisor",
      name: "专利顾问",
      description: "专注专利检索与权利要求撰写",
      starters: ["检索同族专利并分析风险", "起草独立权利要求"],
    });
    expect(withCustom).toEqual({
      mode: "custom",
      subtitle: "专注专利检索与权利要求撰写",
      starters: ["检索同族专利并分析风险", "起草独立权利要求"],
    });

    const withoutStarters = resolveNewSessionStarters({
      id: "market-bot-empty",
      name: "行业助手",
      description: "专注新能源行业分析",
      starters: [],
    });
    expect(withoutStarters.mode).toBe("categories");
    if (withoutStarters.mode === "categories") {
      expect(withoutStarters.subtitle).toBe("专注新能源行业分析");
      assertValidCategories(withoutStarters.categories);
    }
  });
});
