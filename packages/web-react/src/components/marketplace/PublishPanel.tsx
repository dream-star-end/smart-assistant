import { ChevronRight, Plug, Sparkles, Upload } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { type MyPublishDraftDetail, expertLocalApi } from "../../lib/expertLocalApi";
import { publishDraftStorageKey } from "../../lib/marketplace";
import type {
  AuthSession,
  MarketplaceCapabilityRef,
  MarketplaceDetail,
  MarketplaceMyPublish,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, StatusPill, useConfirm } from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";
import { MyPublishesView } from "./publish/MyPublishesView";
import { PublishFormWorkspace } from "./publish/PublishFormWorkspace";
import {
  type AgentDraft,
  type ConnectorDraft,
  INTERACTION_FLAGS,
  KIND_CARDS,
  NO_INTERACTION_FLAGS,
  type PublishKind,
  type PublishView,
  type RefillNotice,
  type SkillDraft,
  type SubmittedSnapshot,
  bumpPatch,
  emptyAgentDraft,
  emptyConnectorDraft,
  emptySkillDraft,
  publishKindOf,
  scrollIntoViewSafe,
  useDraft,
} from "./publish/types";

type RefillDetailSource = Pick<
  MyPublishDraftDetail | MarketplaceDetail,
  | "slug"
  | "name"
  | "description"
  | "tags"
  | "rawArtifact"
  | "rawSkillMd"
  | "manifest"
  | "rawBundle"
  | "benchmark"
  | "category"
  | "useCases"
  | "outcomeExamples"
  | "humanMd"
>;

function parseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore non-JSON rawArtifact */
    }
  }
  return {};
}

function buildHumanMetaFromDetail(detail: RefillDetailSource) {
  const useCases = Array.isArray(detail.useCases)
    ? detail.useCases.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
  const outcomeExamples = Array.isArray(detail.outcomeExamples)
    ? detail.outcomeExamples.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
  return {
    category: typeof detail.category === "string" ? detail.category : "",
    useCases: useCases.length > 0 ? useCases : [""],
    outcomeExamples,
    humanMd: typeof detail.humanMd === "string" ? detail.humanMd : "",
  };
}

function buildAgentDraftFromDetail(
  detail: RefillDetailSource,
  row: MarketplaceMyPublish,
  version: string,
): AgentDraft {
  const manifest = parseObject(detail.manifest ?? detail.rawArtifact);
  const rawCaps = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
  const capabilityDeps: MarketplaceCapabilityRef[] =
    rawCaps.length > 0
      ? rawCaps
          .filter(
            (item): item is { kind: "skill" | "plugin"; slug: string; optional?: boolean } =>
              Boolean(
                item &&
                  typeof item === "object" &&
                  ((item as { kind?: unknown }).kind === "skill" ||
                    (item as { kind?: unknown }).kind === "plugin") &&
                  typeof (item as { slug?: unknown }).slug === "string" &&
                  Boolean((item as { slug: string }).slug.trim()),
              ),
          )
          .map((item) => ({
            kind: item.kind,
            slug: item.slug.trim(),
            optional: Boolean(item.optional),
          }))
      : Array.isArray(manifest.skillDeps)
        ? manifest.skillDeps
            .filter((s): s is string => typeof s === "string" && Boolean(s.trim()))
            .map((slug) => ({ kind: "skill" as const, slug: slug.trim(), optional: false }))
        : [];
  const toolsets = Array.isArray(manifest.toolsets)
    ? manifest.toolsets.filter((t): t is string => typeof t === "string" && Boolean(t.trim()))
    : [];
  const tags = Array.isArray(detail.tags)
    ? detail.tags
    : Array.isArray(manifest.tags)
      ? manifest.tags.filter((t): t is string => typeof t === "string")
      : [];
  return {
    ...emptyAgentDraft(),
    name: detail.name || row.name,
    slug: detail.slug || row.slug,
    slugTouched: true,
    version,
    tags: tags.join(", "),
    description:
      detail.description ||
      (typeof manifest.description === "string" ? manifest.description : ""),
    avatarEmoji:
      typeof manifest.avatarEmoji === "string" && manifest.avatarEmoji.trim()
        ? manifest.avatarEmoji.trim()
        : "🤖",
    model:
      typeof manifest.model === "string" && manifest.model.trim()
        ? manifest.model.trim()
        : "auto",
    toolsets: toolsets.length > 0 ? toolsets : ["core"],
    capabilityDeps,
    persona: typeof manifest.persona === "string" ? manifest.persona : "",
    meta: buildHumanMetaFromDetail(detail),
  };
}

