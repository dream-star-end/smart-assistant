import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowDownRight,
  ArrowUpCircle,
  BarChart3,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileCode2,
  FileJson,
  FileText,
  FlaskConical,
  Folder,
  FolderOpen,
  History,
  Lightbulb,
  Lock,
  MoreHorizontal,
  Palette,
  Pencil,
  Play,
  Settings2,
  Share2,
  Shield,
  ShieldAlert,
  Sparkles,
  Store,
  Trash2,
  Upload,
  Workflow,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { type CSSProperties, type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { updateAvailable } from "../../lib/marketplace";
import {
  buildCatalogSamplePrompts,
  resolveSkillCatalogMeta,
  resolveSkillCategory,
  resolveSkillIconAsset,
  type SkillMetaInput,
} from "../../lib/skillCatalogMeta";
import type {
  AuthSession,
  MarketplaceCard,
  MarketplaceDetail,
  MarketplaceInstalled,
  MarketplaceMyAgent,
  SkillDetail,
  SkillEvalCase,
  SkillSummary,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import { AgentScopePicker, agentScopeLabels, normalizeAgentScope } from "../AgentScopePicker";
import {
  notifySkillsCatalogChanged,
  syncContainerHubSkills,
} from "../composer/composerSkillsHelper";
import { type FriendlyFlag, friendlyRiskFlags } from "../marketplace/riskFlags";
import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  IconButton,
  Input,
  Modal,
  Skeleton,
  Spinner,
  Switch,
  Textarea,
  Tooltip,
  useConfirm,
  useToast,
} from "../ui";
import type { WorkbenchTab } from "./SkillEditor";
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  formatSkillErrorMessage,
  skillDisplayTitle,
  skillHeading,
  validateSkillDescription,
} from "./skillDisplay";

const SKILL_MD = "SKILL.md";

export interface MarketplacePrecheckCheck {
  id: string;
  passed: boolean;
  severity: "low" | "medium" | "high";
  summary: string;
}

export interface MarketplacePrecheckResult {
  passed: boolean;
  riskLevel: "low" | "medium" | "high";
  checks: MarketplacePrecheckCheck[];
  estimatedSlaHours?: number;
}

export type MarketplaceDetailWithPrecheck = MarketplaceDetail & {
  precheck?: MarketplacePrecheckResult | null;
};

export interface SkillInstallSafetySummary {
  needsConfirm: boolean;
  hasScripts: boolean;
  scriptPaths: string[];
  riskLevel: "low" | "medium" | "high";
  reasons: string[];
  friendlyFlags: FriendlyFlag[];
}

/**
 * 汇总市场技能安装前安全预检结果（precheck + rawBundle 可执行脚本 + riskFlags）。
 * 纯文本且无风险项返回 needsConfirm=false（保留一键静默直装体验）；
 * 命中风险提示或包含 scripts/ 可执行脚本时返回 needsConfirm=true，要求用户二次确认。
 */
export function evaluateSkillInstallSafety(
  detail: MarketplaceDetailWithPrecheck | null | undefined,
  hubFiles?: readonly string[],
): SkillInstallSafetySummary {
  const bundlePaths = Object.keys(detail?.rawBundle ?? {});
  const allPaths = Array.from(new Set([...bundlePaths, ...(hubFiles ?? [])]));
  const scriptPaths = allPaths.filter((p) => p.startsWith("scripts/"));
  const hasScripts = scriptPaths.length > 0;
  const flags = friendlyRiskFlags(detail?.riskFlags);
  const precheck = detail?.precheck ?? null;
  const riskyChecks = (precheck?.checks ?? []).filter(
    (c) => !c.passed || c.severity === "high" || (c.severity === "medium" && c.id !== "metadata_completeness"),
  );
  const hasPrecheckRisk =
    precheck?.passed === false ||
    precheck?.riskLevel === "high" ||
    riskyChecks.length > 0 ||
    (precheck?.riskLevel === "medium" && (precheck.checks?.length ?? 0) === 0);

  const needsConfirm = hasScripts || hasPrecheckRisk || flags.length > 0;
  const riskLevel: "low" | "medium" | "high" =
    precheck?.passed === false ||
    precheck?.riskLevel === "high" ||
    flags.some((f) => f.tone === "danger")
      ? "high"
      : needsConfirm
        ? "medium"
        : "low";

  const reasons: string[] = [];
  const seen = new Set<string>();
  const pushReason = (msg: string) => {
    const trimmed = msg.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    reasons.push(trimmed);
  };

  if (hasScripts) {
    const preview = scriptPaths.slice(0, 3).join("、");
    const suffix = scriptPaths.length > 3 ? ` 等 ${scriptPaths.length} 个脚本` : "";
    const scriptMeta = friendlyRiskFlags([
      { code: "bundle_scripts", category: "script", severity: "warn", block: false, message: "" },
    ])[0];
    pushReason(
      `${scriptMeta?.label ?? "脚本风险"}：包含可执行脚本（${preview}${suffix}），安装后助手可能在执行任务时运行这些脚本。`,
    );
  }
  for (const f of flags) {
    pushReason(`${f.label}：${f.message}${f.hint ? `（${f.hint}）` : ""}`);
  }
  for (const check of riskyChecks) {
    if (check.summary) pushReason(check.summary);
  }
  if (needsConfirm && reasons.length === 0) {
    pushReason("安全预检提示该社区技能存在需要关注的风险项，请确认来源可信后再安装。");
  }

  return {
    needsConfirm,
    hasScripts,
    scriptPaths,
    riskLevel,
    reasons,
    friendlyFlags: flags,
  };
}

export function buildInstallRiskConfirmOptions(
  displayName: string,
  safety: SkillInstallSafetySummary,
) {
  const title =
    safety.riskLevel === "high"
      ? `安全风险提示：确认安装「${displayName}」？`
      : safety.hasScripts
        ? `含可执行脚本：确认安装「${displayName}」？`
        : `安全预检提醒：确认安装「${displayName}」？`;
  return {
    title,
    body: `${safety.reasons.join("\n")}\n\n请确认来源可信后再继续安装。`,
    confirmText: "确认并安装",
    cancelText: "取消",
    danger: safety.riskLevel === "high",
  };
}

export type SkillCategoryKey = "开发" | "数据" | "科研" | "设计" | "自动化" | "系统" | "办公" | "通用";

export type SkillVisualTheme = {
  category: SkillCategoryKey;
  icon: LucideIcon;
  /** 徽章主色语义变量（浅/暗双模式自适应柔彩渐变与细内描边） */
  hue: string;
  /** 列表卡片图标底色兜底类（兼容保留） */
  badgeClass: string;
};

const CATEGORY_MATCHERS: Array<{
  category: SkillCategoryKey;
  patterns: RegExp;
  icon: LucideIcon;
  hue: string;
  badgeClass: string;
}> = [
  {
    category: "开发",
    patterns: /(?:code|coding|dev|git|api|sql|react|ts|js|python|cli|sdk|debug|test|frontend|backend|开发|编程|代码|工程|调试|测试|脚本)/i,
    icon: Code2,
    hue: "var(--info)",
    badgeClass: "bg-hover text-fg",
  },
  {
    category: "数据",
    patterns: /(?:data|stock|finance|chart|analytics|excel|csv|table|metric|bi|report|数据|分析|报表|金融|股票|财务|统计|指标)/i,
    icon: BarChart3,
    hue: "var(--success)",
    badgeClass: "bg-info-soft text-info",
  },
  {
    category: "科研",
    patterns: /(?:research|paper|arxiv|academic|literature|science|study|citation|科研|论文|文献|学术|调研|实验)/i,
    icon: BookOpen,
    hue: "var(--accent)",
    badgeClass: "bg-info-soft text-info",
  },
  {
    category: "设计",
    patterns: /(?:design|ui|ux|figma|slide|ppt|video|image|media|poster|brand|设计|视觉|演示|视频|图像|海报|排版|创意)/i,
    icon: Palette,
    hue: "var(--danger)",
    badgeClass: "bg-accent-soft text-accent",
  },
  {
    category: "自动化",
    patterns: /(?:auto|cron|workflow|bot|schedule|hook|scrape|sync|pipeline|agent|自动化|流程|定时|巡检|同步|工作流|编排)/i,
    icon: Workflow,
    hue: "color-mix(in srgb, var(--success) 68%, var(--info) 32%)",
    badgeClass: "bg-success-soft text-success",
  },
  {
    category: "系统",
    patterns: /(?:ops|deploy|docker|k8s|linux|server|infra|security|key|secret|shell|运维|部署|系统|容器|安全|配置|权限|网络)/i,
    icon: Shield,
    hue: "var(--muted)",
    badgeClass: "bg-hover text-muted",
  },
  {
    category: "办公",
    patterns: /(?:write|writing|doc|pdf|word|mail|email|meeting|summary|translate|office|content|seo|写作|翻译|文档|办公|总结|周报|邮件|草稿|润色|纪要)/i,
    icon: FileText,
    hue: "var(--warning)",
    badgeClass: "bg-warning-soft text-warning",
  },
];

const DEFAULT_THEME: SkillVisualTheme = {
  category: "通用",
  icon: Sparkles,
  hue: "var(--muted)",
  badgeClass: "bg-hover text-fg",
};

/** 按标签、名称与描述推断技能所属分类与低饱和视觉主题。 */
export function resolveSkillTheme(skill: Pick<SkillSummary, "name" | "description" | "tags">): SkillVisualTheme {
  const tagText = (skill.tags ?? []).join(" ");
  for (const item of CATEGORY_MATCHERS) {
    if (tagText && item.patterns.test(tagText)) {
      return {
        category: item.category,
        icon: item.icon,
        hue: item.hue,
        badgeClass: item.badgeClass,
      };
    }
  }
  const combined = `${skill.name} ${skill.description ?? ""}`;
  for (const item of CATEGORY_MATCHERS) {
    if (item.patterns.test(combined)) {
      return {
        category: item.category,
        icon: item.icon,
        hue: item.hue,
        badgeClass: item.badgeClass,
      };
    }
  }
  return DEFAULT_THEME;
}

const SKILL_BADGE_SIZE = {
  sm: { box: "size-8 rounded-lg", icon: 15, stroke: 1.85 },
  md: { box: "size-11 rounded-xl", icon: 19, stroke: 1.8 },
  lg: { box: "size-12 rounded-2xl", icon: 22, stroke: 1.75 },
  xl: { box: "size-16 rounded-2xl", icon: 28, stroke: 1.7 },
} as const;

export type SkillBadgeSize = keyof typeof SKILL_BADGE_SIZE;

/**
 * 技能精致圆角微章（矢量降级兜底）：
 * 低饱和柔彩纵深底 + 1px 细腻内描边 + 顶部微高光 + 清晰分类线性图标，浅暗双模式自适应。
 */
export function SkillIconBadge({
  theme,
  size = "md",
  className,
}: {
  theme: SkillVisualTheme;
  size?: SkillBadgeSize;
  className?: string;
}) {
  const Icon = theme.icon;
  const spec = SKILL_BADGE_SIZE[size];
  return (
    <span
      aria-hidden="true"
      data-skill-icon-badge={size}
      data-skill-category={theme.category}
      style={{ "--skill-hue": theme.hue } as CSSProperties}
      className={cn(
        "oc-skill-badge inline-flex shrink-0 select-none items-center justify-center",
        spec.box,
        className,
      )}
    >
      <Icon size={spec.icon} strokeWidth={spec.stroke} aria-hidden="true" />
    </span>
  );
}

