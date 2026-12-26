import { describe, expect, it } from "vitest";
import {
  CONSUMER_STORE_PRESET_SLUGS,
  PLUGIN_STORE_CATALOG,
  PLUGIN_STORE_SECTIONS,
  type PluginBrandKey,
  type PluginHeroTheme,
  formatPluginPromptText,
  getConsumerStorePresets,
  getPluginSectionLabel,
  getPluginStoreMeta,
  resolvePluginBrandKey,
} from "./pluginStoreCatalog";
import {
  MODAL_QUICK_PRESET_SLUGS,
  REMOTE_MCP_PRESETS,
  REMOTE_MCP_PRESET_CATEGORIES,
  detectTransportFromUrl,
  findMatchingServerForPreset,
  maskSensitiveRemoteMcpUrl,
  matchesRemoteMcpPresetSearch,
} from "./remoteMcpPresets";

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
  "context7",
  "deepwiki",
  "exa",
  "jina",
  "pubmed",
  "huggingface",
  "firecrawl",
  "microsoft",
  "aws",
  "cloudflare",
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

const INSTANT_INSTALL_SLUGS = [
  "context7",
  "deepwiki",
  "exa",
  "jina",
  "pubmed",
  "huggingface",
  "firecrawl",
  "microsoft-learn",
  "aws-docs",
  "cloudflare-docs",
] as const;

const POPULAR_SLUGS = [
  "context7",
  "deepwiki",
  "exa",
  "jina",
  "pubmed",
  "huggingface",
  "github",
  "amap-maps",
] as const;

const REMOVED_PRESET_SLUGS = [
  "bailian-websearch",
  "bailian-webfetch",
  "bailian-amap-maps",
  "bailian-custom",
  "bocha-search",
  "baidu-maps",
  "tencent-maps",
  "modelscope-hosted",
  "feishu-official-mcp",
  "dingtalk-mcp-plaza",
  "wecom-official-mcp",
] as const;

