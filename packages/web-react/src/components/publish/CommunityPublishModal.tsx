import { AlertTriangle, ChevronDown, Send } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { api } from "../../lib/api";
import { buildPluginAiPrompt } from "../../lib/chatCreateTemplates";
import { type LocalAgentRecord, expertLocalApi } from "../../lib/expertLocalApi";
import type {
  AuthSession,
  MarketplaceKind,
  MarketplaceMyPublish,
  MarketplacePublishResult,
  MarketplaceRiskFlag,
  PublicModel,
} from "../../lib/types";
import { friendlyRiskFlags } from "../../lib/riskFlags";
import {
  Alert,
  Badge,
  Button,
  Field,
  Select,
  type SelectOption,
  Sheet,
  Spinner,
  useConfirm,
  useToast,
} from "../ui";
import {
  AgentPublishSection,
  CommonStorefrontFields,
  ConnectorPublishBanner,
  ConnectorPublishSection,
  PublishOptionalStorefrontSection,
  PublishReceiptPanel,
  PublishRiskFlagsPanel,
  SkillPublishSection,
  parseJsonObject,
} from "./CommunityPublishFormParts";
import {
  type PublishAgentPreset,
  type PublishConnectorPreset,
  type PublishFormState,
  type PublishSkillPreset,
  buildPresetFormState,
  createEmptyFormState,
  draftToFormPatch,
  resolveAutoPublishSlug,
  validateAndBuildPublishPayload,
} from "./publishFormState";
import {
  CONNECTOR_SPEC_TEMPLATE,
  PUBLISH_KIND_META,
  extractPublishErrorDetail,
  normalizePublishSlug,
  parseLineList,
  suggestNextVersionForSlug,
} from "./publishHelpers";

export type { PublishAgentPreset, PublishConnectorPreset, PublishSkillPreset };

function serializePublishDraft(f: PublishFormState): string {
  return JSON.stringify({
    name: f.name,
    slug: f.slug,
    version: f.version,
    description: f.description,
    tagsText: f.tagsText,
    category: f.category,
    useCasesText: f.useCasesText,
    outcomeExamplesText: f.outcomeExamplesText,
    humanMd: f.humanMd,
    model: f.model,
    toolsets: f.toolsets,
    persona: f.persona,
    displayName: f.displayName,
    avatarEmoji: f.avatarEmoji,
    greeting: f.greeting,
    skillDepsText: f.skillDepsText,
    skillBody: f.skillBody,
    specText: f.specText,
    securityDecisionText: f.securityDecisionText,
  });
}

export interface CommunityPublishModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  kind: MarketplaceKind;
  initialAgent?: PublishAgentPreset | null;
  privateAgents?: readonly LocalAgentRecord[];
  initialSkill?: PublishSkillPreset | null;
  localSkills?: ReadonlyArray<{ name: string; description?: string; writable?: boolean }>;
  initialConnector?: PublishConnectorPreset | null;
  revisionOf?: MarketplaceMyPublish | null;
  existingPublishes?: readonly MarketplaceMyPublish[];
  onAskInChat?: (text: string) => void;
  onOpenApiImport?: () => void;
  onPublished?: (result: MarketplacePublishResult) => void;
}

/**
 * 统一右侧滑出式社区发布面板，支持专家（agent）、技能（skill）与连接器插件（connector）三类发布与版本修订。
 */
