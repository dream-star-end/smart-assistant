import {
  ArrowRight,
  Bell,
  Bot,
  Brain,
  Building2,
  Check,
  Clock3,
  Copy,
  Download,
  GitBranch,
  History,
  Image,
  Kanban,
  Lightbulb,
  type LucideIcon,
  MessageCircle,
  MessageSquare,
  Mic,
  Monitor,
  Paperclip,
  Play,
  Plug,
  Quote,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Store,
  Target,
  TriangleAlert,
  Upload,
  Users,
  Wallet,
} from "lucide-react";
import { type JSX, useEffect, useRef, useState } from "react";
import { capabilityById, PRODUCT_FEATURE_CATEGORIES, type ProductFeatureCategory, type ProductFeatureId } from "../../lib/productCapabilities";
import { resolveTutorialAction } from "../../lib/tutorialActions";
import { TUTORIAL_MEDIA, tutorialById, type TutorialTopic } from "../../lib/tutorialCatalog";
import { cn } from "../../lib/utils";
import { Badge, Button } from "../ui";

export const FEATURE_ICONS: Record<string, LucideIcon> = {
  message: MessageCircle,
  target: Target,
  history: History,
  kanban: Kanban,
  cpu: SlidersHorizontal,
  paperclip: Paperclip,
  mic: Mic,
  search: Search,
  download: Download,
  monitor: Monitor,
  image: Image,
  git: GitBranch,
  bot: Bot,
  users: Users,
  brain: Brain,
  clock: Clock3,
  sparkles: Sparkles,
  plug: Plug,
  store: Store,
  upload: Upload,
  bell: Bell,
  settings: Settings,
  wallet: Wallet,
  building: Building2,
  "message-square": MessageSquare,
};

export function categoryLabel(category: ProductFeatureCategory): string {
  return (
    PRODUCT_FEATURE_CATEGORIES.find((entry) => entry.id === category)?.label ?? category
  );
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 受限环境静默降级
  }
  return false;
}

