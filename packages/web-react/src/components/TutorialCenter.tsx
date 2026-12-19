import { Compass, type LucideIcon, PenLine, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ChatMessage } from "../lib/chat/model";
import {
  PRODUCT_CAPABILITIES,
  type ProductCapability,
  type ProductFeatureId,
  capabilityById,
} from "../lib/productCapabilities";
import { isTaskboardEnabled } from "../lib/taskboardFeature";
import type { TutorialActionState } from "../lib/tutorialActions";
import {
  TUTORIAL_CASES,
  type TutorialCase,
  type TutorialCaseId,
} from "../lib/tutorialCaseCatalog";
import { type TutorialTopic, tutorialById } from "../lib/tutorialCatalog";
import { markTutorialRead } from "../lib/tutorialProgress";
import { SIGNATURE_WORKS, type SignatureWork } from "../lib/tutorialSignatureWorks";
import type { AuthSession } from "../lib/types";
import { LegacyDeepLinkViews } from "./tutorials/LegacyDeepLinkViews";
import { PracticalGuideView } from "./tutorials/PracticalGuideView";
import { QuickLookupView } from "./tutorials/QuickLookupView";
import { type BlogViewRequest, CommunityBlog } from "./tutorials/blog/CommunityBlog";
import { Modal, Tabs } from "./ui";

/**
 * 教程中心 URL 页签值（向后兼容 `?panel=help&tab=` 路由协议）：
 * - `blog` → 经验分享（`blogEnabled=true` 时默认首屏）
 * - `start` / `cases` → 实战指南（`blogEnabled=false` 时默认首屏）
 * - `showcase` → 默认哨兵（`blogEnabled=true` 落经验分享，`false` 落实战指南）
 */
export type TutorialBrowseView = "showcase" | "start" | "cases" | "blog";

type PrimaryTabId = "blog" | "guide" | "lookup";
type ViewMode = PrimaryTabId | "legacy-work" | "legacy-case" | "legacy-community";

export interface TutorialCenterProps {
  open: boolean;
  topicId: ProductFeatureId | null;
  caseId?: TutorialCaseId | null;
  communityId?: string | null;
  onTopicChange: (id: ProductFeatureId) => void;
  onCaseChange?: (id: TutorialCaseId) => void;
  onShowCaseGallery?: () => void;
  onCommunityChange?: (id: string | null) => void;
  browseView?: TutorialBrowseView;
  onBrowseViewChange?: (view: TutorialBrowseView) => void;
  signatureWorkId?: SignatureWork["id"] | null;
  onSignatureWorkChange?: (id: SignatureWork["id"] | null) => void;
  /** 功能速查深链的目标步骤（`?step=`，1 起）：渲染后滚到该步并落焦点。 */
  stepIndex?: number | null;
  caseActionLabel?: string;
  onRunCase?: (item: TutorialCase) => void;
  onClose: () => void;
  actionState: (feature: ProductCapability) => TutorialActionState;
  onRunAction: (feature: ProductCapability) => void;
  auth?: AuthSession | null;
  userId?: string | null;
  onRequireLogin?: () => void;
  activeSessionId?: string | null;
  sessionMessages?: ChatMessage[];
  sending?: boolean;
  sessionTitle?: string;
  sessionProjectId?: string | null;
  /** 「经验分享」页签开关（由 /api/public/config 的 feature_community_blog 传入）。 */
  blogEnabled?: boolean;
  /** 任务面板功能开关（商业版构建 VITE_TASKBOARD_ENABLED=0 为 false）。 */
  taskboardEnabled?: boolean;
  sessionGoalsEnabled?: boolean;
  /** 对话内经验分享卡请求打开「我的投稿」或带草稿的编辑器。 */
  blogRequest?: BlogViewRequest | null;
}

function normalizeSearch(value: string): string {
  return value.trim().toLocaleLowerCase("zh-CN").replace(/\s+/g, " ");
}

export function tutorialMatches(feature: ProductCapability, query: string): boolean {
  const q = normalizeSearch(query);
  if (!q) return true;
  const topic = tutorialById(feature.id as ProductFeatureId);
  const haystack = normalizeSearch(
    [
      feature.title,
      feature.shortTitle,
      ...feature.aliases,
      topic.intro,
      topic.outcome,
      ...topic.scenarios,
      ...topic.steps.flatMap((step) => [step.title, step.body]),
    ].join(" "),
  );
  return q.split(" ").every((term) => haystack.includes(term));
}

