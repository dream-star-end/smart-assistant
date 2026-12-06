import type { RemoteMcpServerView, RemoteMcpTransport } from "./remoteMcpApi";

export type RemoteMcpPresetCategory = "dev-docs" | "research-search" | "daily-work";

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
  instantInstall?: boolean;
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
  { id: "dev-docs", label: "研发与文档" },
  { id: "research-search", label: "科研与检索" },
  { id: "daily-work", label: "效率与日常" },
];

export const REMOTE_MCP_PRESETS: readonly RemoteMcpPreset[] = [
  {
    slug: "context7",
    name: "Context7",
    shortName: "Context7",
    vendor: "Upstash",
    vendorBadge: "Context7",
    category: "dev-docs",
    summary: "实时查上万开源库与框架最新官方文档与代码示例",
    defaultUrl: "https://mcp.context7.com/mcp",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "免配置官方服务，点击「一键启用」即可自动连接并发现工具。",
      "连接后可直接在对话中查询任意开源库与框架的最新版本官方文档。",
    ],
    consoleUrl: "https://context7.com/",
    consoleLabel: "访问 Context7 官网",
    keywords: [
      "context7",
      "upstash",
      "文档",
      "开源库",
      "框架",
      "api",
      "sdk",
      "代码示例",
      "react",
      "nextjs",
      "研发",
    ],
  },
  {
    slug: "deepwiki",
    name: "DeepWiki",
    shortName: "DeepWiki",
    vendor: "Devin",
    vendorBadge: "DeepWiki",
    category: "dev-docs",
    summary: "深度解析任意 GitHub 开源仓库架构与源码问答",
    defaultUrl: "https://mcp.deepwiki.com/mcp",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "免配置官方服务，点击「一键启用」即可直接连接。",
      "连接后输入任意 GitHub 仓库名（如 owner/repo），即可快速梳理架构与源码逻辑。",
    ],
    consoleUrl: "https://deepwiki.com/",
    consoleLabel: "访问 DeepWiki 官网",
    keywords: [
      "deepwiki",
      "devin",
      "github",
      "仓库",
      "源码",
      "架构",
      "开源",
      "代码阅读",
      "文档",
      "研发",
    ],
  },
  {
    slug: "exa",
    name: "Exa AI 搜索",
    shortName: "Exa AI 搜索",
    vendor: "Exa",
    vendorBadge: "Exa",
    category: "research-search",
    summary: "高质量语义搜索与网页深度阅读",
    defaultUrl: "https://mcp.exa.ai/mcp",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "免配置官方公开服务，点击「一键启用」即可直接连接。",
      "支持高质量语义检索、深度网页阅读与行业技术调研。",
    ],
    consoleUrl: "https://exa.ai/",
    consoleLabel: "访问 Exa 官网",
    keywords: ["exa", "ai搜索", "语义搜索", "网页搜索", "联网搜索", "调研", "检索", "search"],
  },
  {
    slug: "jina",
    name: "Jina 网页与论文",
    shortName: "Jina",
    vendor: "Jina AI",
    vendorBadge: "Jina",
    category: "research-search",
    summary: "网页精读、截图与 arXiv 论文检索",
    defaultUrl: "https://mcp.jina.ai/v1",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "免配置官方服务，点击「一键启用」即可直接挂载使用。",
      "支持精准提取网页正文、查看页面截图以及按主题检索 arXiv 学术论文。",
    ],
    consoleUrl: "https://jina.ai/",
    consoleLabel: "访问 Jina AI 官网",
    keywords: ["jina", "reader", "网页精读", "截图", "arxiv", "论文", "科研", "搜索", "markdown"],
  },
  {
    slug: "pubmed",
    name: "PubMed 医学文献",
    shortName: "PubMed",
    vendor: "PubMed",
    vendorBadge: "PubMed",
    category: "research-search",
    summary: "生物医学与生命科学论文检索、摘要与全文",
    defaultUrl: "https://pubmed.mcp.claude.com/mcp",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "免配置官方生物医学文献服务，点击「一键启用」即可直连。",
      "支持按疾病、靶点、临床试验、作者或 PMID 检索权威期刊论文与摘要。",
    ],
    consoleUrl: "https://pubmed.ncbi.nlm.nih.gov/",
    consoleLabel: "访问 PubMed 文献库",
    keywords: [
      "pubmed",
      "ncbi",
      "医学",
      "生物医学",
      "生命科学",
      "临床",
      "论文",
      "文献",
      "期刊",
      "pmid",
      "科研",
    ],
  },
  {
    slug: "huggingface",
    name: "Hugging Face",
    shortName: "Hugging Face",
    vendor: "Hugging Face",
    vendorBadge: "HF",
    category: "research-search",
    summary: "检索开源大模型、数据集、论文与 Spaces",
    defaultUrl: "https://huggingface.co/mcp",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "免配置官方服务，点击「一键启用」即可检索公开模型、数据集与前沿论文。",
      "支持筛选热门开源大模型、对比数据集与发现实用 Spaces 演示应用。",
    ],
    consoleUrl: "https://huggingface.co/",
    consoleLabel: "访问 Hugging Face",
    keywords: [
      "huggingface",
      "hf",
      "模型",
      "开源模型",
      "数据集",
      "dataset",
      "spaces",
      "论文",
      "ai",
      "科研",
    ],
  },
  {
    slug: "firecrawl",
    name: "Firecrawl 网页采集",
    shortName: "Firecrawl",
    vendor: "Firecrawl",
    vendorBadge: "Firecrawl",
    category: "research-search",
    summary: "将复杂网页转为干净 Markdown 与结构化数据",
    defaultUrl: "https://mcp.firecrawl.dev/v2/mcp",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "免配置官方服务，点击「一键启用」即可开始采集与整理网页内容。",
      "适合提取复杂页面正文、产品价格表或长文档，转换为干净的结构化信息。",
    ],
    consoleUrl: "https://www.firecrawl.dev/",
    consoleLabel: "访问 Firecrawl 官网",
    keywords: [
      "firecrawl",
      "网页采集",
      "抓取",
      "scrape",
      "crawl",
      "markdown",
      "结构化数据",
      "网页阅读",
      "检索",
    ],
  },
  {
    slug: "microsoft-learn",
    name: "Microsoft Learn",
    shortName: "Microsoft Learn",
    vendor: "Microsoft",
    vendorBadge: "Microsoft",
    category: "dev-docs",
    summary: "微软官方文档与代码示例实时检索",
    defaultUrl: "https://learn.microsoft.com/api/mcp",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "微软官方免配置服务，点击「一键启用」即可直连 Microsoft Learn。",
      "实时查阅 Azure、.NET、TypeScript、Windows 与办公开发平台的官方文档与示例。",
    ],
    consoleUrl: "https://learn.microsoft.com/",
    consoleLabel: "访问 Microsoft Learn",
    keywords: [
      "microsoft",
      "微软",
      "microsoft-learn",
      "azure",
      "dotnet",
      ".net",
      "typescript",
      "文档",
      "代码示例",
      "研发",
    ],
  },
  {
    slug: "aws-docs",
    name: "AWS 知识库",
    shortName: "AWS 知识库",
    vendor: "Amazon Web Services",
    vendorBadge: "AWS",
    category: "dev-docs",
    summary: "AWS 官方文档、服务与云架构指南",
    defaultUrl: "https://knowledge-mcp.global.api.aws",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "AWS 官方免配置知识服务，点击「一键启用」即可自动连接。",
      "实时查询 AWS 云服务文档、权限策略、架构最佳实践与排错建议。",
    ],
    consoleUrl: "https://docs.aws.amazon.com/",
    consoleLabel: "访问 AWS 官方文档",
    keywords: [
      "aws",
      "amazon",
      "亚马逊云",
      "云计算",
      "云架构",
      "s3",
      "ec2",
      "lambda",
      "文档",
      "研发",
    ],
  },
  {
    slug: "cloudflare-docs",
    name: "Cloudflare 文档",
    shortName: "Cloudflare 文档",
    vendor: "Cloudflare",
    vendorBadge: "Cloudflare",
    category: "dev-docs",
    summary: "Workers/Pages 与边缘网络官方文档",
    defaultUrl: "https://docs.mcp.cloudflare.com/mcp",
    transport: "streamable-http",
    authMode: "none",
    instantInstall: true,
    setupSteps: [
      "Cloudflare 官方免配置文档服务，点击「一键启用」即可直接连接。",
      "随时查询 Workers、Pages、R2、D1 与边缘网络最新开发文档和配置说明。",
    ],
    consoleUrl: "https://developers.cloudflare.com/",
    consoleLabel: "访问 Cloudflare 开发者文档",
    keywords: [
      "cloudflare",
      "workers",
      "pages",
      "r2",
      "d1",
      "cdn",
      "边缘计算",
      "边缘网络",
      "文档",
      "研发",
    ],
  },
  {
    slug: "amap-maps",
    name: "高德地图",
    shortName: "高德地图",
    vendor: "高德地图",
    vendorBadge: "高德",
    category: "daily-work",
    summary: "查天气、周边吃喝玩乐与精准路线规划",
    defaultUrl: "https://mcp.amap.com/mcp",
    transport: "streamable-http",
    authMode: "query-param",
    instantInstall: false,
    queryParamName: "key",
    credentialLabel: "高德 Web 服务 Key",
    credentialPlaceholder: "输入高德 Web 服务 Key",
    credentialHint:
      "高德开放平台创建应用 → 添加 Key → 服务平台选「Web 服务」。密钥加密托管，服务端自动注入 ?key=。",
    setupSteps: [
      "前往高德开放平台创建应用 → 添加 Key → 服务平台选择「Web 服务」。",
      "将 Key 填入下方密钥框（无需拼入地址），服务端将加密托管并安全注入 ?key=。",
    ],
    consoleUrl: "https://lbs.amap.com/",
    consoleLabel: "打开高德开放平台",
    keywords: ["高德", "amap", "地图", "lbs", "天气", "地理编码", "poi", "路线规划", "出行", "周边"],
  },
];

export const MODAL_QUICK_PRESET_SLUGS: readonly string[] = [
  "context7",
  "deepwiki",
  "pubmed",
  "amap-maps",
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
  const haystack =
    `${preset.name} ${preset.shortName} ${preset.vendor} ${preset.summary} ${preset.slug} ${preset.keywords.join(" ")}`.toLowerCase();
  return haystack.includes(needle);
}