export function TopicOperationCard({
  topicId,
  stepNumber,
  taskboardEnabled,
  onSelectTopic,
  onRunAction,
  actionState,
}: {
  topicId: ProductFeatureId;
  stepNumber: number | null;
  taskboardEnabled: boolean;
  onSelectTopic: (topicId: ProductFeatureId | null) => void;
  onRunAction?: (topic: TutorialTopic) => void;
  actionState?: (topic: TutorialTopic) => {
    available: boolean;
    label?: string;
    reason?: string;
  };
}): JSX.Element {
  const feature = capabilityById(topicId);
  const topic = tutorialById(topicId);
  const media = TUTORIAL_MEDIA[topic.media];

  const [playingVideo, setPlayingVideo] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const articleRef = useRef<HTMLElement>(null);

  // 父级以 topicId 为 key，切换时同时释放旧定时器并重置视频和复制状态。
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // step 深链落焦点（合法范围 1..steps.length）
  useEffect(() => {
    if (
      typeof stepNumber !== "number" ||
      !Number.isInteger(stepNumber) ||
      stepNumber < 1 ||
      stepNumber > topic.steps.length
    ) {
      return;
    }
    const target = articleRef.current?.querySelector<HTMLElement>(
      `[data-tutorial-step="${stepNumber}"]`,
    );
    if (!target) return;
    target.focus({ preventScroll: true });
  }, [stepNumber, topic.steps.length]);

  const resolvedState = actionState?.(topic);
  const available = resolvedState ? resolvedState.available : true;
  const unavailableReason = !available ? resolvedState?.reason : undefined;
  const defaultCtaLabel = resolveTutorialAction(feature, {
    authenticated: true,
    featureImage2: true,
    microphone: true,
  }).label;
  const ctaLabel = resolvedState?.label?.trim() || defaultCtaLabel;

  const handleCopyExample = async () => {
    if (!topic.example) return;
    const ok = await copyTextSafe(topic.example);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1800);
  };

  return (
    <article
      ref={articleRef}
      data-topic-id={topicId}
      className="flex min-w-0 flex-col gap-6"
    >
      {/* 标题与简介 */}
      <header className="oc-surface-card rounded-2xl p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="accent" size="sm" data-content-version={topic.contentVersion}>
            {categoryLabel(feature.category)}
          </Badge>
          <Badge tone="neutral" size="sm">
            {topic.steps.length} 个步骤
          </Badge>
        </div>

        <h2 className="mt-3 text-lg font-semibold leading-snug text-fg sm:text-xl">
          {feature.title}
        </h2>
        <p className="mt-2.5 text-body leading-relaxed text-muted">{topic.intro}</p>

        <div className="oc-surface-recessed mt-4 rounded-xl px-4 py-3">
          <div className="text-caption font-semibold text-accent">完成后你能</div>
          <p className="mt-1 text-body font-medium text-fg">{topic.outcome}</p>
          {topic.scenarios.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {topic.scenarios.map((scenario) => (
                <span
                  key={scenario}
                  className="rounded-full border border-border bg-surface px-2.5 py-0.5 text-caption text-muted"
                >
                  {scenario}
                </span>
              ))}
            </div>
          )}
        </div>
      </header>

      {/* 操作步骤：严格保留 id / data-tutorial-step / tabIndex / aria-current */}
      <section aria-label="操作步骤" className="oc-surface-card rounded-2xl p-5 sm:p-6">
        <h3 className="text-title font-semibold text-fg">操作步骤</h3>
        <ol className="mt-4 flex flex-col gap-2.5">
          {topic.steps.map((step, index) => {
            const stepNo = index + 1;
            const isFocused =
              typeof stepNumber === "number" &&
              Number.isInteger(stepNumber) &&
              stepNumber === stepNo;
            return (
              <li
                key={step.title}
                id={`tutorial-step-${stepNo}`}
                data-tutorial-step={stepNo}
                tabIndex={-1}
                aria-current={isFocused ? "step" : undefined}
                className={cn(
                  "flex scroll-mt-4 gap-3.5 rounded-xl p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isFocused
                    ? "oc-callout oc-callout-info"
                    : "oc-surface-recessed",
                )}
              >
                <span
                  aria-hidden
                  className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent text-caption font-semibold tabular-nums text-accent-fg"
                >
                  {stepNo}
                </span>
                <div className="min-w-0 flex-1">
                  <h4 className="text-section font-semibold text-fg">{step.title}</h4>
                  <p className="mt-1 text-body leading-relaxed text-muted">{step.body}</p>
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {/* 示例话术一键复制 */}
      {topic.example && (
        <section
          aria-label="示例话术"
          className="oc-surface-card rounded-2xl p-5 sm:p-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-title font-semibold text-fg">
              <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg">
                <Quote size={14} aria-hidden />
              </span>
              可以直接参考的说法
            </h3>
            <Button
              variant="secondary"
              size="sm"
              shape="pill"
              onClick={() => void handleCopyExample()}
              className="min-h-11 sm:min-h-8"
            >
              {copied ? (
                <Check size={14} aria-hidden className="text-success" />
              ) : (
                <Copy size={14} aria-hidden />
              )}
              <span>{copied ? "已复制" : "复制示例"}</span>
            </Button>
          </div>
          <blockquote className="oc-surface-recessed mt-3.5 rounded-xl px-4 py-3 text-body leading-relaxed text-fg">
            {topic.example}
          </blockquote>
        </section>
      )}

      {/* 演示视频：默认 poster 轻封面按需点击播放，播放出错自动降级回 poster 截图 */}
      <section
        aria-label="界面演示"
        className="oc-surface-card overflow-hidden rounded-2xl"
      >
        <div className="relative aspect-video w-full bg-sidebar">
          {playingVideo && !videoFailed ? (
              <video
                key={media.videoMp4 ?? media.video}
                controls
                autoPlay
                playsInline
                muted
                preload="metadata"
                poster={media.poster}
                aria-label={`${feature.shortTitle}演示视频`}
                onError={() => setVideoFailed(true)}
                className="h-full w-full object-cover"
              >
                {media.videoMp4 && <source src={media.videoMp4} type="video/mp4" />}
                <source
                  src={media.video}
                  type="video/webm; codecs=vp8"
                  onError={() => setVideoFailed(true)}
                />
              </video>
          ) : (
            <div className="relative h-full w-full">
              <img
                src={media.poster}
                alt={media.caption}
                className="h-full w-full object-cover"
              />
              {videoFailed ? (
                <div className="oc-surface-glass absolute inset-x-3 bottom-3 rounded-xl px-3.5 py-2 text-meta text-fg">
                  演示视频暂不可播放，已显示同一功能截图。
                </div>
              ) : (
                <div className="absolute inset-0 flex items-center justify-center bg-bg/25">
                  <Button
                    variant="primary"
                    size="md"
                    shape="pill"
                    onClick={() => setPlayingVideo(true)}
                    className="min-h-11 shadow-pop"
                  >
                    <Play size={15} aria-hidden />
                    <span>播放界面演示</span>
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-4 py-3 text-caption text-faint">
          <p>{media.caption}</p>
          <Badge tone="success" size="sm">
            真实界面录制 · 脱敏示例
          </Badge>
        </div>
      </section>

      {/* 提示与注意事项 */}
      <div className="grid gap-3.5 sm:grid-cols-2">
        <section className="oc-callout oc-callout-info rounded-2xl p-4 sm:p-5">
          <h3 className="flex items-center gap-2 text-body font-semibold text-accent">
            <span className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md">
              <Lightbulb size={13} aria-hidden />
            </span>
            实用建议
          </h3>
          <ul className="mt-2.5 flex list-disc flex-col gap-1.5 pl-4 text-meta leading-relaxed text-muted">
            {topic.tips.map((tip) => (
              <li key={tip}>{tip}</li>
            ))}
          </ul>
        </section>

        <section className="oc-callout oc-callout-warning rounded-2xl p-4 sm:p-5">
          <h3 className="flex items-center gap-2 text-body font-semibold text-warning">
            <span className="oc-icon-badge oc-icon-badge-warning size-6 rounded-md">
              <TriangleAlert size={13} aria-hidden />
            </span>
            使用前留意
          </h3>
          <ul className="mt-2.5 flex list-disc flex-col gap-1.5 pl-4 text-meta leading-relaxed text-muted">
            {topic.cautions.map((caution) => (
              <li key={caution}>{caution}</li>
            ))}
          </ul>
        </section>
      </div>

      {/* 真实功能直达 CTA */}
      <section
        aria-label="前往真实功能"
        className="oc-surface-card flex flex-col gap-4 rounded-2xl p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6"
      >
        <div className="min-w-0 flex-1">
          <h3 className="text-title font-semibold text-fg">现在去真实功能里试一遍</h3>
          <p className="mt-1 text-meta text-muted">
            教程不会替你发送消息、修改设置或执行付费操作。
          </p>
          {unavailableReason && (
            <output
              className="oc-callout oc-callout-warning mt-2.5 inline-block rounded-lg px-3 py-1.5 text-meta text-warning"
            >
              {unavailableReason}
            </output>
          )}
        </div>
        <Button
          variant="accent"
          size="md"
          shape="pill"
          disabled={!available}
          onClick={() => onRunAction?.(topic)}
          className="min-h-11 shrink-0"
        >
          {ctaLabel}
          <ArrowRight size={15} aria-hidden />
        </Button>
      </section>

      {/* 相关能力跳转 */}
      {(() => {
        const visibleRelated = taskboardEnabled
          ? topic.related
          : topic.related.filter((relatedId) => relatedId !== "taskboard");
        if (visibleRelated.length === 0) return null;
        return (
          <section aria-label="相关能力" className="flex flex-col gap-2.5">
            <h3 className="text-section font-semibold text-fg">接着了解</h3>
            <div className="grid gap-2.5 sm:grid-cols-3">
              {visibleRelated.map((relatedId) => {
                const related = capabilityById(relatedId);
                const RelatedIcon = FEATURE_ICONS[related.icon] ?? Sparkles;
                return (
                  <button
                    key={relatedId}
                    type="button"
                    onClick={() => onSelectTopic(relatedId)}
                    className="oc-surface-card oc-surface-card-hover oc-btn-tactile group flex min-h-11 items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-left text-meta font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="oc-icon-badge oc-icon-badge-accent size-7 shrink-0 rounded-lg">
                      <RelatedIcon size={14} strokeWidth={1.75} aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1 truncate">{related.shortTitle}</span>
                    <ArrowRight
                      size={13}
                      aria-hidden
                      className="shrink-0 text-faint transition-transform group-hover:translate-x-0.5"
                    />
                  </button>
                );
              })}
            </div>
          </section>
        );
      })()}
    </article>
  );
}
