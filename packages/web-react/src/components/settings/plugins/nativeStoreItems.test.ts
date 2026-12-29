import type { CodexNativePlugin } from "@openclaude/protocol";
import { describe, expect, test } from "vitest";
import { getPluginStoreMeta } from "../../../lib/pluginStoreCatalog";
import type { StoreHomeItem } from "./PluginStoreCards";
import { installablePlugin, mergePluginStoreItems } from "./nativeStoreItems";

function plugin(overrides: Partial<CodexNativePlugin> = {}): CodexNativePlugin {
  return {
    name: "game-studio",
    title: "Game Studio",
    category: "Developer Tools",
    description: "Game prototypes",
    version: "1.1",
    installedVersion: null,
    installed: false,
    enabled: false,
    hasSkills: true,
    hasApps: false,
    hasMcp: false,
    blocked: null,
    ...overrides,
  };
}

function card(key: string, props: Partial<StoreHomeItem> = {}): StoreHomeItem {
  return {
    key,
    meta: getPluginStoreMeta(key),
    label: key,
    tagline: key,
    searchHaystack: key.toLowerCase(),
    connected: false,
    enabled: true,
    enablementKnown: true,
    canConnect: true,
    broken: false,
    statusLabel: "可安装",
    statusTone: "neutral",
    ...props,
  };
}

