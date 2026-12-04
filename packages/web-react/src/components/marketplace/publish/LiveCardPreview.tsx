import { isMarketplaceCategoryId, marketplaceCategoryLabel } from "@openclaude/protocol/browser";
import { ArrowUpRight, CheckCircle2, Circle, Eye, FileText, Plug, Sparkles } from "lucide-react";
import { cn } from "../../../lib/utils";
import { Badge, Progress } from "../../ui";
import { CardMark } from "../CardMark";
import {
  type MissingFieldItem,
  type PublishKind,
  type PublishStep,
  TOOLSET_OPTIONS,
} from "./types";

export type LivePreviewData = {
  kind: PublishKind;
  name: string;
  slug: string;
  version: string;
  description: string;
  category: string;
  tags: string[];
  useCases: string[];
  avatarEmoji?: string;
  modelLabel?: string;
  toolsets?: string[];
  filesCount?: number;
  actionsCount?: number;
  hasBenchmark?: boolean;
};

const KIND_BADGE: Record<PublishKind, { label: string; tone: "neutral" | "accent" | "info" }> = {
  skill: { label: "技能", tone: "neutral" },
  agent: { label: "智能体", tone: "accent" },
  connector: { label: "插件", tone: "info" },
};

const PLACEHOLDER_TITLE: Record<PublishKind, string> = {
  skill: "未命名技能",
  agent: "未命名智能体",
  connector: "未命名插件",
};

const PLACEHOLDER_DESC: Record<PublishKind, string> = {
  skill: "填写一句话简介后，将在此实时呈现卡片摘要。",
  agent: "填写智能体定位后，用户将在市场一眼了解它擅长什么。",
  connector: "在技术声明中填写插件名称与说明，卡片将自动同步预览。",
};

/**
 * 右侧实时市场卡片预览 + 发布完成度清单。
 * 桌面宽屏吸顶随行，帮发布者实时看到“上架后在能力市场长什么样”，点击缺项可直达对应步骤。
 */
