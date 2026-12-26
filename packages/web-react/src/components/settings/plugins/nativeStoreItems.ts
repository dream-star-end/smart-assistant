import type { CodexNativePlugin } from "@openclaude/protocol";
import { getPluginStoreMeta, type PluginStoreSectionId } from "../../../lib/pluginStoreCatalog";
import type { StoreHomeItem } from "./PluginStoreCards";

export type NativeStoreItem = StoreHomeItem & { nativePlugin: CodexNativePlugin };

// Presentation only. Eligibility comes from the live catalog, never this list.
type Listing = readonly [description: string, ...tags: string[]];
const descriptions = new Map<string, Listing>([
  ["boltz-api-cli", ["了解 Boltz 命令行和接口的用法，梳理使用前的配置要求。", "科研工具", "命令行"]],
  ["build-macos-apps", ["规划和编写 Mac 应用，整理在 macOS 上构建与验证的步骤。", "苹果", "桌面开发"]],
  ["build-web-apps", ["从页面布局到交互逻辑，协助设计和开发网页应用。", "网站", "前端开发"]],
  ["build-web-data-visualization", ["根据数据和展示目标，设计网页图表与可视化看板。", "数据分析", "仪表盘"]],
  ["circleci", ["梳理 CircleCI 持续集成配置，排查构建和测试流程中的问题。", "流水线", "CI"]],
  ["coderabbit", ["协助使用 CodeRabbit 进行代码审查，梳理评审意见。", "代码评审", "Review"]],
  ["expo", ["协助开发 Expo 移动应用，梳理项目配置和调试步骤。", "移动开发", "React Native"]],
  ["game-studio", ["将游戏创意拆成玩法、场景和交互，协助制作游戏原型。", "游戏开发", "关卡"]],
  ["hyperframes", ["用网页技术编排视频画面、动画和时间线。", "视频制作", "动效"]],
  ["life-science-research", ["梳理生命科学研究主题，整理文献阅读要点。", "科研", "生物学"]],
  ["ngs-analysis", ["了解高通量测序分析术语，整理已有分析报告的重点。", "生命科学", "NGS"]],
  ["magicpath", ["协助使用 MagicPath 整理界面设计需求和原型思路。", "UI 设计", "交互"]],
  ["mixpanel-headless", ["围绕 Mixpanel 事件和指标，梳理产品使用情况与分析问题。", "产品分析", "埋点"]],
  ["nvidia", ["协助查阅和理解 NVIDIA 开发工具的使用方法。", "英伟达", "GPU"]],
  ["openai-ads-conversions", ["梳理 OpenAI 广告转化事件的接入和验证步骤。", "广告投放", "转化跟踪"]],
  ["plugin-eval", ["设计插件评测用例，检查实际表现是否符合预期。", "插件开发", "测试"]],
  ["remotion", ["用 React 组件编排视频内容、场景与动画。", "视频制作", "动效"]],
  ["render", ["梳理应用在 Render 上的部署配置和上线步骤。", "云服务", "部署"]],
  ["sentry", ["结合 Sentry 错误信息与调用栈，分析应用异常。", "错误监控", "排错"]],
  ["superpowers", ["拆解开发需求，制定实施计划并逐步验证代码。", "开发流程", "测试"]],
  ["temporal", ["协助设计和理解 Temporal 工作流及任务执行逻辑。", "任务编排", "工作流"]],
  ["test-android-apps", ["设计安卓应用测试用例，梳理设备或模拟器上的验证步骤。", "移动测试", "Android"]],
  ["twilio-developer-kit", ["协助梳理 Twilio 通信接口的使用方式与接入配置。", "通信开发", "API"]],
  ["zotero", ["协助用 Zotero 整理文献、管理参考资料与引用。", "论文", "文献管理"]],
]);

function sectionFor(category: string): PluginStoreSectionId {
  switch (category) {
    case "Developer Tools":
      return "dev-docs";
    case "Education & Research":
      return "research-search";
    default:
      return "daily-work";
  }
}

export function installablePlugin(p: CodexNativePlugin): boolean {
  return p.blocked === null && p.hasSkills === true && p.hasApps === false && p.hasMcp === false
    && typeof p.version === "string" && !!p.version.trim();
}

function project(p: CodexNativePlugin): NativeStoreItem {
  const supported = installablePlugin(p);
  const key = `native:${p.name}`;
  const [description, ...tags] = descriptions.get(p.name) ?? [p.description || p.title];
  // Avoid inheriting a connector's brand, permissions or example commands on slug collision.
  const base = getPluginStoreMeta(key, {
    label: p.title || p.name,
    description,
    section: sectionFor(p.category),
    developer: "技能包",
    connectActionLabel: "安装",
  });
  return {
    key,
    nativePlugin: p,
    meta: {
      ...base,
      slug: p.name,
      capabilities: tags,
      samplePrompts: [],
    },
    label: base.displayName,
    tagline: base.tagline,
    description: base.description,
    searchHaystack: [base.displayName, p.name, p.title, p.category, p.description, description, ...tags]
      .join(" ").toLowerCase(),
    connected: p.installed,
    enabled: p.enabled,
    enablementKnown: true,
    canConnect: !p.installed && supported,
    canToggle: p.installed && (supported || p.enabled),
    broken: false,
    statusLabel: !p.installed ? "可安装" : !supported ? "仅可管理" : p.enabled ? "已启用" : "已停用",
    statusTone: !supported ? "warning" : p.installed && p.enabled ? "success" : "neutral",
    sourceKind: "store",
  };
}

function aliases(item: StoreHomeItem): string[] {
  return [item.key, item.meta.slug, item.label]
    .map((s) => s.normalize("NFKC").toLowerCase().replace(/[\s_-]+/g, ""))
    .filter(Boolean);
}

/** One install path per product. Distinct existing installations must stay manageable. */
export function mergePluginStoreItems(
  existing: StoreHomeItem[],
  plugins: readonly CodexNativePlugin[],
): (StoreHomeItem | NativeStoreItem)[] {
  const items = [
    ...existing.filter((it) => it.connected || it.canConnect || it.installing ||
      !it.enablementKnown || (!it.enabled && it.canToggle)),
    ...plugins.filter((p) => p.installed || installablePlugin(p)).map(project),
  ];
  // Existing installations win even when listed after an uninstalled equivalent.
  const claimed = new Set(items.filter((it) => it.connected || it.installing).flatMap(aliases));
  const seen = new Set<string>();
  return items.filter((it) => {
    if (seen.has(it.key)) return false;
    if (!it.connected && !it.installing) {
      const names = aliases(it);
      if (names.some((name) => claimed.has(name))) return false;
      for (const name of names) claimed.add(name);
    }
    seen.add(it.key);
    return true;
  });
}
