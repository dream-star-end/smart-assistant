import { ArrowLeft, ArrowRight, Check, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, api, apiErrorMessage } from "../../../lib/api";
import type { AuthSession, MarketplaceRiskFlag } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { Button, useConfirm } from "../../ui";
import { LiveCardPreview, type LivePreviewData } from "./LiveCardPreview";
import { StepAgentBasic, StepConnectorBasic, StepSkillBasic } from "./StepBasicPanels";
import { StepAgentContent, StepConnectorContent, StepSkillContent } from "./StepContentPanels";
import { DoneScreen, StepShowcaseAndSubmit } from "./StepShowcasePanel";
import {
  AGENT_ID,
  AGENT_MODEL_AUTO_VALUE,
  type AgentDraft,
  CONNECTOR_ID,
  type ConnectorDraft,
  type DraftApi,
  type FormError,
  type MetaErrors,
  PUBLISH_STEPS,
  type PublishKind,
  type PublishStep,
  SKILL_ID,
  SUBMIT_HINT,
  type SkillDraft,
  type SubmittedSnapshot,
  focusField,
  parseJsonObject,
  parseTagList,
  scrollIntoViewSafe,
} from "./types";
import {
  computeMissingFields,
  runSkillImport,
  usePublishSources,
  validatePublishDraft,
} from "./usePublishData";

