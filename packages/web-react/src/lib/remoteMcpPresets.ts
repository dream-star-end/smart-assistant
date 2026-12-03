import type { RemoteMcpServerView, RemoteMcpTransport } from "./remoteMcpApi";

export type RemoteMcpPresetCategory =
  | "bailian"
  | "modelscope"
  | "maps"
  | "office"
  | "search";

export type RemoteMcpPresetAuthMode = "none" | "bearer" | "query-param" | "headers";

export interface RemoteMcpPresetCategoryMeta {
  id: RemoteMcpPresetCategory;
  label: string;
}

export interface RemoteMcpCodeTemplate {
  defaultCode: string;
  label: string;
  placeholder: string;
  hint: string;
  buildUrl: (code: string) => string;
}

export interface RemoteMcpPreset {
  slug: string;
  name: string;
  shortName: string;
  vendor: string;
  vendorBadge: string;
  category: RemoteMcpPresetCategory;
  summary: string;
  defaultUrl: string;
  urlPlaceholder?: string;
  transport: RemoteMcpTransport;
  authMode: RemoteMcpPresetAuthMode;
  queryParamName?: string;
  credentialLabel?: string;
  credentialPlaceholder?: string;
  credentialHint?: string;
  setupSteps: string[];
  consoleUrl: string;
  consoleLabel: string;
  keywords: string[];
  allowMultiple?: boolean;
  requiresCustomUrl?: boolean;
  autoDetectSseFromUrl?: boolean;
  mcpCodeTemplate?: RemoteMcpCodeTemplate;
}

export const REMOTE_MCP_PRESET_CATEGORIES: readonly RemoteMcpPresetCategoryMeta[] = [
  { id: "bailian", label: "阿里云百炼" },
  { id: "modelscope", label: "魔搭广场" },
  { id: "maps", label: "地图出行" },
  { id: "office", label: "办公协作" },
  { id: "search", label: "中文搜索" },
];