export function tutorialCaseMatches(item: TutorialCase, query: string): boolean {
  const q = normalizeSearch(query);
  if (!q) return true;
  const haystack = normalizeSearch(
    [
      item.title,
      item.summary,
      item.audience,
      item.outcome,
      item.suggestion.agentName,
      item.suggestion.agentId,
      item.suggestion.modelId,
      item.suggestion.modelGuidance,
      ...item.requirements,
      ...item.sources.flatMap((source) => [source.title, source.usageNote]),
      ...item.inputMaterials.flatMap((input) => [input.title, input.description]),
      ...item.stages.flatMap((stage) => [
        stage.title,
        stage.input,
        stage.operation,
        stage.output,
        ...stage.visibleProcess,
        ...stage.acceptance,
      ]),
      ...item.artifacts.flatMap((artifact) => [artifact.title, artifact.description, artifact.format]),
      ...item.checks.flatMap((check) => [check.title, check.method, check.passCriterion]),
    ].join(" "),
  );
  return q.split(" ").every((term) => haystack.includes(term));
}

export function TutorialCenter({
  open,
  topicId,
  caseId = null,
  communityId = null,
  onTopicChange,
  onShowCaseGallery = () => {},
  onCommunityChange = () => {},
  caseActionLabel,
  onRunCase,
  onClose,
  actionState,
  onRunAction,
  auth = null,
  userId = null,
  onRequireLogin,
  activeSessionId = null,
  sessionMessages = [],
  sending = false,
  sessionTitle = "",
  sessionProjectId = null,
  browseView: browseViewProp,
  onBrowseViewChange,
  signatureWorkId: signatureWorkIdProp,
  onSignatureWorkChange,
  stepIndex = null,
  blogEnabled = true,
  taskboardEnabled = isTaskboardEnabled(),
  sessionGoalsEnabled = true,
  blogRequest = null,
}: TutorialCenterProps) {
  const [browseViewState, setBrowseViewState] = useState<TutorialBrowseView>("showcase");
  const [signatureWorkIdState, setSignatureWorkIdState] = useState<SignatureWork["id"] | null>(null);
  const [lookupOpen, setLookupOpen] = useState(false);
  const [dismissedTopicId, setDismissedTopicId] = useState<ProductFeatureId | null>(null);

  const detailRef = useRef<HTMLElement>(null);
  const prevBrowseViewProp = useRef(browseViewProp);
  const lastBlogRequestNonce = useRef(blogRequest?.nonce ?? 0);

  const requestedView = browseViewProp ?? browseViewState;
  const setBrowseView = (view: TutorialBrowseView) => {
    if (browseViewProp === undefined) setBrowseViewState(view);
    onBrowseViewChange?.(view);
  };

  const signatureWorkId =
    signatureWorkIdProp === undefined ? signatureWorkIdState : signatureWorkIdProp;
  const setSignatureWorkId = (id: SignatureWork["id"] | null) => {
    if (signatureWorkIdProp === undefined) setSignatureWorkIdState(id);
    onSignatureWorkChange?.(id);
  };

  const signatureWork = signatureWorkId
    ? SIGNATURE_WORKS.find((work) => work.id === signatureWorkId) ?? null
    : null;
  const effectiveTopicId =
    topicId &&
    topicId !== dismissedTopicId &&
    (taskboardEnabled || topicId !== "taskboard") &&
    (sessionGoalsEnabled || topicId !== "session-goal")
      ? topicId
      : null;
  // 请求的是 blog 页签时 communityId 是经验分享文章 id，即使 blogEnabled 暂未就绪也不得误入旧教程工作室。
  const isLegacyCommunity = Boolean(communityId && requestedView !== "blog");

  const mode: ViewMode = isLegacyCommunity
    ? "legacy-community"
    : signatureWork
      ? "legacy-work"
      : caseId
        ? "legacy-case"
        : effectiveTopicId || lookupOpen
          ? "lookup"
          : requestedView === "start" || requestedView === "cases"
            ? "guide"
            : blogEnabled
              ? "blog"
              : "guide";

  const previousTopic = useRef(topicId);
  useEffect(() => {
    if (previousTopic.current !== topicId) setDismissedTopicId(null);
    previousTopic.current = topicId;
  }, [topicId]);

  useEffect(() => {
    if (prevBrowseViewProp.current !== browseViewProp) {
      prevBrowseViewProp.current = browseViewProp;
      setLookupOpen(false);
    }
  }, [browseViewProp]);

  useEffect(() => {
    if (!blogRequest || blogRequest.nonce === lastBlogRequestNonce.current) return;
    lastBlogRequestNonce.current = blogRequest.nonce;
    setLookupOpen(false);
  }, [blogRequest]);

  useEffect(() => {
    if (!open) {
      setBrowseViewState("showcase");
      setSignatureWorkIdState(null);
      setLookupOpen(false);
      setDismissedTopicId(null);
      return;
    }
    if (!effectiveTopicId) return;
    const timer = window.setTimeout(() => {
      markTutorialRead(effectiveTopicId);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [open, effectiveTopicId]);

  const detailKey = JSON.stringify([mode, caseId, effectiveTopicId, communityId, signatureWorkId, stepIndex]);
  const scrolledDetail = useRef<string | null>(null);
  // 切视图 / 切篇回到顶部；带 `?step=` 深链打开功能速查时把目标步骤滚入视口并落焦点。
  useEffect(() => {
    const container = detailRef.current;
    if (!container) return;
    if (scrolledDetail.current === detailKey) return;
    const target =
      mode === "lookup" && effectiveTopicId && stepIndex
        ? container.querySelector<HTMLElement>(`[data-tutorial-step="${stepIndex}"]`)
        : null;
    if (!target) {
      scrolledDetail.current = detailKey;
      container.scrollTop = 0;
      return;
    }
    const timer = window.setTimeout(() => {
      scrolledDetail.current = detailKey;
      target.scrollIntoView({ block: "start" });
      target.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [mode, detailKey, effectiveTopicId, stepIndex]);

  const showBlog = () => {
    setLookupOpen(false);
    setDismissedTopicId(topicId);
    setSignatureWorkId(null);
    setBrowseView("blog");
    onCommunityChange(null);
    onShowCaseGallery();
  };

  const showGuide = () => {
    setLookupOpen(false);
    setDismissedTopicId(topicId);
    setSignatureWorkId(null);
    setBrowseView("start");
    onCommunityChange(null);
    onShowCaseGallery();
  };

  const showLookup = () => {
    setLookupOpen(true);
    setDismissedTopicId(topicId);
    setSignatureWorkId(null);
    onCommunityChange(null);
    onShowCaseGallery();
  };

  const handleSelectTopic = (nextTopicId: ProductFeatureId | null) => {
    setLookupOpen(true);
    setSignatureWorkId(null);
    if (nextTopicId === null) {
      setDismissedTopicId(topicId);
      onShowCaseGallery();
      return;
    }
    setDismissedTopicId(null);
    onCommunityChange(null);
    onTopicChange(nextTopicId);
  };

  const exitLegacyView = () => {
    setLookupOpen(false);
    setSignatureWorkId(null);
    onCommunityChange(null);
    onShowCaseGallery();
    setBrowseView(blogEnabled ? "blog" : "start");
  };

  const handleTryScenario = (scenario: { id: string; title: string; prompt: string }) => {
    if (!onRunCase) return;
    const baseCase = TUTORIAL_CASES[0];
    onRunCase({
      ...baseCase,
      title: scenario.title,
      starterPrompt: scenario.prompt,
    });
  };

  const handleRunTopicAction = (topic: TutorialTopic) => {
    onRunAction(capabilityById(topic.featureId));
  };

  const getTopicActionState = (topic: TutorialTopic) => {
    const cta = actionState(capabilityById(topic.featureId));
    return {
      available: cta.enabled,
      label: cta.label,
      reason: cta.disabledReason,
    };
  };

  const tabs: Array<{ id: PrimaryTabId; label: string; icon: LucideIcon; onSelect: () => void }> = [
    ...(blogEnabled ? [{ id: "blog" as const, label: "经验分享", icon: PenLine, onSelect: showBlog }] : []),
    { id: "guide", label: "实战指南", icon: Compass, onSelect: showGuide },
    { id: "lookup", label: "功能速查", icon: Search, onSelect: showLookup },
  ];

  const activeTab: PrimaryTabId | null =
    mode === "blog" || mode === "guide" || mode === "lookup" ? mode : null;

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      mobile="fullscreen"
      size="xl"
      title="帮助与经验"
      toolbar={
        <Tabs
          variant="underline"
          size="md"
          bordered={false}
          aria-label="帮助与经验导航"
          value={activeTab ?? ""}
          onValueChange={(next) => {
            tabs.find((t) => t.id === next)?.onSelect();
          }}
          items={tabs.map((tab) => {
            const Icon = tab.icon;
            return {
              value: tab.id,
              label: (
                <>
                  <Icon size={14} strokeWidth={1.75} aria-hidden className="hidden sm:inline-block" />
                  <span>{tab.label}</span>
                </>
              ),
            };
          })}
          className="-mb-3 px-1"
        />
      }
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        const step =
          mode === "lookup" && effectiveTopicId && stepIndex
            ? detailRef.current?.querySelector<HTMLElement>(
                `[data-tutorial-step="${stepIndex}"]`,
              )
            : null;
        if (step) {
          step.scrollIntoView({ block: "start" });
          step.focus({ preventScroll: true });
          return;
        }
        (event.currentTarget as HTMLElement | null)?.focus();
      }}
      className="tutorial-shell z-(--z-modal) bg-surface md:h-[min(92dvh,940px)] md:max-w-[min(1200px,calc(100vw-2rem))]"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden bg-bg p-0"
    >
      {/* relative: 让 main 成为所有 absolute 后代（含 sr-only 节点）的包含块，避免撑出 Modal 隐藏溢出。 */}
      <main ref={detailRef} className="tutorial-detail relative min-h-0 flex-1 overflow-y-auto bg-bg">
        {mode === "blog" ? (
          <CommunityBlog
            auth={auth}
            userId={userId}
            onRequireLogin={onRequireLogin}
            detailId={communityId}
            onDetailIdChange={onCommunityChange}
            request={blogRequest}
          />
        ) : mode === "guide" ? (
          <PracticalGuideView
            authenticated={caseActionLabel !== "登录后试用"}
            taskboardEnabled={taskboardEnabled}
            onTryScenario={handleTryScenario}
            onOpenTopic={(id) => handleSelectTopic(id)}
            onOpenQuickLookup={showLookup}
          />
        ) : mode === "lookup" ? (
          <QuickLookupView
            topicId={effectiveTopicId}
            stepNumber={stepIndex}
            sessionGoalsEnabled={sessionGoalsEnabled}
            taskboardEnabled={taskboardEnabled}
            onSelectTopic={handleSelectTopic}
            onRunAction={handleRunTopicAction}
            actionState={getTopicActionState}
            onOpenGuide={showGuide}
          />
        ) : mode === "legacy-work" && signatureWork ? (
          <LegacyDeepLinkViews
            kind="work"
            work={signatureWork}
            onBack={exitLegacyView}
            onRunCase={onRunCase}
            caseActionLabel={caseActionLabel}
          />
        ) : mode === "legacy-case" && caseId ? (
          <LegacyDeepLinkViews
            kind="case"
            caseId={caseId}
            onBack={exitLegacyView}
            onRunCase={onRunCase}
            caseActionLabel={caseActionLabel}
          />
        ) : mode === "legacy-community" && communityId ? (
          <LegacyDeepLinkViews
            kind="community"
            communityId={communityId}
            auth={auth}
            onRequireLogin={onRequireLogin}
            activeSessionId={activeSessionId}
            sessionMessages={sessionMessages}
            sending={sending}
            sessionTitle={sessionTitle}
            sessionProjectId={sessionProjectId}
            onCommunityChange={onCommunityChange}
          />
        ) : null}
      </main>
    </Modal>
  );
}

export const DEFAULT_TUTORIAL_TOPIC = PRODUCT_CAPABILITIES.chatBasics.id;