export function PublishFormWorkspace({
  auth,
  kind,
  skill,
  agent,
  connector,
  refillNonce,
  onPublished,
  onSubmitted,
  onViewProgress,
}: {
  auth: AuthSession;
  kind: PublishKind;
  skill: DraftApi<SkillDraft>;
  agent: DraftApi<AgentDraft>;
  connector: DraftApi<ConnectorDraft>;
  refillNonce: number;
  onPublished: () => void;
  onSubmitted: (snap: SubmittedSnapshot) => void;
  onViewProgress: () => void;
}) {
  const [step, setStep] = useState<PublishStep>(1);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<FormError | null>(null);
  const [flags, setFlags] = useState<MarketplaceRiskFlag[]>([]);
  const [bundleErrors, setBundleErrors] = useState<string[]>([]);
  const [manifestErrors, setManifestErrors] = useState<string[]>([]);
  const [doneKind, setDoneKind] = useState<PublishKind | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [importNote, setImportNote] = useState<{ tone: "info" | "warning"; text: string } | null>(
    null,
  );
  const [connectorTouched, setConnectorTouched] = useState({ spec: false, decision: false });
  const [confirmDialog, confirmEl] = useConfirm();

  const sources = usePublishSources({ auth, kind, seedAgent: agent.seed });

  useEffect(() => {
    void kind;
    setErr(null);
    setFlags([]);
    setBundleErrors([]);
    setManifestErrors([]);
    setDoneKind(null);
  }, [kind]);

  useEffect(() => {
    if (refillNonce > 0) {
      setStep(1);
      setAdvancedOpen(true);
      setDoneKind(null);
      setErr(null);
    }
  }, [refillNonce]);

  const connectorSpec = useMemo(
    () => parseJsonObject(connector.value.specJson),
    [connector.value.specJson],
  );
  const connectorDecision = useMemo(
    () => parseJsonObject(connector.value.decisionJson),
    [connector.value.decisionJson],
  );

  const missing = useMemo(
    () =>
      computeMissingFields(
        kind,
        skill.value,
        agent.value,
        connector.value,
        connectorSpec,
        connectorDecision,
      ),
    [kind, skill.value, agent.value, connector.value, connectorSpec, connectorDecision],
  );

  const stepReady: Record<PublishStep, boolean> = useMemo(
    () => ({
      1: !missing.some((m) => m.step === 1),
      2: !missing.some((m) => m.step === 2),
      3: !missing.some((m) => m.step === 3),
    }),
    [missing],
  );

  const jumpToField = useCallback(
    (item: { step?: PublishStep; fieldId?: string | null; expandAdvanced?: boolean }) => {
      if (item.step) setStep(item.step);
      if (item.expandAdvanced) setAdvancedOpen(true);
      if (item.fieldId) {
        const targetId = item.fieldId;
        window.setTimeout(() => focusField(targetId), 0);
      }
    },
    [],
  );

  const submit = async () => {
    if (kind === "connector") setConnectorTouched({ spec: true, decision: true });
    const v = validatePublishDraft(
      kind,
      skill.value,
      agent.value,
      connector.value,
      connectorSpec,
      connectorDecision,
    );
    if (v) {
      setErr(v);
      setBundleErrors([]);
      setManifestErrors([]);
      setFlags([]);
      jumpToField({ step: v.step, fieldId: v.field, expandAdvanced: v.expandAdvanced });
      return;
    }

    setSubmitting(true);
    setErr(null);
    setBundleErrors([]);
    setManifestErrors([]);
    setFlags([]);

    try {
      if (kind === "skill") {
        const d = skill.value;
        const useCases = d.meta.useCases.map((s) => s.trim()).filter(Boolean);
        const outcomeExamples = d.meta.outcomeExamples.map((s) => s.trim()).filter(Boolean);
        const humanMd = d.meta.humanMd.trim();
        await api.publishMarketplace(auth, {
          slug: d.slug,
          version: d.version,
          name: d.name.trim(),
          description: d.description.trim(),
          body: d.body,
          tags: parseTagList(d.tags),
          category: d.meta.category,
          useCases,
          ...(outcomeExamples.length > 0 ? { outcomeExamples } : {}),
          ...(humanMd ? { humanMd } : {}),
          ...(d.files.length > 0 ? { files: d.files } : {}),
          ...(d.benchmark ? { benchmark: d.benchmark } : {}),
        });
        onSubmitted({ kind: "skill", slug: d.slug, draft: d });
        skill.reset();
        setImportNote(null);
      } else if (kind === "agent") {
        const d = agent.value;
        const useCases = d.meta.useCases.map((s) => s.trim()).filter(Boolean);
        const outcomeExamples = d.meta.outcomeExamples.map((s) => s.trim()).filter(Boolean);
        const humanMd = d.meta.humanMd.trim();
        await api.publishMarketplaceAgent(auth, {
          slug: d.slug,
          version: d.version,
          name: d.name.trim(),
          description: d.description.trim(),
          tags: parseTagList(d.tags),
          model: d.model,
          toolsets: d.toolsets,
          capabilities: d.capabilityDeps,
          skillDeps: d.capabilityDeps
            .filter((item) => item.kind === "skill")
            .map((item) => item.slug),
          persona: d.persona,
          category: d.meta.category,
          useCases,
          ...(outcomeExamples.length > 0 ? { outcomeExamples } : {}),
          ...(humanMd ? { humanMd } : {}),
          ...(d.avatarEmoji.trim() ? { avatarEmoji: d.avatarEmoji.trim() } : {}),
        });
        onSubmitted({ kind: "agent", slug: d.slug, draft: d });
        agent.reset();
      } else {
        if (connectorSpec.state !== "ok" || connectorDecision.state !== "ok") return;
        const d = connector.value;
        await api.publishMarketplaceConnector(auth, {
          version: d.version,
          spec: connectorSpec.value,
          securityDecision: connectorDecision.value,
          tags: parseTagList(d.tags),
          category: d.meta.category,
          useCases: d.meta.useCases.map((x) => x.trim()).filter(Boolean),
          outcomeExamples: d.meta.outcomeExamples.map((x) => x.trim()).filter(Boolean),
          humanMd: d.meta.humanMd.trim() || undefined,
        });
        onSubmitted({
          kind: "connector",
          slug: typeof connectorSpec.value.id === "string" ? connectorSpec.value.id : "",
          draft: d,
        });
        connector.reset();
        setConnectorTouched({ spec: false, decision: false });
      }
      setDoneKind(kind);
      setStep(1);
      setAdvancedOpen(false);
      onPublished();
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        const eb = e.body as { riskFlags?: MarketplaceRiskFlag[]; errors?: string[] };
        if (kind === "skill" && eb?.errors?.length) {
          setStep(2);
          setBundleErrors(eb.errors);
          setErr({ field: null, message: "附属文件不合法，请按提示修正后重试。" });
          window.setTimeout(
            () => scrollIntoViewSafe(document.getElementById(SKILL_ID.files), "start"),
            0,
          );
        } else if (kind === "agent" && eb?.errors?.length) {
          setStep(2);
          setManifestErrors(eb.errors);
          setErr({ field: null, message: "专家配置不合法，请按提示修正后重试。" });
        } else if (eb?.riskFlags?.length) {
          setStep(2);
          setFlags(eb.riskFlags);
          setErr({ field: null, message: "内容被安全扫描拦截，请按提示修正后重试。" });
          window.setTimeout(
            () =>
              scrollIntoViewSafe(
                document.getElementById(kind === "skill" ? SKILL_ID.content : AGENT_ID.persona),
                "start",
              ),
            0,
          );
        } else {
          setErr({ field: null, message: apiErrorMessage(e, "发布失败") });
        }
      } else {
        setErr({
          field: null,
          message: apiErrorMessage(
            e,
            kind === "connector" ? "发布插件失败，请检查技术声明与安全决策。" : "发布失败",
          ),
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const preview: LivePreviewData = useMemo(() => {
    if (kind === "skill") {
      const d = skill.value;
      return {
        kind: "skill",
        name: d.name,
        slug: d.slug,
        version: d.version,
        description: d.description,
        category: d.meta.category,
        tags: parseTagList(d.tags),
        useCases: d.meta.useCases,
        filesCount: d.files.length,
        hasBenchmark: Boolean(d.benchmark),
      };
    }
    if (kind === "agent") {
      const d = agent.value;
      const modelObj = sources.models.find((m) => m.id === d.model);
      return {
        kind: "agent",
        name: d.name,
        slug: d.slug,
        version: d.version,
        description: d.description,
        category: d.meta.category,
        tags: parseTagList(d.tags),
        useCases: d.meta.useCases,
        avatarEmoji: d.avatarEmoji,
        modelLabel:
          d.model === AGENT_MODEL_AUTO_VALUE
            ? "任意模型 · 跟随会话选择"
            : typeof modelObj?.displayName === "string" && modelObj.displayName
              ? modelObj.displayName
              : d.model || undefined,
        toolsets: d.toolsets,
      };
    }
    const d = connector.value;
    const specVal = connectorSpec.state === "ok" ? connectorSpec.value : null;
    return {
      kind: "connector",
      name:
        typeof specVal?.label === "string"
          ? specVal.label
          : typeof specVal?.name === "string"
            ? specVal.name
            : "",
      slug: typeof specVal?.id === "string" ? specVal.id : "",
      version: d.version,
      description: typeof specVal?.description === "string" ? specVal.description : "",
      category: d.meta.category,
      tags: parseTagList(d.tags),
      useCases: d.meta.useCases,
      actionsCount: connectorSpec.state === "ok" ? connectorSpec.actions : 0,
    };
  }, [kind, skill.value, agent.value, connector.value, connectorSpec, sources.models]);

  const fieldErr = (id: string) => (err?.field === id ? err.message : undefined);
  const metaErrors: MetaErrors = err?.scope ? { [err.scope]: err.message } : {};
  const connectorJsonErr = (which: "spec" | "decision"): string | undefined => {
    const parse = which === "spec" ? connectorSpec : connectorDecision;
    const id = which === "spec" ? CONNECTOR_ID.spec : CONNECTOR_ID.decision;
    if (connectorTouched[which] && parse.state === "error") return parse.message;
    return fieldErr(id);
  };

  if (doneKind) {
    return (
      <DoneScreen
        kind={doneKind}
        onViewProgress={onViewProgress}
        onAgain={() => {
          setDoneKind(null);
          setStep(1);
        }}
      />
    );
  }

  const readyStepCount = ([1, 2, 3] as const).filter((s) => stepReady[s]).length;
  const activeStepMeta = PUBLISH_STEPS[step - 1];

  return (
    <div className="flex flex-col gap-4">
      {confirmEl}

      {/* 3 步渐进导航条（自由跳转，不强锁死） */}
      <nav aria-label="发布步骤" className="oc-surface-card rounded-2xl p-2">
        <ol className="grid grid-cols-3 gap-1.5">
          {PUBLISH_STEPS.map((s) => {
            const active = step === s.step;
            const done = stepReady[s.step];
            return (
              <li key={s.step}>
                <button
                  type="button"
                  aria-current={active ? "step" : undefined}
                  onClick={() => setStep(s.step)}
                  className={cn(
                    "oc-btn-tactile flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-accent-soft/60 text-fg ring-1 ring-inset ring-accent/30"
                      : "text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "inline-flex size-6 shrink-0 items-center justify-center rounded-full text-caption font-semibold tabular-nums",
                      done
                        ? "bg-success-soft text-success"
                        : active
                          ? "bg-accent text-accent-fg"
                          : "bg-hover text-muted",
                    )}
                  >
                    {done ? <Check size={13} strokeWidth={2.2} /> : s.step}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-meta font-semibold tracking-tight">
                      {s.title}
                    </span>
                    <span className="hidden truncate text-caption text-faint sm:block">
                      {s.subtitle}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      {/* 主编辑区 + 右侧实时市场卡片预览 */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-4">
          <div className="oc-surface-card rounded-2xl p-4 sm:p-5">
            <div className="mb-4 flex items-center justify-between gap-2 border-b border-border/70 pb-3">
              <div>
                <h3 className="text-section font-semibold tracking-tight text-fg">
                  第 {activeStepMeta.step} 步 · {activeStepMeta.title}
                </h3>
                <p className="mt-0.5 text-caption text-faint">{activeStepMeta.subtitle}</p>
              </div>
              <span className="font-mono text-caption tabular-nums text-faint">{step} / 3</span>
            </div>

            {step === 1 && kind === "skill" && (
              <StepSkillBasic
                draft={skill}
                mySkills={sources.mySkills}
                skillsFailed={sources.skillsFailed}
                onReloadSkills={sources.reloadSkills}
                importing={importing}
                importNote={importNote}
                onImportSkill={(sk) =>
                  void runSkillImport({
                    auth,
                    sk,
                    skill,
                    confirmOverwrite: async (name) =>
                      Boolean(
                        await confirmDialog({
                          title: `用「${name}」覆盖当前内容？`,
                          body: "已填写的名称、标识、描述、标签、正文与附属文件会被这次导入替换，不可撤销。",
                          confirmText: "覆盖导入",
                          danger: true,
                        }),
                      ),
                    setImporting,
                    setImportNote,
                    onClearError: () => setErr(null),
                  })
                }
                advancedOpen={advancedOpen}
                onAdvancedOpenChange={setAdvancedOpen}
                fieldErr={fieldErr}
                metaErrors={metaErrors}
              />
            )}
            {step === 1 && kind === "agent" && (
              <StepAgentBasic
                draft={agent}
                advancedOpen={advancedOpen}
                onAdvancedOpenChange={setAdvancedOpen}
                fieldErr={fieldErr}
                metaErrors={metaErrors}
              />
            )}
            {step === 1 && kind === "connector" && (
              <StepConnectorBasic
                draft={connector}
                advancedOpen={advancedOpen}
                onAdvancedOpenChange={setAdvancedOpen}
                fieldErr={fieldErr}
                metaErrors={metaErrors}
              />
            )}

            {step === 2 && kind === "skill" && (
              <StepSkillContent
                draft={skill}
                flags={flags}
                bundleErrors={bundleErrors}
                onClearBundleErrors={() => setBundleErrors([])}
                fieldErr={fieldErr}
              />
            )}
            {step === 2 && kind === "agent" && (
              <StepAgentContent
                draft={agent}
                models={sources.models}
                modelsState={sources.modelsState}
                installedCapabilities={sources.installedCapabilities}
                capState={sources.capState}
                onReloadData={sources.reloadAgentData}
                manifestErrors={manifestErrors}
                flags={flags}
                fieldErr={fieldErr}
              />
            )}
            {step === 2 && kind === "connector" && (
              <StepConnectorContent
                draft={connector}
                spec={connectorSpec}
                decision={connectorDecision}
                specError={connectorJsonErr("spec")}
                decisionError={connectorJsonErr("decision")}
                onBlurSpec={() => setConnectorTouched((t) => ({ ...t, spec: true }))}
                onBlurDecision={() => setConnectorTouched((t) => ({ ...t, decision: true }))}
              />
            )}

            {step === 3 && (
              <StepShowcaseAndSubmit
                idPrefix={
                  kind === "skill"
                    ? SKILL_ID.meta
                    : kind === "agent"
                      ? AGENT_ID.meta
                      : CONNECTOR_ID.meta
                }
                meta={
                  kind === "skill"
                    ? skill.value.meta
                    : kind === "agent"
                      ? agent.value.meta
                      : connector.value.meta
                }
                onChange={(meta) => {
                  if (kind === "skill") skill.set({ meta });
                  else if (kind === "agent") agent.set({ meta });
                  else connector.set({ meta });
                }}
                errors={metaErrors}
                missing={missing}
                onJumpToField={jumpToField}
              />
            )}
          </div>

          {/* 清爽底部操作条 */}
          <div className="oc-surface-glass sticky bottom-0 z-[var(--z-sticky)] flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/80 px-4 py-3">
            <div className="min-w-0 flex-1 basis-40">
              {err ? (
                <p role="alert" className="text-caption font-medium text-danger">
                  {err.field ? "请修正上方标记的字段后重新提交。" : err.message}
                </p>
              ) : missing.length === 0 ? (
                <p className="text-caption text-success">
                  3/3 步骤就绪 · {SUBMIT_HINT}
                </p>
              ) : (
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption tabular-nums text-muted">
                  <span>{readyStepCount}/3 步骤就绪</span>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={() => jumpToField(missing[0])}
                    className="inline-flex items-center rounded-sm font-medium text-accent underline underline-offset-2 outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-1"
                  >
                    去完善「{missing[0].label}」
                  </button>
                  {missing.length > 1 && (
                    <span className="text-faint">（还有 {missing.length - 1} 项）</span>
                  )}
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {step > 1 && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                >
                  <ArrowLeft size={14} strokeWidth={1.85} aria-hidden="true" />
                  上一步
                </Button>
              )}
              {step < 3 ? (
                <>
                  {missing.length === 0 && (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={submitting}
                      onClick={() => void submit()}
                    >
                      {submitting ? null : <Upload size={14} strokeWidth={1.85} aria-hidden="true" />}
                      提交发布
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => setStep((s) => (s === 1 ? 2 : 3))}
                  >
                    下一步
                    <ArrowRight size={14} strokeWidth={1.85} aria-hidden="true" />
                  </Button>
                </>
              ) : (
                <Button
                  variant={missing.length === 0 ? "primary" : "secondary"}
                  size="sm"
                  loading={submitting}
                  onClick={() => void submit()}
                >
                  {submitting ? null : <Upload size={14} strokeWidth={1.85} aria-hidden="true" />}
                  提交发布
                </Button>
              )}
            </div>
          </div>
        </div>

        <LiveCardPreview
          preview={preview}
          missing={missing}
          stepReady={stepReady}
          onJumpToField={jumpToField}
        />
      </div>
    </div>
  );
}