/**
 * 消费级 App 质感技能图标（优先渲染 `/assets/skills/<key>.webp`，加载失败时无缝回落到精致矢量 SkillIconBadge）。
 */
export function SkillAppIcon({
  skill,
  size = "md",
  className,
}: {
  skill: SkillMetaInput;
  size?: SkillBadgeSize;
  className?: string;
}) {
  const asset = useMemo(() => resolveSkillIconAsset(skill), [skill]);
  const theme = useMemo(() => resolveSkillTheme(skill), [skill]);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const spec = SKILL_BADGE_SIZE[size];

  if (failedUrl === asset.url) {
    return <SkillIconBadge theme={theme} size={size} className={className} />;
  }

  return (
    <span
      aria-hidden="true"
      data-skill-icon-badge={size}
      data-skill-app-icon={asset.key}
      className={cn("oc-skill-app-icon select-none", spec.box, className)}
    >
      <img
        src={asset.url}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setFailedUrl(asset.url)}
        className="size-full object-cover"
      />
    </span>
  );
}

/** 切分 Markdown 顶部的 YAML Frontmatter（`--- ... ---`）。 */
export function splitYamlFrontmatter(raw: string): { frontmatter: string | null; body: string } {
  const m = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!m) return { frontmatter: null, body: raw };
  return {
    frontmatter: m[1],
    body: raw.slice(m[0].length),
  };
}

/** 为单文件/兜底构造完整的 SKILL.md 原文（含 YAML frontmatter）。 */
function synthesizeSkillMarkdown(skill: SkillSummary, detail: SkillDetail | null): string {
  const body = detail?.body ?? "";
  if (splitYamlFrontmatter(body).frontmatter !== null) return body;
  const lines = ["---", `name: ${skill.name}`];
  const desc = (detail?.description ?? skill.description ?? "").trim();
  if (desc) lines.push(`description: ${desc.replace(/\r?\n/g, " ")}`);
  const ver = detail?.version ?? skill.version;
  if (ver) lines.push(`version: ${ver}`);
  const tags = detail?.tags ?? skill.tags;
  if (tags && tags.length > 0) {
    lines.push("tags:");
    for (const tag of tags) lines.push(`  - ${tag}`);
  }
  lines.push("---", "", body);
  return lines.join("\n");
}

function formatBytes(bytes?: number): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function detectCodeLanguage(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    py: "Python",
    ts: "TypeScript",
    tsx: "TSX",
    js: "JavaScript",
    jsx: "JSX",
    sh: "Shell",
    bash: "Shell",
    zsh: "Shell",
    json: "JSON",
    yaml: "YAML",
    yml: "YAML",
    toml: "TOML",
    sql: "SQL",
    css: "CSS",
    html: "HTML",
    md: "Markdown",
    txt: "Text",
  };
  return map[ext] ?? (ext ? ext.toUpperCase() : "TEXT");
}

function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

export type SkillFileTreeNode = {
  type: "dir" | "file";
  name: string;
  path: string;
  children?: SkillFileTreeNode[];
};

type SkillFileResponse = {
  path: string;
  content?: string;
  isBinary?: boolean;
  truncated?: boolean;
  size?: number;
};

type SkillFileEntry = {
  content: string;
  isBinary: boolean;
  truncated: boolean;
  size?: number;
};

function normalizeSkillFileEntry(res: SkillFileResponse | null | undefined): SkillFileEntry {
  return {
    content: typeof res?.content === "string" ? res.content : "",
    isBinary: Boolean(res?.isBinary),
    truncated: Boolean(res?.truncated),
    size: typeof res?.size === "number" && Number.isFinite(res.size) ? res.size : undefined,
  };
}

function flattenSkillFileTree(nodes: readonly SkillFileTreeNode[]): SkillFileTreeNode[] {
  const out: SkillFileTreeNode[] = [];
  const walk = (list: readonly SkillFileTreeNode[]) => {
    for (const node of list) {
      if (node.type === "file") {
        out.push(node);
      } else if (node.children) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

/** 将扁平相对路径列表解析为嵌套目录树（SKILL.md 置顶，目录在前、文件在后）。 */
export function buildSkillFileTree(files: readonly string[] | undefined): SkillFileTreeNode[] {
  const normalized = new Set<string>();
  for (const raw of files ?? []) {
    const clean = raw.replace(/^\.?\//, "").replace(/\/+/g, "/").trim();
    if (!clean || clean.startsWith("history/")) continue;
    normalized.add(clean);
  }
  if (!normalized.has(SKILL_MD)) {
    normalized.add(SKILL_MD);
  }

  const rootChildren: SkillFileTreeNode[] = [];
  const dirMap = new Map<string, SkillFileTreeNode>();

  const ensureDir = (dirPath: string): SkillFileTreeNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split("/");
    const name = parts[parts.length - 1];
    const node: SkillFileTreeNode = { type: "dir", name, path: dirPath, children: [] };
    dirMap.set(dirPath, node);
    if (parts.length === 1) {
      rootChildren.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join("/"));
      parent.children?.push(node);
    }
    return node;
  };

  for (const filePath of normalized) {
    const parts = filePath.split("/");
    const name = parts[parts.length - 1];
    const fileNode: SkillFileTreeNode = { type: "file", name, path: filePath };
    if (parts.length === 1) {
      rootChildren.push(fileNode);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join("/"));
      parent.children?.push(fileNode);
    }
  }

  const sortNodes = (nodes: SkillFileTreeNode[], isRoot: boolean) => {
    nodes.sort((a, b) => {
      if (isRoot && a.path === SKILL_MD) return -1;
      if (isRoot && b.path === SKILL_MD) return 1;
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, "en");
    });
    for (const node of nodes) {
      if (node.children) sortNodes(node.children, false);
    }
  };

  sortNodes(rootChildren, true);
  return rootChildren;
}

/** 优先使用评测真实用例，不足 3 条时结合目录真实场景示例句补足至 3 条。 */
export function buildSkillExamplePrompts(
  skill: SkillSummary & { category?: string | null; useCases?: readonly string[] | null },
  displayTitle: string,
  evalCases: readonly SkillEvalCase[],
): string[] {
  const prompts: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    prompts.push(trimmed);
  };

  for (const item of evalCases) {
    if (prompts.length >= 3) break;
    if (typeof item.prompt === "string") pushUnique(item.prompt);
  }

  if (prompts.length < 3) {
    const catalogPrompts = buildCatalogSamplePrompts(skill, displayTitle);
    for (const candidate of catalogPrompts) {
      if (prompts.length >= 3) break;
      pushUnique(candidate);
    }
  }

  return prompts.slice(0, 3);
}

function classifyYamlValue(val: string): string {
  const t = val.trim();
  if (!t) return "text-fg";
  if (/^(?:true|false|null|~)$/i.test(t)) return "text-warning";
  if (/^-?\d+(?:\.\d+)*(?:[eE][+-]?\d+)?$/.test(t)) return "text-warning";
  return "text-success";
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRe.exec(text);
  let key = 0;
  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(
        <strong key={key++} className="font-semibold text-fg">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code
          key={key++}
          className="rounded bg-code px-1.5 py-0.5 font-mono text-caption text-fg"
        >
          {token.slice(1, -1)}
        </code>,
      );
    }
    lastIndex = match.index + token.length;
    match = tokenRe.exec(text);
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

/** 轻量安全的技能 Markdown 文档预览器（零跨模块依赖，严格保持 web-domain-manage 边界纯净）。 */
export function SkillMarkdownPreview({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // 围栏代码块
    const fenceMatch = /^(`{3,}|~{3,})\s*(\S*)/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const curr = lines[i] ?? "";
        const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(curr.trim());
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          i += 1;
          break;
        }
        codeLines.push(curr);
        i += 1;
      }
      blocks.push(
        <pre
          key={blockKey++}
          className="overflow-x-auto rounded-xl border border-border bg-code px-4 py-3 font-mono text-meta leading-relaxed text-fg"
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // 标题
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].replace(/\s+#+$/, "");
      const headingClass =
        level === 1
          ? "text-lg font-semibold tracking-tight text-fg"
          : level === 2
            ? "text-title font-semibold tracking-tight text-fg"
            : "text-section font-semibold text-fg";
      const HeadingTag =
        level === 1 ? "h2" : level === 2 ? "h3" : level === 3 ? "h4" : "h5";
      blocks.push(
        <HeadingTag key={blockKey++} className={cn("pt-1", headingClass)}>
          {renderInlineMarkdown(text)}
        </HeadingTag>,
      );
      i += 1;
      continue;
    }

    // 分隔线
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push(<hr key={blockKey++} className="border-border" />);
      i += 1;
      continue;
    }

    // 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      const ulKey = blockKey++;
      blocks.push(
        <ul key={ulKey} className="list-disc space-y-1 pl-5 text-body leading-relaxed text-fg/90">
          {items.map((item, idx) => (
            <li key={`${ulKey}-${idx}-${item.slice(0, 16)}`}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      const olKey = blockKey++;
      blocks.push(
        <ol key={olKey} className="list-decimal space-y-1 pl-5 text-body leading-relaxed text-fg/90">
          {items.map((item, idx) => (
            <li key={`${olKey}-${idx}-${item.slice(0, 16)}`}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // 普通段落
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curr = (lines[i] ?? "").trim();
      if (
        !curr ||
        /^(?:`{3,}|~{3,}|#{1,4}\s+|[-*+]\s+|\d+\.\s+|(?:[-*_]\s*){3,}$)/.test(curr)
      ) {
        break;
      }
      paraLines.push(curr);
      i += 1;
    }
    blocks.push(
      <p key={blockKey++} className="text-body leading-relaxed text-fg/90">
        {renderInlineMarkdown(paraLines.join(" "))}
      </p>,
    );
  }

  return <div className="space-y-3">{blocks}</div>;
}