export const REMOTE_MCP_PRESETS: readonly RemoteMcpPreset[] = [
  {
    slug: "bailian-websearch",
    name: "阿里云百炼 · 联网搜索 (WebSearch)",
    shortName: "百炼联网搜索",
    vendor: "阿里云百炼",
    vendorBadge: "百炼",
    category: "bailian",
    summary: "百炼官方 One Key 全网实时搜索、时事与中文百科检索",
    defaultUrl: "https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp",
    transport: "streamable-http",
    authMode: "bearer",
    credentialLabel: "百炼 API Key (DASHSCOPE_API_KEY)",
    credentialPlaceholder: "sk-...",
    credentialHint: "使用阿里云百炼统一 API Key，服务端加密托管并自动注入 Authorization 请求头。",
    setupSteps: [
      "在阿里云百炼控制台开通 WebSearch MCP 服务并复制 API Key（DASHSCOPE_API_KEY）。",
      "将 API Key 填入下方 Bearer Token，点击测试连接后保存即可。",
    ],
    consoleUrl: "https://bailian.console.aliyun.com/",
    consoleLabel: "打开阿里云百炼控制台",
    keywords: ["阿里云", "百炼", "bailian", "dashscope", "websearch", "联网搜索", "通义", "搜索"],
  },
  {
    slug: "bailian-webfetch",
    name: "阿里云百炼 · 网页解析 (WebFetch)",
    shortName: "百炼网页解析",
    vendor: "阿里云百炼",
    vendorBadge: "百炼",
    category: "bailian",
    summary: "抓取中文网页并转为结构化 Markdown，适合长文研读",
    defaultUrl: "https://dashscope.aliyuncs.com/api/v1/mcps/WebFetch/mcp",
    transport: "streamable-http",
    authMode: "bearer",
    credentialLabel: "百炼 API Key (DASHSCOPE_API_KEY)",
    credentialPlaceholder: "sk-...",
    credentialHint: "使用阿里云百炼统一 API Key，服务端加密托管并自动注入 Authorization 请求头。",
    setupSteps: [
      "在阿里云百炼控制台开通 WebFetch MCP 服务并复制 API Key（DASHSCOPE_API_KEY）。",
      "填入下方 Bearer Token 后测试连接并保存。",
    ],
    consoleUrl: "https://bailian.console.aliyun.com/",
    consoleLabel: "打开阿里云百炼控制台",
    keywords: ["阿里云", "百炼", "bailian", "dashscope", "webfetch", "网页解析", "抓取", "markdown"],
  },
  {
    slug: "bailian-amap-maps",
    name: "阿里云百炼 · 高德地图 (One Key)",
    shortName: "百炼高德地图",
    vendor: "阿里云百炼",
    vendorBadge: "百炼",
    category: "bailian",
    summary: "用百炼统一 Key 接入高德地理编码、POI 搜索、天气与路径规划",
    defaultUrl: "https://dashscope.aliyuncs.com/api/v1/mcps/amap-maps/sse",
    transport: "sse",
    authMode: "bearer",
    credentialLabel: "百炼 API Key (DASHSCOPE_API_KEY)",
    credentialPlaceholder: "sk-...",
    credentialHint: "免单独申请高德 Key，需先在百炼 MCP 广场一键开通高德服务。",
    setupSteps: [
      "在阿里云百炼 MCP 广场一键开通高德地图服务（免单独申请高德 Key）。",
      "填入百炼 API Key（DASHSCOPE_API_KEY）作为 Bearer Token 后保存。",
    ],
    consoleUrl: "https://bailian.console.aliyun.com/",
    consoleLabel: "打开阿里云百炼控制台",
    keywords: ["阿里云", "百炼", "bailian", "dashscope", "amap", "高德", "地图", "天气", "路径规划", "one key"],
  },
  {
    slug: "bailian-custom",
    name: "阿里云百炼 · 更多广场 MCP",
    shortName: "百炼更多广场",
    vendor: "阿里云百炼",
    vendorBadge: "百炼",
    category: "bailian",
    summary: "接入百炼广场任意已开通官方或三方 MCP（增强搜索、通义万相、支付宝等）",
    defaultUrl: "https://dashscope.aliyuncs.com/api/v1/mcps/EnhancedSearch/mcp",
    urlPlaceholder: "https://dashscope.aliyuncs.com/api/v1/mcps/{mcpCode}/mcp",
    transport: "streamable-http",
    authMode: "bearer",
    credentialLabel: "百炼 API Key (DASHSCOPE_API_KEY)",
    credentialPlaceholder: "sk-...",
    credentialHint: "使用百炼 API Key 鉴权；如需挂多个百炼服务，可按服务名称分别添加。",
    setupSteps: [
      "在百炼 MCP 广场开通所需服务，输入服务代码（mcpCode）自动拼装地址，或直接粘贴地域专属业务空间 URL。",
      "填入百炼 API Key（DASHSCOPE_API_KEY），点击测试连接即可发现工具。",
    ],
    consoleUrl: "https://bailian.console.aliyun.com/",
    consoleLabel: "前往阿里云百炼控制台",
    keywords: ["阿里云", "百炼", "bailian", "dashscope", "广场", "enhancedsearch", "通义万相", "支付宝", "mcpCode"],
    allowMultiple: true,
    mcpCodeTemplate: {
      defaultCode: "EnhancedSearch",
      label: "服务代码 (mcpCode)",
      placeholder: "EnhancedSearch / TextGenerateImage / VideoGenerate",
      hint: "输入后实时同步下方 Server URL，也支持直接粘贴地域专属业务空间 URL。",
      buildUrl: (code: string) => {
        const trimmed = code.trim();
        return `https://dashscope.aliyuncs.com/api/v1/mcps/${encodeURIComponent(trimmed || "EnhancedSearch")}/mcp`;
      },
    },
  },
  {
    slug: "modelscope-hosted",
    name: "魔搭 ModelScope · 托管 MCP",
    shortName: "魔搭托管 MCP",
    vendor: "魔搭 ModelScope",
    vendorBadge: "魔搭",
    category: "modelscope",
    summary: "一键挂载魔搭 MCP 广场托管的数千款中文工具，免本地部署",
    defaultUrl: "",
    urlPlaceholder: "https://mcp.api-inference.modelscope.net/{uuid}/mcp",
    transport: "streamable-http",
    authMode: "none",
    credentialLabel: "魔搭 Access Token（按需）",
    credentialPlaceholder: "输入魔搭 Access Token",
    credentialHint: "若所选托管服务要求令牌，可切至 Bearer Token 并填入魔搭 Access Token。",
    setupSteps: [
      "在魔搭 MCP 广场选择托管服务并复制专属链接（粘贴 /sse 结尾链接将自动切换为 SSE 传输）。",
      "多数托管链接默认无鉴权直连；若服务要求令牌，可切至 Bearer Token 填入魔搭 Access Token。",
    ],
    consoleUrl: "https://www.modelscope.cn/mcp",
    consoleLabel: "打开魔搭 MCP 广场",
    keywords: ["魔搭", "modelscope", "托管", "广场", "社区", "中文工具", "sse"],
    allowMultiple: true,
    requiresCustomUrl: true,
    autoDetectSseFromUrl: true,
  },
  {
    slug: "amap-maps",
    name: "高德地图官方 MCP",
    shortName: "高德地图",
    vendor: "高德地图",
    vendorBadge: "高德",
    category: "maps",
    summary: "12 项官方 LBS 工具：地理编码、周边检索、天气与多方式路线规划",
    defaultUrl: "https://mcp.amap.com/mcp",
    transport: "streamable-http",
    authMode: "query-param",
    queryParamName: "key",
    credentialLabel: "高德 Web 服务 Key",
    credentialPlaceholder: "输入高德 Web 服务 Key",
    credentialHint: "高德开放平台创建应用 → 添加 Key → 服务平台选「Web 服务」。密钥加密托管，服务端自动注入 ?key=。",
    setupSteps: [
      "前往高德开放平台创建应用 → 添加 Key → 服务平台选择「Web 服务」。",
      "将 Key 填入下方 Query 密钥框（无需拼入 URL），服务端将加密托管并安全注入 ?key=。",
    ],
    consoleUrl: "https://lbs.amap.com/",
    consoleLabel: "打开高德开放平台",
    keywords: ["高德", "amap", "地图", "lbs", "天气", "地理编码", "poi", "路线规划", "出行"],
  },
  {
    slug: "baidu-maps",
    name: "百度地图官方 MCP",
    shortName: "百度地图",
    vendor: "百度地图",
    vendorBadge: "百度",
    category: "maps",
    summary: "官方地理编码、地点检索、天气查询与路径规划能力",
    defaultUrl: "https://mcp.map.baidu.com/mcp",
    transport: "streamable-http",
    authMode: "query-param",
    queryParamName: "ak",
    credentialLabel: "百度地图服务端 AK",
    credentialPlaceholder: "输入百度地图服务端 AK",
    credentialHint: "在百度地图开放平台控制台创建服务端应用获取 AK，密钥由服务端加密托管并自动注入 ?ak=。",
    setupSteps: [
      "前往百度地图开放平台控制台创建「服务端」应用并复制 AK。",
      "将 AK 填入下方 Query 密钥框（无需拼入 URL），点击测试连接后保存。",
    ],
    consoleUrl: "https://lbsyun.baidu.com/",
    consoleLabel: "打开百度地图开放平台",
    keywords: ["百度", "baidu", "地图", "ak", "地点检索", "天气", "路径规划", "出行"],
  },
  {
    slug: "tencent-maps",
    name: "腾讯地图官方 MCP",
    shortName: "腾讯地图",
    vendor: "腾讯位置服务",
    vendorBadge: "腾讯",
    category: "maps",
    summary: "腾讯位置官方 SSE 服务，默认语义化输出（format=0），适合路径与 POI 检索",
    defaultUrl: "https://mcp.map.qq.com/sse?format=0",
    transport: "sse",
    authMode: "query-param",
    queryParamName: "key",
    credentialLabel: "腾讯位置服务 Key",
    credentialPlaceholder: "输入腾讯位置服务 Key",
    credentialHint: "需在腾讯位置服务控制台开启 WebService API 权限；服务端保留 format=0 并安全追加 ?key=。",
    setupSteps: [
      "在腾讯位置服务控制台创建 Key 并开启 WebService API 权限。",
      "将 Key 填入下方 Query 密钥框，服务端将保留 format=0 并加密注入 ?key=。",
    ],
    consoleUrl: "https://lbs.qq.com/",
    consoleLabel: "打开腾讯位置服务控制台",
    keywords: ["腾讯", "tencent", "qq", "地图", "位置服务", "sse", "poi", "路径", "出行"],
  },
  {
    slug: "feishu-official-mcp",
    name: "飞书官方远程 MCP",
    shortName: "飞书官方 MCP",
    vendor: "飞书",
    vendorBadge: "飞书",
    category: "office",
    summary: "直连飞书云文档、多维表格、知识库与日历，官方持续维护",
    defaultUrl: "",
    urlPlaceholder: "https://mcp.feishu.cn/mcp/...",
    transport: "streamable-http",
    authMode: "none",
    credentialHint: "默认无鉴权；如所建端点开启令牌校验，可按需切换至 Bearer Token。",
    setupSteps: [
      "在飞书开放平台 / 飞书项目 MCP 中生成专属 Streamable HTTP 地址并粘贴至 Server URL。",
      "默认无鉴权；如端点要求令牌，可按需切至 Bearer Token 填入。",
    ],
    consoleUrl: "https://open.feishu.cn/",
    consoleLabel: "打开飞书开放平台",
    keywords: ["飞书", "feishu", "lark", "云文档", "多维表格", "知识库", "日历", "办公"],
    allowMultiple: true,
    requiresCustomUrl: true,
  },
  {
    slug: "dingtalk-mcp-plaza",
    name: "钉钉 MCP 广场网关",
    shortName: "钉钉 MCP 广场",
    vendor: "钉钉",
    vendorBadge: "钉钉",
    category: "office",
    summary: "接入钉钉 MCP 广场 6,000+ 官方与企业技能（日程、待办、AI 表格、审批等）",
    defaultUrl: "",
    urlPlaceholder: "https://mcp-gw.dingtalk.com/server/...",
    transport: "streamable-http",
    authMode: "none",
    credentialHint: "如目标服务需要识别用户身份，可切至「自定义 Headers」添加 X-DingTalk-User-Id。",
    setupSteps: [
      "在钉钉 MCP 广场（mcp.dingtalk.com）选中服务并复制网关地址（粘贴 /sse 链接将自动切换为 SSE）。",
      "默认无鉴权；按需可在「自定义 Headers」中补充 X-DingTalk-User-Id。",
    ],
    consoleUrl: "https://mcp.dingtalk.com/",
    consoleLabel: "打开钉钉 MCP 广场",
    keywords: ["钉钉", "dingtalk", "广场", "日程", "待办", "ai表格", "审批", "办公"],
    allowMultiple: true,
    requiresCustomUrl: true,
    autoDetectSseFromUrl: true,
  },
  {
    slug: "wecom-official-mcp",
    name: "企业微信官方 MCP",
    shortName: "企业微信 MCP",
    vendor: "企业微信",
    vendorBadge: "企微",
    category: "office",
    summary: "接入企业微信消息、文档、智能表、邮件、会议、日程、微盘等 10 大官方模块",
    defaultUrl: "",
    urlPlaceholder: "https://...（企业微信 5.0.10+ 智能机器人 / 开放后台 MCP 地址）",
    transport: "streamable-http",
    authMode: "bearer",
    credentialLabel: "企业微信 MCP 访问令牌",
    credentialPlaceholder: "输入访问令牌（如免鉴权可切无鉴权）",
    credentialHint: "默认使用 Bearer Token；若该 MCP 地址无需额外令牌，可按需切换为「无鉴权」。",
    setupSteps: [
      "在企业微信 5.0.10+ 智能机器人或开放后台复制官方 MCP 地址并粘贴至 Server URL。",
      "填入 Bearer Token（若地址免鉴权可切换为「无鉴权」），测试连接后保存。",
    ],
    consoleUrl: "https://developer.work.weixin.qq.com/",
    consoleLabel: "打开企业微信开发者中心",
    keywords: ["企业微信", "企微", "wecom", "wxwork", "文档", "智能表", "邮件", "会议", "日程", "微盘", "办公"],
    allowMultiple: true,
    requiresCustomUrl: true,
  },
  {
    slug: "bocha-search",
    name: "博查 AI 联网搜索",
    shortName: "博查搜索",
    vendor: "博查 AI",
    vendorBadge: "博查",
    category: "search",
    summary: "面向中文大模型优化的实时全网搜索与语义摘要",
    defaultUrl: "https://mcp.bochaai.com/mcp",
    transport: "streamable-http",
    authMode: "bearer",
    credentialLabel: "博查 API Key",
    credentialPlaceholder: "sk-...",
    credentialHint: "在博查 AI 开放平台获取 API Key，服务端将加密托管并注入 Authorization 请求头。",
    setupSteps: [
      "前往博查 AI 开放平台创建并复制 API Key（sk-...）。",
      "将 API Key 填入下方 Bearer Token，点击测试连接后保存。",
    ],
    consoleUrl: "https://open.bochaai.com/",
    consoleLabel: "打开博查 AI 开放平台",
    keywords: ["博查", "bocha", "搜索", "联网搜索", "中文搜索", "语义摘要"],
  },
];

