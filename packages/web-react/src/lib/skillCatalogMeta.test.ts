import { describe, expect, test } from "vitest";
import {
  SKILL_CATALOG_META,
  SKILL_ICON_ASSET_KEYS,
  SKILL_STORE_CATEGORIES,
  buildCatalogSamplePrompts,
  getSkillFeaturedWeight,
  marketplaceCardToMetaInput,
  resolveSkillCatalogMeta,
  resolveSkillCategory,
  resolveSkillIconAsset,
} from "./skillCatalogMeta";

describe("skillCatalogMeta", () => {
  test("全部 16 枚定制 WebP 图标键合法且能被精确解析", () => {
    expect(SKILL_ICON_ASSET_KEYS).toHaveLength(16);
    for (const key of SKILL_ICON_ASSET_KEYS) {
      const resolved = resolveSkillIconAsset({ name: key });
      expect(resolved.key).toBe(key);
      expect(resolved.url).toBe(`/assets/skills/${key}.webp`);
    }
  });

  test("已知核心技能返回人话中文名、消费级分类、定制图标与 3 条示例问句", () => {
    const office = resolveSkillCatalogMeta({ name: "office-suite" });
    expect(office.matchedCatalog).toBe(true);
    expect(office.displayName).toBe("全能办公套件");
    expect(office.category).toBe("办公文档");
    expect(office.iconUrl).toBe("/assets/skills/office-suite.webp");
    expect(office.samplePrompts).toHaveLength(3);

    const research = resolveSkillCatalogMeta({ name: "deep_research" });
    expect(research.matchedCatalog).toBe(true);
    expect(research.category).toBe("科研学术");
    expect(research.iconKey).toBe("deep-research");

    expect(Object.keys(SKILL_CATALOG_META).length).toBeGreaterThanOrEqual(25);
  });

  test("未知社区技能按语义关键词精准映射图标与 7 大消费级分类", () => {
    expect(resolveSkillIconAsset({ name: "moomoo-grid", description: "量化网格股票交易策略" })).toEqual({
      key: "data-analysis",
      url: "/assets/skills/data-analysis.webp",
    });
    expect(resolveSkillCategory({ name: "moomoo-grid", description: "量化网格股票交易策略" })).toBe("数据分析");

    expect(resolveSkillIconAsset({ name: "zapier-sync", description: "定时触发多应用工作流同步" })).toEqual({
      key: "scheduled-tasks",
      url: "/assets/skills/scheduled-tasks.webp",
    });
    expect(resolveSkillCategory({ name: "zapier-sync", description: "定时触发多应用工作流同步" })).toBe("自动化");

    expect(resolveSkillIconAsset({ name: "hubspot-crm", description: "读取 HubSpot CRM 商机" })).toEqual({
      key: "browser",
      url: "/assets/skills/browser.webp",
    });

    expect(resolveSkillCategory({ name: "custom-tool", category: "coding" })).toBe("研发编程");
    expect(SKILL_STORE_CATEGORIES).toContain(resolveSkillCategory({ name: "mystery-skill" }));
  });

  test("示例问句生成优先融合 useCases 并始终补足 3 条去重中文问句", () => {
    const prompts = buildCatalogSamplePrompts(
      {
        name: "hubspot-crm",
        description: "检索客户与商机阶段",
        category: "efficiency",
        useCases: ["查看 Acme 这家公司的最新跟进状态", "统计本月即将关单的商机"],
      },
      "HubSpot",
    );
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("Acme");
    expect(prompts[1]).toContain("商机");
    expect(new Set(prompts).size).toBe(3);
  });

  test("完整映射后端 8 个 MARKETPLACE_CATEGORIES 到前端 7 个消费级商店分类", () => {
    const cases: Array<[string, string]> = [
      ["office-docs", "办公文档"],
      ["data-analysis", "数据分析"],
      ["coding-dev", "研发编程"],
      ["research-academic", "科研学术"],
      ["design-creative", "内容创作"],
      ["finance-business", "数据分析"],
      ["daily-tools", "效率工具"],
      ["skill-pack", "效率工具"],
    ];
    for (const [backendCategory, expectedStoreCategory] of cases) {
      const resolved = resolveSkillCatalogMeta({
        slug: `unknown-${backendCategory}`,
        name: `通用技能 ${backendCategory}`,
        description: "用于验证分类映射的通用技能",
        category: backendCategory,
        tags: [],
      });
      expect(resolved.category).toBe(expectedStoreCategory);
      expect(SKILL_STORE_CATEGORIES).toContain(resolved.category);
    }
  });

  test("精选权重综合目录权重、官方标记、featuredRank 与活跃度信号，且 featuredRank 1..26 严格按升序排在最前", () => {
    const hotOfficialUnranked = getSkillFeaturedWeight({
      name: "office-suite",
      official: true,
      useCount30d: 80,
      users30d: 50,
    });
    const plain = getSkillFeaturedWeight({ name: "random-helper" });
    const rank1 = getSkillFeaturedWeight({ name: "rank-1-skill", featuredRank: 1 });
    const rank2Hot = getSkillFeaturedWeight({
      name: "office-suite",
      featuredRank: 2,
      official: true,
      useCount30d: 500,
      users30d: 200,
    });
    const rank26 = getSkillFeaturedWeight({ name: "rank-26-skill", featuredRank: 26 });
    const rank5Plain = getSkillFeaturedWeight({ name: "rank-5-a", featuredRank: 5 });
    const rank5Official = getSkillFeaturedWeight({
      name: "rank-5-b",
      featuredRank: 5,
      official: true,
      installCount: 40,
    });

    expect(hotOfficialUnranked).toBeGreaterThan(plain);
    expect(rank1).toBeGreaterThan(rank2Hot);
    expect(rank2Hot).toBeGreaterThan(rank26);
    expect(rank26).toBeGreaterThan(hotOfficialUnranked);
    expect(rank5Official).toBeGreaterThan(rank5Plain);

    // 验证 1..48 全序列严格单调递减
    const scores = Array.from({ length: 48 }, (_, idx) =>
      getSkillFeaturedWeight({ name: `seed-skill-${idx + 1}`, featuredRank: idx + 1, official: true }),
    );
    for (let i = 1; i < scores.length; i += 1) {
      expect(scores[i - 1]!).toBeGreaterThan(scores[i]!);
    }
  });

  test("22 个精选外部开源技能全部命中目录元数据，精确映射到 7 类商店分类、合法图标与 3 条非空示例句", () => {
    const expectedCurated: ReadonlyArray<{
      slug: string;
      displayName: string;
      category: (typeof SKILL_STORE_CATEGORIES)[number];
      iconKey: (typeof SKILL_ICON_ASSET_KEYS)[number];
      featuredWeight: number;
    }> = [
      { slug: "marketing-copywriting", displayName: "营销文案撰写", category: "内容创作", iconKey: "document-writing", featuredWeight: 68 },
      { slug: "seo-audit", displayName: "SEO 深度诊断", category: "内容创作", iconKey: "web-context", featuredWeight: 67 },
      { slug: "drawio-diagram", displayName: "Draw.io 架构与流程图", category: "办公文档", iconKey: "slides", featuredWeight: 66 },
      { slug: "brainstorming", displayName: "结构化头脑风暴", category: "效率工具", iconKey: "skill-authoring", featuredWeight: 65 },
      { slug: "writing-plans", displayName: "实施计划拆解", category: "研发编程", iconKey: "coding-suite", featuredWeight: 64 },
      { slug: "react-best-practices", displayName: "React 性能最佳实践", category: "研发编程", iconKey: "site-design-craft", featuredWeight: 63 },
      { slug: "web-design-guidelines", displayName: "Web 界面与无障碍审计", category: "研发编程", iconKey: "site-design-craft", featuredWeight: 62 },
      { slug: "postgres-best-practices", displayName: "PostgreSQL 性能与调优", category: "研发编程", iconKey: "data-analysis", featuredWeight: 61 },
      { slug: "exploratory-data-analysis", displayName: "探索性数据分析 (EDA)", category: "数据分析", iconKey: "data-analysis", featuredWeight: 60 },
      { slug: "deliver-prd", displayName: "PRD 需求文档编写", category: "办公文档", iconKey: "document-writing", featuredWeight: 59 },
      { slug: "mcp-builder", displayName: "MCP 服务构建指南", category: "自动化", iconKey: "coding-suite", featuredWeight: 58 },
      { slug: "webapp-testing", displayName: "Web 应用自动化测试", category: "自动化", iconKey: "browser", featuredWeight: 57 },
      { slug: "internal-comms", displayName: "内部沟通与周报公告", category: "办公文档", iconKey: "office-suite", featuredWeight: 56 },
      { slug: "obsidian-markdown", displayName: "Obsidian 知识库规范", category: "效率工具", iconKey: "memory-management", featuredWeight: 55 },
      { slug: "json-canvas", displayName: "JSON Canvas 可视化画布", category: "效率工具", iconKey: "slides", featuredWeight: 54 },
      { slug: "owasp-security-code-review", displayName: "OWASP 安全代码审计", category: "研发编程", iconKey: "coding-suite", featuredWeight: 53 },
      { slug: "using-git-worktrees", displayName: "Git Worktree 隔离开发", category: "研发编程", iconKey: "coding-suite", featuredWeight: 52 },
      { slug: "ab-test-analysis", displayName: "A/B 测试与实验分析", category: "数据分析", iconKey: "data-analysis", featuredWeight: 51 },
      { slug: "cohort-analysis", displayName: "留存队列与漏斗分析", category: "数据分析", iconKey: "office-spreadsheet", featuredWeight: 50 },
      { slug: "discover-competitive-analysis", displayName: "竞品深度分析", category: "内容创作", iconKey: "deep-research", featuredWeight: 49 },
      { slug: "launch-strategy", displayName: "产品发布策略", category: "内容创作", iconKey: "site-publishing", featuredWeight: 48 },
      { slug: "mermaid-diagram", displayName: "Mermaid 多类型图表", category: "科研学术", iconKey: "slides", featuredWeight: 47 },
    ];

    expect(expectedCurated).toHaveLength(22);
    const coveredCategories = new Set<string>();
    for (const item of expectedCurated) {
      const resolved = resolveSkillCatalogMeta({ slug: item.slug, name: item.slug });
      expect(resolved.matchedCatalog).toBe(true);
      expect(resolved.displayName).toBe(item.displayName);
      expect(resolved.category).toBe(item.category);
      expect(SKILL_STORE_CATEGORIES).toContain(resolved.category);
      expect(resolved.iconKey).toBe(item.iconKey);
      expect(SKILL_ICON_ASSET_KEYS).toContain(resolved.iconKey);
      expect(resolved.iconUrl).toBe(`/assets/skills/${item.iconKey}.webp`);
      expect(resolved.featuredWeight).toBe(item.featuredWeight);
      expect(resolved.samplePrompts).toHaveLength(3);
      for (const prompt of resolved.samplePrompts) {
        expect(prompt.trim().length).toBeGreaterThan(0);
      }
      expect(new Set(resolved.samplePrompts).size).toBe(3);
      coveredCategories.add(resolved.category);
    }
    // 22 个精选技能完整覆盖全部 7 大消费级商店分类
    expect(coveredCategories.size).toBe(SKILL_STORE_CATEGORIES.length);
  });

  test("marketplaceCardToMetaInput 正确透传市场卡片元数据", () => {
    const input = marketplaceCardToMetaInput({
      slug: "pdf-extractor",
      kind: "skill",
      name: "PDF 提取器",
      description: "批量提取 PDF 合同条款",
      tags: ["PDF", "合同"],
      category: "office",
      useCases: ["提取合同付款节点"],
    });
    expect(input.slug).toBe("pdf-extractor");
    expect(resolveSkillIconAsset(input).key).toBe("pdf-tools");
    expect(resolveSkillCategory(input)).toBe("办公文档");
  });
});
