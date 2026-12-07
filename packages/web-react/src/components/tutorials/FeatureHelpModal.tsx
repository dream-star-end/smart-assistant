import {
  Bell,
  Bot,
  Brain,
  Building2,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Download,
  GitBranch,
  History,
  Image,
  Kanban,
  Lightbulb,
  ListOrdered,
  type LucideIcon,
  MessageCircle,
  MessageSquare,
  Mic,
  Monitor,
  Paperclip,
  Play,
  Plug,
  Quote,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Store,
  Target,
  TriangleAlert,
  Upload,
  Users,
  Video,
  Wallet,
  X,
  ZoomIn,
} from "lucide-react";
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  capabilityById,
  isProductFeatureId,
  type ProductFeatureId,
} from "../../lib/productCapabilities";
import { TUTORIAL_MEDIA, tutorialById } from "../../lib/tutorialCatalog";
import { Badge, Button, IconButton, Modal } from "../ui";

export interface FeatureHelpModalProps {
  open: boolean;
  topicId: ProductFeatureId | null;
  onOpenChange: (open: boolean) => void;
}

const FEATURE_ICONS: Record<string, LucideIcon> = {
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

interface LightboxSlide {
  stepNo: number;
  title: string;
  body: string;
  image: string;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 受限环境下静默降级
  }
  return false;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * 轻量、专注的单一功能「？」图文+视频帮助弹窗。
 * - 桌面居中（md:max-w-[740px]），移动端贴底抽屉升起（抓手条 + 安全区）；
 * - 独立于全屏 TutorialCenter，可安全叠加在 SettingsCenter 之上而不关闭底层设置弹窗；
 * - 仅呈现当前功能的操作视频、图文分步说明（点击截图可轻型放大查看）、示例话术与实用建议/留意。
 */
export function FeatureHelpModal({
  open,
  topicId,
  onOpenChange,
}: FeatureHelpModalProps): JSX.Element | null {
  const resolvedTopicId: ProductFeatureId | null =
    topicId && isProductFeatureId(topicId) ? topicId : null;

  const [playingVideo, setPlayingVideo] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const copyTimerRef = useRef<number | null>(null);
  const videoSectionRef = useRef<HTMLElement>(null);
  const stepsSectionRef = useRef<HTMLElement>(null);
  const exampleSectionRef = useRef<HTMLElement>(null);

  // 每次切换功能或开关弹窗时复位媒体、放大层与复制反馈态
  useEffect(() => {
    setPlayingVideo(false);
    setVideoFailed(false);
    setCopied(false);
    setLightboxIndex(null);
  }, [resolvedTopicId, open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const feature = resolvedTopicId ? capabilityById(resolvedTopicId) : null;
  const topic = resolvedTopicId ? tutorialById(resolvedTopicId) : null;
  const media = topic ? TUTORIAL_MEDIA[topic.media] : null;

  const stepSlides = useMemo<LightboxSlide[]>(() => {
    if (!topic) return [];
    const slides: LightboxSlide[] = [];
    topic.steps.forEach((step, idx) => {
      if (step.image) {
        slides.push({
          stepNo: idx + 1,
          title: step.title,
          body: step.body,
          image: step.image,
        });
      }
    });
    return slides;
  }, [topic]);

  const slideIndexByStepNo = useMemo(() => {
    const map = new Map<number, number>();
    stepSlides.forEach((slide, idx) => {
      map.set(slide.stepNo, idx);
    });
    return map;
  }, [stepSlides]);

  const activeSlide =
    lightboxIndex !== null && lightboxIndex >= 0 && lightboxIndex < stepSlides.length
      ? stepSlides[lightboxIndex]
      : null;

  const goPrevSlide = useCallback(() => {
    if (stepSlides.length <= 1) return;
    setLightboxIndex((cur) => {
      if (cur === null) return null;
      return (cur - 1 + stepSlides.length) % stepSlides.length;
    });
  }, [stepSlides.length]);

  const goNextSlide = useCallback(() => {
    if (stepSlides.length <= 1) return;
    setLightboxIndex((cur) => {
      if (cur === null) return null;
      return (cur + 1) % stepSlides.length;
    });
  }, [stepSlides.length]);

  // Lightbox 键盘左右切图支持
  useEffect(() => {
    if (lightboxIndex === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        goPrevSlide();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        goNextSlide();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxIndex, goPrevSlide, goNextSlide]);

  if (!open || !resolvedTopicId || !feature || !topic || !media) {
    return null;
  }

  const Icon = FEATURE_ICONS[feature.icon] ?? Sparkles;

  const scrollToSection = (target: HTMLElement | null) => {
    if (!target || typeof target.scrollIntoView !== "function") return;
    target.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "start",
    });
  };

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

  const modalTitle = (
    <span className="flex items-center gap-2.5">
      <span
        className="oc-icon-badge oc-icon-badge-accent size-8 shrink-0 rounded-xl"
        aria-hidden="true"
      >
        <Icon size={16} strokeWidth={1.8} />
      </span>
      <span className="truncate text-base font-semibold tracking-tight text-fg sm:text-lg">
        {feature.title}
      </span>
    </span>
  );

  const quickNavToolbar = (
    <nav aria-label="帮助内容快速定位" className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => scrollToSection(videoSectionRef.current)}
        className="oc-surface-recessed oc-btn-tactile inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 py-1 text-caption font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9"
      >
        <Video size={13} strokeWidth={1.8} aria-hidden="true" className="text-accent" />
        <span>操作视频</span>
      </button>
      <button
        type="button"
        onClick={() => scrollToSection(stepsSectionRef.current)}
        className="oc-surface-recessed oc-btn-tactile inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 py-1 text-caption font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9"
      >
        <ListOrdered size={13} strokeWidth={1.8} aria-hidden="true" className="text-accent" />
        <span>图文步骤</span>
      </button>
      {topic.example && (
        <button
          type="button"
          onClick={() => scrollToSection(exampleSectionRef.current)}
          className="oc-surface-recessed oc-btn-tactile inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 py-1 text-caption font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9"
        >
          <Quote size={13} strokeWidth={1.8} aria-hidden="true" className="text-accent" />
          <span>示例话术</span>
        </button>
      )}
    </nav>
  );

  return (
    <>
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        mobile="sheet"
        size="lg"
        className="md:max-w-[740px]"
        bodyClassName="p-0"
        title={modalTitle}
        description={topic.outcome}
        toolbar={quickNavToolbar}
        onEscapeKeyDown={(event) => {
          if (lightboxIndex !== null) {
            event.preventDefault();
            setLightboxIndex(null);
          }
        }}
        footer={
          <Button
            type="button"
            variant="primary"
            size="md"
            shape="pill"
            onClick={() => onOpenChange(false)}
            className="min-w-28"
          >
            我知道了
          </Button>
        }
      >
        <div
          data-testid="feature-help-modal"
          data-help-topic={resolvedTopicId}
          className="flex min-w-0 flex-col gap-5 px-5 py-4 sm:py-5"
        >
          {/* 简介 */}
          <p className="text-body leading-relaxed text-muted">{topic.intro}</p>

          {/* 1. 操作使用视频 */}
          <section
            ref={videoSectionRef}
            aria-label="操作演示视频"
            className="oc-surface-card scroll-mt-3 overflow-hidden rounded-2xl"
          >
            <div className="relative aspect-video w-full bg-surface">
              {playingVideo && !videoFailed ? (
                <video
                  key={media.videoMp4 ?? media.video}
                  controls
                  autoPlay
                  playsInline
                  muted
                  loop
                  preload="metadata"
                  poster={media.poster}
                  aria-label={`${feature.shortTitle}操作演示视频`}
                  onError={() => setVideoFailed(true)}
                  className="h-full w-full bg-bg object-contain"
                >
                  {media.videoMp4 && <source src={media.videoMp4} type="video/mp4" />}
                  <source
                    src={media.video}
                    type="video/webm"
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
                    <div className="oc-surface-glass absolute inset-x-3 bottom-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 px-3.5 py-2.5 text-meta text-fg shadow-sm">
                      <span>演示视频暂不可播放，已为您展示高清界面截图。</span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        shape="pill"
                        onClick={() => {
                          setVideoFailed(false);
                          setPlayingVideo(true);
                        }}
                        className="h-7 gap-1 px-2.5 text-caption"
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        重试播放
                      </Button>
                    </div>
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/20 transition-colors hover:bg-black/25">
                      <button
                        type="button"
                        onClick={() => setPlayingVideo(true)}
                        aria-label="播放操作演示"
                        className="oc-surface-glass oc-btn-tactile inline-flex min-h-11 items-center gap-2 rounded-full border border-border/80 bg-elevated/90 px-5 py-2.5 text-body font-semibold text-fg shadow-float backdrop-blur-md transition-transform hover:scale-[1.02] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="flex size-7 items-center justify-center rounded-full bg-accent text-accent-fg">
                          <Play size={13} fill="currentColor" aria-hidden="true" className="ml-0.5" />
                        </span>
                        <span>播放操作演示</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-surface/70 px-4 py-2.5 text-caption text-muted">
              <p className="min-w-0 flex-1">{media.caption}</p>
              <Badge tone="neutral" size="sm">
                实景演示
              </Badge>
            </div>
          </section>

          {/* 2. 图文操作步骤 */}
          <section
            ref={stepsSectionRef}
            aria-label="图文操作步骤"
            className="flex min-w-0 scroll-mt-3 flex-col gap-3"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-section font-semibold tracking-tight text-fg">图文操作步骤</h3>
              <span className="text-caption tabular-nums text-faint">
                共 {topic.steps.length} 步
              </span>
            </div>
            <ol className="flex flex-col gap-3">
              {topic.steps.map((step, index) => {
                const stepNo = index + 1;
                const slideIdx = slideIndexByStepNo.get(stepNo);
                return (
                  <li
                    key={step.title}
                    data-help-step={stepNo}
                    className="oc-surface-recessed flex flex-col gap-3 rounded-2xl border border-border/60 p-4"
                  >
                    <div className="flex items-start gap-3">
                      <span
                        aria-hidden="true"
                        className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent text-caption font-semibold tabular-nums text-accent-fg"
                      >
                        {stepNo}
                      </span>
                      <div className="min-w-0 flex-1">
                        <h4 className="text-section font-semibold leading-snug text-fg">
                          {step.title}
                        </h4>
                        <p className="mt-1 text-body leading-relaxed text-muted">{step.body}</p>
                      </div>
                    </div>

                    {step.image && slideIdx !== undefined && (
                      <button
                        type="button"
                        data-testid={`help-step-image-${stepNo}`}
                        aria-label={`放大查看步骤 ${stepNo} 截图：${step.title}`}
                        onClick={() => setLightboxIndex(slideIdx)}
                        className="group relative block w-full overflow-hidden rounded-xl border border-border/80 bg-surface text-left outline-none transition-all hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <img
                          src={step.image}
                          alt={`步骤 ${stepNo}：${step.title}`}
                          loading="lazy"
                          className="aspect-video w-full object-cover transition-transform duration-300 group-hover:scale-[1.01]"
                        />
                        <span
                          aria-hidden="true"
                          className="oc-surface-glass absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-full border border-border/70 bg-elevated/88 px-2.5 py-1 text-caption font-medium text-fg shadow-sm backdrop-blur-md transition-opacity sm:opacity-85 sm:group-hover:opacity-100"
                        >
                          <ZoomIn size={13} strokeWidth={1.8} />
                          <span className="hidden sm:inline">点击放大</span>
                        </span>
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          </section>

          {/* 3. 示例话术一键复制 */}
          {topic.example && (
            <section
              ref={exampleSectionRef}
              aria-label="示例话术"
              className="oc-surface-card scroll-mt-3 rounded-2xl p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-section font-semibold text-fg">
                  <span
                    className="oc-icon-badge oc-icon-badge-accent size-6 rounded-lg"
                    aria-hidden="true"
                  >
                    <Quote size={13} />
                  </span>
                  <span>示例话术</span>
                </h3>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  shape="pill"
                  onClick={() => void handleCopyExample()}
                  className="min-h-8 gap-1.5 [@media(hover:none)]:min-h-10"
                >
                  {copied ? (
                    <Check size={13} aria-hidden="true" className="text-success" />
                  ) : (
                    <Copy size={13} aria-hidden="true" />
                  )}
                  <span>{copied ? "已复制" : "复制示例"}</span>
                </Button>
              </div>
              <blockquote className="oc-surface-recessed mt-3 rounded-xl px-3.5 py-2.5 text-body leading-relaxed text-fg">
                {topic.example}
              </blockquote>
            </section>
          )}

          {/* 4. 实用建议与使用前留意 */}
          <div className="grid gap-3 sm:grid-cols-2">
            {topic.tips.length > 0 && (
              <section
                aria-label="实用建议"
                className="oc-callout oc-callout-info rounded-2xl p-4"
              >
                <h3 className="flex items-center gap-2 text-body font-semibold text-accent">
                  <span
                    className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md"
                    aria-hidden="true"
                  >
                    <Lightbulb size={13} />
                  </span>
                  <span>实用建议</span>
                </h3>
                <ul className="mt-2.5 flex list-disc flex-col gap-1.5 pl-4 text-meta leading-relaxed text-muted">
                  {topic.tips.map((tip) => (
                    <li key={tip}>{tip}</li>
                  ))}
                </ul>
              </section>
            )}

            {topic.cautions.length > 0 && (
              <section
                aria-label="使用前留意"
                className="oc-callout oc-callout-warning rounded-2xl p-4"
              >
                <h3 className="flex items-center gap-2 text-body font-semibold text-warning">
                  <span
                    className="oc-icon-badge oc-icon-badge-warning size-6 rounded-md"
                    aria-hidden="true"
                  >
                    <TriangleAlert size={13} />
                  </span>
                  <span>使用前留意</span>
                </h3>
                <ul className="mt-2.5 flex list-disc flex-col gap-1.5 pl-4 text-meta leading-relaxed text-muted">
                  {topic.cautions.map((caution) => (
                    <li key={caution}>{caution}</li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      </Modal>

      {/* 弹窗内轻型大图查看器（独立叠层 Modal：Esc 与点遮罩只关闭大图层，不关闭外层帮助弹窗） */}
      {activeSlide && (
        <Modal
          open
          onOpenChange={(next) => {
            if (!next) setLightboxIndex(null);
          }}
          mobile="none"
          hideClose
          srTitle={`步骤 ${activeSlide.stepNo} 大图预览：${activeSlide.title}`}
          className="inset-0 h-[100dvh] w-screen max-w-none rounded-none border-0 bg-black/82 shadow-none backdrop-blur-md"
          bodyClassName="flex h-full w-full flex-col items-center justify-center p-4 sm:p-8"
        >
          <div
            data-testid="feature-help-lightbox"
            onClick={(event) => {
              if (event.target === event.currentTarget) {
                setLightboxIndex(null);
              }
            }}
            className="relative flex h-full w-full flex-col items-center justify-center gap-4"
          >
            {/* 顶部计数与关闭 */}
            <div className="flex w-full max-w-5xl items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2 rounded-full bg-elevated/90 px-3 py-1 text-caption font-medium text-fg shadow-sm backdrop-blur-md">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-semibold tabular-nums text-accent-fg">
                  {activeSlide.stepNo}
                </span>
                <span className="truncate">{activeSlide.title}</span>
                {stepSlides.length > 1 && (
                  <span className="shrink-0 tabular-nums text-muted">
                    ({(lightboxIndex ?? 0) + 1}/{stepSlides.length})
                  </span>
                )}
              </div>
              <IconButton
                type="button"
                aria-label="关闭大图预览"
                size="sm"
                shape="round"
                onClick={() => setLightboxIndex(null)}
                className="size-9 bg-elevated/90 text-fg shadow-sm hover:bg-elevated [@media(hover:none)]:size-11"
              >
                <X size={18} />
              </IconButton>
            </div>

            {/* 居中高清截图 + 左右切换 */}
            <div className="relative flex w-full max-w-5xl items-center justify-center">
              {stepSlides.length > 1 && (
                <IconButton
                  type="button"
                  aria-label="上一张步骤截图"
                  size="sm"
                  shape="round"
                  onClick={goPrevSlide}
                  className="absolute left-2 z-10 size-10 bg-elevated/90 text-fg shadow-float hover:bg-elevated sm:-left-14 [@media(hover:none)]:size-11"
                >
                  <ChevronLeft size={20} />
                </IconButton>
              )}

              <img
                src={activeSlide.image}
                alt={`步骤 ${activeSlide.stepNo}：${activeSlide.title}`}
                className="max-h-[74dvh] w-auto max-w-full rounded-2xl border border-border/40 bg-surface object-contain shadow-float"
              />

              {stepSlides.length > 1 && (
                <IconButton
                  type="button"
                  aria-label="下一张步骤截图"
                  size="sm"
                  shape="round"
                  onClick={goNextSlide}
                  className="absolute right-2 z-10 size-10 bg-elevated/90 text-fg shadow-float hover:bg-elevated sm:-right-14 [@media(hover:none)]:size-11"
                >
                  <ChevronRight size={20} />
                </IconButton>
              )}
            </div>

            {/* 底部操作说明 */}
            <p className="max-w-2xl rounded-xl bg-elevated/90 px-4 py-2 text-center text-meta leading-relaxed text-fg shadow-sm backdrop-blur-md">
              {activeSlide.body}
            </p>
          </div>
        </Modal>
      )}
    </>
  );
}
