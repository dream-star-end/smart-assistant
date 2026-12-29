import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Compass,
  Search,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { type JSX, useCallback, useMemo, useRef, useState } from "react";
import {
  capabilityById,
  isProductFeatureId,
  PRODUCT_CAPABILITY_LIST,
  PRODUCT_FEATURE_CATEGORIES,
  type ProductCapability,
  type ProductFeatureId,
} from "../../lib/productCapabilities";
import { isTaskboardEnabled } from "../../lib/taskboardFeature";
import { tutorialById, type TutorialTopic } from "../../lib/tutorialCatalog";
import { altKeyLabel, modKeyLabel } from "../../lib/ui/modifierKeys";
import { cn } from "../../lib/utils";
import { Badge, Button } from "../ui";
import { categoryLabel, FEATURE_ICONS, TopicOperationCard } from "./TopicOperationCard";

export interface QuickLookupViewProps {
  topicId: ProductFeatureId | null;
  stepNumber?: number | null;
  taskboardEnabled?: boolean;
  sessionGoalsEnabled?: boolean;
  onSelectTopic: (topicId: ProductFeatureId | null) => void;
  onRunAction?: (topic: TutorialTopic) => void;
  actionState?: (topic: TutorialTopic) => {
    available: boolean;
    label?: string;
    reason?: string;
  };
  onOpenGuide?: () => void;
}

interface QuickCommandItem {
  id: string;
  keys: readonly string[];
  title: string;
  description: string;
  keywords: readonly string[];
  relatedTopicId: ProductFeatureId;
}

function buildQuickCommands(): readonly QuickCommandItem[] {
  const mod = modKeyLabel();
  const alt = altKeyLabel();
  return [
    {
      id: "cmd-btw",
      keys: ["/btw", "/ask"],
      title: "支线快问，不打断主线",
      description: "主任务运行中顺手问概念或查细节，自动关联主线摘要并继承当前主模型。",
      keywords: ["/btw", "/ask", "btw", "ask", "支线", "快问", "不打断", "斜杠", "命令"],
      relatedTopicId: "chat-basics",
    },
    {
      id: "cmd-swarm",
      keys: ["/swarm"],
      title: "开启蜂群并行协作",
      description: "把复杂任务拆成多路并行推进，各角色分工查资料、改码与核验。",
      keywords: ["/swarm", "swarm", "蜂群", "并行", "分工", "团队", "多智能体", "斜杠", "命令"],
      relatedTopicId: "team-mode",
    },
    {
      id: "hotkey-new-jump",
      keys: [`${mod}K`],
      title: "新建会话或快速跳转",
      description: "任意页面一键唤起快速跳转与新建空白会话。",
      keywords: ["ctrl+k", "cmd+k", "⌘+k", "⌘/ctrl+k", "快捷键", "热键", "新建", "跳转", "搜索"],
      relatedTopicId: "sessions-history",
    },
    {
      id: "hotkey-swarm-board",
      keys: [`${alt}S`],
      title: "打开 / 关闭蜂群看板",
      description: "随时查看并行成员进度与消息板，点击结论一键引用回主线。",
      keywords: ["alt+s", "opt+s", "⌥+s", "⌥/alt+s", "快捷键", "热键", "蜂群", "看板"],
      relatedTopicId: "team-mode",
    },
    {
      id: "hotkey-workbench",
      keys: [`${mod}\\`],
      title: "展开 / 收起右侧会话工作区",
      description: "随时切换右侧产出预览、云浏览器与计划视图，选中即可批注。",
      keywords: ["ctrl+\\", "cmd+\\", "⌘+\\", "⌘/ctrl+\\", "快捷键", "热键", "会话工作区", "工作台", "workbench", "预览", "批注"],
      relatedTopicId: "artifacts-download",
    },
  ];
}

const FEATURED_TOPIC_IDS: readonly ProductFeatureId[] = [
  "models-reasoning",
  "team-mode",
  "files-media",
  "artifacts-download",
  "container-web-preview",
  "github-repository",
  "memory-auto-dream",
  "schedules-reminders",
] as const;