export function CommunityPublishModal({
  open,
  onOpenChange,
  auth,
  kind,
  initialAgent = null,
  privateAgents,
  initialSkill = null,
  localSkills,
  initialConnector = null,
  revisionOf = null,
  existingPublishes,
  onAskInChat,
  onOpenApiImport,
  onPublished,
}: CommunityPublishModalProps) {
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const kindMeta = PUBLISH_KIND_META[kind];

  const [form, setForm] = useState<PublishFormState>(createEmptyFormState);
  const [baselineSnapshot, setBaselineSnapshot] = useState<string>(() =>
    serializePublishDraft(createEmptyFormState()),
  );
  const userEditedRef = useRef(false);
  const [manualConnectorOpen, setManualConnectorOpen] = useState(
    () => Boolean(revisionOf || initialConnector),
  );
  const [models, setModels] = useState<PublicModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [hydrating, setHydrating] = useState(false);
  const [hydrateError, setHydrateError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [riskFlags, setRiskFlags] = useState<MarketplaceRiskFlag[]>([]);
  const [fieldErrors, setFieldErrors] = useState<string[]>([]);
  const [receipt, setReceipt] = useState<MarketplacePublishResult | null>(null);

  const patchForm = useCallback((patch: Partial<PublishFormState>) => {
    userEditedRef.current = true;
    setForm((prev) => ({ ...prev, ...patch }));
  }, []);

  const hydratePatchForm = useCallback((patch: Partial<PublishFormState>) => {
    setForm((prev) => {
      const next = { ...prev, ...patch };
      if (!userEditedRef.current) {
        setBaselineSnapshot(serializePublishDraft(next));
      }
      return next;
    });
  }, []);

  const resetFeedback = useCallback(() => {
    setSubmitError(null);
    setRiskFlags([]);
    setFieldErrors([]);
    setHydrateError(null);
  }, []);

  const resetAll = useCallback(() => {
    const empty = createEmptyFormState();
    userEditedRef.current = false;
    setForm(empty);
    setBaselineSnapshot(serializePublishDraft(empty));
    setReceipt(null);
    resetFeedback();
  }, [resetFeedback]);

  const writableLocalSkills = useMemo(
    () => (localSkills ?? []).filter((item) => item.writable !== false),
    [localSkills],
  );

  // ── 打开面板时初始化预填 / 修订草稿 ──
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setReceipt(null);
    resetFeedback();
    userEditedRef.current = false;
    setManualConnectorOpen(Boolean(revisionOf || initialConnector));

    if (revisionOf) {
      const baseSlug = normalizePublishSlug(revisionOf.slug);
      const nextInitial: PublishFormState = {
        ...createEmptyFormState(),
        slug: baseSlug,
        slugManuallyEdited: true,
        name: revisionOf.name || baseSlug,
        version: suggestNextVersionForSlug(baseSlug, existingPublishes, revisionOf.version),
      };
      setForm(nextInitial);
      setBaselineSnapshot(serializePublishDraft(nextInitial));
      if (typeof expertLocalApi?.getMyPublishDraft === "function") {
        setHydrating(true);
        expertLocalApi
          .getMyPublishDraft(auth, revisionOf.versionId)
          .then((draft) => {
            if (!cancelled) hydratePatchForm(draftToFormPatch(draft, existingPublishes));
          })
          .catch((err) => {
            if (!cancelled) {
              setHydrateError(
                extractPublishErrorDetail(err, "加载历史草稿详情失败，请手动补充字段后重试").message,
              );
            }
          })
          .finally(() => {
            if (!cancelled) setHydrating(false);
          });
      }
      return () => {
        cancelled = true;
      };
    }

    const presetInitial = buildPresetFormState({
      kind,
      initialAgent,
      initialSkill,
      initialConnector,
      existingPublishes,
    });
    setForm(presetInitial);
    setBaselineSnapshot(serializePublishDraft(presetInitial));

    if (
      kind === "agent" &&
      initialAgent?.sourceId &&
      !initialAgent.persona &&
      typeof expertLocalApi?.getAgentPersona === "function"
    ) {
      setHydrating(true);
      expertLocalApi
        .getAgentPersona(auth, initialAgent.sourceId)
        .then((doc) => {
          if (!cancelled && doc.text) hydratePatchForm({ persona: doc.text });
        })
        .catch((err) => {
          if (!cancelled) {
            setHydrateError(
              extractPublishErrorDetail(err, "读取本地专家人设失败，可手动填写人设正文").message,
            );
          }
        })
        .finally(() => {
          if (!cancelled) setHydrating(false);
        });
    } else if (
      kind === "skill" &&
      initialSkill?.sourceSkillName &&
      !initialSkill.body &&
      typeof api.getSkill === "function"
    ) {
      setHydrating(true);
      api
        .getSkill(auth, initialSkill.sourceSkillName)
        .then((detail) => {
          if (cancelled) return;
          hydratePatchForm({
            ...(detail.body != null ? { skillBody: detail.body } : {}),
            ...(!initialSkill.description && detail.description
              ? { description: detail.description }
              : {}),
            ...(!initialSkill.tags?.length && detail.tags?.length
              ? { tagsText: detail.tags.join(", ") }
              : {}),
          });
        })
        .catch((err) => {
          if (!cancelled) {
            setHydrateError(
              extractPublishErrorDetail(err, "读取本地技能正文失败，可手动粘贴正文").message,
            );
          }
        })
        .finally(() => {
          if (!cancelled) setHydrating(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [
    open,
    kind,
    auth,
    revisionOf,
    initialAgent,
    initialSkill,
    initialConnector,
    existingPublishes,
    hydratePatchForm,
    resetFeedback,
  ]);

  // ── Agent 模式拉取公开模型列表 ──
  useEffect(() => {
    if (!open || kind !== "agent" || typeof api.getPublicModels !== "function") return;
    let cancelled = false;
    setModelsLoading(true);
    api
      .getPublicModels(auth)
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.models) ? res.models : [];
        setModels(list);
        setForm((prev) => {
          if (prev.model && list.some((m) => m.id === prev.model)) return prev;
          const firstReady = list.find((m) => !m.degraded) ?? list[0];
          const nextModel = prev.model || firstReady?.id || "";
          if (nextModel === prev.model) return prev;
          const next = { ...prev, model: nextModel };
          if (!userEditedRef.current) {
            setBaselineSnapshot(serializePublishDraft(next));
          }
          return next;
        });
      })
      .catch(() => {
        if (!cancelled) setModels([]);
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, kind, auth]);

  const useCasesList = useMemo(() => parseLineList(form.useCasesText), [form.useCasesText]);
  const outcomeExamplesList = useMemo(
    () => parseLineList(form.outcomeExamplesText),
    [form.outcomeExamplesText],
  );

  const specJsonState = useMemo(
    () => parseJsonObject(form.specText, "ConnectorSpec"),
    [form.specText],
  );
  const securityDecisionJsonState = useMemo(
    () => parseJsonObject(form.securityDecisionText, "SecurityDecision"),
    [form.securityDecisionText],
  );

  const modelOptions = useMemo<SelectOption[]>(() => {
    const opts = models.map((m) => ({
      value: m.id,
      label: m.degraded ? `${m.id}（暂不可用）` : m.id,
    }));
    if (form.model && !opts.some((o) => o.value === form.model)) {
      opts.unshift({ value: form.model, label: `${form.model}（当前配置）` });
    }
    return opts;
  }, [models, form.model]);

  const privateAgentOptions = useMemo<SelectOption[]>(
    () =>
      (privateAgents ?? []).map((ag) => ({
        value: ag.id,
        label: ag.displayName?.trim() ? `${ag.displayName.trim()} (${ag.id})` : ag.id,
      })),
    [privateAgents],
  );
  const localSkillOptions = useMemo<SelectOption[]>(
    () =>
      writableLocalSkills.map((sk) => ({
        value: sk.name,
        label: sk.description?.trim()
          ? `${sk.name} — ${sk.description.trim().slice(0, 28)}`
          : sk.name,
      })),
    [writableLocalSkills],
  );

  const translatedRiskFlags = useMemo(() => friendlyRiskFlags(riskFlags), [riskFlags]);
  const translatedReceiptFlags = useMemo(
    () => friendlyRiskFlags(receipt?.riskFlags),
    [receipt?.riskFlags],
  );

  const computeNextVersion = useCallback(
    (nextSlug: string, currentVersion: string, force = false): string => {
      if (!force && form.versionManuallyEdited) return currentVersion;
      if (!nextSlug) return currentVersion;
      const suggested = suggestNextVersionForSlug(nextSlug, existingPublishes);
      return suggested !== "1.0.0" || force ? suggested : currentVersion;
    },
    [existingPublishes, form.versionManuallyEdited],
  );

  const handleImportPrivateAgent = async (agentId: string) => {
    const target = privateAgents?.find((item) => item.id === agentId);
    if (!target) return;
    resetFeedback();
    const derivedSlug = normalizePublishSlug(target.id);
    patchForm({
      selectedImportAgentId: agentId,
      slug: derivedSlug,
      slugManuallyEdited: true,
      name: target.displayName?.trim() || target.id,
      displayName: target.displayName?.trim() || "",
      description: target.description?.trim() || "",
      avatarEmoji: target.avatarEmoji?.trim() || "",
      greeting: target.greeting?.trim() || "",
      ...(target.model?.trim() ? { model: target.model.trim() } : {}),
      version: computeNextVersion(derivedSlug, form.version, true),
    });
    if (typeof expertLocalApi?.getAgentPersona === "function") {
      setHydrating(true);
      try {
        const doc = await expertLocalApi.getAgentPersona(auth, target.id);
        patchForm({ persona: doc.text || "" });
      } catch (err) {
        setHydrateError(
          extractPublishErrorDetail(err, "读取私用专家人设失败，可手动补充人设正文").message,
        );
      } finally {
        setHydrating(false);
      }
    }
  };

  const handleImportLocalSkill = async (skillName: string) => {
    if (!skillName) return;
    resetFeedback();
    const summary = writableLocalSkills.find((s) => s.name === skillName);
    const derivedSlug = normalizePublishSlug(skillName);
    patchForm({
      selectedImportSkillName: skillName,
      slug: derivedSlug,
      slugManuallyEdited: true,
      name: skillName,
      ...(summary?.description ? { description: summary.description } : {}),
      version: computeNextVersion(derivedSlug, form.version, true),
    });
    if (typeof api.getSkill === "function") {
      setHydrating(true);
      try {
        const detail = await api.getSkill(auth, skillName);
        patchForm({
          ...(detail.description ? { description: detail.description } : {}),
          ...(detail.body != null ? { skillBody: detail.body } : {}),
          ...(detail.tags?.length ? { tagsText: detail.tags.join(", ") } : {}),
        });
      } catch (err) {
        setHydrateError(
          extractPublishErrorDetail(err, "读取本地技能详情失败，可手动补充技能正文").message,
        );
      } finally {
        setHydrating(false);
      }
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    resetFeedback();

    const built = validateAndBuildPublishPayload(kind, form);
    if (!built.ok) {
      setSubmitError(built.error);
      return;
    }

    setSubmitting(true);
    try {
      let result: MarketplacePublishResult;
      if (built.kind === "agent") {
        result = await api.publishMarketplaceAgent(auth, built.payload);
      } else if (built.kind === "skill") {
        result = await api.publishMarketplace(auth, built.payload);
      } else {
        result = await api.publishMarketplaceConnector(auth, built.payload);
      }
      setReceipt(result);
      toast("已提交社区审核", "success");
      onPublished?.(result);
    } catch (err) {
      const detail = extractPublishErrorDetail(err);
      setSubmitError(detail.message);
      setRiskFlags(detail.riskFlags);
      setFieldErrors(detail.fieldErrors);
    } finally {
      setSubmitting(false);
    }
  };

  const title = revisionOf ? kindMeta.revisionTitle : kindMeta.modalTitle;
  const isDirty = useMemo(
    () =>
      open &&
      !receipt &&
      !submitting &&
      !hydrating &&
      serializePublishDraft(form) !== baselineSnapshot,
    [open, receipt, submitting, hydrating, form, baselineSnapshot],
  );

  const guardClose = useUnsavedChangesGuard(isDirty, confirm, {
    title: "放弃未保存的发布草稿？",
    body: "当前表单尚有未提交的内容，关闭后将丢失本次填写的资料。",
    confirmText: "放弃草稿",
    cancelText: "继续编辑",
  });

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        if (submitting) return;
        void guardClose(() => onOpenChange(false));
        return;
      }
      onOpenChange(true);
    },
    [guardClose, onOpenChange, submitting],
  );

  return (
    <>
    <Sheet
      open={open}
      onOpenChange={handleOpenChange}
      side="right"
      srTitle={title}
      closeButton
      closeLabel="关闭发布面板"
      className="w-[36rem] max-w-[96vw] bg-surface"
    >
      <div
        data-testid={`community-publish-modal-${kind}`}
        className="flex h-full min-h-0 flex-col"
      >
        <PublishModalHeader
          title={title}
          kindNoun={kindMeta.noun}
          revisionVersion={revisionOf?.version}
        />

        {receipt ? (
          <PublishReceiptPanel
            kindNoun={kindMeta.noun}
            receipt={receipt}
            receiptFlags={translatedReceiptFlags}
            onPublishAnother={resetAll}
            onClose={() => onOpenChange(false)}
          />
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <PublishModalBodyAlerts
                hydrating={hydrating}
                hydrateError={hydrateError}
                reviewNote={revisionOf?.reviewNote}
              />

              {kind === "connector" && (
                <ConnectorPublishBanner
                  onAskInChat={
                    onAskInChat
                      ? () => {
                          onOpenChange(false);
                          onAskInChat(buildPluginAiPrompt("publish"));
                        }
                      : undefined
                  }
                  onOpenApiImport={
                    onOpenApiImport
                      ? () => {
                          onOpenChange(false);
                          onOpenApiImport();
                        }
                      : undefined
                  }
                />
              )}

              <PublishImportSelectors
                kind={kind}
                isRevision={Boolean(revisionOf)}
                selectedImportAgentId={form.selectedImportAgentId}
                selectedImportSkillName={form.selectedImportSkillName}
                privateAgentOptions={privateAgentOptions}
                localSkillOptions={localSkillOptions}
                onImportAgent={(val) => void handleImportPrivateAgent(val)}
                onImportSkill={(val) => void handleImportLocalSkill(val)}
              />

              {kind === "connector" ? (
                <details
                  data-testid="connector-manual-publish-details"
                  open={manualConnectorOpen}
                  className="group rounded-xl border border-border bg-bg/35"
                >
                  <summary
                    onClick={(e) => {
                      e.preventDefault();
                      setManualConnectorOpen((prev) => !prev);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setManualConnectorOpen((prev) => !prev);
                      }
                    }}
                    className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-3 text-meta font-medium text-muted select-none transition-colors hover:text-fg [&::-webkit-details-marker]:hidden"
                  >
                    <span>手动填写底层规格 JSON（高级）</span>
                    <ChevronDown
                      size={15}
                      aria-hidden="true"
                      className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180"
                    />
                  </summary>
                  <div className="space-y-4 border-t border-border/70 px-3.5 pb-4 pt-3.5">
                    <CommonStorefrontFields
                      kind={kind}
                      name={form.name}
                      slug={form.slug}
                      version={form.version}
                      category={form.category}
                      description={form.description}
                      useCasesText={form.useCasesText}
                      useCasesList={useCasesList}
                      tagsText={form.tagsText}
                      onNameChange={(nextName) => {
                        const suggestedSlug = form.slugManuallyEdited
                          ? form.slug
                          : resolveAutoPublishSlug(kind, nextName);
                        patchForm({
                          name: nextName,
                          slug: suggestedSlug,
                          version: computeNextVersion(suggestedSlug, form.version),
                        });
                      }}
                      onSlugChange={(raw) =>
                        patchForm({
                          slug: raw,
                          slugManuallyEdited: true,
                          version: computeNextVersion(normalizePublishSlug(raw), form.version),
                        })
                      }
                      onVersionChange={(val) =>
                        patchForm({ version: val, versionManuallyEdited: true })
                      }
                      onCategoryChange={(val) => patchForm({ category: val })}
                      onDescriptionChange={(val) => patchForm({ description: val })}
                      onUseCasesChange={(val) => patchForm({ useCasesText: val })}
                      onTagsChange={(val) => patchForm({ tagsText: val })}
                    />

                    <ConnectorPublishSection
                      specText={form.specText}
                      securityDecisionText={form.securityDecisionText}
                      specJsonState={specJsonState}
                      securityDecisionJsonState={securityDecisionJsonState}
                      onSpecChange={(raw) => {
                        const parsed = parseJsonObject(raw, "ConnectorSpec");
                        const nextVersion =
                          parsed.value && typeof parsed.value.id === "string"
                            ? computeNextVersion(parsed.value.id, form.version)
                            : form.version;
                        patchForm({ specText: raw, version: nextVersion });
                      }}
                      onSecurityDecisionChange={(val) => patchForm({ securityDecisionText: val })}
                      onFillTemplate={() => {
                        resetFeedback();
                        const tplSlug = String(CONNECTOR_SPEC_TEMPLATE.spec.id ?? "");
                        patchForm({
                          specText: JSON.stringify(CONNECTOR_SPEC_TEMPLATE.spec, null, 2),
                          securityDecisionText: JSON.stringify(
                            CONNECTOR_SPEC_TEMPLATE.securityDecision,
                            null,
                            2,
                          ),
                          version: computeNextVersion(tplSlug, form.version, true),
                          ...(form.tagsText.trim() ? {} : { tagsText: "API, 插件" }),
                        });
                      }}
                    />

                    <PublishOptionalStorefrontSection
                      open={form.showOptional}
                      outcomeExamplesText={form.outcomeExamplesText}
                      outcomeCount={outcomeExamplesList.length}
                      humanMd={form.humanMd}
                      onToggle={() => patchForm({ showOptional: !form.showOptional })}
                      onOutcomeExamplesChange={(val) => patchForm({ outcomeExamplesText: val })}
                      onHumanMdChange={(val) => patchForm({ humanMd: val })}
                    />
                  </div>
                </details>
              ) : (
                <>
                  <CommonStorefrontFields
                    kind={kind}
                    name={form.name}
                    slug={form.slug}
                    version={form.version}
                    category={form.category}
                    description={form.description}
                    useCasesText={form.useCasesText}
                    useCasesList={useCasesList}
                    tagsText={form.tagsText}
                    onNameChange={(nextName) => {
                      const suggestedSlug = form.slugManuallyEdited
                        ? form.slug
                        : resolveAutoPublishSlug(kind, nextName);
                      patchForm({
                        name: nextName,
                        slug: suggestedSlug,
                        version: computeNextVersion(suggestedSlug, form.version),
                      });
                    }}
                    onSlugChange={(raw) =>
                      patchForm({
                        slug: raw,
                        slugManuallyEdited: true,
                        version: computeNextVersion(normalizePublishSlug(raw), form.version),
                      })
                    }
                    onVersionChange={(val) =>
                      patchForm({ version: val, versionManuallyEdited: true })
                    }
                    onCategoryChange={(val) => patchForm({ category: val })}
                    onDescriptionChange={(val) => patchForm({ description: val })}
                    onUseCasesChange={(val) => patchForm({ useCasesText: val })}
                    onTagsChange={(val) => patchForm({ tagsText: val })}
                  />

                  {kind === "agent" && (
                    <AgentPublishSection
                      model={form.model}
                      modelOptions={modelOptions}
                      modelsLoading={modelsLoading}
                      toolsets={form.toolsets}
                      persona={form.persona}
                      displayName={form.displayName}
                      avatarEmoji={form.avatarEmoji}
                      skillDepsText={form.skillDepsText}
                      greeting={form.greeting}
                      onModelChange={(val) => patchForm({ model: val })}
                      onToggleToolset={(id, checked) => {
                        userEditedRef.current = true;
                        setForm((prev) => ({
                          ...prev,
                          toolsets: checked
                            ? prev.toolsets.includes(id)
                              ? prev.toolsets
                              : [...prev.toolsets, id]
                            : prev.toolsets.filter((item) => item !== id),
                        }));
                      }}
                      onPersonaChange={(val) => patchForm({ persona: val })}
                      onDisplayNameChange={(val) => patchForm({ displayName: val })}
                      onAvatarEmojiChange={(val) => patchForm({ avatarEmoji: val })}
                      onSkillDepsChange={(val) => patchForm({ skillDepsText: val })}
                      onGreetingChange={(val) => patchForm({ greeting: val })}
                    />
                  )}

                  {kind === "skill" && (
                    <SkillPublishSection
                      skillBody={form.skillBody}
                      extraSkillFiles={form.extraSkillFiles}
                      onSkillBodyChange={(val) => patchForm({ skillBody: val })}
                    />
                  )}

                  <PublishOptionalStorefrontSection
                    open={form.showOptional}
                    outcomeExamplesText={form.outcomeExamplesText}
                    outcomeCount={outcomeExamplesList.length}
                    humanMd={form.humanMd}
                    onToggle={() => patchForm({ showOptional: !form.showOptional })}
                    onOutcomeExamplesChange={(val) => patchForm({ outcomeExamplesText: val })}
                    onHumanMdChange={(val) => patchForm({ humanMd: val })}
                  />
                </>
              )}

              <PublishSubmitErrorAlert
                submitError={submitError}
                hasRiskFlags={translatedRiskFlags.length > 0}
                fieldErrors={fieldErrors}
              />

              <PublishRiskFlagsPanel flags={translatedRiskFlags} />
            </div>

            <PublishModalFooter
              kind={kind}
              manualConnectorOpen={manualConnectorOpen}
              submitting={submitting}
              hydrating={hydrating}
              onClose={() => handleOpenChange(false)}
            />
          </form>
        )}
      </div>
    </Sheet>
    {confirmEl}
    </>
  );
}

