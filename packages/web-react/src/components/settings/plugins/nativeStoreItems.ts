import type { CodexNativePlugin } from "@openclaude/protocol";
import { getPluginStoreMeta, type PluginStoreSectionId } from "../../../lib/pluginStoreCatalog";
import { studioPluginLabels } from "../../../lib/studioPluginLabels";
import type { StoreHomeItem } from "./PluginStoreCards";

export type NativeStoreItem = StoreHomeItem & { nativePlugin: CodexNativePlugin };

// Presentation only. Eligibility comes from the live catalog, never this list.
type Listing = readonly [title: string, description: string, ...tags: string[]];
const listings = new Map<string, Listing>([
  ["game-studio", ["网页游戏工作室", "设计玩法和关卡，制作能在浏览器里试玩的游戏原型，准备发布。", "游戏开发", "小游戏", "关卡"]],
  ["superpowers", ["Superpowers 编程助手", "把开发需求拆成小任务，先写测试再实现功能，排查错误并验证修改。", "开发流程", "测试驱动开发", "调试"]],
  ["circleci", ["CircleCI 自动构建", "配置提交代码后自动运行的构建、测试和部署流程，排查失败原因。", "持续集成", "流水线", "部署", "CI"]],
  ["sentry", ["Sentry 异常排查", "连接 Sentry 后，查找近期报错，结合相关事件定位出错位置。", "错误监控", "排错", "崩溃"]],
  ["build-macos-apps", ["macOS 应用开发", "用 SwiftUI 或 AppKit 编写 Mac 应用，指导你在 macOS 上调试界面、分析性能。", "苹果", "桌面开发"]],
  ["build-web-apps", ["网页应用开发", "制作交互页面和配图，在浏览器里测试效果，按需接入数据库或支付服务。", "网站", "前端开发", "建站"]],
  ["build-web-data-visualization", ["网页数据可视化", "把表格数据做成交互图表或看板，检查显示效果并导出。", "数据分析", "仪表盘", "图表"]],
  ["test-android-apps", ["安卓应用测试", "在 Android 模拟器上复现问题，检查界面并记录性能数据。", "移动测试", "Android", "性能"]],
  ["life-science-research", ["生命科学研究", "围绕研究问题整理文献，对照不同来源的证据、结论和局限。", "科研", "生物学", "综述"]],
  ["zotero", ["Zotero 文献引用", "在已连接的 Zotero 文献库中查找论文，为文章添加引用。", "论文", "文献管理", "参考文献"]],
  ["expo", ["Expo 移动开发", "用 Expo 和 React Native 开发手机应用，调试、升级项目并准备发布。", "移动开发", "跨平台", "React Native"]],
  ["coderabbit", ["CodeRabbit 代码审查", "检查本次代码改动，找出可能引入的问题，整理修改建议。", "代码评审", "Review"]],
  ["remotion", ["Remotion 动效制作", "用文字描述想要的画面，把文字、图形和转场编排成动画。", "视频制作", "动效", "React"]],
  ["plugin-eval", ["插件评测", "从对话发起本地测试，用同一组样例比较插件的表现。", "插件开发", "基准测试"]],
  ["render", ["Render 云端部署", "将应用部署到 Render，查看运行状态、排查故障或迁移服务。", "云服务", "部署", "监控"]],
  ["temporal", ["Temporal 工作流", "开发并运行需要分步执行的后台任务，在 Temporal 中管理工作流。", "任务编排", "工作流开发", "自动化"]],
  ["hyperframes", ["HyperFrames 网页转视频", "用 HTML 编排画面和动画，再将它们渲染为视频。", "视频制作", "动效", "HeyGen"]],
  ["twilio-developer-kit", ["Twilio 通信开发", "用 Twilio 接入短信或语音功能，调试通信流程并准备上线。", "通信开发", "短信", "语音"]],
  ["mixpanel-headless", ["Mixpanel 产品分析", "用 Python 分析已授权的 Mixpanel 数据，查看用户行为和产品使用趋势。", "数据分析", "埋点", "产品分析"]],
  ["nvidia", ["NVIDIA 开发指南", "查找显卡计算、人工智能、机器人仿真和三维开发的操作指南。", "英伟达", "GPU", "3D"]],
  ["ngs-analysis", ["高通量测序分析", "梳理高通量测序（NGS）数据的分析需求，帮助理解已有报告。", "生命科学", "NGS", "测序"]],
  ["magicpath", ["MagicPath 界面组件", "查找适合页面的组件，安装现成组件或编写自己的界面组件。", "UI 设计", "交互", "前端"]],
  ["openai-ads-conversions", ["OpenAI 广告转化追踪", "配置广告追踪像素和转化接口，核对注册、购买等事件是否正确上报。", "广告投放", "转化跟踪", "CAPI"]],
  ["boltz-api-cli", ["Boltz 分子结构", "了解分子结构预测的适用范围，查看 Boltz 结果中的结构信息。", "科研工具", "分子建模", "蛋白质"]],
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
  return p.blocked === null && p.hasSkills === true
    && typeof p.version === "string" && !!p.version.trim();
}

export function discoverableSkillMcpPlugin(p: CodexNativePlugin): boolean {
  return p.hasSkills === true && p.hasMcp === true
    && typeof p.version === "string" && !!p.version.trim()
    && (p.blocked === null || p.blocked.includes("MCP"));
}

function project(p: CodexNativePlugin): NativeStoreItem {
  const supported = installablePlugin(p);
  const mcpReview = !p.installed && !supported && discoverableSkillMcpPlugin(p);
  const key = `native:${p.name}`;
  const studio = p.source === "clarvy-studio" ? studioPluginLabels.get(p.name) : undefined;
  const [title, description, ...tags] = studio
    ? [studio.title, studio.description, ...studio.tags]
    : listings.get(p.name) ?? [p.title || p.name, p.description || p.title];
  // Avoid inheriting a connector's brand, permissions or example commands on slug collision.
  const base = getPluginStoreMeta(key, {
    label: title,
    description,
    section: sectionFor(p.category),
    developer: studio ? "从简 · 本地技能包" : "技能包",
    connectActionLabel: "安装",
  });
  return {
    key,
    nativePlugin: p,
    meta: {
      ...base,
      slug: p.name,
      serviceName: p.title || p.name,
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
    statusLabel: !p.installed
      ? supported ? "可安装" : mcpReview ? "含 MCP" : "不可安装"
      : !supported ? "仅可管理" : p.enabled ? "已启用" : "已停用",
    statusTone: !supported ? "warning" : p.installed && p.enabled ? "success" : "neutral",
    sourceKind: "store",
  };
}

function aliases(item: StoreHomeItem): string[] {
  return [item.key, item.meta.slug, item.label, item.meta.serviceName ?? ""]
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
    ...plugins.filter((p) => p.installed || installablePlugin(p) || discoverableSkillMcpPlugin(p)).map(project),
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
