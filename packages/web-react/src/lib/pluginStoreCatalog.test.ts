import { describe, expect, it } from "vitest";
import {
  CONSUMER_STORE_PRESET_SLUGS,
  formatPluginPromptText,
  getConsumerStorePresets,
  getPluginSectionLabel,
  getPluginStoreMeta,
  PLUGIN_STORE_CATALOG,
  PLUGIN_STORE_SECTIONS,
  type PluginBrandKey,
  type PluginHeroTheme,
  resolvePluginBrandKey,
} from "./pluginStoreCatalog";

const JARGON_PATTERN =
  /\b(?:MCP|SSE|Streamable\s*HTTP|Bearer|Query\s*Key|Remote\s*MCP|WebSearch|WebFetch)\b|声明式|受管浏览器|官方\s*MCP/i;

const VALID_BRANDS = new Set<PluginBrandKey>([
  "github",
  "notion",
  "feishu",
  "mail",
  "webdav",
  "amap",
  "baidu",
  "tencent",
  "bailian",
  "bocha",
  "dingtalk",
  "wecom",
  "modelscope",
  "zsxq",
  "weibo",
  "zhihu",
  "bili",
  "douyin",
  "literature",
  "finance",
  "linear",
  "generic",
]);

const VALID_HERO_THEMES = new Set<PluginHeroTheme>([
  "sky",
  "mint",
  "violet",
  "amber",
  "rose",
  "slate",
]);