function buildSkillDraftFromDetail(
  detail: RefillDetailSource,
  row: MarketplaceMyPublish,
  version: string,
): SkillDraft {
  const files =
    detail.rawBundle && typeof detail.rawBundle === "object"
      ? Object.entries(detail.rawBundle)
          .filter((entry): entry is [string, string] => typeof entry[1] === "string")
          .map(([path, content]) => ({ path, content }))
      : [];
  return {
    ...emptySkillDraft(),
    name: detail.name || row.name,
    slug: detail.slug || row.slug,
    slugTouched: true,
    version,
    tags: Array.isArray(detail.tags) ? detail.tags.join(", ") : "",
    description: detail.description || "",
    body: detail.rawSkillMd ?? detail.rawArtifact ?? "",
    files,
    benchmark: detail.benchmark ?? null,
    meta: buildHumanMetaFromDetail(detail),
  };
}

function buildConnectorDraftFromDetail(
  detail: RefillDetailSource,
  version: string,
): ConnectorDraft {
  const artifactObj = parseObject(detail.rawArtifact);
  const manifestObj = parseObject(detail.manifest);
  const specObj =
    artifactObj.spec && typeof artifactObj.spec === "object"
      ? artifactObj.spec
      : Object.keys(artifactObj).length > 0
        ? artifactObj
        : null;
  const decisionObj =
    manifestObj.securityDecision && typeof manifestObj.securityDecision === "object"
      ? manifestObj.securityDecision
      : Object.keys(manifestObj).length > 0
        ? manifestObj
        : null;
  return {
    ...emptyConnectorDraft(),
    version,
    tags: Array.isArray(detail.tags) && detail.tags.length > 0 ? detail.tags.join(", ") : "插件",
    specJson: specObj ? JSON.stringify(specObj, null, 2) : "",
    decisionJson: decisionObj ? JSON.stringify(decisionObj, null, 2) : "",
    meta: buildHumanMetaFromDetail(detail),
  };
}

/**
 * 能力市场发布工坊：
 * - 顶栏清爽切换「发布新能力」与「我的发布 (N)」，创作与投稿追踪互不干扰；
 * - 顶部 3 张哑光能力类型卡（技能 / 专家 / 插件），切换 100% 保留三份独立持久化草稿；
 * - 3 步渐进引导 + 右侧实时市场卡片预览与就绪清单，点击缺项直达对应步骤与字段。
 */