describe("统一插件目录", () => {
  test("策略阻断或无技能的包不参加推荐，含独立 MCP 的技能包保留可浏览入口并提示需配置，已安装的保留停用和卸载入口；非阻断混合插件（含技能与外部应用）允许安装", () => {
    const restricted = [
      plugin({ blocked: "未获准" }),
      plugin({ hasSkills: false }),
      plugin({ version: " " }),
    ];
    expect(restricted.some(installablePlugin)).toBe(false);
    expect(mergePluginStoreItems([], restricted)).toEqual([]);
    const blockedMcpSkill = plugin({
      name: "mcp-kit",
      title: "MCP Kit",
      hasSkills: true,
      hasMcp: true,
      blocked: "含独立 MCP 服务，需先确认连接方式和授权。",
    });
    expect(installablePlugin(blockedMcpSkill)).toBe(false);
    expect(mergePluginStoreItems([], [blockedMcpSkill])).toMatchObject([
      { key: "native:mcp-kit", canConnect: false, connected: false, statusLabel: "含 MCP" },
    ]);
    const skillsOnlyMcp = plugin({
      name: "skills-mcp-kit",
      title: "Skills MCP Kit",
      hasSkills: true,
      hasMcp: true,
      blocked: null,
    });
    expect(installablePlugin(skillsOnlyMcp)).toBe(true);
    expect(mergePluginStoreItems([], [skillsOnlyMcp])).toMatchObject([
      { key: "native:skills-mcp-kit", canConnect: true, connected: false, statusLabel: "可安装" },
    ]);
    const mixedAllowed = plugin({ name: "mixed-kit", title: "Mixed Kit", hasSkills: true, hasApps: true, hasMcp: false, blocked: null });
    expect(installablePlugin(mixedAllowed)).toBe(true);
    expect(mergePluginStoreItems([], [mixedAllowed])).toMatchObject([
      { key: "native:mixed-kit", canConnect: true, connected: false },
    ]);
    for (const enabled of [true, false]) {
      const installed = { ...restricted[0], installed: true, enabled };
      const [row] = mergePluginStoreItems([], [installed]);
      expect(row).toMatchObject({
        connected: true, enabled, canConnect: false, canToggle: enabled, statusLabel: "仅可管理",
      });
    }
  });

  test("安装前后使用相同卡片标识；停用仍在我的插件中，允许恢复", () => {
    const before = plugin();
    const after = plugin({ installed: true, installedVersion: "1" });
    const [offer] = mergePluginStoreItems([], [before]);
    const [managed] = mergePluginStoreItems([], [after]);
    expect(installablePlugin(after)).toBe(true);
    expect(offer).toMatchObject({ key: "native:game-studio", canConnect: true, connected: false });
    expect(managed).toMatchObject({
      key: offer.key, nativePlugin: after, connected: true, enabled: false,
      canToggle: true, canConnect: false, statusLabel: "已停用",
    });
    expect(offer.searchHaystack).toContain("游戏");
    expect(offer.searchHaystack).toContain("game prototypes");
    expect(offer.searchHaystack).toContain("game-studio");
    expect(offer.searchHaystack).toContain("game studio");
    expect(offer.searchHaystack).toContain("网页游戏工作室");
    expect(offer.label).toBe("网页游戏工作室");
    expect(managed.label).toBe(offer.label);
    expect(managed.meta.displayName).toBe(offer.label);
    expect(managed.meta.serviceName).toBe("Game Studio");
  });

  test("分类复用既有筛选，中文内容覆盖已知包，不承诺账号免配置", () => {
    const categories = [
      ["Developer Tools", "dev-docs", "build-macos-apps build-web-apps build-web-data-visualization circleci coderabbit expo game-studio magicpath nvidia openai-ads-conversions plugin-eval render sentry superpowers temporal test-android-apps twilio-developer-kit"],
      ["Education & Research", "research-search", "boltz-api-cli life-science-research ngs-analysis zotero"],
      ["Creativity", "daily-work", "hyperframes remotion"],
      ["Data & Analytics", "daily-work", "mixpanel-headless"],
    ];
    for (const [category, section, slugs] of categories) {
      const plugins = slugs.split(" ").map((name) => plugin({ name, title: name, category }));
      const rows = mergePluginStoreItems([], plugins);
      expect(rows).toHaveLength(plugins.length);
      for (const row of rows) {
        expect(row.meta.section).toBe(section);
        expect(row.label).toMatch(/[一-龥]/);
        expect(row.meta.displayName).toBe(row.label);
        expect(row.key).toBe(`native:${row.meta.slug}`);
        expect(row.description).toMatch(/[一-龥]/);
        for (const tag of row.meta.capabilities) expect(row.searchHaystack).toContain(tag.toLowerCase());
        expect(row.meta.instantInstall).toBeFalsy();
        expect(row.meta.badgeText).toBeUndefined();
        expect(row.meta.connectActionLabel).toBe("安装");
      }
    }
    const future = plugin({ name: "new-tool", title: "New Tool", description: "新的工具说明" });
    expect(mergePluginStoreItems([], [future])[0].description).toBe(future.description);
  });

  test("过滤确认不可连接的未装卡，不丢失已连接、偏好未加载或手动停用项", () => {
    const unavailable = card("unavailable", { canConnect: false, canToggle: true });
    const valid = [
      card("ready"),
      card("linked", { connected: true, canConnect: false, broken: true }),
      card("unknown", { enablementKnown: false, canConnect: false }),
      card("disabled", { enabled: false, canToggle: true, canConnect: false }),
    ];
    expect(mergePluginStoreItems([unavailable, ...valid], [])).toEqual(valid);
    expect(mergePluginStoreItems([{ ...unavailable, label: "Game Studio" }], [plugin()]))
      .toMatchObject([{ key: "native:game-studio" }]);
  });

  test("同名或同标识只提供一个安装动作，已安装的优先；自定义连接分开管理", () => {
    const bySlug = card("game-studio", { label: "游戏工作室" });
    const byTitle = card("other-key", { label: "GAME_STUDIO" });
    const byLocalizedTitle = card("another-key", { label: "网页游戏工作室" });
    for (const existing of [bySlug, byTitle, byLocalizedTitle]) {
      expect(mergePluginStoreItems([existing], [plugin()])).toEqual([existing]);
      const installed = plugin({ installed: true, enabled: true });
      expect(mergePluginStoreItems([existing], [plugin(), installed]))
        .toMatchObject([{ nativePlugin: installed, connected: true }]);
    }
    const custom = [1, 2].map((id) => card(`rmcp:${id}`, {
      connected: true, sourceKind: "custom", label: "Game Studio", canConnect: false,
    }));
    expect(mergePluginStoreItems(custom, [plugin()])).toEqual(custom);
    expect(mergePluginStoreItems(custom, [plugin({ installed: true })])).toHaveLength(3);
  });
});
