import { CheckCircle2, FileUp, Plus, Upload, X } from "lucide-react";
import { type DragEvent, useId, useState } from "react";
import type { MarketplaceRiskFlag, PublicModel } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Field,
  IconButton,
  Input,
  Select,
  Skeleton,
  Textarea,
} from "../../ui";
import { friendlyRiskFlags } from "../riskFlags";
import {
  AGENT_ID,
  AGENT_MODEL_AUTO_LABEL,
  AGENT_MODEL_AUTO_VALUE,
  type AgentDraft,
  CONNECTOR_ID,
  type ConnectorDraft,
  type DraftApi,
  type JsonParse,
  SKILL_ID,
  type SkillDraft,
  TOOLSET_OPTIONS,
} from "./types";

export function StepSkillContent({
  draft,
  flags,
  bundleErrors,
  onClearBundleErrors,
  fieldErr,
}: {
  draft: DraftApi<SkillDraft>;
  flags: MarketplaceRiskFlag[];
  bundleErrors: string[];
  onClearBundleErrors: () => void;
  fieldErr: (id: string) => string | undefined;
}) {
  const d = draft.value;
  const friendly = friendlyRiskFlags(flags);
  const [dragging, setDragging] = useState(false);
  const [uploadHint, setUploadHint] = useState<string | null>(null);
  const fileInputId = useId();

  const handleUploadedFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploadHint(null);
    const items = Array.from(fileList);
    let loadedBody = false;
    const addedAttachments: Array<{ path: string; content: string }> = [];

    for (const file of items) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".zip")) {
        setUploadHint(
          `已选择压缩包「${file.name}」：请解压后直接拖入其中的 SKILL.md 与参考文件（.md / .txt / .json）。`,
        );
        continue;
      }
      try {
        const text = await file.text();
        if (lower === "skill.md" || (!loadedBody && !d.body.trim() && lower.endsWith(".md"))) {
          draft.set({ body: text });
          loadedBody = true;
        } else {
          const cleanName = file.name.replace(/^\/+/, "");
          addedAttachments.push({
            path: cleanName.includes("/") ? cleanName : `references/${cleanName}`,
            content: text,
          });
        }
      } catch {
        setUploadHint(`读取「${file.name}」失败，请确认文件为 UTF-8 文本格式。`);
      }
    }

    if (addedAttachments.length > 0) {
      draft.set((cur) => ({
        files: [...cur.files, ...addedAttachments].slice(0, 20),
      }));
      onClearBundleErrors();
    }
    if (loadedBody && addedAttachments.length > 0) {
      setUploadHint(`已载入技能正文与 ${addedAttachments.length} 个附属文件。`);
    } else if (loadedBody) {
      setUploadHint("已从本地文件载入 SKILL.md 正文。");
    } else if (addedAttachments.length > 0) {
      setUploadHint(`已添加 ${addedAttachments.length} 个附属文件。`);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    void handleUploadedFiles(e.dataTransfer.files);
  };

  return (
    <div className="flex flex-col gap-5">
      <div id={SKILL_ID.content} className="flex flex-col gap-3">
        {friendly.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {friendly.map((f) => (
              <Alert key={f.label} tone={f.tone} density="compact">
                <span className="font-medium">{f.label}：</span>
                {f.message}
                {f.hint && <span className="mt-0.5 block text-muted">{f.hint}</span>}
                {f.sample && (
                  <code className="mt-1 block break-all rounded bg-code px-1.5 py-0.5 font-mono text-caption">
                    {f.sample}
                  </code>
                )}
              </Alert>
            ))}
          </div>
        )}

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-3.5 py-3 transition-colors",
            dragging
              ? "border-accent bg-accent-soft/40"
              : "border-border-strong/70 bg-surface hover:border-accent/45",
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="oc-icon-badge size-8 shrink-0 rounded-lg" aria-hidden="true">
              <FileUp size={15} strokeWidth={1.85} />
            </span>
            <div className="min-w-0">
              <p className="text-meta font-medium text-fg">拖拽或选择 .md / .zip 文件快速填充</p>
              <p className="text-caption text-faint">
                拖入 SKILL.md 直接填入正文；其他文档自动归入 references/ 附属文件。
              </p>
            </div>
          </div>
          <label
            htmlFor={fileInputId}
            className="oc-btn-tactile oc-btn-secondary-craft inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-caption font-medium text-fg [@media(hover:none)]:min-h-11"
          >
            <Upload size={13} strokeWidth={1.85} aria-hidden="true" />
            选择文件
          </label>
          <input
            id={fileInputId}
            type="file"
            multiple
            accept=".md,.txt,.json,.zip"
            className="sr-only"
            onChange={(e) => {
              void handleUploadedFiles(e.currentTarget.files);
              e.currentTarget.value = "";
            }}
          />
        </div>

        {uploadHint && <p className="text-caption text-muted">{uploadHint}</p>}

        <Field
          label="技能正文（SKILL.md）"
          required
          hint="清晰描述触发条件、执行步骤、输出格式与边界约束（支持 Markdown）。"
          error={fieldErr(SKILL_ID.body)}
        >
          <Textarea
            id={SKILL_ID.body}
            value={d.body}
            onChange={(e) => draft.set({ body: e.target.value })}
            rows={12}
            placeholder="描述这个技能何时触发、如何执行……"
            className="min-h-52 resize-y font-mono"
          />
        </Field>
      </div>

      <div id={SKILL_ID.files} className="flex flex-col gap-3 border-t border-border/80 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-section font-semibold tracking-tight text-fg">附属文件（选填）</h3>
            <p className="mt-0.5 text-caption text-faint">
              支持 references/、assets/、evals/、scripts/，最多 20 个；脚本将经安全扫描。
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={d.files.length >= 20}
            onClick={() =>
              draft.set((cur) => ({ files: [...cur.files, { path: "references/", content: "" }] }))
            }
          >
            <Plus size={13} aria-hidden="true" /> 添加文件
          </Button>
        </div>

        {bundleErrors.length > 0 && (
          <Alert tone="danger" density="compact" title="附属文件校验未通过">
            <ul className="list-disc pl-4">
              {bundleErrors.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </Alert>
        )}

        {d.files.length === 0 ? (
          <p className="oc-surface-recessed rounded-xl px-3.5 py-3 text-caption text-faint">
            还没有附属文件。参考资料、评测用例与辅助脚本都可以随技能一并发布。
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {d.files.map((f, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: mutable attachment draft rows where path is edited inline
              <li key={i} className="oc-code-shell flex flex-col">
                <div className="oc-code-shell-header flex items-center gap-2 px-2.5 py-2">
                  <Input
                    inputSize="sm"
                    aria-label={`附属文件 ${i + 1} 路径`}
                    value={f.path}
                    onChange={(e) => {
                      const v = e.target.value;
                      draft.set((cur) => ({
                        files: cur.files.map((x, j) => (j === i ? { ...x, path: v } : x)),
                      }));
                      onClearBundleErrors();
                    }}
                    placeholder="references/guide.md"
                    className="font-mono"
                  />
                  <IconButton
                    variant="danger"
                    shape="square"
                    aria-label={`删除 ${f.path || `附属文件 ${i + 1}`}`}
                    onClick={() =>
                      draft.set((cur) => ({ files: cur.files.filter((_, j) => j !== i) }))
                    }
                  >
                    <X size={15} />
                  </IconButton>
                </div>
                <div className="p-2">
                  <Textarea
                    aria-label={`附属文件 ${i + 1} 内容`}
                    value={f.content}
                    onChange={(e) => {
                      const v = e.target.value;
                      draft.set((cur) => ({
                        files: cur.files.map((x, j) => (j === i ? { ...x, content: v } : x)),
                      }));
                      onClearBundleErrors();
                    }}
                    rows={4}
                    placeholder="文件内容…"
                    className="resize-y font-mono"
                  />
                </div>
              </li>
            ))}
          </ul>
        )}

        {d.benchmark && (
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="info">
              实测：通过率 {Math.round(d.benchmark.withoutPassRate * 100)}% →{" "}
              {Math.round(d.benchmark.withPassRate * 100)}%（{d.benchmark.cases} 用例，发布者自报）
            </Badge>
            <Button
              variant="ghost"
              size="sm"
              aria-label="移除实测数据"
              onClick={() => draft.set({ benchmark: null })}
            >
              移除
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

export function StepAgentContent({
  draft,
  models,
  modelsState,
  installedCapabilities,
  capState,
  onReloadData,
  manifestErrors,
  flags,
  fieldErr,
}: {
  draft: DraftApi<AgentDraft>;
  models: PublicModel[];
  modelsState: "loading" | "ready" | "error";
  installedCapabilities: Array<{ kind: "skill" | "plugin"; slug: string; name: string }>;
  capState: "loading" | "ready" | "error";
  onReloadData: () => void;
  manifestErrors: string[];
  flags: MarketplaceRiskFlag[];
  fieldErr: (id: string) => string | undefined;
}) {
  const d = draft.value;
  const friendly = friendlyRiskFlags(flags);

  const toggleToolset = (v: string) =>
    draft.set((cur) => ({
      toolsets: cur.toolsets.includes(v)
        ? cur.toolsets.filter((x) => x !== v)
        : [...cur.toolsets, v],
    }));

  const cycleCapability = (capability: { kind: "skill" | "plugin"; slug: string }) => {
    draft.set((cur) => {
      const found = cur.capabilityDeps.find(
        (item) => item.kind === capability.kind && item.slug === capability.slug,
      );
      if (!found) {
        return { capabilityDeps: [...cur.capabilityDeps, { ...capability, optional: false }] };
      }
      if (!found.optional) {
        return {
          capabilityDeps: cur.capabilityDeps.map((item) =>
            item.kind === capability.kind && item.slug === capability.slug
              ? { ...item, optional: true }
              : item,
          ),
        };
      }
      return {
        capabilityDeps: cur.capabilityDeps.filter(
          (item) => !(item.kind === capability.kind && item.slug === capability.slug),
        ),
      };
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <Field
        label="推荐模型"
        required
        htmlFor={AGENT_ID.model}
        hint="用户安装专家后将默认使用该模型运行；选择「任意模型」则跟随用户当前会话选择。"
        error={
          modelsState === "error" ? (
            <>
              无法加载可用模型。
              <Button variant="link" size="sm" onClick={onReloadData}>
                重试
              </Button>
            </>
          ) : (
            fieldErr(AGENT_ID.model)
          )
        }
      >
        <Select
          id={AGENT_ID.model}
          value={d.model || AGENT_MODEL_AUTO_VALUE}
          onValueChange={(v) => draft.set({ model: v })}
          disabled={modelsState === "loading"}
          placeholder={modelsState === "loading" ? "加载模型中…" : undefined}
          options={[
            { value: AGENT_MODEL_AUTO_VALUE, label: AGENT_MODEL_AUTO_LABEL },
            ...models.map((m) => ({
              value: m.id,
              label: typeof m.displayName === "string" && m.displayName ? m.displayName : m.id,
            })),
          ]}
        />
      </Field>

      <div id={AGENT_ID.toolsets} className="flex flex-col gap-2">
        <span className="text-meta font-medium text-fg/85">
          工具权限
          <span aria-hidden="true" className="ml-0.5 text-danger">
            *
          </span>
        </span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {TOOLSET_OPTIONS.map((t) => {
            const checked = d.toolsets.includes(t.value);
            return (
              <Checkbox
                key={t.value}
                className={cn(
                  "oc-btn-tactile flex items-center rounded-lg border px-3 py-2.5",
                  checked
                    ? "border-accent/45 bg-accent-soft text-fg"
                    : "border-border bg-surface text-muted hover:border-border-strong",
                  t.locked && "opacity-100",
                )}
                checked={checked}
                disabled={t.locked}
                onChange={() => toggleToolset(t.value)}
                label={
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{t.label}</span>
                    <span className="text-caption text-faint">{t.hint}</span>
                    {t.locked && <Badge size="sm">必选</Badge>}
                  </span>
                }
              />
            );
          })}
        </div>
        {fieldErr(AGENT_ID.toolsets) && (
          <p className="text-caption font-medium text-danger">{fieldErr(AGENT_ID.toolsets)}</p>
        )}
      </div>

      <div id={AGENT_ID.capabilities} className="flex flex-col gap-2">
        <span className="text-meta font-medium text-fg/85">组合能力（选填）</span>
        <p className="text-caption leading-relaxed text-faint">
          从你已安装的市场技能 / 插件中选择：点击一次设为「必需」，再点设为「可选」，第三次移除。
        </p>
        {capState === "loading" ? (
          <div className="flex flex-wrap gap-1.5">
            <Skeleton className="h-7 w-24 rounded-full" />
            <Skeleton className="h-7 w-28 rounded-full" />
            <Skeleton className="h-7 w-20 rounded-full" />
          </div>
        ) : capState === "error" ? (
          <Alert
            tone="danger"
            density="compact"
            action={
              <Button size="sm" variant="secondary" onClick={onReloadData}>
                重试
              </Button>
            }
          >
            没能读到你已安装的能力，暂时无法选择组合能力。
          </Alert>
        ) : installedCapabilities.length === 0 ? (
          <p className="oc-surface-recessed rounded-xl px-3.5 py-2.5 text-caption text-faint">
            还没有可组合的市场能力 —— 先在对应工作区安装技能或插件，也可以发布不带依赖的专家。
          </p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {installedCapabilities.map((capability) => {
              const selected = d.capabilityDeps.find(
                (item) => item.kind === capability.kind && item.slug === capability.slug,
              );
              return (
                <button
                  type="button"
                  key={`${capability.kind}:${capability.slug}`}
                  onClick={() => cycleCapability(capability)}
                  aria-pressed={Boolean(selected)}
                  title={
                    selected
                      ? selected.optional
                        ? "当前：可选依赖。再点一次移除"
                        : "当前：必需依赖。再点一次改为可选"
                      : "点击设为必需依赖"
                  }
                  className={cn(
                    "oc-btn-tactile rounded-full border px-3 py-1 text-meta outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                    selected
                      ? "oc-badge-craft border-accent/45 bg-accent-soft text-accent"
                      : "border-border/80 bg-surface text-muted hover:border-border-strong hover:text-fg",
                  )}
                >
                  {selected ? (selected.optional ? "可选 · " : "必需 · ") : ""}
                  {capability.kind === "plugin" ? "插件" : "技能"} · {capability.name}
                  <span className="ml-1 font-mono text-micro text-faint">{capability.slug}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3 border-t border-border/80 pt-4">
        {manifestErrors.length > 0 && (
          <Alert tone="danger" density="compact" title="配置校验未通过">
            <ul className="list-disc pl-4">
              {manifestErrors.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </Alert>
        )}
        {friendly.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {friendly.map((f) => (
              <Alert key={f.label} tone={f.tone} density="compact">
                <span className="font-medium">{f.label}：</span>
                {f.message}
                {f.hint && <span className="mt-0.5 block text-muted">{f.hint}</span>}
              </Alert>
            ))}
          </div>
        )}
        <Field
          label="人设与系统提示词（persona）"
          required
          hint="定义专家的角色定位、工作流与回复纪律。"
          error={fieldErr(AGENT_ID.persona)}
        >
          <Textarea
            id={AGENT_ID.persona}
            value={d.persona}
            onChange={(e) => draft.set({ persona: e.target.value })}
            rows={12}
            placeholder={"你是……\n\n工作方式：\n1. ……\n2. ……\n\n纪律：\n- ……"}
            className="min-h-52 resize-y font-mono"
          />
        </Field>
      </div>
    </div>
  );
}

export function StepConnectorContent({
  draft,
  spec,
  decision,
  specError,
  decisionError,
  onBlurSpec,
  onBlurDecision,
}: {
  draft: DraftApi<ConnectorDraft>;
  spec: JsonParse;
  decision: JsonParse;
  specError?: string;
  decisionError?: string;
  onBlurSpec: () => void;
  onBlurDecision: () => void;
}) {
  const d = draft.value;
  const specId = spec.state === "ok" && typeof spec.value.id === "string" ? spec.value.id : null;
  const specLabel =
    spec.state === "ok" && typeof spec.value.label === "string" ? spec.value.label : null;
  const apiOriginsCount =
    decision.state === "ok" &&
    decision.value.audience &&
    typeof decision.value.audience === "object" &&
    Array.isArray((decision.value.audience as { apiOrigins?: unknown[] }).apiOrigins)
      ? (decision.value.audience as { apiOrigins: unknown[] }).apiOrigins.length
      : 0;

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-section font-semibold tracking-tight text-fg">
              1. 插件技术声明（ConnectorSpec）
            </h3>
            <p className="mt-0.5 text-caption text-faint">
              声明插件 id、名称、身份探针（identity）与可执行动作（actions）。
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={spec.state !== "ok"}
            onClick={() =>
              draft.set({
                specJson: JSON.stringify(spec.state === "ok" ? spec.value : {}, null, 2),
              })
            }
          >
            格式化 JSON
          </Button>
        </div>

        <Field label="插件 ConnectorSpec JSON" required error={specError}>
          <Textarea
            id={CONNECTOR_ID.spec}
            value={d.specJson}
            onChange={(e) => draft.set({ specJson: e.target.value })}
            onBlur={onBlurSpec}
            rows={13}
            className="min-h-52 resize-y font-mono"
            placeholder={'{"id":"my-plugin","label":"我的插件","identity":{…},"actions":{…}}'}
          />
        </Field>

        {spec.state === "ok" && (
          <div className="flex flex-wrap items-center gap-1.5 text-caption text-success">
            <CheckCircle2 size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>JSON 格式正确</span>
            {specId && <Badge tone="neutral" size="sm">id: {specId}</Badge>}
            {specLabel && <Badge tone="neutral" size="sm">{specLabel}</Badge>}
            {spec.actions > 0 && <Badge tone="info" size="sm">{spec.actions} 个 action</Badge>}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2.5 border-t border-border/80 pt-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-section font-semibold tracking-tight text-fg">
              2. 安全权限建议（SecurityDecision）
            </h3>
            <p className="mt-0.5 text-caption text-faint">
              声明固定网络来源（apiOrigins）与各动作读写影响，平台会独立核对。
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={decision.state !== "ok"}
            onClick={() =>
              draft.set({
                decisionJson: JSON.stringify(
                  decision.state === "ok" ? decision.value : {},
                  null,
                  2,
                ),
              })
            }
          >
            格式化 JSON
          </Button>
        </div>

        <Field label="发布者建议的 SecurityDecision JSON" required error={decisionError}>
          <Textarea
            id={CONNECTOR_ID.decision}
            value={d.decisionJson}
            onChange={(e) => draft.set({ decisionJson: e.target.value })}
            onBlur={onBlurDecision}
            rows={9}
            className="resize-y font-mono"
            placeholder={
              '{"audience":{"apiOrigins":["https://api.example.com:443"]},"actions":{"list":{"effect":"read"}}}'
            }
          />
        </Field>

        {decision.state === "ok" && (
          <div className="flex flex-wrap items-center gap-1.5 text-caption text-success">
            <CheckCircle2 size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>JSON 格式正确</span>
            {apiOriginsCount > 0 && (
              <Badge tone="info" size="sm">
                {apiOriginsCount} 个固定域名
              </Badge>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