export function PublishPanel({
  auth,
  initialKind = "skill",
  onCreateInChat,
  publishes = null,
  publishesLoading = false,
  publishesError = null,
  onRefreshPublishes = () => {},
  onMutePublishTransition = () => {},
  onDirtyChange,
}: {
  auth: AuthSession;
  /** 入口预选的发布类型（例如从专家页打开传入 "agent"、从插件页传入 "connector"）。 */
  initialKind?: PublishKind;
  /** 「在对话中创建」：AI 引导式创建，表单为手动精修模式。 */
  onCreateInChat?: (kind: "skill" | "agent" | "connector") => void;
  /** 市场顶层持有，确保切到发现/已安装时仍可继续追踪审核状态。 */
  publishes?: MarketplaceMyPublish[] | null;
  publishesLoading?: boolean;
  publishesError?: string | null;
  onRefreshPublishes?: () => void;
  onMutePublishTransition?: (versionId: string, muted: boolean) => void;
  /** 三份草稿任一有未提交内容时为 true —— 市场壳据此在关弹窗时提示「草稿已暂存」。 */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [view, setView] = useState<PublishView>("create");
  const [kind, setKind] = useState<PublishKind>(initialKind);
  useEffect(() => {
    setKind(initialKind);
  }, [initialKind]);
  const skill = useDraft(emptySkillDraft, INTERACTION_FLAGS, publishDraftStorageKey("skill"));
  const agent = useDraft(emptyAgentDraft, INTERACTION_FLAGS, publishDraftStorageKey("agent"));
  const connector = useDraft(
    emptyConnectorDraft,
    NO_INTERACTION_FLAGS,
    publishDraftStorageKey("connector"),
  );
  const anyDirty = skill.isDirty() || agent.isDirty() || connector.isDirty();

  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);

  const current = kind === "skill" ? skill : kind === "agent" ? agent : connector;
  const [refill, setRefill] = useState<RefillNotice | null>(null);
  const [refillNonce, setRefillNonce] = useState(0);
  const submittedRef = useRef<SubmittedSnapshot[]>([]);
  const formRef = useRef<HTMLDivElement>(null);
  const [confirmDialog, confirmEl] = useConfirm();

  const rememberSubmitted = useCallback((snap: SubmittedSnapshot) => {
    submittedRef.current = [...submittedRef.current.filter((s) => s.kind !== snap.kind), snap];
  }, []);

  const viewProgress = useCallback(() => {
    setView("mine");
  }, []);

  const refillFromPublish = useCallback(
    async (r: MarketplaceMyPublish, mode: "refill" | "new-version" = "refill") => {
      const target = publishKindOf(r);
      const dirty =
        target === "skill"
          ? skill.isDirty()
          : target === "agent"
            ? agent.isDirty()
            : connector.isDirty();
      if (dirty) {
        const go = await confirmDialog({
          title: "用这次提交的内容覆盖当前表单？",
          body: "当前表单里已填写的内容会被替换，不可撤销。",
          confirmText: "覆盖并继续修改",
          danger: true,
        });
        if (!go) return;
      }
      const snap = submittedRef.current.find((s) => s.kind === target && s.slug === r.slug);
      const version = bumpPatch(r.version);
      let restored = false;
      if (snap && snap.kind === "skill") {
        skill.set({ ...snap.draft, version });
        restored = true;
      } else if (snap && snap.kind === "agent") {
        agent.set({ ...snap.draft, version });
        restored = true;
      } else if (snap && snap.kind === "connector") {
        connector.set({ ...snap.draft, version });
        restored = true;
      } else {
        let remoteDetail: RefillDetailSource | null = null;
        try {
          remoteDetail = await expertLocalApi.getMyPublishDraft(auth, r.versionId);
        } catch {
          if (r.status === "approved" && r.listingState === "active") {
            remoteDetail = await api.getMarketplaceDetail(auth, r.slug).catch(() => null);
          }
        }
        if (remoteDetail) {
          if (target === "skill") {
            skill.set(buildSkillDraftFromDetail(remoteDetail, r, version));
          } else if (target === "agent") {
            agent.set(buildAgentDraftFromDetail(remoteDetail, r, version));
          } else {
            connector.set(buildConnectorDraftFromDetail(remoteDetail, version));
          }
          restored = true;
        } else if (target === "skill") {
          skill.set({
            ...emptySkillDraft(),
            name: r.name,
            slug: r.slug,
            slugTouched: true,
            version,
          });
        } else if (target === "agent") {
          agent.set({
            ...emptyAgentDraft(),
            name: r.name,
            slug: r.slug,
            slugTouched: true,
            version,
          });
        } else {
          connector.set({ ...emptyConnectorDraft(), version });
        }
      }
      setKind(target);
      setView("create");
      setRefillNonce((n) => n + 1);
      setRefill({
        kind: target,
        name: r.name,
        note: mode === "refill" ? (r.reviewNote ?? null) : null,
        restored,
        mode,
      });
    },
    [agent, auth, confirmDialog, connector, skill],
  );

  useEffect(() => {
    if (refill && view === "create") scrollIntoViewSafe(formRef.current, "start");
  }, [refill, view]);

  const publishCount = publishes?.length ?? 0;
  const pendingCount = publishes?.filter((r) => r.status === "pending").length ?? 0;
  const rejectedCount = publishes?.filter((r) => r.status === "rejected").length ?? 0;

  return (
    <div className="marketplace-publish mx-auto flex w-full min-w-0 max-w-[1160px] flex-col gap-5 px-4 py-5 sm:px-6">
      {confirmEl}

      {/* 顶部工坊标题 + 双视图切换头 */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl"
          >
            <Upload size={17} strokeWidth={1.85} />
          </span>
          <div className="min-w-0">
            <h2 className="text-title font-semibold tracking-tight text-fg">能力发布工坊</h2>
            <p className="mt-0.5 text-meta text-muted">
              将你打磨好的技能、专家或插件上架到能力市场，实时预览展示效果。
            </p>
          </div>
        </div>

        <div
          role="tablist"
          aria-label="发布视图切换"
          className="oc-surface-recessed inline-flex max-w-full items-center gap-1 rounded-xl p-1"
        >
          <button
            type="button"
            role="tab"
            id="publish-view-tab-create"
            aria-selected={view === "create"}
            aria-controls={view === "create" ? "publish-view-panel-create" : undefined}
            onClick={() => setView("create")}
            className={cn(
              "inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-meta font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
              view === "create"
                ? "oc-segmented-thumb text-fg"
                : "text-muted hover:text-fg",
            )}
          >
            发布新能力
          </button>
          <button
            type="button"
            role="tab"
            id="publish-view-tab-mine"
            aria-selected={view === "mine"}
            aria-controls={view === "mine" ? "publish-view-panel-mine" : undefined}
            onClick={() => setView("mine")}
            className={cn(
              "inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-meta font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
              view === "mine"
                ? "oc-segmented-thumb text-fg"
                : "text-muted hover:text-fg",
            )}
          >
            <span>我的发布</span>
            <span className="font-mono text-caption tabular-nums text-faint">({publishCount})</span>
            {rejectedCount > 0 ? (
              <StatusPill variant="dot" tone="failed" label={`${rejectedCount} 项未通过`} />
            ) : pendingCount > 0 ? (
              <StatusPill variant="dot" tone="attention" label={`${pendingCount} 项审核中`} />
            ) : null}
          </button>
        </div>
      </header>

      {view === "mine" ? (
        <div
          id="publish-view-panel-mine"
          role="tabpanel"
          aria-labelledby="publish-view-tab-mine"
        >
          <MyPublishesView
            auth={auth}
            rows={publishes}
            loading={publishesLoading}
            error={publishesError}
            onRefresh={onRefreshPublishes}
            onMuteTransition={onMutePublishTransition}
            onRefill={refillFromPublish}
            onStartCreate={() => setView("create")}
          />
        </div>
      ) : (
        <div
          id="publish-view-panel-create"
          role="tabpanel"
          aria-labelledby="publish-view-tab-create"
          className="flex flex-col gap-4"
        >
          {/* 顶部能力类型 3 张哑光精工卡 */}
          <div
            role="tablist"
            aria-label="发布类型"
            className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
          >
            {KIND_CARDS.map((card) => {
              const active = kind === card.value;
              const badgeClass =
                card.value === "skill"
                  ? active
                    ? "oc-icon-badge oc-icon-badge-accent"
                    : "oc-icon-badge"
                  : card.value === "agent"
                    ? active
                      ? "oc-icon-badge oc-icon-badge-accent"
                      : "oc-icon-badge"
                    : active
                      ? "oc-icon-badge oc-icon-badge-info"
                      : "oc-icon-badge";

              return (
                <button
                  key={card.value}
                  type="button"
                  role="tab"
                  id={`publish-kind-tab-${card.value}`}
                  aria-selected={active}
                  aria-controls={active ? `publish-kind-panel-${card.value}` : undefined}
                  aria-label={card.tabLabel}
                  onClick={() => setKind(card.value)}
                  className={cn(
                    "oc-surface-card oc-btn-tactile flex min-h-11 items-start gap-3 rounded-xl p-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "border-accent/45 bg-accent-soft/35"
                      : "hover:border-border-strong hover:bg-hover/40",
                  )}
                >
                  <span aria-hidden="true" className={cn(badgeClass, "size-9 shrink-0 rounded-lg")}>
                    {card.value === "skill" ? (
                      <AtelierIcon name="skills" size={17} />
                    ) : card.value === "agent" ? (
                      <AtelierIcon name="agent" size={17} />
                    ) : (
                      <Plug size={16} strokeWidth={1.85} />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-1.5">
                      <span className="text-section font-semibold tracking-tight text-fg">
                        {card.title}
                      </span>
                      <span className="font-mono text-caption text-faint">{card.en}</span>
                    </span>
                    <span className="mt-0.5 block text-caption leading-relaxed text-muted">
                      {card.blurb}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {/* 对话中 AI 引导创建快捷入口 */}
          {onCreateInChat && (
            <button
              type="button"
              onClick={() => onCreateInChat(kind)}
              className="oc-surface-card oc-surface-card-hover group flex min-h-11 w-full items-center gap-3 rounded-xl border-accent/30 bg-accent-soft/25 px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                aria-hidden="true"
                className="oc-icon-badge oc-icon-badge-accent size-8 shrink-0 rounded-lg"
              >
                <Sparkles size={15} strokeWidth={1.85} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-meta font-semibold tracking-tight text-fg">
                  在对话中创建
                  {kind === "skill" ? "技能" : kind === "agent" ? "专家" : "插件"}（AI 协作起草）
                </span>
                <span className="mt-0.5 block text-caption text-muted">
                  回答几个问题，由 AI 自动起草
                  {kind === "skill"
                    ? "技能正文与评测用例"
                    : kind === "agent"
                      ? "人设配置并准备发布"
                      : "技术声明与安全决策"}
                  ，无需了解格式规范。
                </span>
              </span>
              <ChevronRight
                size={15}
                strokeWidth={1.85}
                aria-hidden="true"
                className="shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-accent"
              />
            </button>
          )}

          <div
            ref={formRef}
            id={`publish-kind-panel-${kind}`}
            role="tabpanel"
            aria-labelledby={`publish-kind-tab-${kind}`}
            className="flex flex-col gap-4"
          >
            {current.restored && current.isDirty() && (
              <Alert
                tone="info"
                density="compact"
                title="已恢复上次未提交的草稿"
                action={
                  <Button size="sm" variant="secondary" onClick={() => current.reset()}>
                    丢弃草稿
                  </Button>
                }
              >
                这是你上次没提交就离开时填写的内容，可以继续编辑；不需要也可以一键丢弃。
              </Alert>
            )}

            {refill && refill.kind === kind && (
              <Alert
                tone={refill.mode === "new-version" ? "info" : "warning"}
                density="compact"
                title={
                  refill.mode === "new-version"
                    ? `发布「${refill.name}」的新版本`
                    : `修正后重新提交「${refill.name}」`
                }
                onDismiss={() => setRefill(null)}
              >
                {refill.mode === "new-version"
                  ? refill.restored
                    ? "已载入上次发布的完整配置并将版本号递增 +1，按需调整后即可提交审核。"
                    : "已自动填充名称、标识并将版本号递增 +1，完善更新内容后即可提交审核。"
                  : refill.note
                    ? `上次未通过的理由：${refill.note}`
                    : "上次提交未通过，请按提示修改后重新提交。"}
                {refill.mode !== "new-version" && (
                  <span className="mt-1 block text-caption text-muted">
                    {refill.restored
                      ? "已载入你上次提交的全部内容，版本号已自动 +1。"
                      : "已回填名称、标识并将版本号 +1；正文内容需重新填写。"}
                  </span>
                )}
              </Alert>
            )}

            <PublishFormWorkspace
              auth={auth}
              kind={kind}
              skill={skill}
              agent={agent}
              connector={connector}
              refillNonce={refillNonce}
              onPublished={onRefreshPublishes}
              onSubmitted={rememberSubmitted}
              onViewProgress={viewProgress}
            />
          </div>
        </div>
      )}
    </div>
  );
}