function PublishModalHeader({
  title,
  kindNoun,
  revisionVersion,
}: {
  title: string;
  kindNoun: string;
  revisionVersion?: string;
}) {
  return (
    <header className="shrink-0 border-b border-border px-5 py-4 pr-12">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-title font-semibold text-fg">{title}</h2>
        <Badge tone="neutral" size="sm">
          {kindNoun}
        </Badge>
        {revisionVersion && (
          <Badge tone="info" size="sm">
            基于 v{revisionVersion}
          </Badge>
        )}
      </div>
      <p className="mt-1 text-meta text-muted">
        提交后将经过安全扫描与社区审核，审核通过即上架并对社区用户可见。
      </p>
    </header>
  );
}

function PublishImportSelectors({
  kind,
  isRevision,
  selectedImportAgentId,
  selectedImportSkillName,
  privateAgentOptions,
  localSkillOptions,
  onImportAgent,
  onImportSkill,
}: {
  kind: MarketplaceKind;
  isRevision: boolean;
  selectedImportAgentId: string;
  selectedImportSkillName: string;
  privateAgentOptions: SelectOption[];
  localSkillOptions: SelectOption[];
  onImportAgent: (val: string) => void;
  onImportSkill: (val: string) => void;
}) {
  if (isRevision) return null;
  if (kind === "agent" && privateAgentOptions.length > 0) {
    return (
      <Field
        label="从本地私用专家一键导入"
        hint="选择后会自动带入名称、简介、模型配置与人设正文。"
      >
        <Select
          aria-label="从本地私用专家一键导入"
          value={selectedImportAgentId}
          placeholder="选择一位本地私用专家…"
          options={privateAgentOptions}
          onValueChange={onImportAgent}
        />
      </Field>
    );
  }
  if (kind === "skill" && localSkillOptions.length > 0) {
    return (
      <Field
        label="从本地自建技能一键导入"
        hint="仅列出当前工作区可写的自建技能，选中后自动读取 SKILL.md 正文。"
      >
        <Select
          aria-label="从本地自建技能一键导入"
          value={selectedImportSkillName}
          placeholder="选择一个本地自建技能…"
          options={localSkillOptions}
          onValueChange={onImportSkill}
        />
      </Field>
    );
  }
  return null;
}