export function LiveCardPreview({
  preview,
  missing,
  stepReady,
  onJumpToField,
}: {
  preview: LivePreviewData;
  missing: MissingFieldItem[];
  stepReady: Record<PublishStep, boolean>;
  onJumpToField: (item: MissingFieldItem) => void;
}) {
  const readyStepCount = ([1, 2, 3] as const).filter((s) => stepReady[s]).length;
  const progressValue = Math.round((readyStepCount / 3) * 100);
  const kindMeta = KIND_BADGE[preview.kind];
  const hasCategory = isMarketplaceCategoryId(preview.category);
  const categoryLabel = hasCategory ? marketplaceCategoryLabel(preview.category) : "待选分类";
  const displayName = preview.name.trim() || PLACEHOLDER_TITLE[preview.kind];
  const displayDesc = preview.description.trim() || PLACEHOLDER_DESC[preview.kind];
  const firstUseCase = preview.useCases.map((s) => s.trim()).find(Boolean);
  const visibleTags = preview.tags.slice(0, 3);
  const toolsetLabels = (preview.toolsets ?? [])
    .map((v) => TOOLSET_OPTIONS.find((o) => o.value === v)?.label ?? v)
    .slice(0, 3);

  return (
    <aside
      aria-label="市场卡片实时预览与完成度"
      className="flex min-w-0 flex-col gap-3.5 lg:sticky lg:top-4"
    >
      {/* 实时市场卡片预览 */}
      <section className="oc-surface-card rounded-2xl p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-muted">
            <Eye size={13} strokeWidth={1.85} aria-hidden="true" />
            市场卡片实时预览
          </span>
          <span className="font-mono text-caption tabular-nums text-faint">
            v{preview.version.trim() || "1.0.0"}
          </span>
        </div>

        <div className="oc-surface-recessed rounded-xl p-3.5">
          <div className="flex items-start gap-3">
            {preview.kind === "agent" && preview.avatarEmoji?.trim() ? (
              <span
                aria-hidden="true"
                className="oc-icon-badge oc-icon-badge-accent size-10 shrink-0 rounded-lg text-title"
              >
                {preview.avatarEmoji.trim()}
              </span>
            ) : (
              <CardMark
                name={displayName}
                category={hasCategory ? preview.category : undefined}
                size="md"
              />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={cn(
                    "truncate text-section font-semibold tracking-tight",
                    preview.name.trim() ? "text-fg" : "text-faint",
                  )}
                >
                  {displayName}
                </span>
                <Badge tone={kindMeta.tone} size="sm">
                  {kindMeta.label}
                </Badge>
              </div>
              <p className="mt-0.5 truncate text-caption text-faint">
                {categoryLabel}
                {preview.slug.trim() ? ` · ${preview.slug.trim()}` : ""}
              </p>
            </div>
          </div>

          <p
            className={cn(
              "mt-3 line-clamp-2 text-meta leading-relaxed",
              preview.description.trim() ? "text-muted" : "text-faint",
            )}
          >
            {displayDesc}
          </p>

          {firstUseCase && (
            <div className="mt-2.5 rounded-lg border border-border/70 bg-surface px-2.5 py-2">
              <span className="block text-caption text-faint">适用场景</span>
              <p className="mt-0.5 line-clamp-2 text-caption leading-relaxed text-fg">
                {firstUseCase}
              </p>
            </div>
          )}

          {/* 类型专属微信号 */}
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {visibleTags.map((tag) => (
              <Badge key={tag} tone="neutral" size="sm">
                {tag}
              </Badge>
            ))}
            {preview.kind === "skill" && (preview.filesCount ?? 0) > 0 && (
              <Badge tone="info" size="sm">
                <FileText size={11} strokeWidth={1.85} aria-hidden="true" />
                {preview.filesCount} 个附属文件
              </Badge>
            )}
            {preview.kind === "skill" && preview.hasBenchmark && (
              <Badge tone="info" size="sm">
                <Sparkles size={11} strokeWidth={1.85} aria-hidden="true" />
                含自报实测
              </Badge>
            )}
            {preview.kind === "agent" && preview.modelLabel && (
              <Badge tone="neutral" size="sm">
                {preview.modelLabel}
              </Badge>
            )}
            {preview.kind === "agent" &&
              toolsetLabels.length > 0 &&
              toolsetLabels.map((label) => (
                <Badge key={label} tone="neutral" size="sm">
                  {label}
                </Badge>
              ))}
            {preview.kind === "connector" && (preview.actionsCount ?? 0) > 0 && (
              <Badge tone="info" size="sm">
                <Plug size={11} strokeWidth={1.85} aria-hidden="true" />
                {preview.actionsCount} 个动作
              </Badge>
            )}
          </div>
        </div>
      </section>

      {/* 完成度进度清单 */}
      <section className="oc-surface-card rounded-2xl p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-meta font-semibold tracking-tight text-fg">发布就绪度</span>
          <span
            className={cn(
              "text-caption font-medium tabular-nums",
              missing.length === 0 ? "text-success" : "text-muted",
            )}
          >
            {readyStepCount}/3 步骤就绪
          </span>
        </div>

        <Progress
          value={progressValue}
          tone={missing.length === 0 ? "success" : "brand"}
          size="sm"
          className="mt-2.5"
          aria-label="发布完成度"
        />

        {missing.length === 0 ? (
          <div className="mt-3 flex items-center gap-2 rounded-xl bg-success-soft px-3 py-2.5 text-caption font-medium text-success">
            <CheckCircle2 size={14} strokeWidth={1.9} aria-hidden="true" className="shrink-0" />
            所有必填项已就绪，可以提交审核。
          </div>
        ) : (
          <div className="mt-3 flex flex-col gap-1.5">
            <p className="text-caption text-faint">点击任意未完成项可直达修改：</p>
            <ul className="flex flex-col gap-1">
              {missing.map((item) => (
                <li key={`${item.step}-${item.fieldId}-${item.label}`}>
                  <button
                    type="button"
                    onClick={() => onJumpToField(item)}
                    className="group flex min-h-9 w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Circle
                        size={12}
                        strokeWidth={1.85}
                        aria-hidden="true"
                        className="shrink-0 text-warning"
                      />
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-0.5 text-caption text-faint group-hover:text-accent">
                      第 {item.step} 步
                      <ArrowUpRight size={12} strokeWidth={1.85} aria-hidden="true" />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </aside>
  );
}