describe("pluginStoreCatalog", () => {
  it("provides curated consumer metadata for all built-in plugins and curated presets", () => {
    const requiredSlugs = [
      "github",
      "notion",
      "feishu",
      "imap",
      "webdav",
      "knowledge-planet",
      "weibo",
      "zhihu",
      "bili-account",
      "bili",
      "douyin",
      "literature-db",
      "tonghuashun",
      "linear",
      ...CONSUMER_STORE_PRESET_SLUGS,
    ];

    for (const slug of requiredSlugs) {
      const meta = PLUGIN_STORE_CATALOG[slug];
      expect(meta, `missing curated catalog entry for ${slug}`).toBeDefined();
      expect(meta.slug).toBe(slug);
      expect(meta.displayName.length).toBeGreaterThan(0);
      expect(meta.tagline.length).toBeGreaterThan(0);
      expect(meta.tagline.length).toBeLessThanOrEqual(26);
      expect(meta.developer.length).toBeGreaterThan(0);
      expect(VALID_BRANDS.has(meta.brandKey)).toBe(true);
      expect(VALID_HERO_THEMES.has(meta.heroTheme)).toBe(true);
      expect(meta.capabilities.length).toBeGreaterThanOrEqual(3);
      expect(meta.capabilities.length).toBeLessThanOrEqual(5);
      expect(meta.samplePrompts).toHaveLength(3);

      expect(meta.displayName).not.toMatch(JARGON_PATTERN);
      expect(meta.tagline).not.toMatch(JARGON_PATTERN);
      if (meta.description) {
        expect(meta.description).not.toMatch(JARGON_PATTERN);
      }
      for (const cap of meta.capabilities) {
        expect(cap).not.toMatch(JARGON_PATTERN);
      }
      for (const sample of meta.samplePrompts) {
        expect(sample.mention.length).toBeGreaterThan(0);
        expect(sample.prompt.length).toBeGreaterThan(0);
        expect(sample.mention).not.toMatch(JARGON_PATTERN);
        expect(sample.prompt).not.toMatch(JARGON_PATTERN);
      }
    }
  });

  it("uses expected unified consumer section labels and tailored connect action labels", () => {
    expect(PLUGIN_STORE_SECTIONS).toEqual([
      { id: "popular", label: "热门" },
      { id: "office", label: "效率办公" },
      { id: "travel-search", label: "出行与搜索" },
      { id: "social", label: "社区内容" },
      { id: "dev-data", label: "研发与数据" },
    ]);
    expect(getPluginSectionLabel("office")).toBe("效率办公");
    expect(getPluginSectionLabel("social")).toBe("社区内容");

    expect(getPluginStoreMeta("amap-maps").displayName).toBe("高德地图");
    expect(getPluginStoreMeta("bocha-search").displayName).toBe("博查联网搜索");
    expect(getPluginStoreMeta("bailian-websearch").displayName).toBe("百炼联网搜索");
    expect(getPluginStoreMeta("bailian-webfetch").displayName).toBe("百炼网页精读");
    expect(getPluginStoreMeta("baidu-maps").displayName).toBe("百度地图");
    expect(getPluginStoreMeta("tencent-maps").displayName).toBe("腾讯地图");
    expect(getPluginStoreMeta("dingtalk-mcp-plaza").displayName).toBe("钉钉");
    expect(getPluginStoreMeta("wecom-official-mcp").displayName).toBe("企业微信");
    expect(getPluginStoreMeta("modelscope-hosted").displayName).toBe("魔搭工具箱");
    expect(getPluginStoreMeta("feishu-official-mcp").displayName).toBe("飞书云文档");

    expect(getPluginStoreMeta("github").connectActionLabel).toBe("一键授权安装");
    for (const qrSlug of ["knowledge-planet", "weibo", "zhihu", "bili-account", "douyin"]) {
      expect(getPluginStoreMeta(qrSlug).connectActionLabel).toBe("扫码授权安装");
    }
    expect(getPluginStoreMeta("notion").connectActionLabel).toBe("安装并连接");
    expect(getPluginStoreMeta("amap-maps").connectActionLabel).toBe("安装并连接");
  });

  it("getConsumerStorePresets skips feishu-official-mcp when feishu exists and keeps it otherwise", () => {
    const allPresets = getConsumerStorePresets(new Set());
    expect(allPresets.map((p) => p.slug)).toEqual([...CONSUMER_STORE_PRESET_SLUGS]);
    expect(allPresets.some((p) => p.slug === "bailian-custom")).toBe(false);
    expect(allPresets.some((p) => p.slug === "bailian-amap-maps")).toBe(false);
    expect(allPresets.some((p) => p.slug === "feishu-official-mcp")).toBe(true);

    const withFeishu = getConsumerStorePresets(new Set(["feishu"]));
    expect(withFeishu.some((p) => p.slug === "feishu-official-mcp")).toBe(false);
    expect(withFeishu).toHaveLength(CONSUMER_STORE_PRESET_SLUGS.length - 1);

    const withExisting = getConsumerStorePresets(new Set(["feishu", "amap-maps", "bocha-search"]));
    expect(withExisting.some((p) => p.slug === "feishu-official-mcp")).toBe(false);
    expect(withExisting.some((p) => p.slug === "amap-maps")).toBe(false);
    expect(withExisting.some((p) => p.slug === "bocha-search")).toBe(false);
    expect(withExisting).toHaveLength(CONSUMER_STORE_PRESET_SLUGS.length - 3);
  });

  it("resolvePluginBrandKey maps exact slugs, heuristics, and generic fallbacks", () => {
    expect(resolvePluginBrandKey("github")).toBe("github");
    expect(resolvePluginBrandKey("imap")).toBe("mail");
    expect(resolvePluginBrandKey("knowledge-planet")).toBe("zsxq");
    expect(resolvePluginBrandKey("bili-account")).toBe("bili");
    expect(resolvePluginBrandKey("tonghuashun")).toBe("finance");
    expect(resolvePluginBrandKey("ths")).toBe("finance");
    expect(resolvePluginBrandKey("amap-maps")).toBe("amap");

    expect(resolvePluginBrandKey("custom-stock-feed", "美股行情助手")).toBe("finance");
    expect(resolvePluginBrandKey("my-company-tool", "企业邮箱收发")).toBe("mail");
    expect(resolvePluginBrandKey("cnki-helper", "知网论文检索")).toBe("literature");
    expect(resolvePluginBrandKey("corp-lark-sync")).toBe("feishu");
    expect(resolvePluginBrandKey("unknown-custom-tool", "自定义书签")).toBe("generic");
  });

  it("getPluginStoreMeta handles known slugs, community categories, useCases, and jargon-free fallbacks", () => {
    expect(getPluginStoreMeta("GitHub").displayName).toBe("GitHub");

    const custom = getPluginStoreMeta("my-bookmarks-mcp", {
      label: "个人书签 官方 MCP",
      description: "通过 Streamable HTTP Bearer 接入个人收藏夹",
      category: "office-docs",
    });
    expect(custom.displayName).toBe("个人书签");
    expect(custom.section).toBe("office");
    expect(custom.displayName).not.toMatch(JARGON_PATTERN);
    expect(custom.tagline).not.toMatch(JARGON_PATTERN);
    expect(custom.brandKey).toBe("generic");
    expect(custom.samplePrompts).toHaveLength(3);
    expect(custom.samplePrompts.every((p) => p.mention === "个人书签")).toBe(true);

    const community = getPluginStoreMeta("hubspot-crm", {
      label: "HubSpot",
      description: "读取与检索 HubSpot CRM 联系人、公司、商机与跟进清单",
      category: "office-docs",
      developer: "社区插件",
      useCases: ["看下 Acme 这家公司在 HubSpot 里的情况", "我名下本月要关单的商机有哪些"],
    });
    expect(community.displayName).toBe("HubSpot");
    expect(community.section).toBe("office");
    expect(community.developer).toBe("社区插件");
    expect(community.samplePrompts).toEqual([
      { mention: "HubSpot", prompt: "看下 Acme 这家公司在 HubSpot 里的情况" },
      { mention: "HubSpot", prompt: "我名下本月要关单的商机有哪些" },
    ]);
  });

  it("formatPluginPromptText formats mention and prompt with leading @", () => {
    expect(
      formatPluginPromptText({
        mention: "高德地图",
        prompt: "查今天上海陆家嘴天气，并推荐周边评分高的咖啡馆",
      }),
    ).toBe("@高德地图 查今天上海陆家嘴天气，并推荐周边评分高的咖啡馆");
  });
});