function PublishModalBodyAlerts({
  hydrating,
  hydrateError,
  reviewNote,
}: {
  hydrating: boolean;
  hydrateError: string | null;
  reviewNote?: string | null;
}) {
  return (
    <>
      {hydrating && (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-hover/50 px-3 py-2 text-meta text-muted">
          <Spinner size={14} />
          <span>正在加载已有内容…</span>
        </div>
      )}
      {hydrateError && (
        <Alert tone="warning" density="compact">
          {hydrateError}
        </Alert>
      )}
      {reviewNote?.trim() && (
        <Alert
          tone="warning"
          density="compact"
          title="上次审核反馈"
          icon={<AlertTriangle size={14} />}
        >
          {reviewNote}
        </Alert>
      )}
    </>
  );
}

function PublishSubmitErrorAlert({
  submitError,
  hasRiskFlags,
  fieldErrors,
}: {
  submitError: string | null;
  hasRiskFlags: boolean;
  fieldErrors: readonly string[];
}) {
  if (!submitError) return null;
  return (
    <Alert
      tone="danger"
      density="compact"
      title={hasRiskFlags ? "发布未通过安全扫描" : "提交失败"}
      icon={<AlertTriangle size={14} />}
    >
      <p>{submitError}</p>
      {fieldErrors.length > 0 && (
        <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-caption">
          {fieldErrors.map((item, idx) => (
            <li key={`${idx}-${item}`}>{item}</li>
          ))}
        </ul>
      )}
    </Alert>
  );
}

function PublishModalFooter({
  kind,
  manualConnectorOpen,
  submitting,
  hydrating,
  onClose,
}: {
  kind: MarketplaceKind;
  manualConnectorOpen: boolean;
  submitting: boolean;
  hydrating: boolean;
  onClose: () => void;
}) {
  return (
    <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-surface px-5 py-3">
      <Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={onClose}>
        {kind === "connector" && !manualConnectorOpen ? "关闭" : "取消"}
      </Button>
      {(kind !== "connector" || manualConnectorOpen) && (
        <Button type="submit" variant="primary" size="sm" loading={submitting} disabled={hydrating}>
          <Send size={14} aria-hidden="true" />
          <span>提交社区审核</span>
        </Button>
      )}
    </footer>
  );
}