describe("remoteMcpPresets", () => {
  it("exposes exactly 11 curated official presets (10 instant-install + amap-maps) with verified URLs", () => {
    expect(REMOTE_MCP_PRESETS).toHaveLength(11);
    expect(REMOTE_MCP_PRESETS.map((p) => p.slug)).toEqual([
      ...INSTANT_INSTALL_SLUGS,
      "amap-maps",
    ]);

    expect(REMOTE_MCP_PRESET_CATEGORIES).toEqual([
      { id: "dev-docs", label: "研发与文档" },
      { id: "research-search", label: "科研与检索" },
      { id: "daily-work", label: "效率与日常" },
    ]);

    expect(MODAL_QUICK_PRESET_SLUGS).toEqual(["context7", "deepwiki", "pubmed", "amap-maps"]);

    const expectedUrls: Record<string, string> = {
      context7: "https://mcp.context7.com/mcp",
      deepwiki: "https://mcp.deepwiki.com/mcp",
      exa: "https://mcp.exa.ai/mcp",
      jina: "https://mcp.jina.ai/v1",
      pubmed: "https://pubmed.mcp.claude.com/mcp",
      huggingface: "https://huggingface.co/mcp",
      firecrawl: "https://mcp.firecrawl.dev/v2/mcp",
      "microsoft-learn": "https://learn.microsoft.com/api/mcp",
      "aws-docs": "https://knowledge-mcp.global.api.aws",
      "cloudflare-docs": "https://docs.mcp.cloudflare.com/mcp",
      "amap-maps": "https://mcp.amap.com/mcp",
    };

    for (const preset of REMOTE_MCP_PRESETS) {
      expect(preset.defaultUrl).toBe(expectedUrls[preset.slug]);
      expect(preset.transport).toBe("streamable-http");
      if (preset.slug === "amap-maps") {
        expect(preset.authMode).toBe("query-param");
        expect(preset.queryParamName).toBe("key");
        expect(preset.instantInstall).toBe(false);
        expect(preset.category).toBe("daily-work");
      } else {
        expect(preset.authMode).toBe("none");
        expect(preset.instantInstall).toBe(true);
        expect(["dev-docs", "research-search"]).toContain(preset.category);
      }
    }

    const activeSlugs = new Set(REMOTE_MCP_PRESETS.map((p) => p.slug));
    for (const removed of REMOVED_PRESET_SLUGS) {
      expect(activeSlugs.has(removed)).toBe(false);
    }
  });

  it("keeps helper utilities working for URL masking, transport detection, server matching, and search", () => {
    expect(maskSensitiveRemoteMcpUrl("https://mcp.amap.com/mcp?key=secret123&mode=1")).toBe(
      "https://mcp.amap.com/mcp?key=••••&mode=1",
    );
    expect(detectTransportFromUrl("https://mcp.context7.com/mcp")).toBe("streamable-http");
    expect(detectTransportFromUrl("https://example.com/sse")).toBe("sse");
    expect(detectTransportFromUrl("https://mcp.jina.ai/v1")).toBeNull();

    const context7 = REMOTE_MCP_PRESETS.find((p) => p.slug === "context7");
    expect(context7).toBeDefined();
    if (!context7) return;

    expect(matchesRemoteMcpPresetSearch(context7, "react")).toBe(true);
    expect(matchesRemoteMcpPresetSearch(context7, "unrelated-xyz")).toBe(false);

    const matched = findMatchingServerForPreset(context7, [
      {
        id: "srv-1",
        slug: "custom-ctx",
        name: "Context7",
        url: "https://mcp.context7.com/mcp/",
        transport: "streamable-http",
        authType: "none",
        enabled: true,
        hasCredentials: false,
        headerKeys: [],
        tools: [],
        toolCount: 0,
        lastProbedAt: null,
        lastProbeError: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);
    expect(matched?.id).toBe("srv-1");
  });
});

describe("pluginStoreCatalog", () => {
  it("商店标题和说明用中文表达用途，不改变服务名或对话提及", () => {
    for (const entry of Object.values(PLUGIN_STORE_CATALOG)) {
      expect(entry.displayName, entry.slug).toMatch(/[一-龥]/);
      expect(entry.description, entry.slug).toMatch(/[一-龥]/);
      if (entry.serviceName) {
        expect(entry.samplePrompts[0].mention, entry.slug).toBe(entry.serviceName);
      }
    }
  });

  it("provides curated consumer metadata for all built-in plugins and 11 store presets with zero jargon", () => {
    expect(CONSUMER_STORE_PRESET_SLUGS).toEqual([...INSTANT_INSTALL_SLUGS, "amap-maps"]);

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
      "ths",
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
      expect(["dev-docs", "research-search", "daily-work"]).toContain(meta.section);
      expect(VALID_BRANDS.has(meta.brandKey)).toBe(true);
      expect(meta.brandKey).not.toBe("generic");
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

  it("marks the 10 instant-install presets and expected popular plugins cleanly", () => {
    for (const slug of INSTANT_INSTALL_SLUGS) {
      const meta = getPluginStoreMeta(slug);
      expect(meta.instantInstall).toBe(true);
      expect(meta.badgeText).toBe("免配置");
      expect(meta.connectActionLabel).toBe("一键启用");
    }

    const amap = getPluginStoreMeta("amap-maps");
    expect(amap.displayName).toBe("高德地图");
    expect(amap.section).toBe("daily-work");
    expect(amap.instantInstall).toBe(false);
    expect(amap.popular).toBe(true);
    expect(amap.connectActionLabel).toBe("安装并连接");

    for (const slug of POPULAR_SLUGS) {
      expect(getPluginStoreMeta(slug).popular, `${slug} should be popular`).toBe(true);
    }

    expect(getPluginStoreMeta("github").connectActionLabel).toBe("一键授权安装");
    for (const qrSlug of ["knowledge-planet", "weibo", "zhihu", "bili-account", "douyin"]) {
      expect(getPluginStoreMeta(qrSlug).connectActionLabel).toBe("扫码授权安装");
    }
    expect(getPluginStoreMeta("notion").connectActionLabel).toBe("安装并连接");
  });

  it("uses expected unified consumer section labels", () => {
    expect(PLUGIN_STORE_SECTIONS).toEqual([
      { id: "instant", label: "即装即用" },
      { id: "dev-docs", label: "研发与文档" },
      { id: "research-search", label: "科研与检索" },
      { id: "daily-work", label: "效率与日常" },
    ]);
    expect(getPluginSectionLabel("instant")).toBe("即装即用");
    expect(getPluginSectionLabel("dev-docs")).toBe("研发与文档");
    expect(getPluginSectionLabel("research-search")).toBe("科研与检索");
    expect(getPluginSectionLabel("daily-work")).toBe("效率与日常");
  });

  it("getConsumerStorePresets returns all 11 presets in order and deduplicates existing slugs", () => {
    const allPresets = getConsumerStorePresets(new Set());
    expect(allPresets.map((p) => p.slug)).toEqual([...CONSUMER_STORE_PRESET_SLUGS]);
    expect(allPresets).toHaveLength(11);

    const withExisting = getConsumerStorePresets(new Set(["context7", "pubmed", "amap-maps"]));
    expect(withExisting.some((p) => p.slug === "context7")).toBe(false);
    expect(withExisting.some((p) => p.slug === "pubmed")).toBe(false);
    expect(withExisting.some((p) => p.slug === "amap-maps")).toBe(false);
    expect(withExisting).toHaveLength(8);
  });

  it("resolvePluginBrandKey maps all 10 new brands, ths, amap-maps, heuristics, and generic fallbacks", () => {
    expect(resolvePluginBrandKey("context7")).toBe("context7");
    expect(resolvePluginBrandKey("deepwiki")).toBe("deepwiki");
    expect(resolvePluginBrandKey("exa")).toBe("exa");
    expect(resolvePluginBrandKey("jina")).toBe("jina");
    expect(resolvePluginBrandKey("pubmed")).toBe("pubmed");
    expect(resolvePluginBrandKey("huggingface")).toBe("huggingface");
    expect(resolvePluginBrandKey("firecrawl")).toBe("firecrawl");
    expect(resolvePluginBrandKey("microsoft-learn")).toBe("microsoft");
    expect(resolvePluginBrandKey("aws-docs")).toBe("aws");
    expect(resolvePluginBrandKey("cloudflare-docs")).toBe("cloudflare");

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
    expect(resolvePluginBrandKey("my-azure-helper", "Azure 文档")).toBe("microsoft");
    expect(resolvePluginBrandKey("unknown-custom-tool", "自定义书签")).toBe("generic");
  });

  it("maps ths to rich finance metadata so it never falls back to generic", () => {
    const ths = getPluginStoreMeta("ths");
    expect(ths.displayName).toBe("同花顺行情");
    expect(ths.brandKey).toBe("finance");
    expect(ths.section).toBe("research-search");
    expect(ths.developer).toBe("同花顺");
    expect(ths.samplePrompts).toHaveLength(3);
  });

  it("getPluginStoreMeta handles known slugs, community categories, useCases, and jargon-free fallbacks", () => {
    expect(getPluginStoreMeta("GitHub")).toMatchObject({ displayName: "GitHub 仓库检索", serviceName: "GitHub" });
    expect(getPluginStoreMeta("Context7")).toMatchObject({ displayName: "Context7 技术文档", serviceName: "Context7" });

    const custom = getPluginStoreMeta("my-bookmarks-mcp", {
      label: "个人书签 官方 MCP",
      description: "通过 Streamable HTTP Bearer 接入个人收藏夹",
      category: "office-docs",
    });
    expect(custom.displayName).toBe("个人书签");
    expect(custom.section).toBe("daily-work");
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
    expect(community.section).toBe("daily-work");
    expect(community.developer).toBe("社区插件");
    expect(community.samplePrompts).toEqual([
      { mention: "HubSpot", prompt: "看下 Acme 这家公司在 HubSpot 里的情况" },
      { mention: "HubSpot", prompt: "我名下本月要关单的商机有哪些" },
    ]);

    const academic = getPluginStoreMeta("open-scholar", {
      label: "OpenScholar",
      description: "跨学科论文检索与引用关系梳理",
      category: "research-academic",
    });
    expect(academic.section).toBe("research-search");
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