const COLLOQUIAL_TOPIC_KEYWORDS: Partial<Record<ProductFeatureId, readonly string[]>> = {
  "chat-basics": ["/btw", "/ask", "快问", "支线", "审批", "拍板", "确认卡", "斜杠命令", "快捷键"],
  "models-reasoning": ["/btw", "快问", "蜂群", "模型", "强模型", "思考深度", "倍率"],
  "team-mode": ["/swarm", "蜂群", "看板", "Alt+S", "⌥S", "并行", "分工", "快捷键"],
  taskboard: ["审批", "拍板", "待确认", "高风险", "工单", "阶段"],
  "github-repository": ["审批", "拍板", "修bug", "PR", "代码审查", "编程"],
  "container-web-preview": ["建站", "网站", "上线", "托管", "元素评论", "会话工作区", "工作台", "workbench", "浏览器"],
  "artifacts-download": ["会话工作区", "工作台", "workbench", "批注", "预览", "PPT", "Word", "Excel", "建站", "快捷键", "Ctrl+\\"],
  "web-research": ["浏览器", "云浏览器", "接管", "论文", "综述", "会话工作区", "工作台", "workbench", "联网"],
  "memory-auto-dream": ["记忆", "长期记忆", "偏好", "自动记住", "梦境", "设置 → 记忆"],
  "schedules-reminders": ["定时", "巡检", "日报", "自动", "周期", "我的任务", "定时/事件"],
  "sessions-history": ["快捷键", "Ctrl+K", "⌘K", "搜索会话", "新建"],
  "files-media": ["拖文件", "拖拽", "PDF", "表格", "图片", "多模态"],
};

function normalizeQuery(value: string): string {
  return value.trim().toLocaleLowerCase("zh-CN").replace(/\s+/g, " ");
}

function commandMatches(item: QuickCommandItem, query: string): boolean {
  const q = normalizeQuery(query);
  if (!q) return true;
  const haystack = normalizeQuery(
    [...item.keys, item.title, item.description, ...item.keywords].join(" "),
  );
  return q.split(" ").every((term) => haystack.includes(term));
}

function capabilityMatches(feature: ProductCapability, query: string): boolean {
  const q = normalizeQuery(query);
  if (!q) return true;
  const id = feature.id as ProductFeatureId;
  const topic = tutorialById(id);
  const extra = COLLOQUIAL_TOPIC_KEYWORDS[id] ?? [];
  const haystack = normalizeQuery(
    [
      feature.title,
      feature.shortTitle,
      ...feature.aliases,
      ...extra,
      topic.intro,
      topic.outcome,
      ...topic.scenarios,
      ...topic.steps.flatMap((step) => [step.title, step.body]),
    ].join(" "),
  );
  return q.split(" ").every((term) => haystack.includes(term));
}