export const MODAL_QUICK_PRESET_SLUGS: readonly string[] = [
  "bailian-websearch",
  "amap-maps",
  "baidu-maps",
  "modelscope-hosted",
  "feishu-official-mcp",
  "bocha-search",
];

const SENSITIVE_QUERY_KEYS = new Set([
  "key",
  "ak",
  "token",
  "api_key",
  "apikey",
  "secret",
  "access_token",
  "auth",
]);

/**
 * 对 URL Query 中的敏感参数值脱敏为 `••••`（大小写不敏感）；无效 URL 原样返回。
 */
export function maskSensitiveRemoteMcpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return rawUrl;
  }
  if (!parsed.search) return trimmed;
  const entries = Array.from(parsed.searchParams.entries());
  if (entries.length === 0) return trimmed;
  let changed = false;
  const maskedPairs = entries.map(([k, v]) => {
    if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
      changed = true;
      return `${encodeURIComponent(k)}=••••`;
    }
    return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
  });
  if (!changed) return trimmed;
  return `${parsed.origin}${parsed.pathname}?${maskedPairs.join("&")}${parsed.hash}`;
}

function normalizeUrlOriginAndPath(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

/**
 * 对非 `allowMultiple` 模板按 `slug` 或去 query 后的 `origin + pathname` 匹配已有服务。
 */
export function findMatchingServerForPreset(
  preset: RemoteMcpPreset,
  servers: readonly RemoteMcpServerView[],
): RemoteMcpServerView | undefined {
  if (preset.allowMultiple) return undefined;
  const presetBase = preset.defaultUrl ? normalizeUrlOriginAndPath(preset.defaultUrl) : null;
  return servers.find((srv) => {
    if (srv.slug === preset.slug) return true;
    if (!presetBase) return false;
    const srvBase = normalizeUrlOriginAndPath(srv.url);
    return srvBase !== null && srvBase === presetBase;
  });
}

/**
 * 按 URL 路径后缀（`/sse` 或 `/mcp`）识别传输协议；不匹配时返回 `null`。
 */
export function detectTransportFromUrl(rawUrl: string): RemoteMcpTransport | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let pathname: string;
  try {
    pathname = new URL(trimmed).pathname;
  } catch {
    pathname = trimmed.split(/[?#]/, 1)[0] ?? "";
  }
  const normalized = pathname.replace(/\/+$/, "").toLowerCase();
  if (normalized.endsWith("/sse")) return "sse";
  if (normalized.endsWith("/mcp")) return "streamable-http";
  return null;
}

export function matchesRemoteMcpPresetSearch(preset: RemoteMcpPreset, rawNeedle: string): boolean {
  const needle = rawNeedle.trim().toLowerCase();
  if (!needle) return true;
  const haystack = `${preset.name} ${preset.shortName} ${preset.vendor} ${preset.summary} ${preset.slug} ${preset.keywords.join(" ")}`.toLowerCase();
  return haystack.includes(needle);
}