function YamlHighlightedLine({ line }: { line: string }) {
  if (/^\s*#/.test(line)) {
    return <span className="italic text-faint">{line}</span>;
  }
  const listMatch = /^(\s*)(-\s+)(.*)$/.exec(line);
  if (listMatch) {
    const [, indent, dash, rest] = listMatch;
    const nestedKv = /^([^:\n#]+?)(:)([ \t]*)(.*)$/.exec(rest);
    if (nestedKv) {
      return (
        <>
          <span>{indent}</span>
          <span className="text-accent">{dash}</span>
          <span className="text-danger">{nestedKv[1]}</span>
          <span className="text-faint">{nestedKv[2]}</span>
          <span>{nestedKv[3]}</span>
          <span className={classifyYamlValue(nestedKv[4])}>{nestedKv[4]}</span>
        </>
      );
    }
    return (
      <>
        <span>{indent}</span>
        <span className="text-accent">{dash}</span>
        <span className={classifyYamlValue(rest)}>{rest}</span>
      </>
    );
  }
  const kvMatch = /^(\s*)([^:\n#]+?)(:)([ \t]*)(.*)$/.exec(line);
  if (kvMatch) {
    const [, indent, key, colon, space, value] = kvMatch;
    return (
      <>
        <span>{indent}</span>
        <span className="text-danger">{key}</span>
        <span className="text-faint">{colon}</span>
        <span>{space}</span>
        <span className={classifyYamlValue(value)}>{value}</span>
      </>
    );
  }
  return <span className="text-success">{line}</span>;
}

function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Promise.resolve(ok);
  } catch {
    return Promise.resolve(false);
  }
}

export interface MarketplaceSkillLifecycle {
  listingState: string;
  isRevoked: boolean;
  isUnlisted: boolean;
  isRemovedFromStore: boolean;
  hasUpdate: boolean;
  installedVersion: string | null;
  latestVersion: string | null;
  latestVersionId: string | null;
}

/**
 * 统一解析已安装市场技能的生命周期状态（版本可升级 / 已下架 / 已被管理员撤销）。
 * - `revoked` / `unlisted` / `delisted` 均视为已从商店移除，不再提示可更新，而是展示风险警示与卸载入口。
 */
export function resolveMarketplaceSkillLifecycle(
  installedRecord?: MarketplaceInstalled | null,
  marketDetail?: Pick<MarketplaceDetail, "state" | "version" | "versionId"> | null,
): MarketplaceSkillLifecycle {
  const rawState = (installedRecord?.listingState ?? marketDetail?.state ?? "active").trim().toLowerCase();
  const isRevoked = rawState === "revoked";
  const isUnlisted = rawState === "unlisted" || rawState === "delisted";
  const isRemovedFromStore = isRevoked || isUnlisted;

  const installedVersion = installedRecord?.version ?? null;
  const recordHasUpdate =
    !isRemovedFromStore &&
    Boolean(
      installedRecord &&
        (updateAvailable(installedRecord) ||
          (rawState === "active" &&
            Boolean(installedRecord.latestVersion) &&
            Boolean(installedRecord.version) &&
            installedRecord.latestVersion !== installedRecord.version)),
    );
  const detailHasUpdate =
    !isRemovedFromStore &&
    Boolean(
      installedRecord &&
        marketDetail &&
        (marketDetail.state ?? "active").toLowerCase() === "active" &&
        Boolean(marketDetail.versionId) &&
        marketDetail.versionId !== installedRecord.versionId,
    );
  const hasUpdate = recordHasUpdate || detailHasUpdate;

  const latestVersion = hasUpdate
    ? installedRecord?.latestVersion || marketDetail?.version || null
    : installedRecord?.latestVersion ?? null;
  const latestVersionId = hasUpdate
    ? installedRecord?.latestVersionId || marketDetail?.versionId || null
    : installedRecord?.latestVersionId ?? null;

  return {
    listingState: rawState,
    isRevoked,
    isUnlisted,
    isRemovedFromStore,
    hasUpdate,
    installedVersion,
    latestVersion,
    latestVersionId,
  };
}

export function suggestForkSlug(sourceSlug: string): string {
  const base = sourceSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const clean = base && /^[a-z0-9]/.test(base) ? base : "skill";
  const suffix = clean.endsWith("-custom") ? "-copy" : "-custom";
  const maxBaseLen = 63 - suffix.length;
  const candidate = `${clean.slice(0, maxBaseLen).replace(/-+$/g, "")}${suffix}`;
  return /^[a-z0-9][a-z0-9-]{1,62}$/.test(candidate) ? candidate : "skill-custom";
}

export type ForkSkillModalProps = {
  auth: AuthSession;
  open: boolean;
  onClose: () => void;
  sourceSlug: string;
  sourceTitle: string;
  initialDescription: string;
  initialTags: readonly string[];
  initialBody: string;
  onForked?: (created: { slug: string; description: string; tags: string[]; body: string }) => void;
};

/** 从只读 / 社区技能一键复制为可编辑的自建副本（Fork 闭环）。 */
export function ForkSkillModal({
  auth,
  open,
  onClose,
  sourceSlug,
  sourceTitle,
  initialDescription,
  initialTags,
  initialBody,
  onForked,
}: ForkSkillModalProps) {
  const toast = useToast();
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSlug(suggestForkSlug(sourceSlug));
    setDescription(initialDescription);
    setTagsRaw(initialTags.join(", "));
    setBody(initialBody);
    setError(null);
  }, [open, sourceSlug, initialDescription, initialTags, initialBody]);

  const normalizedSlug = slug.trim();
  const slugValid = /^[a-z0-9][a-z0-9-]{1,62}$/.test(normalizedSlug);
  const descValidation = validateSkillDescription(description);
  const canSubmit =
    slugValid && !descValidation.isEmpty && !descValidation.isTooLong && body.trim().length > 0 && !busy;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (descValidation.error) {
      setError(descValidation.error);
      return;
    }
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const tags = tagsRaw
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
    try {
      await api.createSkill(auth, normalizedSlug, {
        description: description.trim(),
        body: body.trim(),
        ...(tags.length > 0 ? { tags } : {}),
      });
      notifySkillsCatalogChanged();
      const createdTitle =
        skillDisplayTitle({ name: normalizedSlug, description: description.trim() }).title ||
        normalizedSlug;
      toast(`已复制为自建技能「${createdTitle}」`, "success");
      onClose();
      onForked?.({
        slug: normalizedSlug,
        description: description.trim(),
        tags,
        body: body.trim(),
      });
    } catch (err) {
      setError(formatSkillErrorMessage(err, "复制为自建技能失败", { slug: normalizedSlug }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={`复制「${sourceTitle}」为自建技能`}
      description="将基于原技能的简介、标签和 Markdown 正文创建独立的可写本地副本，原技能不受影响。"
      size="lg"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
        <fieldset disabled={busy} className="flex flex-col gap-3.5">
          <Field
            label="新技能标识（Slug）"
            required
            hint="小写字母、数字或连字符（如 my-skill-custom）"
            error={slug.trim().length > 0 && !slugValid ? "请输入 2~63 位小写字母、数字或连字符" : undefined}
          >
            <Input
              value={slug}
              onChange={(e) => {
                setSlug(e.target.value);
                if (error) setError(null);
              }}
              placeholder="my-skill-custom"
              className="font-mono"
            />
          </Field>
          <Field
            label="技能简介"
            required
            hint={
              <span className="flex items-center justify-between gap-2">
                <span>简述技能用途与触发场景</span>
                <span
                  data-testid="fork-skill-desc-count"
                  className={cn(
                    "shrink-0 tabular-nums",
                    descValidation.isTooLong && "font-medium text-danger",
                  )}
                >
                  {descValidation.length} / {MAX_SKILL_DESCRIPTION_LENGTH}
                </span>
              </span>
            }
            error={descValidation.isTooLong ? descValidation.error : undefined}
          >
            <Input
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                if (error) setError(null);
              }}
              placeholder="简述技能用途与触发场景"
              className={cn(descValidation.isTooLong && "border-danger focus-visible:ring-danger")}
            />
          </Field>
          <Field label="标签（可选）" hint="用逗号或空格分隔">
            <Input
              value={tagsRaw}
              onChange={(e) => setTagsRaw(e.target.value)}
              placeholder="办公, 周报"
            />
          </Field>
          <Field label="技能指令（Markdown）" required>
            <Textarea
              rows={7}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              className="resize-y font-mono"
            />
          </Field>
        </fieldset>

        {error && (
          <Alert tone="danger" density="compact" onDismiss={() => setError(null)}>
            {error}
          </Alert>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!canSubmit}>
            创建自建副本
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export type SkillDetailModalProps = {
  auth: AuthSession;
  skill: SkillSummary;
  agents: MarketplaceMyAgent[];
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  onAskInChat?: (text: string) => void;
  onOpenEditor?: (initialTab?: WorkbenchTab) => void;
  /** 从只读/社区技能复制为自建副本成功后的回调（外层可直接打开新副本编辑器/详情）。 */
  onForked?: (created: { slug: string; description: string; tags: string[]; body: string }) => void;
  onArchive?: () => void;
  archiving?: boolean;
  onDelete?: () => Promise<boolean>;
  /** 社区市场技能信息（可选，用于未安装市场技能的一键静默安装与详情展示）。 */
  marketplaceCard?: MarketplaceCard | null;
  /** 已安装市场技能记录（含 latestVersion/latestVersionId/listingState，用于版本升级与下架/撤销警示）。 */
  installedRecord?: MarketplaceInstalled | null;
  /** 是否已在本地安装（默认 true；未安装的市场技能传 false）。 */
  isInstalled?: boolean;
  /** 外层接管一键安装回调（不传时由组件自动调 getMarketplaceDetail + installMarketplace）。 */
  onInstall?: () => Promise<boolean>;
  /** 一键升级市场技能回调（不传时由组件自动调 installMarketplace 保留归属并同步容器）。 */
  onUpgrade?: () => Promise<boolean>;
  /** 卸载市场技能回调（已安装市场技能可用）。 */
  onUninstall?: () => Promise<boolean>;
  /** 自建技能一键发布到社区回调（仅可写自建技能展示入口）。 */
  onPublishToCommunity?: (skill: SkillSummary) => void;
};

export function SkillDetailModal({
  auth,
  skill,
  agents,
  open,
  onClose,
  onChanged,
  onAskInChat,
  onOpenEditor,
  onForked,
  onArchive,
  archiving = false,
  onDelete,
  marketplaceCard,
  installedRecord,
  isInstalled = true,
  onInstall,
  onUpgrade,
  onUninstall,
  onPublishToCommunity,
}: SkillDetailModalProps) {
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const [view, setView] = useState<"overview" | "details">("overview");
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [marketDetail, setMarketDetail] = useState<MarketplaceDetailWithPrecheck | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [evalCases, setEvalCases] = useState<SkillEvalCase[]>([]);
  const [installedState, setInstalledState] = useState<boolean>(isInstalled);
  const [installing, setInstalling] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [upgradedVersion, setUpgradedVersion] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);

  // 启用/停用开关态（统一按真实有效适用范围判定，不再强行将休眠 hub 判为已启用）
  const [agentIds, setAgentIds] = useState<string[]>(() =>
    normalizeAgentScope(skill.agentIds ?? installedRecord?.agentIds),
  );
  const lastActiveAgentIdsRef = useRef<string[]>(
    normalizeAgentScope(skill.agentIds ?? installedRecord?.agentIds).length > 0
      ? normalizeAgentScope(skill.agentIds ?? installedRecord?.agentIds)
      : [agents[0]?.id ?? "main"],
  );
  const [toggling, setToggling] = useState(false);
  const [savingScope, setSavingScope] = useState(false);

  // 复制 & 下载反馈
  const [copiedShare, setCopiedShare] = useState(false);
  const [copiedYaml, setCopiedYaml] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [downloading, setDownloading] = useState(false);

  // 二级文件树 & 阅读器状态
  const [rootExpanded, setRootExpanded] = useState(true);
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [mobileFilesOpen, setMobileFilesOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string>(SKILL_MD);
  const [fileEntry, setFileEntry] = useState<SkillFileEntry | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileCacheRef = useRef<Map<string, SkillFileEntry>>(new Map());

  useEffect(() => {
    if (!skill.name) return;
    setInstalledState(isInstalled);
  }, [isInstalled, skill.name]);

  // 同步外部 skill.agentIds
  useEffect(() => {
    if (!skill.name) return;
    const normalized = normalizeAgentScope(skill.agentIds ?? installedRecord?.agentIds);
    setAgentIds(normalized);
    if (normalized.length > 0) {
      lastActiveAgentIdsRef.current = normalized;
    }
  }, [skill.name, skill.agentIds, installedRecord?.agentIds]);

  // 每次打开浮窗时重置到视图 A，并并行拉取详情与评测用例
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setView("overview");
    setSelectedFile(SKILL_MD);
    setRootExpanded(true);
    setExpandedDirs(new Set());
    setMobileFilesOpen(false);
    setAdvancedOpen(false);
    setForkOpen(false);
    setFileEntry(null);
    setFileError(null);
    setDetail(null);
    setMarketDetail(null);
    setUpgradedVersion(null);
    setEvalCases([]);
    setDetailLoading(true);
    fileCacheRef.current = new Map();

    if (!isInstalled && marketplaceCard) {
      const mReq =
        typeof api.getMarketplaceDetail === "function"
          ? api.getMarketplaceDetail(auth, marketplaceCard.slug).catch(() => null)
          : Promise.resolve(null);
      void mReq
        .then((md) => {
          if (!alive) return;
          if (md) setMarketDetail(md);
        })
        .finally(() => {
          if (alive) setDetailLoading(false);
        });
      return () => {
        alive = false;
      };
    }

    const detailReq = api.getSkill(auth, skill.name).catch(() => null);
    const evalsReq =
      typeof api.getSkillEvals === "function"
        ? api.getSkillEvals(auth, skill.name).catch(() => null)
        : Promise.resolve(null);
    const marketReq =
      marketplaceCard && typeof api.getMarketplaceDetail === "function"
        ? api.getMarketplaceDetail(auth, marketplaceCard.slug).catch(() => null)
        : Promise.resolve(null);

    Promise.all([detailReq, evalsReq, marketReq])
      .then(async ([d, ev, md]) => {
        if (!alive) return;
        if (md) setMarketDetail(md as MarketplaceDetailWithPrecheck);
        if (d) {
          setDetail(d);
          const normalized = normalizeAgentScope(d.agentIds);
          setAgentIds(normalized);
          if (normalized.length > 0) lastActiveAgentIdsRef.current = normalized;
        }
        const cases = ev?.evals?.cases ?? [];
        if (cases.length > 0) {
          setEvalCases(cases);
        } else if (d?.files?.includes("evals/evals.json") && typeof api.getSkillFile === "function") {
          try {
            const raw = (await api.getSkillFile(auth, skill.name, "evals/evals.json")) as SkillFileResponse;
            if (!alive || raw?.isBinary) return;
            const parsed = JSON.parse(raw.content ?? "") as { cases?: SkillEvalCase[] };
            if (Array.isArray(parsed?.cases)) {
              setEvalCases(parsed.cases);
            }
          } catch {
            // 静默回退目录精选示例 Prompt
          }
        }
      })
      .finally(() => {
        if (alive) setDetailLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [open, auth, skill.name, isInstalled, marketplaceCard]);

  // 进入二级「查看文件」后按需加载当前选中的真实文件
  useEffect(() => {
    if (!open || view !== "details" || !selectedFile) return;
    const cacheKey = `${skill.name}:${selectedFile}`;
    const cached = fileCacheRef.current.get(cacheKey);
    if (cached !== undefined) {
      setFileEntry(cached);
      setFileError(null);
      setFileLoading(false);
      return;
    }

    // 未安装市场技能：直接从 marketDetail.rawSkillMd / rawBundle 渲染
    if (!installedState && marketDetail) {
      const content =
        selectedFile === SKILL_MD
          ? marketDetail.rawSkillMd || marketDetail.rawArtifact || ""
          : marketDetail.rawBundle?.[selectedFile] ?? "";
      const entry: SkillFileEntry = { content, isBinary: false, truncated: false };
      fileCacheRef.current.set(cacheKey, entry);
      setFileEntry(entry);
      setFileError(null);
      setFileLoading(false);
      return;
    }

    let alive = true;
    setFileLoading(true);
    setFileError(null);
    setFileEntry(null);

    const loadFile = async () => {
      try {
        const res = (await api.getSkillFile(auth, skill.name, selectedFile)) as SkillFileResponse;
        if (!alive) return;
        const entry = normalizeSkillFileEntry(res);
        fileCacheRef.current.set(cacheKey, entry);
        setFileEntry(entry);
      } catch (e) {
        if (!alive) return;
        if (selectedFile === SKILL_MD && (detail?.body || skill.description)) {
          const fallback: SkillFileEntry = {
            content: synthesizeSkillMarkdown(skill, detail),
            isBinary: false,
            truncated: false,
          };
          fileCacheRef.current.set(cacheKey, fallback);
          setFileEntry(fallback);
        } else {
          setFileError(apiErrorMessage(e, `读取 ${selectedFile} 失败`));
        }
      } finally {
        if (alive) setFileLoading(false);
      }
    };

    void loadFile();
    return () => {
      alive = false;
    };
  }, [open, view, selectedFile, auth, skill, detail, installedState, marketDetail]);

  const metaInput: SkillMetaInput = useMemo(
    () => ({
      slug: marketplaceCard?.slug ?? skill.name,
      name: skill.name,
      description: detail?.description ?? marketDetail?.description ?? skill.description ?? marketplaceCard?.description,
      tags: detail?.tags ?? marketDetail?.tags ?? skill.tags ?? marketplaceCard?.tags,
      category: marketDetail?.category ?? marketplaceCard?.category ?? null,
      useCases: marketDetail?.useCases ?? marketplaceCard?.useCases ?? null,
    }),
    [marketplaceCard, skill, detail, marketDetail],
  );

  const catalogMeta = useMemo(() => resolveSkillCatalogMeta(metaInput), [metaInput]);
  const display = useMemo(() => skillDisplayTitle(skill), [skill]);
  const title = useMemo(() => {
    const heading = skillHeading(detail?.body);
    if (heading) return heading;
    if (catalogMeta.matchedCatalog && !skill.description) return catalogMeta.displayName;
    if (marketplaceCard?.name && !detail?.body) return marketplaceCard.name;
    return display.title || catalogMeta.displayName;
  }, [detail?.body, catalogMeta.matchedCatalog, catalogMeta.displayName, skill.description, marketplaceCard?.name, display.title]);

  const storeCategory = useMemo(() => resolveSkillCategory(metaInput), [metaInput]);

  const isHub =
    (detail?.layer ?? skill.layer) === "hub" ||
    Boolean(installedRecord) ||
    (!installedState && Boolean(marketplaceCard));
  const lifecycle = useMemo(() => {
    const raw = resolveMarketplaceSkillLifecycle(installedRecord, marketDetail);
    if (upgradedVersion) {
      return {
        ...raw,
        hasUpdate: false,
        installedVersion: upgradedVersion,
      };
    }
    return raw;
  }, [installedRecord, marketDetail, upgradedVersion]);
  const installSafety = useMemo(
    () => (isHub ? evaluateSkillInstallSafety(marketDetail, detail?.files) : null),
    [isHub, marketDetail, detail?.files],
  );
  const isWritable = installedState && (detail?.writable ?? skill.writable) === true;
  const canToggleEnable = isWritable && !isHub;
  const isEnabled = installedState && agentIds.length > 0;
  const scopeLabels = useMemo(() => agentScopeLabels(agentIds, agents), [agentIds, agents]);
  const tags = detail?.tags ?? marketDetail?.tags ?? skill.tags ?? marketplaceCard?.tags ?? [];
  const versionStr =
    upgradedVersion ?? installedRecord?.version ?? detail?.version ?? marketDetail?.version ?? skill.version;
  const sourceLabel = isHub ? "社区技能" : isWritable ? "自建" : "系统内置";
  const hasReadOnlyEvals = evalCases.length > 0 || Boolean(detail?.files?.includes("evals/evals.json"));
  const showEvalEntry = isWritable || (!detailLoading && hasReadOnlyEvals);
  const canFork = !isWritable && (installedState || Boolean(marketDetail));
  const sizeLabel = formatBytes(detail?.bytes ?? skill.bytes);
  const fullDescription = (
    detail?.description ??
    marketDetail?.description ??
    skill.description ??
    marketplaceCard?.description ??
    catalogMeta.summary
  ).trim();

  const domainPills = useMemo(() => {
    const out: string[] = [storeCategory];
    const seen = new Set<string>([storeCategory.toLowerCase()]);
    for (const raw of tags) {
      const t = raw.trim();
      if (!t || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      out.push(t);
      if (out.length >= 6) break;
    }
    return out;
  }, [storeCategory, tags]);

  const examplePrompts = useMemo(
    () =>
      buildSkillExamplePrompts(
        {
          ...skill,
          category: metaInput.category,
          useCases: metaInput.useCases,
        },
        title,
        evalCases,
      ),
    [skill, metaInput.category, metaInput.useCases, title, evalCases],
  );

  const fileTree = useMemo(() => {
    if (!installedState && marketDetail) {
      const extraFiles = Object.keys(marketDetail.rawBundle ?? {});
      return buildSkillFileTree([SKILL_MD, ...extraFiles]);
    }
    return buildSkillFileTree(detail?.files);
  }, [detail?.files, installedState, marketDetail]);

  const flatFiles = useMemo(() => flattenSkillFileTree(fileTree), [fileTree]);

  const handleToggleEnable = useCallback(
    async (checked: boolean) => {
      if (!canToggleEnable || toggling) return;
      const nextIds = checked
        ? lastActiveAgentIdsRef.current.length > 0
          ? lastActiveAgentIdsRef.current
          : [agents[0]?.id ?? "main"]
        : [];
      const prevIds = agentIds;
      setAgentIds(nextIds);
      setToggling(true);
      try {
        await api.updateSkill(auth, skill.name, { agentIds: nextIds });
        if (nextIds.length > 0) lastActiveAgentIdsRef.current = nextIds;
        notifySkillsCatalogChanged();
        onChanged();
        toast(checked ? `已启用技能「${title}」` : `已停用技能「${title}」`, "success");
      } catch (e) {
        setAgentIds(prevIds);
        toast(apiErrorMessage(e, checked ? "启用失败" : "停用失败"), "error");
      } finally {
        setToggling(false);
      }
    },
    [canToggleEnable, toggling, agents, agentIds, auth, skill.name, onChanged, toast, title],
  );

  const handleScopeChange = useCallback(
    async (nextIds: string[]) => {
      if (savingScope || !installedState) return;
      const prevIds = agentIds;
      setAgentIds(nextIds);
      setSavingScope(true);
      try {
        if (isHub) {
          await api.updateMarketplaceInstallAgents(auth, marketplaceCard?.slug ?? skill.name, nextIds);
        } else if (isWritable) {
          await api.updateSkill(auth, skill.name, { agentIds: nextIds });
        }
        if (nextIds.length > 0) lastActiveAgentIdsRef.current = nextIds;
        notifySkillsCatalogChanged();
        onChanged();
        toast("已更新适用专家范围", "success");
      } catch (e) {
        setAgentIds(prevIds);
        toast(apiErrorMessage(e, "更新适用专家失败"), "error");
      } finally {
        setSavingScope(false);
      }
    },
    [savingScope, installedState, agentIds, isHub, isWritable, auth, marketplaceCard?.slug, skill.name, onChanged, toast],
  );

  const handleInstallClick = useCallback(async () => {
    if (installing) return;
    setInstalling(true);
    try {
      if (onInstall) {
        const ok = await onInstall();
        if (ok) {
          setInstalledState(true);
          setAgentIds(["main"]);
        }
        return;
      }
      const slug = marketplaceCard?.slug ?? skill.name;
      const resolved = (marketDetail ??
        (await api.getMarketplaceDetail(auth, slug))) as MarketplaceDetailWithPrecheck;
      const safety = evaluateSkillInstallSafety(resolved);
      if (safety.needsConfirm) {
        const confirmed = await confirmDialog(buildInstallRiskConfirmOptions(title, safety));
        if (!confirmed) return;
      }
      await api.installMarketplace(auth, resolved.versionId, ["main"]);
      await syncContainerHubSkills(auth);
      setInstalledState(true);
      setAgentIds(["main"]);
      notifySkillsCatalogChanged();
      onChanged();
      toast(
        `已安装技能「${title}」，对话中自动生效，输入 /${skill.name} 也可直接指定`,
        "success",
        onAskInChat
          ? {
              actionLabel: "去对话里试试",
              onAction: () => {
                onClose();
                onAskInChat(`请使用技能「${title}」（/${skill.name}）帮我处理接下来的任务：`);
              },
            }
          : undefined,
      );
    } catch (e) {
      toast(apiErrorMessage(e, "安装技能失败"), "error");
    } finally {
      setInstalling(false);
    }
  }, [installing, onInstall, marketplaceCard?.slug, skill.name, marketDetail, auth, confirmDialog, onChanged, toast, title, onAskInChat, onClose]);

  const handleUpgradeClick = useCallback(async () => {
    if (upgrading || !installedState || !lifecycle.hasUpdate) return;
    setUpgrading(true);
    try {
      if (onUpgrade) {
        const ok = await onUpgrade();
        if (ok && lifecycle.latestVersion) {
          setUpgradedVersion(lifecycle.latestVersion);
        }
        return;
      }
      const slug = marketplaceCard?.slug ?? installedRecord?.slug ?? skill.name;
      const resolved =
        typeof api.getMarketplaceDetail === "function"
          ? ((await api.getMarketplaceDetail(auth, slug).catch(() => marketDetail)) as MarketplaceDetailWithPrecheck | null)
          : marketDetail;
      if (resolved) {
        const safety = evaluateSkillInstallSafety(resolved);
        if (safety.needsConfirm) {
          const confirmed = await confirmDialog(buildInstallRiskConfirmOptions(title, safety));
          if (!confirmed) return;
        }
      }
      const targetVersionId = lifecycle.latestVersionId ?? resolved?.versionId;
      if (!targetVersionId) {
        toast("未获取到最新版本信息，请刷新后重试", "error");
        return;
      }
      const currentScope = normalizeAgentScope(installedRecord?.agentIds ?? agentIds);
      const scopeForUpgrade = currentScope.length > 0 ? currentScope : ["main"];
      const res = await api.installMarketplace(auth, targetVersionId, scopeForUpgrade, true);
      await syncContainerHubSkills(auth);
      const nextVer = res?.version ?? lifecycle.latestVersion ?? resolved?.version ?? null;
      if (nextVer) setUpgradedVersion(nextVer);
      notifySkillsCatalogChanged();
      onChanged();
      toast(
        nextVer ? `已将技能「${title}」更新至 v${nextVer}` : `已更新技能「${title}」`,
        "success",
      );
    } catch (e) {
      toast(apiErrorMessage(e, "更新技能失败"), "error");
    } finally {
      setUpgrading(false);
    }
  }, [
    upgrading,
    installedState,
    lifecycle.hasUpdate,
    lifecycle.latestVersion,
    lifecycle.latestVersionId,
    onUpgrade,
    marketplaceCard?.slug,
    installedRecord?.slug,
    installedRecord?.agentIds,
    skill.name,
    auth,
    marketDetail,
    confirmDialog,
    title,
    agentIds,
    onChanged,
    toast,
  ]);

  const handleUninstallClick = useCallback(async () => {
    if (uninstalling) return;
    setUninstalling(true);
    try {
      if (onUninstall) {
        const ok = await onUninstall();
        if (ok) {
          setInstalledState(false);
          onClose();
        }
        return;
      }
      const confirmed = await confirmDialog({
        title: `卸载市场技能「${title}」？`,
        body: lifecycle.isRemovedFromStore
          ? "该技能已下架或被撤销，卸载后将立即清理容器本地文件且无法再次重新安装。"
          : "卸载后将移除该市场技能及其适用专家分配，并立即清理容器本地文件；后续可随时在技能商店重新安装。",
        confirmText: "确认卸载",
        danger: true,
      });
      if (!confirmed) return;
      await api.uninstallMarketplace(auth, marketplaceCard?.slug ?? installedRecord?.slug ?? skill.name);
      await syncContainerHubSkills(auth);
      setInstalledState(false);
      notifySkillsCatalogChanged();
      onChanged();
      toast(`已卸载市场技能「${title}」`, "success");
      onClose();
    } catch (e) {
      toast(apiErrorMessage(e, "卸载失败"), "error");
    } finally {
      setUninstalling(false);
    }
  }, [uninstalling, onUninstall, confirmDialog, title, lifecycle.isRemovedFromStore, auth, marketplaceCard?.slug, installedRecord?.slug, skill.name, onChanged, toast, onClose]);

  const handleTryPrompt = useCallback(
    (prompt: string) => {
      if (onAskInChat) {
        onClose();
        onAskInChat(prompt);
      } else {
        void copyTextToClipboard(prompt).then((ok) => {
          toast(ok ? "已复制示例指令到剪贴板" : "复制失败，请手动复制", ok ? "success" : "error");
        });
      }
    },
    [onAskInChat, onClose, toast],
  );

  const handleTrySkill = useCallback(() => {
    const prompt = `请使用技能「${title}」（/${skill.name}）帮我处理接下来的任务：`;
    handleTryPrompt(prompt);
  }, [title, skill.name, handleTryPrompt]);

  const handleShareCopy = useCallback(async () => {
    const cmd = `请使用「${title}」技能（/${skill.name}）帮我完成：`;
    const ok = await copyTextToClipboard(cmd);
    if (ok) {
      setCopiedShare(true);
      setTimeout(() => setCopiedShare(false), 1800);
      toast("已复制技能调用指令", "success");
    } else {
      toast("复制失败", "error");
    }
  }, [title, skill.name, toast]);

  const handleDownload = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const resolvedDetail = detail ?? (installedState ? await api.getSkill(auth, skill.name).catch(() => null) : null);
      const allPaths = (resolvedDetail?.files ?? [])
        .map((p) => p.replace(/^\.?\//, ""))
        .filter((p) => p && !p.startsWith("history/"));
      const uniquePaths = Array.from(new Set([SKILL_MD, ...allPaths])).slice(0, 20);

      const results = await Promise.all(
        uniquePaths.map(async (relPath) => {
          const cacheKey = `${skill.name}:${relPath}`;
          const cached = fileCacheRef.current.get(cacheKey);
          if (cached !== undefined) return { path: relPath, ...cached };
          try {
            const res = (await api.getSkillFile(auth, skill.name, relPath)) as SkillFileResponse;
            const entry = normalizeSkillFileEntry(res);
            fileCacheRef.current.set(cacheKey, entry);
            return { path: relPath, ...entry };
          } catch {
            if (relPath === SKILL_MD) {
              return {
                path: relPath,
                content:
                  marketDetail?.rawSkillMd ??
                  marketDetail?.rawArtifact ??
                  synthesizeSkillMarkdown(skill, resolvedDetail),
                isBinary: false,
                truncated: false,
              };
            }
            return null;
          }
        }),
      );

      const loadedEntries = results.filter(
        (r): r is { path: string } & SkillFileEntry => r !== null,
      );
      const textFiles = loadedEntries.filter((f) => !f.isBinary);
      const skippedBinaryFiles = loadedEntries.filter((f) => f.isBinary);
      const safeName = skill.name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_") || "skill";
      let bundleText = "";
      let filename = `${safeName}.md`;

      if (textFiles.length <= 1 && skippedBinaryFiles.length === 0) {
        bundleText = textFiles[0]?.content ?? synthesizeSkillMarkdown(skill, resolvedDetail);
      } else {
        filename = `${safeName}-bundle.md`;
        const primary = textFiles.find((f) => f.path === SKILL_MD);
        const aux = textFiles.filter((f) => f.path !== SKILL_MD);
        const sections: string[] = [];
        if (primary) {
          sections.push(primary.content.trimEnd());
        }
        for (const file of aux) {
          const lang = isMarkdownPath(file.path) ? "markdown" : detectCodeLanguage(file.path).toLowerCase();
          sections.push(
            `\n\n---\n\n## File: \`${file.path}\`\n\n\`\`\`${lang}\n${file.content.trimEnd()}\n\`\`\``,
          );
        }
        if (skippedBinaryFiles.length > 0) {
          const skippedLines = skippedBinaryFiles.map((file) => {
            const sz = formatBytes(file.size);
            return sz ? `- \`${file.path}\` (${sz})` : `- \`${file.path}\``;
          });
          sections.push(
            `\n\n---\n\n## 已跳过的二进制文件\n\n以下二进制资源已自动跳过，未内联到 Markdown 导出包中：\n${skippedLines.join("\n")}\n`,
          );
        }
        bundleText = sections.join("");
      }

      const blob = new Blob([bundleText], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      toast(
        skippedBinaryFiles.length > 0
          ? `已导出 ${filename}（已跳过 ${skippedBinaryFiles.length} 个二进制文件）`
          : `已导出 ${filename}`,
        "success",
      );
    } catch (e) {
      toast(apiErrorMessage(e, "导出技能文件失败"), "error");
    } finally {
      setDownloading(false);
    }
  }, [downloading, detail, installedState, auth, skill, marketDetail, toast]);

  const handleCopyYaml = useCallback(
    async (yamlText: string) => {
      const ok = await copyTextToClipboard(yamlText);
      if (ok) {
        setCopiedYaml(true);
        setTimeout(() => setCopiedYaml(false), 1800);
        toast("已复制 YAML 配置", "success");
      }
    },
    [toast],
  );

  const handleCopyCode = useCallback(
    async (codeText: string) => {
      const ok = await copyTextToClipboard(codeText);
      if (ok) {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1800);
        toast("已复制文件内容", "success");
      }
    },
    [toast],
  );

  const handleOpenWorkbench = useCallback(
    (initialTab: WorkbenchTab = "body") => {
      if (!onOpenEditor) return;
      onClose();
      onOpenEditor(initialTab);
    },
    [onClose, onOpenEditor],
  );

  const handleDeleteClick = useCallback(async () => {
    if (!onDelete) return;
    const deleted = await onDelete();
    if (deleted) onClose();
  }, [onDelete, onClose]);

  const toggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const renderTreeNodes = (nodes: SkillFileTreeNode[], depth: number) =>
    nodes.map((node) => {
      if (node.type === "dir") {
        const expanded = expandedDirs.has(node.path);
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              aria-expanded={expanded}
              style={{ paddingLeft: `${depth * 14 + 8}px` }}
              className="flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left text-meta text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              {expanded ? (
                <ChevronDown size={13} className="shrink-0 text-faint" aria-hidden="true" />
              ) : (
                <ChevronRight size={13} className="shrink-0 text-faint" aria-hidden="true" />
              )}
              {expanded ? (
                <FolderOpen size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
              ) : (
                <Folder size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
              )}
              <span className="min-w-0 truncate">{node.name}</span>
            </button>
            {expanded && node.children && node.children.length > 0 && (
              <div className="mt-0.5">{renderTreeNodes(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }

      const active = selectedFile === node.path;
      const isJson = node.name.toLowerCase().endsWith(".json");
      const isMd = isMarkdownPath(node.name);
      return (
        <button
          key={node.path}
          type="button"
          onClick={() => setSelectedFile(node.path)}
          aria-current={active ? "page" : undefined}
          style={{ paddingLeft: `${depth * 14 + 22}px` }}
          className={cn(
            "flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left text-meta transition-colors",
            active
              ? "bg-sidebar-active font-medium text-fg"
              : "text-muted hover:bg-hover hover:text-fg",
          )}
        >
          {isMd ? (
            <FileText size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
          ) : isJson ? (
            <FileJson size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
          ) : (
            <FileCode2 size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate">{node.name}</span>
        </button>
      );
    });

  const parsedMarkdown = useMemo(() => {
    if (!fileEntry || fileEntry.isBinary || !isMarkdownPath(selectedFile)) return null;
    return splitYamlFrontmatter(fileEntry.content);
  }, [fileEntry, selectedFile]);
  const fileSizeLabel = formatBytes(fileEntry?.size);

  const switchControl = canToggleEnable ? (
    <Tooltip content={isEnabled ? "停用此技能" : "启用此技能"} side="bottom">
      <span className="inline-flex items-center">
        <Switch
          checked={isEnabled}
          disabled={toggling}
          onCheckedChange={(checked) => void handleToggleEnable(checked)}
          aria-label={isEnabled ? `停用技能 ${title}` : `启用技能 ${title}`}
          className="oc-skill-emerald-switch h-5 w-9 [&>span]:size-4 [&>span]:data-[state=checked]:translate-x-4"
        />
      </span>
    </Tooltip>
  ) : installedState ? (
    <Tooltip
      content={isHub ? "市场安装技能（可在下方高级设置中调整适用专家或卸载）" : "系统只读技能，不支持修改启用状态"}
      side="bottom"
    >
      <span
        className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-hover/70 px-2 py-0.5 text-caption text-muted"
        aria-label="只读技能状态"
      >
        <Lock size={11} strokeWidth={1.8} aria-hidden="true" />
        <span>只读</span>
      </span>
    </Tooltip>
  ) : null;

  const forkInitialBody = useMemo(() => {
    const raw =
      detail?.body ||
      marketDetail?.rawSkillMd ||
      marketDetail?.rawArtifact ||
      "";
    const parsed = splitYamlFrontmatter(raw).body.trim();
    if (parsed) return parsed;
    return `# ${title}\n\n${fullDescription ? `${fullDescription}\n` : ""}`;
  }, [detail?.body, marketDetail?.rawSkillMd, marketDetail?.rawArtifact, title, fullDescription]);

  const hasDesktopMoreActions = installedState || canFork;

  const sharedToolbarRight = (
    <div className="flex shrink-0 items-center gap-1.5">
      {switchControl}
      {/* 桌面端直接展示分享与导出按钮；移动端（<640px）收敛进「更多操作」菜单避免顶栏拥挤 */}
      <Tooltip content="复制技能调用指令" side="bottom">
        <IconButton
          size="sm"
          shape="square"
          aria-label="复制技能调用指令"
          onClick={() => void handleShareCopy()}
          className="oc-icon-btn-tactile hidden text-muted hover:text-fg sm:inline-flex"
        >
          {copiedShare ? <Check size={15} className="text-success" /> : <Share2 size={15} strokeWidth={1.75} />}
        </IconButton>
      </Tooltip>
      {installedState && (
        <Tooltip content="导出技能 Markdown 文件" side="bottom">
          <IconButton
            size="sm"
            shape="square"
            aria-label="下载技能文件"
            disabled={downloading}
            onClick={() => void handleDownload()}
            className="oc-icon-btn-tactile hidden text-muted hover:text-fg sm:inline-flex"
          >
            {downloading ? <Spinner size={14} /> : <Download size={15} strokeWidth={1.75} />}
          </IconButton>
        </Tooltip>
      )}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton
            size="sm"
            shape="square"
            aria-label="更多操作"
            className={cn(
              "oc-icon-btn-tactile text-muted hover:text-fg",
              !hasDesktopMoreActions && "sm:hidden",
            )}
          >
            <MoreHorizontal size={16} strokeWidth={1.75} />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[12.5rem]">
          <DropdownMenuItem
            data-testid="skill-detail-mobile-share-item"
            onSelect={() => void handleShareCopy()}
            className="sm:hidden"
          >
            {copiedShare ? (
              <Check size={14} className="text-success" aria-hidden="true" />
            ) : (
              <Share2 size={14} aria-hidden="true" />
            )}
            <span>复制技能调用指令</span>
          </DropdownMenuItem>
          {installedState && (
            <DropdownMenuItem
              data-testid="skill-detail-mobile-download-item"
              disabled={downloading}
              onSelect={() => void handleDownload()}
              className="sm:hidden"
            >
              {downloading ? <Spinner size={13} /> : <Download size={14} aria-hidden="true" />}
              <span>导出技能 Markdown</span>
            </DropdownMenuItem>
          )}
          {hasDesktopMoreActions && <DropdownMenuSeparator className="sm:hidden" />}
          {hasDesktopMoreActions && (
            <DropdownMenuItem onSelect={() => setView("details")}>
              <FileText size={14} aria-hidden="true" />
              <span>查看技能文件与源码</span>
            </DropdownMenuItem>
          )}
          {canFork && (
            <DropdownMenuItem
              data-testid="skill-detail-fork-menu-item"
              onSelect={() => setForkOpen(true)}
            >
              <Copy size={14} aria-hidden="true" />
              <span>复制为自建技能</span>
            </DropdownMenuItem>
          )}
          {canToggleEnable && onPublishToCommunity && (
            <DropdownMenuItem
              data-testid="skill-detail-publish-menu-item"
              onSelect={() => onPublishToCommunity(skill)}
            >
              <Upload size={14} aria-hidden="true" />
              <span>发布到社区</span>
            </DropdownMenuItem>
          )}
          {installedState && onOpenEditor && (
            <>
              <DropdownMenuItem onSelect={() => handleOpenWorkbench("body")}>
                <Pencil size={14} aria-hidden="true" />
                <span>{isWritable ? "进入编辑工作台" : "在工作台中查看"}</span>
              </DropdownMenuItem>
              {showEvalEntry && (
                <DropdownMenuItem onSelect={() => handleOpenWorkbench("evals")}>
                  <FlaskConical size={14} aria-hidden="true" />
                  <span>{isWritable ? "评测与训练优化" : "查看评测"}</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => handleOpenWorkbench("history")}>
                <History size={14} aria-hidden="true" />
                <span>历史版本</span>
              </DropdownMenuItem>
            </>
          )}
          {(isWritable && (onArchive || onDelete)) || (isHub && installedState) ? <DropdownMenuSeparator /> : null}
          {isWritable && onArchive && (
            <DropdownMenuItem
              disabled={archiving}
              onSelect={() => {
                onClose();
                onArchive();
              }}
            >
              <Archive size={14} aria-hidden="true" />
              <span>移入已收纳记录</span>
            </DropdownMenuItem>
          )}
          {isHub && installedState && (
            <DropdownMenuItem destructive disabled={uninstalling} onSelect={() => void handleUninstallClick()}>
              <Trash2 size={14} aria-hidden="true" />
              <span>卸载此市场技能</span>
            </DropdownMenuItem>
          )}
          {isWritable && onDelete && (
            <DropdownMenuItem destructive onSelect={() => void handleDeleteClick()}>
              <Trash2 size={14} aria-hidden="true" />
              <span>删除技能</span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <IconButton
        size="sm"
        shape="square"
        aria-label="关闭"
        onClick={onClose}
        className="oc-icon-btn-tactile text-muted hover:text-fg"
      >
        <X size={16} strokeWidth={1.75} />
      </IconButton>
    </div>
  );

  const canAssignScope = installedState && (isWritable || isHub) && agents.length > 0;

  return (
    <>
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      srTitle="技能详情"
      size="xl"
      mobile="fullscreen"
      hideClose
      className="oc-surface-popover sm:bottom-auto sm:left-1/2 sm:right-auto sm:top-1/2 sm:h-[min(88dvh,680px)] sm:max-h-[88dvh] sm:w-[min(94vw,680px)] sm:max-w-[760px] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:border sm:border-border sm:p-0 md:h-[min(88dvh,680px)] md:w-[min(94vw,680px)] md:max-w-[760px] md:rounded-2xl"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      {view === "overview" ? (
        <div className="flex min-h-0 flex-1 flex-col bg-bg/45" data-skill-modal-view="overview">
          {/* 参考图 3 顶部栏：左侧返回 `<` + 「技能详情」，右侧轻工具栏 */}
          <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-border/55 bg-elevated/80 px-5 py-3 backdrop-blur-sm max-sm:px-3.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                aria-label="返回"
                className="oc-skill-circle-btn size-8"
              >
                <ChevronLeft size={17} strokeWidth={2} aria-hidden="true" />
              </button>
              <span className="truncate text-title font-semibold tracking-tight text-fg">技能详情</span>
            </div>
            {sharedToolbarRight}
          </div>

          {/* 主滚动区域（参考图 3 消费级结构） */}
          <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 pt-6 max-sm:px-4">
            {/* Hero 头部：64px 大圆角 App 图标 + 技能名 + 版本/来源胶囊 */}
            <div className="flex items-center gap-4">
              <SkillAppIcon skill={metaInput} size="xl" />
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-xl font-semibold leading-snug tracking-tight text-fg sm:text-2xl">
                  {title}
                </h2>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {versionStr ? (
                    <span className="inline-flex items-center rounded-lg bg-hover px-2.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                      v{versionStr}
                    </span>
                  ) : (
                    <span
                      data-testid="skill-detail-source-badge"
                      className="inline-flex items-center gap-1 rounded-lg bg-hover px-2.5 py-0.5 text-caption font-medium text-muted"
                    >
                      {isHub ? (
                        <Store size={11} strokeWidth={1.8} aria-hidden="true" />
                      ) : (
                        <Sparkles size={11} strokeWidth={1.8} aria-hidden="true" />
                      )}
                      <span>{sourceLabel}</span>
                    </span>
                  )}
                  {versionStr && (
                    <span
                      data-testid="skill-detail-source-badge"
                      className="inline-flex items-center rounded-lg bg-hover px-2 py-0.5 text-caption font-medium text-muted"
                    >
                      {sourceLabel}
                    </span>
                  )}
                  {installedState && lifecycle.hasUpdate && (
                    <span
                      data-testid="skill-detail-update-badge"
                      className="inline-flex items-center gap-1 rounded-lg border border-accent/30 bg-accent-soft px-2 py-0.5 text-caption font-medium text-accent"
                    >
                      <ArrowUpCircle size={11} strokeWidth={1.9} aria-hidden="true" />
                      <span>
                        有新版本可更新{lifecycle.latestVersion ? ` · v${lifecycle.latestVersion}` : ""}
                      </span>
                    </span>
                  )}
                  {installedState && lifecycle.isRemovedFromStore && (
                    <span
                      data-testid="skill-detail-listing-badge"
                      className={cn(
                        "inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-caption font-medium",
                        lifecycle.isRevoked
                          ? "border-danger/30 bg-danger-soft text-danger"
                          : "border-warning/30 bg-warning-soft text-warning",
                      )}
                    >
                      <AlertTriangle size={11} strokeWidth={1.9} aria-hidden="true" />
                      <span>{lifecycle.isRevoked ? "已撤销" : "已下架"}</span>
                    </span>
                  )}
                  {sizeLabel && (
                    <span className="inline-flex items-center rounded-lg bg-hover/70 px-2 py-0.5 text-caption tabular-nums text-faint">
                      {sizeLabel}
                    </span>
                  )}
                  {typeof skill.useCount30d === "number" && skill.useCount30d > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-lg bg-hover/70 px-2 py-0.5 text-caption tabular-nums text-faint">
                      <Activity size={11} strokeWidth={1.75} aria-hidden="true" />
                      近 30 天使用 {skill.useCount30d} 次
                    </span>
                  )}
                  {installSafety?.needsConfirm && (
                    <span
                      data-testid="skill-precheck-badge"
                      className={cn(
                        "inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-caption font-medium",
                        installSafety.riskLevel === "high"
                          ? "border-danger/30 bg-danger-soft text-danger"
                          : "border-warning/30 bg-warning-soft text-warning",
                      )}
                    >
                      <ShieldAlert size={11} strokeWidth={1.9} aria-hidden="true" />
                      <span>
                        {installSafety.riskLevel === "high"
                          ? "安全风险提示"
                          : installSafety.hasScripts
                            ? "含可执行脚本"
                            : "安全预检提醒"}
                      </span>
                    </span>
                  )}
                </div>
              </div>
            </div>

            {installedState && lifecycle.isRemovedFromStore && (
              <Alert
                tone={lifecycle.isRevoked ? "danger" : "warning"}
                density="compact"
                className="mt-4"
                data-testid="skill-detail-listing-alert"
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={uninstalling}
                    data-testid="skill-detail-warning-uninstall-btn"
                    onClick={() => void handleUninstallClick()}
                    className={cn(lifecycle.isRevoked && "text-danger hover:text-danger")}
                  >
                    {uninstalling ? "卸载中…" : "立即卸载"}
                  </Button>
                }
              >
                <div className="space-y-0.5">
                  <div className="font-medium">
                    {lifecycle.isRevoked
                      ? "该市场技能已被撤销，存在安全或合规风险"
                      : "该市场技能已从商店下架"}
                  </div>
                  <p className="text-caption opacity-90">
                    {lifecycle.isRevoked
                      ? "管理员已撤销该技能的上架状态，建议立即卸载以停止使用并清理容器本地目录。"
                      : "作者已将该技能下架，不再提供版本更新或维护；如不再需要建议卸载清理。"}
                  </p>
                </div>
              </Alert>
            )}

            {installedState && lifecycle.hasUpdate && (
              <Alert
                tone="info"
                density="compact"
                className="mt-4"
                data-testid="skill-detail-update-alert"
                action={
                  <Button
                    size="sm"
                    variant="primary"
                    loading={upgrading}
                    disabled={upgrading}
                    data-testid="skill-detail-upgrade-btn"
                    onClick={() => void handleUpgradeClick()}
                  >
                    {upgrading ? "更新中…" : "一键更新"}
                  </Button>
                }
              >
                <div className="space-y-0.5">
                  <div className="font-medium">
                    有新版本可更新{lifecycle.latestVersion ? `（v${lifecycle.latestVersion}）` : ""}
                  </div>
                  <p className="text-caption opacity-90">
                    {versionStr
                      ? `当前已安装 v${versionStr}，升级后将保留你的适用专家配置。`
                      : "升级后将自动同步至当前环境并保留适用专家配置。"}
                  </p>
                </div>
              </Alert>
            )}

            {installSafety?.needsConfirm && (
              <Alert
                tone={installSafety.riskLevel === "high" ? "danger" : "warning"}
                density="compact"
                className="mt-4"
                data-testid="skill-precheck-alert"
              >
                <div className="space-y-1">
                  <div className="font-medium">
                    {installSafety.riskLevel === "high"
                      ? "安全预检发现高风险提示"
                      : installSafety.hasScripts
                        ? "该社区技能包含可执行脚本，请确认来源可信"
                        : "安全预检提醒"}
                  </div>
                  <ul className="list-disc space-y-0.5 pl-4 text-caption">
                    {installSafety.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                </div>
              </Alert>
            )}

            {/* 区块 1：⚡ 技能介绍 */}
            <section className="mt-7" aria-label="技能介绍">
              <h3 className="flex items-center gap-2 text-title font-semibold text-fg">
                <Zap size={16} strokeWidth={1.9} className="shrink-0 text-fg/80" aria-hidden="true" />
                <span>技能介绍</span>
              </h3>
              {detailLoading && !detail && !marketDetail && !skill.description ? (
                <div className="mt-3 space-y-2">
                  <Skeleton className="h-4 w-full rounded" />
                  <Skeleton className="h-4 w-4/5 rounded" />
                </div>
              ) : (
                <p className="mt-2.5 text-section leading-relaxed text-muted">
                  {fullDescription || "暂无技能简介，可在下方高级设置中查看完整技能规范与文件目录。"}
                </p>
              )}
            </section>

            {/* 区块 2：✨ 擅长领域 */}
            <section className="mt-6" aria-label="擅长领域">
              <h3 className="flex items-center gap-2 text-title font-semibold text-fg">
                <Sparkles size={16} strokeWidth={1.9} className="shrink-0 text-fg/80" aria-hidden="true" />
                <span>擅长领域</span>
              </h3>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {domainPills.map((pill) => (
                  <span
                    key={pill}
                    className="inline-flex items-center rounded-lg bg-hover px-3 py-1 text-body font-medium text-muted"
                  >
                    {pill}
                  </span>
                ))}
              </div>
            </section>

            {/* 区块 3：💡 试试这样问我 */}
            <section className="mt-6" aria-label="试试这样问我">
              <h3 className="flex items-center gap-2 text-title font-semibold text-fg">
                <Lightbulb size={16} strokeWidth={1.9} className="shrink-0 text-fg/80" aria-hidden="true" />
                <span>试试这样问我</span>
              </h3>
              <fieldset className="mt-3 m-0 flex min-w-0 flex-col gap-2.5 border-0 p-0" aria-label="示例指令">
                {examplePrompts.map((prompt, idx) => (
                  <button
                    key={`${idx}-${prompt.slice(0, 24)}`}
                    type="button"
                    data-skill-example-prompt=""
                    onClick={() => handleTryPrompt(prompt)}
                    className="oc-skill-prompt-card group flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left text-section text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="min-w-0 flex-1 leading-snug text-fg/90">{prompt}</span>
                    <ArrowDownRight
                      size={16}
                      strokeWidth={1.85}
                      className="shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:translate-y-0.5 group-hover:text-fg"
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </fieldset>
            </section>

            {/* 克制的高级能力次级入口：文件树/YAML、编辑工作台、评测训练、适用专家分配（零能力丢失） */}
            <section className="mt-7 rounded-2xl border border-border/75 bg-surface/80 p-3.5" aria-label="高级设置">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-left text-meta font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="inline-flex items-center gap-2">
                  <Settings2 size={14} strokeWidth={1.8} aria-hidden="true" />
                  <span>高级设置 · 查看文件、编辑与评测</span>
                </span>
                <ChevronDown
                  size={15}
                  className={cn("shrink-0 text-faint transition-transform", advancedOpen && "rotate-180")}
                  aria-hidden="true"
                />
              </button>

              {/* 常用直达按钮条：始终克制露出，方便老用户和单测一步直达 */}
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
                <button
                  type="button"
                  onClick={() => setView("details")}
                  className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <FileText size={13} strokeWidth={1.75} aria-hidden="true" />
                  <span>查看详情</span>
                </button>
                {installedState && onOpenEditor && (
                  <>
                    <button
                      type="button"
                      onClick={() => handleOpenWorkbench("body")}
                      className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                    >
                      <Pencil size={12.5} strokeWidth={1.75} aria-hidden="true" />
                      <span>{isWritable ? "编辑技能" : "工作台查看"}</span>
                    </button>
                    {showEvalEntry && (
                      <button
                        type="button"
                        onClick={() => handleOpenWorkbench("evals")}
                        className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                      >
                        <FlaskConical size={12.5} strokeWidth={1.75} aria-hidden="true" />
                        <span>{isWritable ? "评测与训练" : "查看评测"}</span>
                      </button>
                    )}
                  </>
                )}
                {canToggleEnable && onPublishToCommunity && (
                  <button
                    type="button"
                    data-testid="skill-detail-publish-btn"
                    onClick={() => onPublishToCommunity(skill)}
                    className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <Upload size={12.5} strokeWidth={1.75} aria-hidden="true" />
                    <span>发布到社区</span>
                  </button>
                )}
                {isWritable && onDelete && (
                  <button
                    type="button"
                    onClick={() => void handleDeleteClick()}
                    className="oc-btn-tactile ml-auto inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-caption font-medium text-faint transition-colors hover:bg-hover hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <Trash2 size={12.5} strokeWidth={1.75} aria-hidden="true" />
                    <span>删除技能</span>
                  </button>
                )}
              </div>

              {advancedOpen && (
                <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
                    <span>
                      当前适用：{scopeLabels.length > 0 ? scopeLabels.join("、") : "暂未启用"}
                    </span>
                    <span className="font-mono text-faint">{skill.name}</span>
                  </div>
                  {canAssignScope && (
                    isEnabled ? (
                      <AgentScopePicker
                        bare
                        title="适用专家分配（高级）"
                        hint="默认自动分配给全能助手；如需仅特定专家可用可在此微调。"
                        agents={agents}
                        selectedIds={agentIds}
                        disabled={savingScope}
                        onChange={(ids) => void handleScopeChange(ids)}
                      />
                    ) : (
                      <div data-testid="skill-scope-disabled-hint">
                        <AgentScopePicker
                          bare
                          title="适用专家分配（高级）"
                          hint="启用后可调整适用专家"
                          agents={agents}
                          selectedIds={[]}
                          disabled
                        />
                      </div>
                    )
                  )}
                </div>
              )}
            </section>
          </div>

          {/* 参考图 3 吸底全宽主 CTA 栏 */}
          <div className="oc-skill-detail-footer shrink-0 border-t border-border/60 px-6 pt-3 max-sm:px-4">
            {!installedState ? (
              <button
                type="button"
                disabled={installing}
                onClick={() => void handleInstallClick()}
                className="oc-btn-tactile flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-title font-semibold text-primary-fg shadow-soft transition-opacity hover:opacity-92 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {installing ? <Spinner size={16} /> : null}
                <span>{installing ? "正在安装…" : "安装"}</span>
              </button>
            ) : !isEnabled && canToggleEnable ? (
              <button
                type="button"
                disabled={toggling}
                onClick={() => void handleToggleEnable(true)}
                className="oc-btn-tactile flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-title font-semibold text-primary-fg shadow-soft transition-opacity hover:opacity-92 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {toggling ? <Spinner size={16} /> : null}
                <span>{toggling ? "正在启用…" : "启用"}</span>
              </button>
            ) : (
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleTrySkill}
                  className="oc-btn-tactile flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-primary text-title font-semibold text-primary-fg shadow-soft transition-opacity hover:opacity-92 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Play size={14} strokeWidth={2.2} className="fill-current" aria-hidden="true" />
                  <span>去使用</span>
                </button>
                {canToggleEnable ? (
                  <button
                    type="button"
                    disabled={toggling}
                    onClick={() => void handleToggleEnable(false)}
                    className="oc-btn-tactile inline-flex h-12 shrink-0 items-center justify-center rounded-2xl border border-border bg-surface px-4 text-body font-medium text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    停用
                  </button>
                ) : isHub ? (
                  <button
                    type="button"
                    disabled={uninstalling}
                    onClick={() => void handleUninstallClick()}
                    className="oc-btn-tactile inline-flex h-12 shrink-0 items-center justify-center rounded-2xl border border-border bg-surface px-4 text-body font-medium text-muted transition-colors hover:bg-hover hover:text-danger disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {uninstalling ? "卸载中…" : "卸载"}
                  </button>
                ) : null}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col" data-skill-modal-view="details">
          {/* 二级顶栏：左 `< 技能详情` 返回按钮 + 右相同工具栏 */}
          <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-border px-4 py-3 max-sm:px-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setMobileFilesOpen(false);
                  setView("overview");
                }}
                className="oc-btn-tactile inline-flex items-center gap-1 rounded-lg px-2 py-1 text-section font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronLeft size={16} strokeWidth={1.85} aria-hidden="true" />
                <span>技能详情</span>
              </button>
              <span className="hidden truncate font-mono text-caption text-faint sm:inline">
                {skill.name}
              </span>
            </div>
            {sharedToolbarRight}
          </div>

          {/* 二级双栏内容：桌面端左 200px 文件树 + 右阅读器；移动端 <640px 顶部全宽文件选择胶囊 */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <aside
              aria-label="技能文件目录"
              className="hidden w-[200px] shrink-0 flex-col border-r border-border bg-bg/50 sm:flex"
            >
              <div className="px-3.5 pb-1.5 pt-3 text-caption font-medium text-faint">文件</div>
              <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {detailLoading && !detail && !marketDetail ? (
                  <div className="flex flex-col gap-2 px-1.5 pt-1">
                    <Skeleton className="h-6 w-full rounded-md" />
                    <Skeleton className="h-6 w-4/5 rounded-md" />
                    <Skeleton className="h-6 w-3/4 rounded-md" />
                  </div>
                ) : (
                  <div>
                    <button
                      type="button"
                      onClick={() => setRootExpanded((prev) => !prev)}
                      aria-expanded={rootExpanded}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-meta font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {rootExpanded ? (
                        <ChevronDown size={13} className="shrink-0 text-faint" aria-hidden="true" />
                      ) : (
                        <ChevronRight size={13} className="shrink-0 text-faint" aria-hidden="true" />
                      )}
                      {rootExpanded ? (
                        <FolderOpen size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
                      ) : (
                        <Folder size={14} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
                      )}
                      <span className="min-w-0 truncate">{skill.name}</span>
                    </button>
                    {rootExpanded && (
                      <div className="mt-0.5 flex flex-col gap-0.5">
                        {renderTreeNodes(fileTree, 1)}
                      </div>
                    )}
                  </div>
                )}
              </nav>
            </aside>

            <section
              aria-label="文件内容阅读器"
              className="flex min-w-0 flex-1 flex-col overflow-hidden bg-surface"
            >
              <div
                data-testid="skill-mobile-file-picker"
                className="shrink-0 border-b border-border/75 bg-bg/50 px-4 py-2.5 sm:hidden"
              >
                <button
                  type="button"
                  data-testid="skill-mobile-file-trigger"
                  aria-expanded={mobileFilesOpen}
                  aria-label={`切换技能文件，当前：${selectedFile}`}
                  onClick={() => setMobileFilesOpen((v) => !v)}
                  className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-left text-meta text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <FolderOpen size={14} className="shrink-0 text-muted" aria-hidden="true" />
                    <span className="truncate font-mono text-caption font-medium text-fg">
                      {selectedFile}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-caption text-faint">
                    <span className="tabular-nums">{flatFiles.length} 个文件</span>
                    <ChevronDown
                      size={14}
                      className={cn("transition-transform", mobileFilesOpen && "rotate-180")}
                      aria-hidden="true"
                    />
                  </span>
                </button>

                {mobileFilesOpen && (
                  <div
                    data-testid="skill-mobile-file-list"
                    className="mt-2 max-h-52 space-y-0.5 overflow-y-auto rounded-xl border border-border bg-surface p-1.5 shadow-soft"
                  >
                    {flatFiles.map((node) => {
                      const active = selectedFile === node.path;
                      const isJson = node.name.toLowerCase().endsWith(".json");
                      const isMd = isMarkdownPath(node.name);
                      return (
                        <button
                          key={node.path}
                          type="button"
                          onClick={() => {
                            setSelectedFile(node.path);
                            setMobileFilesOpen(false);
                          }}
                          className={cn(
                            "flex min-h-10 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            active
                              ? "bg-sidebar-active font-medium text-fg"
                              : "text-muted hover:bg-hover hover:text-fg",
                          )}
                        >
                          {isMd ? (
                            <FileText size={13} className="shrink-0 text-muted" aria-hidden="true" />
                          ) : isJson ? (
                            <FileJson size={13} className="shrink-0 text-muted" aria-hidden="true" />
                          ) : (
                            <FileCode2 size={13} className="shrink-0 text-muted" aria-hidden="true" />
                          )}
                          <span className="min-w-0 truncate">{node.path}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-sm:px-4">
                {fileLoading ? (
                  <div className="flex flex-col gap-3">
                    <Skeleton className="h-24 w-full rounded-xl" />
                    <Skeleton className="h-6 w-2/3 rounded-md" />
                    <Skeleton className="h-4 w-full rounded-md" />
                    <Skeleton className="h-4 w-5/6 rounded-md" />
                  </div>
                ) : fileError ? (
                  <Alert tone="danger" density="compact">
                    {fileError}
                  </Alert>
                ) : fileEntry?.isBinary ? (
                  <div
                    data-testid="skill-binary-file-card"
                    className="oc-surface-recessed flex flex-col items-center justify-center gap-3 rounded-xl border border-border/80 px-6 py-12 text-center"
                  >
                    <span className="oc-icon-badge size-11 rounded-xl text-muted" aria-hidden="true">
                      <FileArchive size={20} strokeWidth={1.75} />
                    </span>
                    <div className="space-y-1">
                      <p className="break-all font-mono text-section font-semibold text-fg">
                        {selectedFile}
                      </p>
                      {fileSizeLabel && (
                        <p className="text-caption tabular-nums text-muted">
                          二进制文件 · {fileSizeLabel}
                        </p>
                      )}
                    </div>
                    <p className="max-w-sm text-meta leading-relaxed text-muted">
                      该文件为二进制资源（如图片、字体或压缩包），为避免乱码暂不在代码阅读器中直接展开文本。
                    </p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {fileEntry?.truncated && (
                      <div
                        data-testid="skill-truncated-banner"
                        className="rounded-xl border border-warning/30 bg-warning-soft/70 px-3.5 py-2 text-caption text-warning"
                      >
                        文件内容较长{fileSizeLabel ? `（共 ${fileSizeLabel}）` : ""}，当前已截断展示前段文本，完整内容请前往编辑工作台查看。
                      </div>
                    )}

                    {parsedMarkdown ? (
                      <div>
                        {parsedMarkdown.frontmatter !== null && (
                          <div
                            data-yaml-frontmatter=""
                            className="mb-6 overflow-hidden rounded-xl border border-border bg-code"
                          >
                            <div className="flex items-center justify-between border-b border-border/75 px-4 py-2">
                              <span className="text-caption font-medium tracking-wide text-muted">YAML</span>
                              <IconButton
                                size="sm"
                                shape="square"
                                aria-label="复制 YAML"
                                onClick={() => void handleCopyYaml(parsedMarkdown.frontmatter ?? "")}
                                className="size-7 text-muted hover:text-fg"
                              >
                                {copiedYaml ? (
                                  <Check size={13} className="text-success" />
                                ) : (
                                  <Copy size={13} strokeWidth={1.75} />
                                )}
                              </IconButton>
                            </div>
                            <pre className="overflow-x-auto px-4 py-3.5 font-mono text-body leading-relaxed">
                              <code>
                                {parsedMarkdown.frontmatter.split(/\r?\n/).map((line, i) => (
                                  <div key={`${i}-${line.slice(0, 24)}`} className="min-h-[1.5em]">
                                    <YamlHighlightedLine line={line} />
                                  </div>
                                ))}
                              </code>
                            </pre>
                          </div>
                        )}
                        <div className="text-body text-fg">
                          <SkillMarkdownPreview
                            content={parsedMarkdown.body.trim() || "（该文档暂无正文内容）"}
                          />
                        </div>
                      </div>
                    ) : (
                      <div
                        data-code-file-viewer=""
                        className="overflow-hidden rounded-xl border border-border bg-code"
                      >
                        <div className="flex items-center justify-between gap-2 border-b border-border/75 px-4 py-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-mono text-caption font-medium text-fg">
                              {selectedFile}
                            </span>
                            <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                              {detectCodeLanguage(selectedFile)}
                            </span>
                          </div>
                          <IconButton
                            size="sm"
                            shape="square"
                            aria-label="复制文件内容"
                            onClick={() => void handleCopyCode(fileEntry?.content ?? "")}
                            className="size-7 shrink-0 text-muted hover:text-fg"
                          >
                            {copiedCode ? (
                              <Check size={13} className="text-success" />
                            ) : (
                              <Copy size={13} strokeWidth={1.75} />
                            )}
                          </IconButton>
                        </div>
                        <pre className="overflow-x-auto px-4 py-3.5 font-mono text-body leading-relaxed text-fg">
                          <code>{fileEntry?.content || "（空文件）"}</code>
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {installedState && onOpenEditor && (
                <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border/70 bg-bg/40 px-5 py-2 text-caption text-muted">
                  <span className="truncate font-mono text-faint">{selectedFile}</span>
                  <button
                    type="button"
                    onClick={() => handleOpenWorkbench(selectedFile === SKILL_MD ? "body" : "files")}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 font-medium text-fg transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
                    <span>{isWritable ? "在编辑工作台中修改" : "在编辑工作台中查看"}</span>
                  </button>
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </Modal>
    {forkOpen && (
      <ForkSkillModal
        auth={auth}
        open={forkOpen}
        onClose={() => setForkOpen(false)}
        sourceSlug={skill.name}
        sourceTitle={title}
        initialDescription={fullDescription}
        initialTags={tags}
        initialBody={forkInitialBody}
        onForked={(created) => {
          onChanged();
          if (onForked) {
            onClose();
            onForked(created);
          } else {
            onClose();
          }
        }}
      />
    )}
    {confirmDialogEl}
    </>
  );
}