export function QuickLookupView({
  topicId,
  stepNumber = null,
  taskboardEnabled = isTaskboardEnabled(),
  sessionGoalsEnabled = true,
  onSelectTopic,
  onRunAction,
  actionState,
  onOpenGuide,
}: QuickLookupViewProps): JSX.Element {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const resetSearch = () => {
    setQuery("");
    inputRef.current?.focus();
  };
  const topicVisible = useCallback(
    (id: string) => (taskboardEnabled || id !== "taskboard") && (sessionGoalsEnabled || id !== "session-goal"),
    [taskboardEnabled, sessionGoalsEnabled],
  );
  const activeTopicId: ProductFeatureId | null =
    topicId &&
    isProductFeatureId(topicId) &&
    topicVisible(topicId)
      ? topicId
      : null;

  const trimmedQuery = query.trim();

  const visibleCommands = useMemo(
    () => buildQuickCommands().filter((item) => topicVisible(item.relatedTopicId)),
    [topicVisible],
  );

  const visibleFeaturedTopicIds = useMemo(
    () => FEATURED_TOPIC_IDS.filter(topicVisible),
    [topicVisible],
  );

  const visibleCapabilities = useMemo(
    () => PRODUCT_CAPABILITY_LIST.filter((feature) => topicVisible(feature.id)),
    [topicVisible],
  );

  const matchedCommands = useMemo(() => {
    if (!trimmedQuery) return [];
    return visibleCommands.filter((item) => commandMatches(item, trimmedQuery));
  }, [trimmedQuery, visibleCommands]);

  const matchedCapabilities = useMemo(() => {
    if (!trimmedQuery) return [];
    return visibleCapabilities.filter((feature) =>
      capabilityMatches(feature, trimmedQuery),
    );
  }, [trimmedQuery, visibleCapabilities]);

  const groupedCapabilities = useMemo(
    () =>
      PRODUCT_FEATURE_CATEGORIES.map((group) => ({
        ...group,
        items: visibleCapabilities.filter((item) => item.category === group.id),
      })).filter((group) => group.items.length > 0),
    [visibleCapabilities],
  );

  const handlePickTopic = (id: ProductFeatureId) => {
    setQuery("");
    onSelectTopic(id);
  };

  return (
    <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6">
      {/* 顶部统一搜索框 */}
      <div className="relative flex items-center">
        <Search
          size={16}
          aria-hidden
          className="pointer-events-none absolute left-3.5 text-faint"
        />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229 ||
              event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const key = trimmedQuery.toLowerCase();
            if (!key.startsWith("/")) return;
            const command = matchedCommands.find((item) => item.keys.includes(key));
            if (!command) return;
            event.preventDefault();
            handlePickTopic(command.relatedTopicId);
          }}
          placeholder="搜功能、斜杠命令或场景词，如 /btw、/swarm、审批、建站、记忆、工作台…"
          aria-label="搜索功能、命令或场景"
          className="oc-field-control min-h-11 w-full rounded-xl border border-border-control/30 py-2 pl-10 pr-10 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:min-h-10 md:text-body"
        />
        {trimmedQuery && (
          <button
            type="button"
            onClick={resetSearch}
            aria-label="清空搜索"
            className="oc-btn-tactile absolute right-1.5 inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-faint outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:min-w-8"
          >
            <X size={15} aria-hidden />
          </button>
        )}
      </div>

      {/* 态 1：有搜索词时即时列出匹配的快捷命令与能力条目 */}
      {trimmedQuery ? (
        <section aria-label="搜索结果" className="flex min-w-0 flex-col gap-5">
          {matchedCommands.length === 0 && matchedCapabilities.length === 0 ? (
            <div className="oc-surface-card flex flex-col items-center gap-3 rounded-2xl px-6 py-10 text-center">
              <p className="text-body font-medium text-fg">
                没有找到与「{trimmedQuery}」匹配的命令或功能
              </p>
              <p className="text-meta text-muted">
                试试搜 /btw、/swarm、快捷键、审批、建站、记忆、浏览器或工作台。
              </p>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  shape="pill"
                  onClick={resetSearch}
                  className="min-h-11 sm:min-h-8"
                >
                  重置搜索
                </Button>
                {onOpenGuide && (
                  <Button
                    variant="ghost"
                    size="sm"
                    shape="pill"
                    onClick={onOpenGuide}
                    className="min-h-11 sm:min-h-8"
                  >
                    去看实战指南
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <>
              {matchedCommands.length > 0 && (
                <div className="flex flex-col gap-2.5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-section font-semibold text-fg">
                      匹配的快捷命令与快捷键
                    </h2>
                    <span className="text-caption tabular-nums text-faint">
                      {matchedCommands.length} 项
                    </span>
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {matchedCommands.map((cmd) => (
                      <button
                        key={cmd.id}
                        type="button"
                        onClick={() => handlePickTopic(cmd.relatedTopicId)}
                        className="oc-surface-card oc-surface-card-hover oc-btn-tactile flex min-h-11 min-w-0 flex-col gap-1.5 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          {cmd.keys.map((key) => (
                            <kbd
                              key={key}
                              className="oc-surface-recessed rounded-md px-2 py-0.5 font-mono text-caption font-semibold text-accent"
                            >
                              {key}
                            </kbd>
                          ))}
                          <span className="text-body font-semibold text-fg">
                            {cmd.title}
                          </span>
                        </div>
                        <p className="text-meta leading-relaxed text-muted">
                          {cmd.description}
                        </p>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {matchedCapabilities.length > 0 && (
                <div className="flex flex-col gap-2.5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-section font-semibold text-fg">匹配的功能说明</h2>
                    <span className="text-caption tabular-nums text-faint">
                      {matchedCapabilities.length} 项
                    </span>
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {matchedCapabilities.map((feature) => {
                      const id = feature.id as ProductFeatureId;
                      const topic = tutorialById(id);
                      const Icon = FEATURE_ICONS[feature.icon] ?? Sparkles;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => handlePickTopic(id)}
                          className="oc-surface-card oc-surface-card-hover oc-btn-tactile group flex min-h-11 min-w-0 items-start gap-3 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <span className="oc-icon-badge oc-icon-badge-accent size-8 shrink-0 rounded-lg">
                            <Icon size={15} strokeWidth={1.75} aria-hidden />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-body font-semibold text-fg">
                                {feature.shortTitle}
                              </span>
                              <Badge tone="neutral" size="sm">
                                {categoryLabel(feature.category)}
                              </Badge>
                            </div>
                            <p className="mt-1 line-clamp-2 text-meta text-muted">
                              {topic.outcome}
                            </p>
                          </div>
                          <ArrowRight
                            size={14}
                            aria-hidden
                            className="mt-1 shrink-0 text-faint transition-transform group-hover:translate-x-0.5"
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      ) : activeTopicId === null ? (
        /* 态 2：未搜索且未选中具体能力 -> 高频速查板 */
        <div className="flex min-w-0 flex-col gap-6">
          {/* 常用命令与快捷键卡 */}
          <section
            aria-label="常用命令与快捷键"
            className="oc-surface-card rounded-2xl p-4 sm:p-5"
          >
            <div className="flex items-center gap-2">
              <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg">
                <Terminal size={14} aria-hidden />
              </span>
              <div>
                <h2 className="text-title font-semibold text-fg">常用命令与快捷键</h2>
              </div>
            </div>
            <div className="mt-3.5 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {visibleCommands.map((cmd) => (
                <button
                  key={cmd.id}
                  type="button"
                  onClick={() => handlePickTopic(cmd.relatedTopicId)}
                  className="oc-surface-recessed oc-btn-tactile flex min-h-11 min-w-0 flex-col gap-1.5 rounded-xl p-3 text-left outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {cmd.keys.map((key) => (
                      <kbd
                        key={key}
                        className="rounded-md border border-border-control bg-surface px-2 py-0.5 font-mono text-caption font-semibold text-accent"
                      >
                        {key}
                      </kbd>
                    ))}
                  </div>
                  <div className="text-body font-semibold text-fg">{cmd.title}</div>
                  <p className="text-caption leading-relaxed text-muted">
                    {cmd.description}
                  </p>
                </button>
              ))}
            </div>
          </section>

          {/* 高频核心能力直达（8 枚真实能力 ID） */}
          <section aria-label="高频核心能力直达" className="flex min-w-0 flex-col gap-3">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-title font-semibold text-fg">高频核心能力直达</h2>
              <span className="text-caption text-faint">点击查看步骤与直达入口</span>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {visibleFeaturedTopicIds.map((id) => {
                const feature = capabilityById(id);
                const topic = tutorialById(id);
                const Icon = FEATURE_ICONS[feature.icon] ?? Sparkles;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => handlePickTopic(id)}
                    className="oc-surface-card oc-surface-card-hover oc-btn-tactile group flex min-h-11 min-w-0 flex-col gap-2 rounded-2xl p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
                        <Icon size={15} strokeWidth={1.75} aria-hidden />
                      </span>
                      <ArrowRight
                        size={14}
                        aria-hidden
                        className="text-faint transition-transform group-hover:translate-x-0.5"
                      />
                    </div>
                    <div className="text-section font-semibold text-fg">
                      {feature.shortTitle}
                    </div>
                    <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                      {topic.outcome}
                    </p>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 全部能力索引（26 项全覆盖，按分组折叠收纳） */}
          <section aria-label="全部能力索引" className="flex min-w-0 flex-col gap-3">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-title font-semibold text-fg">全部能力索引</h2>
              <span className="text-caption tabular-nums text-faint">
                共 {visibleCapabilities.length} 项能力，按分组展开查找
              </span>
            </div>
            <div className="flex flex-col gap-2">
              {groupedCapabilities.map((group) => (
                <details
                  key={group.id}
                  className="oc-surface-card group overflow-hidden rounded-2xl"
                >
                  <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 outline-none hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                    <div className="min-w-0">
                      <span className="text-section font-semibold text-fg">
                        {group.label}
                      </span>
                      <span className="ml-2 hidden text-meta text-muted sm:inline">
                        {group.description}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-caption tabular-nums text-faint">
                      <span>{group.items.length} 项</span>
                      <ChevronDown
                        size={15}
                        aria-hidden
                        className="transition-transform duration-200 group-open:rotate-180"
                      />
                    </div>
                  </summary>
                  <div className="grid gap-1.5 border-t border-border/70 p-3 sm:grid-cols-2 lg:grid-cols-3">
                    {group.items.map((item) => {
                      const id = item.id as ProductFeatureId;
                      const Icon = FEATURE_ICONS[item.icon] ?? Sparkles;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => handlePickTopic(id)}
                          className="oc-btn-tactile flex min-h-11 min-w-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left text-body font-medium text-fg outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9"
                        >
                          <span className="oc-icon-badge size-7 shrink-0 rounded-lg">
                            <Icon size={14} strokeWidth={1.75} aria-hidden />
                          </span>
                          <span className="min-w-0 flex-1 truncate">
                            {item.shortTitle}
                          </span>
                          <ArrowRight
                            size={13}
                            aria-hidden
                            className="shrink-0 text-faint"
                          />
                        </button>
                      );
                    })}
                  </div>
                </details>
              ))}
            </div>
          </section>

          {/* 底部轻入口：切换实战指南 */}
          {onOpenGuide && (
            <div className="oc-surface-recessed flex flex-col items-start justify-between gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center">
              <div className="flex items-center gap-2.5 text-meta text-muted">
                <Compass size={15} aria-hidden className="shrink-0 text-accent" />
                <span>想按具体工作场景直接拿开工指令开干？</span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                shape="pill"
                onClick={onOpenGuide}
                className="min-h-11 shrink-0 sm:min-h-8"
              >
                去看实战指南
                <ArrowRight size={14} aria-hidden />
              </Button>
            </div>
          )}
        </div>
      ) : (
        /* 态 3：选中具体能力 -> 桌面左 220px 轻目录 + 右精简操作卡 / 移动返回按钮 + 操作卡（零原生 select） */
        <div className="flex min-w-0 flex-col gap-4 lg:flex-row lg:items-start lg:gap-6">
          {/* 移动端顶部返回按钮（严禁原生 <select>） */}
          <div className="flex items-center justify-between gap-2 lg:hidden">
            <Button
              variant="secondary"
              size="sm"
              shape="pill"
              onClick={() => onSelectTopic(null)}
              className="min-h-11"
            >
              <ArrowLeft size={15} aria-hidden />
              返回速查板
            </Button>
          </div>

          {/* 桌面端左侧 220px 轻分组目录（无进度条、无打卡统计） */}
          <aside
            aria-label="能力分组目录"
            className="hidden w-[220px] shrink-0 flex-col gap-3 border-r border-border/70 pr-4 lg:flex"
          >
            <button
              type="button"
              onClick={() => onSelectTopic(null)}
              className="oc-btn-tactile inline-flex min-h-9 items-center gap-1.5 rounded-xl px-2.5 text-meta font-medium text-muted outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ArrowLeft size={14} aria-hidden />
              <span>返回速查板</span>
            </button>

            <nav aria-label="全部能力目录" className="flex flex-col gap-3.5">
              {groupedCapabilities.map((group) => (
                <div key={group.id} className="flex flex-col gap-0.5">
                  <div className="px-2.5 py-1 text-caption font-semibold text-faint">
                    {group.label}
                  </div>
                  {group.items.map((item) => {
                    const id = item.id as ProductFeatureId;
                    const active = id === activeTopicId;
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-current={active ? "page" : undefined}
                        onClick={() => onSelectTopic(id)}
                        className={cn(
                          "oc-btn-tactile flex items-center rounded-lg px-2.5 py-1.5 text-left text-meta outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          active
                            ? "bg-accent-soft font-semibold text-accent"
                            : "text-muted hover:bg-hover hover:text-fg",
                        )}
                      >
                        <span className="truncate">{item.shortTitle}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>
          </aside>

          {/* 右侧精简操作卡 */}
          <div className="min-w-0 flex-1">
            <TopicOperationCard
              key={activeTopicId}
              topicId={activeTopicId}
              stepNumber={stepNumber}
              topicVisible={topicVisible}
              onSelectTopic={onSelectTopic}
              onRunAction={onRunAction}
              actionState={actionState}
            />
          </div>
        </div>
      )}
    </div>
  );
}
