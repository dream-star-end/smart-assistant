import {
  BarChart3,
  BookOpen,
  Code2,
  FileText,
  Palette,
  Shield,
  Sparkles,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { type CSSProperties, useMemo, useState } from "react";
import { resolveSkillIconAsset, type SkillMetaInput } from "../../../lib/skillCatalogMeta";
import type { SkillSummary } from "../../../lib/types";
import { cn } from "../../../lib/utils";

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
    patterns:
      /(?:code|coding|dev|git|api|sql|react|ts|js|python|cli|sdk|debug|test|frontend|backend|开发|编程|代码|工程|调试|测试|脚本)/i,
    icon: Code2,
    hue: "var(--info)",
    badgeClass: "bg-hover text-fg",
  },
  {
    category: "数据",
    patterns:
      /(?:data|stock|finance|chart|analytics|excel|csv|table|metric|bi|report|数据|分析|报表|金融|股票|财务|统计|指标)/i,
    icon: BarChart3,
    hue: "var(--success)",
    badgeClass: "bg-info-soft text-info",
  },
  {
    category: "科研",
    patterns:
      /(?:research|paper|arxiv|academic|literature|science|study|citation|科研|论文|文献|学术|调研|实验)/i,
    icon: BookOpen,
    hue: "var(--accent)",
    badgeClass: "bg-info-soft text-info",
  },
  {
    category: "设计",
    patterns:
      /(?:design|ui|ux|figma|slide|ppt|video|image|media|poster|brand|设计|视觉|演示|视频|图像|海报|排版|创意)/i,
    icon: Palette,
    hue: "var(--danger)",
    badgeClass: "bg-accent-soft text-accent",
  },
  {
    category: "自动化",
    patterns:
      /(?:auto|cron|workflow|bot|schedule|hook|scrape|sync|pipeline|agent|自动化|流程|定时|巡检|同步|工作流|编排)/i,
    icon: Workflow,
    hue: "color-mix(in srgb, var(--success) 68%, var(--info) 32%)",
    badgeClass: "bg-success-soft text-success",
  },
  {
    category: "系统",
    patterns:
      /(?:ops|deploy|docker|k8s|linux|server|infra|security|key|secret|shell|运维|部署|系统|容器|安全|配置|权限|网络)/i,
    icon: Shield,
    hue: "var(--muted)",
    badgeClass: "bg-hover text-muted",
  },
  {
    category: "办公",
    patterns:
      /(?:write|writing|doc|pdf|word|mail|email|meeting|summary|translate|office|content|seo|写作|翻译|文档|办公|总结|周报|邮件|草稿|润色|纪要)/i,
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
export function resolveSkillTheme(
  skill: Pick<SkillSummary, "name" | "description" | "tags">,
): SkillVisualTheme {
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
