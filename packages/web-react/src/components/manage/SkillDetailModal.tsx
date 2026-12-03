import {
  Activity,
  Archive,
  ArrowUpRight,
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
  Lock,
  MessageCircle,
  MoreHorizontal,
  Palette,
  Pencil,
  Play,
  Share2,
  Shield,
  Sparkles,
  Store,
  Trash2,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { AuthSession, MarketplaceMyAgent, SkillDetail, SkillEvalCase, SkillSummary } from "../../lib/types";
import { cn } from "../../lib/utils";
import { agentScopeLabels, normalizeAgentScope } from "../AgentScopePicker";
import { Markdown } from "../Markdown";
import {
  Alert,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Modal,
  Skeleton,
  Spinner,
  Switch,
  Tooltip,
  useToast,
} from "../ui";
import type { WorkbenchTab } from "./SkillEditor";
import { skillDisplayTitle, skillHeading } from "./skillDisplay";

const SKILL_MD = "SKILL.md";

export type SkillCategoryKey = "开发" | "数据" | "科研" | "设计" | "自动化" | "系统" | "办公" | "通用";

export type SkillVisualTheme = {
  category: SkillCategoryKey;
  icon: LucideIcon;
  /** 列表卡片图标底色（浅/暗双模式自适应语义 token） */
  badgeClass: string;
  /** 实体书册封面底色（低饱和编辑风纸张/布面质感，浅暗双模式高对比） */
  coverBg: string;
  /** 书册封面文字/线条主色 */
  coverInk: string;
  /** 书册封面点缀几何纹样主色 */
  coverAccent: string;
};

const CATEGORY_MATCHERS: Array<{
  category: SkillCategoryKey;
  patterns: RegExp;
  icon: LucideIcon;
  badgeClass: string;
  coverBg: string;
  coverInk: string;
  coverAccent: string;
}> = [
  {
    category: "开发",
    patterns: /(?:code|coding|dev|git|api|sql|react|ts|js|python|cli|sdk|debug|test|frontend|backend|开发|编程|代码|工程|调试|测试|脚本)/i,
    icon: Code2,
    badgeClass: "bg-hover text-fg",
    coverBg: "color-mix(in srgb, var(--surface) 88%, var(--info) 12%)",
    coverInk: "var(--fg)",
    coverAccent: "color-mix(in srgb, var(--info) 68%, var(--fg) 32%)",
  },
  {
    category: "数据",
    patterns: /(?:data|stock|finance|chart|analytics|excel|csv|table|metric|bi|report|数据|分析|报表|金融|股票|财务|统计|指标)/i,
    icon: BarChart3,
    badgeClass: "bg-info-soft text-info",
    coverBg: "color-mix(in srgb, var(--surface) 86%, var(--success) 14%)",
    coverInk: "var(--fg)",
    coverAccent: "color-mix(in srgb, var(--success) 72%, var(--fg) 28%)",
  },
  {
    category: "科研",
    patterns: /(?:research|paper|arxiv|academic|literature|science|study|citation|科研|论文|文献|学术|调研|实验)/i,
    icon: BookOpen,
    badgeClass: "bg-info-soft text-info",
    coverBg: "color-mix(in srgb, var(--surface) 87%, var(--accent) 13%)",
    coverInk: "var(--fg)",
    coverAccent: "color-mix(in srgb, var(--accent) 72%, var(--fg) 28%)",
  },
  {
    category: "设计",
    patterns: /(?:design|ui|ux|figma|slide|ppt|video|image|media|poster|brand|设计|视觉|演示|视频|图像|海报|排版|创意)/i,
    icon: Palette,
    badgeClass: "bg-accent-soft text-accent",
    coverBg: "color-mix(in srgb, var(--surface) 88%, var(--danger) 12%)",
    coverInk: "var(--fg)",
    coverAccent: "color-mix(in srgb, var(--danger) 65%, var(--fg) 35%)",
  },
  {
    category: "自动化",
    patterns: /(?:auto|cron|workflow|bot|schedule|hook|scrape|sync|pipeline|agent|自动化|流程|定时|巡检|同步|工作流|编排)/i,
    icon: Workflow,
    badgeClass: "bg-success-soft text-success",
    coverBg: "color-mix(in srgb, var(--surface) 88%, var(--success) 12%)",
    coverInk: "var(--fg)",
    coverAccent: "color-mix(in srgb, var(--success) 74%, var(--fg) 26%)",
  },
  {
    category: "系统",
    patterns: /(?:ops|deploy|docker|k8s|linux|server|infra|security|key|secret|shell|运维|部署|系统|容器|安全|配置|权限|网络)/i,
    icon: Shield,
    badgeClass: "bg-hover text-muted",
    coverBg: "color-mix(in srgb, var(--surface) 90%, var(--fg) 10%)",
    coverInk: "var(--fg)",
    coverAccent: "color-mix(in srgb, var(--muted) 78%, var(--fg) 22%)",
  },
  {
    category: "办公",
    patterns: /(?:write|writing|doc|pdf|word|mail|email|meeting|summary|translate|office|content|seo|写作|翻译|文档|办公|总结|周报|邮件|草稿|润色|纪要)/i,
    icon: FileText,
    badgeClass: "bg-warning-soft text-warning",
    coverBg: "color-mix(in srgb, var(--surface) 86%, var(--warning) 14%)",
    coverInk: "var(--fg)",
    coverAccent: "color-mix(in srgb, var(--warning) 74%, var(--fg) 26%)",
  },
];

const DEFAULT_THEME: SkillVisualTheme = {
  category: "通用",
  icon: Sparkles,
  badgeClass: "bg-hover text-fg",
  coverBg: "color-mix(in srgb, var(--surface) 92%, var(--fg) 8%)",
  coverInk: "var(--fg)",
  coverAccent: "color-mix(in srgb, var(--muted) 75%, var(--fg) 25%)",
};

/** 按标签、名称与描述推断技能所属分类与低饱和编辑态视觉主题。 */
export function resolveSkillTheme(skill: Pick<SkillSummary, "name" | "description" | "tags">): SkillVisualTheme {
  const tagText = (skill.tags ?? []).join(" ");
  for (const item of CATEGORY_MATCHERS) {
    if (tagText && item.patterns.test(tagText)) {
      return {
        category: item.category,
        icon: item.icon,
        badgeClass: item.badgeClass,
        coverBg: item.coverBg,
        coverInk: item.coverInk,
        coverAccent: item.coverAccent,
      };
    }
  }
  const combined = `${skill.name} ${skill.description ?? ""}`;
  for (const item of CATEGORY_MATCHERS) {
    if (item.patterns.test(combined)) {
      return {
        category: item.category,
        icon: item.icon,
        badgeClass: item.badgeClass,
        coverBg: item.coverBg,
        coverInk: item.coverInk,
        coverAccent: item.coverAccent,
      };
    }
  }
  return DEFAULT_THEME;
}

/** 按技能分类绘制克制的编辑风几何 SVG 纹样（用于实体书册封面插图，绝不使用廉价霓虹渐变）。 */
function SkillBookMotif({ category, accent }: { category: SkillCategoryKey; accent: string }) {
  const stroke = accent;
  switch (category) {
    case "开发":
      return (
        <svg viewBox="0 0 120 76" fill="none" className="h-full w-full" aria-hidden="true">
          <rect x="10" y="10" width="100" height="56" rx="6" stroke={stroke} strokeOpacity="0.22" strokeWidth="1" />
          <path d="M10 22 H110" stroke={stroke} strokeOpacity="0.18" strokeWidth="1" />
          <circle cx="18" cy="16" r="1.8" fill={stroke} fillOpacity="0.35" />
          <circle cx="24" cy="16" r="1.8" fill={stroke} fillOpacity="0.25" />
          <circle cx="30" cy="16" r="1.8" fill={stroke} fillOpacity="0.18" />
          <path d="M40 35 L31 44 L40 53" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M80 35 L89 44 L80 53" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M65 32 L55 56" stroke={stroke} strokeOpacity="0.7" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "数据":
      return (
        <svg viewBox="0 0 120 76" fill="none" className="h-full w-full" aria-hidden="true">
          <path d="M16 62 H106 M16 14 V62" stroke={stroke} strokeOpacity="0.24" strokeWidth="1" />
          <path d="M16 46 H104 M16 30 H104" stroke={stroke} strokeOpacity="0.12" strokeWidth="1" strokeDasharray="3 3" />
          <rect x="26" y="42" width="11" height="20" rx="2.5" fill={stroke} fillOpacity="0.18" stroke={stroke} strokeOpacity="0.45" strokeWidth="1" />
          <rect x="46" y="32" width="11" height="30" rx="2.5" fill={stroke} fillOpacity="0.24" stroke={stroke} strokeOpacity="0.55" strokeWidth="1" />
          <rect x="66" y="38" width="11" height="24" rx="2.5" fill={stroke} fillOpacity="0.18" stroke={stroke} strokeOpacity="0.45" strokeWidth="1" />
          <rect x="86" y="20" width="11" height="42" rx="2.5" fill={stroke} fillOpacity="0.32" stroke={stroke} strokeOpacity="0.7" strokeWidth="1" />
          <path d="M31 35 L51 25 L71 31 L91 15" stroke={stroke} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="91" cy="15" r="2.6" fill={stroke} />
        </svg>
      );
    case "科研":
      return (
        <svg viewBox="0 0 120 76" fill="none" className="h-full w-full" aria-hidden="true">
          <ellipse cx="60" cy="38" rx="38" ry="15" stroke={stroke} strokeOpacity="0.32" strokeWidth="1.15" transform="rotate(-18 60 38)" />
          <ellipse cx="60" cy="38" rx="38" ry="15" stroke={stroke} strokeOpacity="0.26" strokeWidth="1.15" transform="rotate(28 60 38)" />
          <circle cx="60" cy="38" r="10" fill={stroke} fillOpacity="0.14" stroke={stroke} strokeWidth="1.4" />
          <circle cx="60" cy="38" r="3" fill={stroke} />
          <circle cx="31" cy="28" r="2.6" fill={stroke} fillOpacity="0.65" />
          <circle cx="88" cy="48" r="2.6" fill={stroke} fillOpacity="0.65" />
          <circle cx="77" cy="21" r="2" fill={stroke} fillOpacity="0.45" />
        </svg>
      );
    case "设计":
      return (
        <svg viewBox="0 0 120 76" fill="none" className="h-full w-full" aria-hidden="true">
          <circle cx="48" cy="38" r="22" fill={stroke} fillOpacity="0.12" stroke={stroke} strokeOpacity="0.55" strokeWidth="1.35" />
          <circle cx="72" cy="38" r="22" stroke={stroke} strokeOpacity="0.38" strokeWidth="1.25" strokeDasharray="3 2.5" />
          <rect x="44" y="24" width="32" height="28" rx="3" stroke={stroke} strokeOpacity="0.3" strokeWidth="1" />
          <path d="M60 12 V64 M20 38 H100" stroke={stroke} strokeOpacity="0.16" strokeWidth="1" />
          <circle cx="60" cy="38" r="3" fill={stroke} />
        </svg>
      );
    case "自动化":
      return (
        <svg viewBox="0 0 120 76" fill="none" className="h-full w-full" aria-hidden="true">
          <rect x="14" y="28" width="24" height="20" rx="5" fill={stroke} fillOpacity="0.14" stroke={stroke} strokeOpacity="0.55" strokeWidth="1.25" />
          <rect x="48" y="14" width="24" height="18" rx="5" fill={stroke} fillOpacity="0.2" stroke={stroke} strokeOpacity="0.65" strokeWidth="1.25" />
          <rect x="48" y="44" width="24" height="18" rx="5" fill={stroke} fillOpacity="0.12" stroke={stroke} strokeOpacity="0.45" strokeWidth="1.25" />
          <rect x="84" y="28" width="22" height="20" rx="5" fill={stroke} fillOpacity="0.26" stroke={stroke} strokeOpacity="0.75" strokeWidth="1.25" />
          <path d="M38 38 C43 38 43 23 48 23 M38 38 C43 38 43 53 48 53 M72 23 C78 23 78 38 84 38 M72 53 C78 53 78 38 84 38" stroke={stroke} strokeOpacity="0.55" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
    case "系统":
      return (
        <svg viewBox="0 0 120 76" fill="none" className="h-full w-full" aria-hidden="true">
          <polygon points="60,11 86,25 86,51 60,65 34,51 34,25" fill={stroke} fillOpacity="0.1" stroke={stroke} strokeOpacity="0.48" strokeWidth="1.3" />
          <polygon points="60,20 77,29 77,47 60,56 43,47 43,29" stroke={stroke} strokeOpacity="0.34" strokeWidth="1.1" />
          <circle cx="60" cy="38" r="6" fill={stroke} fillOpacity="0.24" stroke={stroke} strokeWidth="1.35" />
          <path d="M60 11 V20 M60 56 V65 M34 25 L43 29 M77 47 L86 51" stroke={stroke} strokeOpacity="0.25" strokeWidth="1" />
        </svg>
      );
    case "办公":
      return (
        <svg viewBox="0 0 120 76" fill="none" className="h-full w-full" aria-hidden="true">
          <rect x="24" y="12" width="72" height="52" rx="5" fill={stroke} fillOpacity="0.08" stroke={stroke} strokeOpacity="0.4" strokeWidth="1.2" />
          <path d="M36 25 H84 M36 35 H76 M36 45 H68 M36 54 H54" stroke={stroke} strokeOpacity="0.52" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M76 12 V28 L82 24 L88 28 V12" fill={stroke} fillOpacity="0.28" stroke={stroke} strokeOpacity="0.65" strokeWidth="1.15" strokeLinejoin="round" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 120 76" fill="none" className="h-full w-full" aria-hidden="true">
          <circle cx="60" cy="38" r="24" stroke={stroke} strokeOpacity="0.2" strokeWidth="1" strokeDasharray="3 3" />
          <circle cx="60" cy="38" r="14" fill={stroke} fillOpacity="0.09" stroke={stroke} strokeOpacity="0.36" strokeWidth="1.15" />
          <path d="M60 18 L63.5 34.5 L80 38 L63.5 41.5 L60 58 L56.5 41.5 L40 38 L56.5 34.5 Z" fill={stroke} fillOpacity="0.2" stroke={stroke} strokeOpacity="0.65" strokeWidth="1.2" strokeLinejoin="round" />
        </svg>
      );
  }
}

/**
 * 实体书册感技能封面（对标 Manus 2.0 `04b-skills-list.png` 与 `04c-skill-modal.png`）：
 * 微立体阴影 + 左侧书脊线 + 按分类定制的克制编辑风几何 SVG 纹样 + 衬线短标题。
 */
export function SkillBookCover({
  title,
  theme,
  size = "card",
  className,
}: {
  title: string;
  theme: SkillVisualTheme;
  size?: "card" | "mini";
  className?: string;
}) {
  const isMini = size === "mini";
  return (
    <div
      aria-hidden="true"
      data-skill-book-cover={size}
      style={{ backgroundColor: theme.coverBg, color: theme.coverInk }}
      className={cn(
        "relative flex flex-col justify-between overflow-hidden border border-fg/10 select-none dark:border-fg/15",
        isMini
          ? "oc-manus-skill-cover h-[142px] w-[114px] rounded-t-xl rounded-b-sm p-2.5"
          : "h-[146px] w-[122px] rounded-r-xl rounded-l-[4px] p-3 shadow-[0_12px_26px_-12px_rgba(0,0,0,0.22),0_3px_8px_-2px_rgba(0,0,0,0.08),inset_0_1px_0_rgba(255,255,255,0.65)] transition-transform duration-200 ease-out group-hover:-translate-y-1 dark:shadow-[0_14px_28px_-10px_rgba(0,0,0,0.62),0_4px_10px_-2px_rgba(0,0,0,0.38),inset_0_1px_0_rgba(255,255,255,0.08)]",
        className,
      )}
    >
      {/* 左侧实体书脊阴影与装订压线 */}
      <span className="pointer-events-none absolute inset-y-0 left-0 w-2.5 bg-gradient-to-r from-fg/[0.08] to-transparent" />
      <span className="pointer-events-none absolute inset-y-0 left-2.5 w-px bg-fg/12" />

      {/* 顶部标题区 */}
      <div className="relative z-[1] pl-2">
        <span className="inline-block font-mono text-[9.5px] font-medium tracking-wider uppercase opacity-60">
          {theme.category}
        </span>
        <div
          className={cn(
            "mt-0.5 line-clamp-2 font-serif font-semibold leading-snug tracking-tight",
            isMini ? "text-[11.5px]" : "text-[12.5px]",
          )}
        >
          {title}
        </div>
      </div>

      {/* 下部编辑风几何插图 */}
      <div className={cn("relative z-[1] pl-1.5", isMini ? "h-[60px]" : "h-[68px]")}>
        <SkillBookMotif category={theme.category} accent={theme.coverAccent} />
      </div>
    </div>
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

/** 优先使用评测真实用例，不足 3 条时基于技能名称/简介/分类生成自然地道的中文试跑示例。 */
export function buildSkillExamplePrompts(
  skill: SkillSummary,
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
    const { category } = resolveSkillTheme(skill);
    const shortTitle = displayTitle.length > 22 ? `${displayTitle.slice(0, 22)}…` : displayTitle;
    const tagHint = (skill.tags ?? []).slice(0, 2).join("、");
    const fallbacksByCategory: Record<SkillCategoryKey, string[]> = {
      开发: [
        `请使用「${shortTitle}」帮我审查当前模块的实现，指出潜在边界问题并给出修改方案`,
        `基于「${shortTitle}」的规范，为我起草一份清晰的开发实现步骤与自检清单`,
        `帮我用「${shortTitle}」排查最近遇到的报错日志，并输出可直接执行的修复代码`,
      ],
      数据: [
        `请使用「${shortTitle}」分析我接下来提供的核心数据，提炼关键趋势与异常波动`,
        `按「${shortTitle}」的标准框架，生成一份面向管理层的结构化数据简报`,
        `帮我用「${shortTitle}」对比近两个周期的核心指标变化，并给出下一步优化建议`,
      ],
      科研: [
        `请使用「${shortTitle}」梳理该研究方向的最新进展，整理核心方法对比表`,
        `按「${shortTitle}」的方法论，帮我精读这篇论文并提炼创新点、局限与复现要点`,
        `用「${shortTitle}」帮我拟定一份结构严谨的研究综述大纲与检索关键词`,
      ],
      设计: [
        `请使用「${shortTitle}」为我规划一套清晰的信息层级与视觉排版方案`,
        `结合「${shortTitle}」的设计原则，评审当前页面并给出 3 条高优先级体验优化建议`,
        `帮我用「${shortTitle}」生成一版可直接落地的结构草图与文案规范`,
      ],
      自动化: [
        `请使用「${shortTitle}」把这项重复性流程拆解为可自动执行的步骤与触发条件`,
        `用「${shortTitle}」帮我检查当前自动化规则的异常兜底与通知策略是否完善`,
        `按「${shortTitle}」的最佳实践，设计一条从采集、处理到归档的端到端自动化链路`,
      ],
      系统: [
        `请使用「${shortTitle}」对当前环境配置做一次全面体检，列出高风险项与修复顺序`,
        `基于「${shortTitle}」输出一份可直接照做的发布与回滚操作清单（Runbook）`,
        `用「${shortTitle}」帮我定位服务延迟升高的根因，并给出可验证的排查命令`,
      ],
      办公: [
        `请使用「${shortTitle}」帮我把下面的零散要点整理成逻辑清晰、可直接发出的成稿`,
        `按「${shortTitle}」的表达规范，润色这段文稿并提炼 3 条核心结论`,
        `用「${shortTitle}」帮我起草一份结构完整的工作汇报模板，重点突出产出与下一步计划`,
      ],
      通用: [
        `请使用「${shortTitle}」帮我完成一个典型场景演示，并说明每一步的执行要点`,
        tagHint
          ? `结合「${shortTitle}」（${tagHint}），帮我梳理当前任务的执行方案与注意事项`
          : `结合「${shortTitle}」的工作方法，帮我梳理当前任务的执行方案与注意事项`,
        `用「${shortTitle}」对我接下来提供的内容做一次结构化梳理并输出最终交付件`,
      ],
    };
    for (const candidate of fallbacksByCategory[category]) {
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

export type SkillDetailModalProps = {
  auth: AuthSession;
  skill: SkillSummary;
  agents: MarketplaceMyAgent[];
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  onAskInChat?: (text: string) => void;
  onOpenEditor: (initialTab?: WorkbenchTab) => void;
  onArchive?: () => void;
  archiving?: boolean;
  onDelete?: () => Promise<boolean>;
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
  onArchive,
  archiving = false,
  onDelete,
}: SkillDetailModalProps) {
  const toast = useToast();
  const [view, setView] = useState<"overview" | "details">("overview");
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [evalCases, setEvalCases] = useState<SkillEvalCase[]>([]);

  // 启用/停用开关态（可写技能通过 PUT /api/skills/:name 更新 agentIds）
  const [agentIds, setAgentIds] = useState<string[]>(() => normalizeAgentScope(skill.agentIds));
  const lastActiveAgentIdsRef = useRef<string[]>(
    normalizeAgentScope(skill.agentIds).length > 0
      ? normalizeAgentScope(skill.agentIds)
      : [agents[0]?.id ?? "main"],
  );
  const [toggling, setToggling] = useState(false);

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

  // 同步外部 skill.agentIds
  useEffect(() => {
    const normalized = normalizeAgentScope(skill.agentIds);
    setAgentIds(normalized);
    if (normalized.length > 0) {
      lastActiveAgentIdsRef.current = normalized;
    }
  }, [skill.name, skill.agentIds]);

  // 每次打开浮窗时重置到视图 A，并并行拉取详情与评测用例
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setView("overview");
    setSelectedFile(SKILL_MD);
    setRootExpanded(true);
    setExpandedDirs(new Set());
    setMobileFilesOpen(false);
    setFileEntry(null);
    setFileError(null);
    setDetail(null);
    setEvalCases([]);
    setDetailLoading(true);
    fileCacheRef.current = new Map();

    const detailReq = api.getSkill(auth, skill.name).catch(() => null);
    const evalsReq =
      typeof api.getSkillEvals === "function"
        ? api.getSkillEvals(auth, skill.name).catch(() => null)
        : Promise.resolve(null);

    Promise.all([detailReq, evalsReq])
      .then(async ([d, ev]) => {
        if (!alive) return;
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
            // 静默回退智能生成的示例 Prompt
          }
        }
      })
      .finally(() => {
        if (alive) setDetailLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [open, auth, skill.name]);

  // 进入二级「查看详情」后按需加载当前选中的真实文件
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
        // 若读取 SKILL.md 失败但已有 getSkill 的正文，则优雅降级拼出完整 Frontmatter + 正文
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
  }, [open, view, selectedFile, auth, skill, detail]);

  const display = useMemo(() => skillDisplayTitle(skill), [skill]);
  const title = useMemo(
    () => skillHeading(detail?.body) ?? display.title,
    [detail?.body, display.title],
  );
  const theme = useMemo(() => resolveSkillTheme(skill), [skill]);

  const isHub = (detail?.layer ?? skill.layer) === "hub";
  const isWritable = (detail?.writable ?? skill.writable) === true;
  const canToggleEnable = isWritable && !isHub;
  const isEnabled = agentIds.length > 0;
  const scopeLabels = useMemo(() => agentScopeLabels(agentIds, agents), [agentIds, agents]);
  const tags = detail?.tags ?? skill.tags ?? [];
  const sizeLabel = formatBytes(detail?.bytes ?? skill.bytes);
  const fullDescription = (detail?.description ?? skill.description ?? "").trim();

  const examplePrompts = useMemo(
    () => buildSkillExamplePrompts(skill, title, evalCases),
    [skill, title, evalCases],
  );

  const fileTree = useMemo(
    () => buildSkillFileTree(detail?.files),
    [detail?.files],
  );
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
      const resolvedDetail = detail ?? (await api.getSkill(auth, skill.name).catch(() => null));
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
                content: synthesizeSkillMarkdown(skill, resolvedDetail),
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
  }, [downloading, detail, auth, skill, toast]);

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
          className="h-5 w-9 [&>span]:size-4 [&>span]:data-[state=checked]:translate-x-4"
        />
      </span>
    </Tooltip>
  ) : (
    <Tooltip
      content={isHub ? "市场只读技能（当前由安装配置管理，不支持在此停用）" : "系统只读技能，不支持修改启用状态"}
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
  );

  const sharedToolbarRight = (
    <div className="flex shrink-0 items-center gap-1.5">
      {switchControl}
      <Tooltip content="复制技能调用指令" side="bottom">
        <IconButton
          size="sm"
          shape="square"
          aria-label="复制技能调用指令"
          onClick={() => void handleShareCopy()}
          className="oc-icon-btn-tactile text-muted hover:text-fg"
        >
          {copiedShare ? <Check size={15} className="text-success" /> : <Share2 size={15} strokeWidth={1.75} />}
        </IconButton>
      </Tooltip>
      <Tooltip content="导出技能 Markdown 文件" side="bottom">
        <IconButton
          size="sm"
          shape="square"
          aria-label="下载技能文件"
          disabled={downloading}
          onClick={() => void handleDownload()}
          className="oc-icon-btn-tactile text-muted hover:text-fg"
        >
          {downloading ? <Spinner size={14} /> : <Download size={15} strokeWidth={1.75} />}
        </IconButton>
      </Tooltip>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton
            size="sm"
            shape="square"
            aria-label="更多操作"
            className="oc-icon-btn-tactile text-muted hover:text-fg"
          >
            <MoreHorizontal size={16} strokeWidth={1.75} />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[12rem]">
          <DropdownMenuItem onSelect={() => handleOpenWorkbench("body")}>
            <Pencil size={14} aria-hidden="true" />
            <span>{isWritable ? "进入编辑工作台" : "在工作台中查看"}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => handleOpenWorkbench("evals")}>
            <FlaskConical size={14} aria-hidden="true" />
            <span>评测与训练优化</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => handleOpenWorkbench("history")}>
            <History size={14} aria-hidden="true" />
            <span>历史版本</span>
          </DropdownMenuItem>
          {isWritable && (onArchive || onDelete) && <DropdownMenuSeparator />}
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

  return (
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      srTitle="技能详情"
      size="xl"
      mobile="center"
      hideClose
      className="oc-surface-popover h-[min(84dvh,600px)] w-[min(94vw,800px)] max-w-[800px] rounded-2xl border border-border p-0"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      {view === "overview" ? (
        <div className="flex min-h-0 flex-1 flex-col" data-skill-modal-view="overview">
          {/* 顶栏（右上角工具条） */}
          <div className="flex shrink-0 items-center justify-end px-5 pb-1 pt-4">
            {sharedToolbarRight}
          </div>

          {/* 主滚动区域 */}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {/* 头部左右双栏：左标题/元信息/按钮 + 右微倾斜书签封面卡 */}
            <div className="flex items-end justify-between gap-6 border-b border-border/75 px-7 pb-5 pt-1 max-sm:px-5">
              <div className="min-w-0 flex-1">
                {/* 标签胶囊 */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                    {isHub ? "市场安装" : "自建"}
                  </span>
                  {theme.category !== "通用" && !tags.includes(theme.category) && (
                    <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                      {theme.category}
                    </span>
                  )}
                  {tags.slice(0, 4).map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted"
                    >
                      {tag}
                    </span>
                  ))}
                </div>

                {/* 20px 粗体标题 */}
                <h2 className="mt-2.5 text-xl font-semibold leading-snug tracking-tight text-fg">
                  {title}
                </h2>

                {/* 来源 / 版本 / 大小 / 30天用量元信息 */}
                <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-muted">
                  <span className="inline-flex items-center gap-1 font-medium text-fg/85">
                    {isHub ? (
                      <Store size={13} strokeWidth={1.75} aria-hidden="true" />
                    ) : (
                      <Sparkles size={13} strokeWidth={1.75} aria-hidden="true" />
                    )}
                    <span>{isHub ? "技能市场" : "我的技能"}</span>
                  </span>
                  {(detail?.version ?? skill.version) && (
                    <>
                      <span className="text-border-strong" aria-hidden="true">|</span>
                      <span className="tabular-nums">v{detail?.version ?? skill.version}</span>
                    </>
                  )}
                  {sizeLabel && (
                    <>
                      <span className="text-border-strong" aria-hidden="true">|</span>
                      <span className="tabular-nums">{sizeLabel}</span>
                    </>
                  )}
                  {typeof skill.useCount30d === "number" && skill.useCount30d > 0 && (
                    <>
                      <span className="text-border-strong" aria-hidden="true">|</span>
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <Activity size={13} strokeWidth={1.75} aria-hidden="true" />
                        近 30 天使用 {skill.useCount30d} 次
                      </span>
                    </>
                  )}
                  <span className="text-border-strong" aria-hidden="true">|</span>
                  <span>
                    {scopeLabels.length > 0 ? `适用于 ${scopeLabels.slice(0, 2).join("、")}` : "暂未启用"}
                  </span>
                </div>

                {/* 主次操作按钮：纯黑「在对话中试用」+ 白底细边「查看详情」 */}
                <div className="mt-4 flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleTrySkill}
                    className="oc-btn-tactile inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-body font-medium text-primary-fg shadow-xs transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Play size={13} strokeWidth={2} className="fill-current" aria-hidden="true" />
                    <span>在对话中试用</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setView("details")}
                    className="oc-btn-tactile inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-surface px-3.5 text-body font-medium text-fg transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <FileText size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>查看详情</span>
                  </button>
                </div>
              </div>

              {/* 右侧微倾斜技能封面书签卡 */}
              <div
                aria-hidden="true"
                className="-mb-5 hidden shrink-0 self-end overflow-hidden px-3 pt-3 sm:block"
              >
                <SkillBookCover title={title} theme={theme} size="mini" className="translate-y-2" />
              </div>
            </div>

            {/* 中部：完整简介 */}
            <div className="px-7 pb-4 pt-5 max-sm:px-5">
              <p className="text-body leading-relaxed text-fg/90">
                {fullDescription || "暂无技能简介，点击「查看详情」阅读完整技能规范与目录文件。"}
              </p>
            </div>

            {/* 下部：3 条可点击示例 Prompt 气泡行 */}
            <div className="flex flex-col gap-2.5 px-7 pb-5 max-sm:px-5" role="group" aria-label="示例指令">
              {examplePrompts.map((prompt, idx) => (
                <button
                  key={`${idx}-${prompt.slice(0, 24)}`}
                  type="button"
                  data-skill-example-prompt=""
                  onClick={() => handleTryPrompt(prompt)}
                  className="group flex w-full items-center gap-3 rounded-xl border border-border/80 bg-bg/65 px-3.5 py-3 text-left text-body text-fg transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <MessageCircle
                    size={16}
                    strokeWidth={1.65}
                    className="shrink-0 text-faint transition-colors group-hover:text-fg"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 line-clamp-2 leading-snug sm:line-clamp-1">
                    {prompt}
                  </span>
                  <ArrowUpRight
                    size={14}
                    strokeWidth={1.75}
                    className="shrink-0 text-faint opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-55"
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          </div>

          {/* 底部安静快捷入口：直通编辑工作台 / 评测与训练 / 删除（零功能损失） */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border/60 bg-bg/40 px-7 py-2 text-caption text-muted max-sm:px-5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => handleOpenWorkbench("body")}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>{isWritable ? "编辑技能" : "工作台查看"}</span>
              </button>
              <span className="text-border-strong" aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => handleOpenWorkbench("evals")}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <FlaskConical size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>评测与训练</span>
              </button>
            </div>
            {isWritable && onDelete && (
              <button
                type="button"
                onClick={() => void handleDeleteClick()}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 font-medium text-faint transition-colors hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>删除技能</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col" data-skill-modal-view="details">
          {/* 二级顶栏：左 `< 技能详情` 返回按钮 + 右相同工具栏 */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3">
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

          {/* 二级双栏内容：桌面端左 210px 文件树 + 右阅读器；移动端 <640px 隐藏左侧树并改用顶部文件选择胶囊 */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* 左侧文件树（桌面端 >=640px 显示，200px 宽对齐 Manus 2.0） */}
            <aside
              aria-label="技能文件目录"
              className="hidden w-[200px] shrink-0 flex-col border-r border-border bg-bg/50 sm:flex"
            >
              <div className="px-3.5 pb-1.5 pt-3 text-caption font-medium text-faint">文件</div>
              <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {detailLoading && !detail ? (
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

            {/* 右侧文件阅读器 */}
            <section
              aria-label="文件内容阅读器"
              className="flex min-w-0 flex-1 flex-col overflow-hidden bg-surface"
            >
              {/* 移动端 <640px 顶部全宽文件选择胶囊 */}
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
                                  <div key={i} className="min-h-[1.5em]">
                                    <YamlHighlightedLine line={line} />
                                  </div>
                                ))}
                              </code>
                            </pre>
                          </div>
                        )}
                        <div className="text-body text-fg">
                          <Markdown readOnly autoDetectCode={false}>
                            {parsedMarkdown.body.trim() || "（该文档暂无正文内容）"}
                          </Markdown>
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

              {/* 底部跳转编辑工作台条 */}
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
            </section>
          </div>
        </div>
      )}
    </Modal>
  );
}
