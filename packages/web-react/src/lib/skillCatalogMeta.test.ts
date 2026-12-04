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

  test("精选权重综合目录权重、官方标记、featuredRank 与活跃度信号", () => {
    const hotOfficial = getSkillFeaturedWeight({
      name: "office-suite",
      official: true,
      useCount30d: 80,
    });
    const plain = getSkillFeaturedWeight({ name: "random-helper" });
    const ranked = getSkillFeaturedWeight({ name: "ranked-card", featuredRank: 1 });

    expect(hotOfficial).toBeGreaterThan(plain);
    expect(ranked).toBeGreaterThan(plain);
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
