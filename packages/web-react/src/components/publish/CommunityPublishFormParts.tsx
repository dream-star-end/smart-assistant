import { MARKETPLACE_CATEGORIES } from "@openclaude/protocol/marketplaceTaxonomy";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Sparkles,
  Upload,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useDeveloperMode } from "../../lib/developerMode";
import {
  OUTCOMES_MAX,
  OUTCOME_MAX_LEN,
  USE_CASES_MAX,
  USE_CASE_MAX_LEN,
  USE_CASE_MIN_LEN,
} from "../../lib/marketplace";
import type { MarketplaceKind, MarketplacePublishResult } from "../../lib/types";
import type { FriendlyFlag } from "../../lib/riskFlags";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Field,
  Input,
  Notice,
  Select,
  type SelectOption,
  Textarea,
} from "../ui";
import { AGENT_TOOLSET_OPTIONS, PUBLISH_KIND_META } from "./publishHelpers";

const CATEGORY_OPTIONS: SelectOption[] = MARKETPLACE_CATEGORIES.map((cat) => ({
  value: cat.id,
  label: cat.label,
}));

function getUseCaseValidation(
  useCasesText: string,
  useCasesList: readonly string[],
): { hint: string; hasError: boolean } {
  let hint: string;
  if (useCasesList.length === 0) {
    hint = `已填 0 / ${USE_CASES_MAX} 条（至少 1 条，每条 ${USE_CASE_MIN_LEN}–${USE_CASE_MAX_LEN} 字）`;
  } else if (useCasesList.length > USE_CASES_MAX) {
    hint = `已填 ${useCasesList.length} 条，超出上限（最多 ${USE_CASES_MAX} 条）`;
  } else {
    const invalidIdx = useCasesList.findIndex(
      (line) => line.length < USE_CASE_MIN_LEN || line.length > USE_CASE_MAX_LEN,
    );
    hint =
      invalidIdx >= 0
        ? `第 ${invalidIdx + 1} 条长度为 ${useCasesList[invalidIdx].length} 字，需在 ${USE_CASE_MIN_LEN}–${USE_CASE_MAX_LEN} 字之间`
        : `已填 ${useCasesList.length} / ${USE_CASES_MAX} 条，符合发布要求`;
  }
  const hasError =
    useCasesText.trim().length > 0 &&
    (useCasesList.length > USE_CASES_MAX ||
      useCasesList.some((line) => line.length < USE_CASE_MIN_LEN || line.length > USE_CASE_MAX_LEN));
  return { hint, hasError };
}

function AdvancedIdDetails({
  kind,
  slug,
  version,
  developerMode,
  open,
  onToggle,
  onSlugChange,
  onVersionChange,
}: {
  kind: MarketplaceKind;
  slug: string;
  version: string;
  developerMode: boolean;
  open: boolean;
  onToggle: () => void;
  onSlugChange: (value: string) => void;
  onVersionChange: (value: string) => void;
}) {
  return (
    <details
      data-testid="publish-advanced-id-details"
      open={open}
      className="group rounded-xl border border-border/75 bg-hover/20"
    >
      <summary
        onClick={(e) => {
          e.preventDefault();
          onToggle();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle();
          }
        }}
        className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-caption font-medium text-muted select-none transition-colors hover:text-fg [&::-webkit-details-marker]:hidden"
      >
        <span className="truncate">
          高级选项（{kind !== "connector" ? "唯一标识与版本号" : "版本号"}）
        </span>
        <span className="flex shrink-0 items-center gap-1.5 font-mono text-micro text-faint">
          <span>
            {kind !== "connector"
              ? `${slug || "自动生成"} · v${version || "1.0.0"}`
              : `v${version || "1.0.0"}`}
          </span>
          <ChevronDown
            size={14}
            aria-hidden="true"
            className="transition-transform duration-150 group-open:rotate-180"
          />
        </span>
      </summary>
      <div className="grid grid-cols-1 gap-3 border-t border-border/60 p-3 sm:grid-cols-2">
        {kind !== "connector" && (
          <Field
            label={developerMode ? "唯一标识（Slug）" : "唯一标识（自动生成，可不改）"}
            hint="小写字母、数字和连字符（2–64 位），中文名称会自动生成"
          >
            <Input
              value={slug}
              placeholder={
                kind === "agent"
                  ? "自动生成，如 weekly-report-agent"
                  : "自动生成，如 weekly-report-skill"
              }
              className="font-mono"
              onChange={(e) => onSlugChange(e.target.value)}
            />
          </Field>
        )}
        <Field
          label={developerMode ? "版本号" : "发布版本号"}
          hint={
            developerMode
              ? "遵循语义化版本 x.y.z，同 Slug 自动递增补丁位"
              : "默认自动分配并递增（格式如 1.0.0）"
          }
        >
          <Input
            value={version}
            placeholder="1.0.0"
            className="font-mono"
            onChange={(e) => onVersionChange(e.target.value)}
          />
        </Field>
      </div>
    </details>
  );
}

export function CommonStorefrontFields({
  kind,
  name,
  slug,
  version,
  category,
  description,
  useCasesText,
  useCasesList,
  tagsText,
  onNameChange,
  onSlugChange,
  onVersionChange,
  onCategoryChange,
  onDescriptionChange,
  onUseCasesChange,
  onTagsChange,
}: {
  kind: MarketplaceKind;
  name: string;
  slug: string;
  version: string;
  category: string;
  description: string;
  useCasesText: string;
  useCasesList: readonly string[];
  tagsText: string;
  onNameChange: (value: string) => void;
  onSlugChange: (value: string) => void;
  onVersionChange: (value: string) => void;
  onCategoryChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onUseCasesChange: (value: string) => void;
  onTagsChange: (value: string) => void;
}) {
  const [developerMode] = useDeveloperMode();
  const [advancedOpen, setAdvancedOpen] = useState(developerMode);
  useEffect(() => {
    if (developerMode) setAdvancedOpen(true);
  }, [developerMode]);

  const kindMeta = PUBLISH_KIND_META[kind];
  const selectedCategoryDef = MARKETPLACE_CATEGORIES.find((c) => c.id === category) ?? null;
  const { hint: useCaseHint, hasError: useCaseHasError } = getUseCaseValidation(
    useCasesText,
    useCasesList,
  );

  return (
    <>
      <div className={kind !== "connector" ? "grid grid-cols-1 gap-3 sm:grid-cols-2" : ""}>
        {kind !== "connector" && (
          <Field label={`${kindMeta.noun}名称`} required>
            <Input
              value={name}
              placeholder={kind === "agent" ? "例如：周报整理专家" : "例如：周报提炼技能"}
              onChange={(e) => onNameChange(e.target.value)}
            />
          </Field>
        )}
        <Field
          label="社区分类"
          required
          hint={selectedCategoryDef?.blurb ?? "决定在社区市场中的展示分区"}
        >
          <Select
            aria-label="社区分类"
            value={category}
            placeholder="请选择分类…"
            options={CATEGORY_OPTIONS}
            onValueChange={onCategoryChange}
          />
        </Field>
      </div>

      <AdvancedIdDetails
        kind={kind}
        slug={slug}
        version={version}
        developerMode={developerMode}
        open={advancedOpen}
        onToggle={() => setAdvancedOpen((prev) => !prev)}
        onSlugChange={onSlugChange}
        onVersionChange={onVersionChange}
      />

      {kind !== "connector" && (
        <Field label="一句话简介" required>
          <Textarea
            rows={2}
            value={description}
            placeholder={`简要说明该${kindMeta.noun}解决什么问题、适合谁使用`}
            onChange={(e) => onDescriptionChange(e.target.value)}
          />
        </Field>
      )}

      <Field
        label="适用场景（每行 1 条，必填 1–4 条）"
        required
        hint={useCaseHint}
        error={useCaseHasError ? useCaseHint : undefined}
      >
        <Textarea
          rows={3}
          value={useCasesText}
          placeholder={"每周五汇总研发与产品进展生成高管周报\n将零散会议记录整理为带负责人与截止时间的行动清单"}
          onChange={(e) => onUseCasesChange(e.target.value)}
        />
      </Field>

      <Field label="标签" hint="用中/英文逗号分隔，便于搜索发现">
        <Input
          value={tagsText}
          placeholder="效率, 办公, 自动化"
          onChange={(e) => onTagsChange(e.target.value)}
        />
      </Field>
    </>
  );
}

export type JsonParseState =
  | { empty: true; value: null; error: null }
  | { empty: false; value: Record<string, unknown>; error: null }
  | { empty: false; value: null; error: string };

export function parseJsonObject(raw: string, fieldLabel: string): JsonParseState {
  const trimmed = raw.trim();
  if (!trimmed) return { empty: true, value: null, error: null };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { empty: false, value: null, error: `${fieldLabel} 必须是 JSON 对象` };
    }
    return { empty: false, value: parsed as Record<string, unknown>, error: null };
  } catch {
    return { empty: false, value: null, error: `${fieldLabel} JSON 格式有误，请检查引号、逗号和括号` };
  }
}

export function PublishReceiptPanel({
  kindNoun,
  receipt,
  receiptFlags,
  onPublishAnother,
  onClose,
}: {
  kindNoun: string;
  receipt: MarketplacePublishResult;
  receiptFlags: readonly FriendlyFlag[];
  onPublishAnother: () => void;
  onClose: () => void;
}) {
  const [developerMode] = useDeveloperMode();
  return (
    <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-5">
      <Alert
        tone="success"
        icon={<CheckCircle2 size={16} />}
        title={`已提交社区${kindNoun}审核`}
      >
        <p>{receipt.note || "已进入平台审核流程，可在「我的社区发布」实时跟踪进度。"}</p>
      </Alert>

      <Notice
        tone="info"
        title="审核进度与通知说明"
        details={`versionId: ${receipt.versionId}\nstatus: ${receipt.status}`}
        detailsLabel="查看回执编号"
      >
        <p>
          预计 <strong>1–2 个工作日</strong>内完成安全扫描与人工审核。审核通过或需要补充修改时，系统会通过<strong>站内消息</strong>通知你，也可随时在「我的社区发布」查看实时状态。
        </p>
        {developerMode && (
          <p className="mt-1.5 text-caption text-muted">
            版本编号：<code className="font-mono text-fg">{receipt.versionId}</code>
          </p>
        )}
      </Notice>

      {receiptFlags.length > 0 && (
        <Alert
          tone="warning"
          density="compact"
          title="安全扫描温和提示（非阻断）"
          icon={<AlertTriangle size={14} />}
        >
          <ul className="mt-1 list-disc space-y-1 pl-4 text-caption">
            {receiptFlags.map((flag, idx) => (
              <li key={`${flag.label}-${idx}`}>
                <span className="font-medium text-fg">{flag.label}：</span>
                {flag.message}
              </li>
            ))}
          </ul>
        </Alert>
      )}

      <div className="mt-auto flex items-center justify-end gap-2 border-t border-border pt-4">
        <Button type="button" variant="secondary" size="sm" onClick={onPublishAnother}>
          继续发布其他
        </Button>
        <Button type="button" variant="primary" size="sm" onClick={onClose}>
          完成并关闭
        </Button>
      </div>
    </div>
  );
}

export function AgentPublishSection({
  model,
  modelOptions,
  modelsLoading,
  toolsets,
  persona,
  displayName,
  avatarEmoji,
  skillDepsText,
  greeting,
  onModelChange,
  onToggleToolset,
  onPersonaChange,
  onDisplayNameChange,
  onAvatarEmojiChange,
  onSkillDepsChange,
  onGreetingChange,
}: {
  model: string;
  modelOptions: SelectOption[];
  modelsLoading: boolean;
  toolsets: readonly string[];
  persona: string;
  displayName: string;
  avatarEmoji: string;
  skillDepsText: string;
  greeting: string;
  onModelChange: (value: string) => void;
  onToggleToolset: (toolsetId: string, checked: boolean) => void;
  onPersonaChange: (value: string) => void;
  onDisplayNameChange: (value: string) => void;
  onAvatarEmojiChange: (value: string) => void;
  onSkillDepsChange: (value: string) => void;
  onGreetingChange: (value: string) => void;
}) {
  const [developerMode] = useDeveloperMode();
  return (
    <div className="space-y-3.5 border-t border-border/70 pt-3.5">
      <Field
        label="运行模型"
        required
        hint={modelsLoading ? "正在加载公开模型目录…" : "专家上架后默认使用的公开模型"}
      >
        <Select
          aria-label="运行模型"
          value={model}
          placeholder={modelsLoading ? "加载模型中…" : "请选择公开模型…"}
          options={modelOptions}
          disabled={modelsLoading && modelOptions.length === 0}
          onValueChange={onModelChange}
        />
      </Field>

      <div className="space-y-1.5">
        <div className="text-meta font-medium text-fg/85">
          {developerMode ? "工具集白名单" : "允许使用的能力"}
          <span className="ml-0.5 text-danger">*</span>
        </div>
        <div className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-hover/30 p-3 sm:grid-cols-2">
          {AGENT_TOOLSET_OPTIONS.map((opt) => (
            <Checkbox
              key={opt.id}
              label={developerMode ? opt.label : opt.label.replace(/\s*\([a-z_]+\)$/i, "")}
              description={opt.description}
              checked={toolsets.includes(opt.id)}
              onChange={(e) => onToggleToolset(opt.id, e.target.checked)}
            />
          ))}
        </div>
      </div>

      <Field
        label={developerMode ? "专家人设正文（Persona）" : "专家角色说明"}
        required
        hint="系统将对角色说明做安全扫描，请勿写入密钥、内网地址或异常引导指令。"
      >
        <Textarea
          rows={6}
          value={persona}
          placeholder="描述该专家的角色定位、工作流程、输出规范与边界约束…"
          onChange={(e) => onPersonaChange(e.target.value)}
        />
      </Field>

      <AgentOptionalMetaFields
        developerMode={developerMode}
        displayName={displayName}
        avatarEmoji={avatarEmoji}
        skillDepsText={skillDepsText}
        greeting={greeting}
        onDisplayNameChange={onDisplayNameChange}
        onAvatarEmojiChange={onAvatarEmojiChange}
        onSkillDepsChange={onSkillDepsChange}
        onGreetingChange={onGreetingChange}
      />
    </div>
  );
}

function AgentOptionalMetaFields({
  developerMode,
  displayName,
  avatarEmoji,
  skillDepsText,
  greeting,
  onDisplayNameChange,
  onAvatarEmojiChange,
  onSkillDepsChange,
  onGreetingChange,
}: {
  developerMode: boolean;
  displayName: string;
  avatarEmoji: string;
  skillDepsText: string;
  greeting: string;
  onDisplayNameChange: (value: string) => void;
  onAvatarEmojiChange: (value: string) => void;
  onSkillDepsChange: (value: string) => void;
  onGreetingChange: (value: string) => void;
}) {
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label="展示昵称（可选）">
          <Input
            value={displayName}
            placeholder="如：周报助手"
            onChange={(e) => onDisplayNameChange(e.target.value)}
          />
        </Field>
        <Field label="头像 Emoji（可选）">
          <Input
            value={avatarEmoji}
            placeholder="如：🧭"
            onChange={(e) => onAvatarEmojiChange(e.target.value)}
          />
        </Field>
        <Field label={developerMode ? "依赖社区技能 Slug（可选）" : "关联社区技能（可选）"}>
          <Input
            value={skillDepsText}
            placeholder={
              developerMode ? "逗号分隔，如：doc-polish" : "逗号分隔技能标识，如：doc-polish"
            }
            className="font-mono"
            onChange={(e) => onSkillDepsChange(e.target.value)}
          />
        </Field>
      </div>

      <Field label="开场白（可选）">
        <Input
          value={greeting}
          placeholder="用户打开与该专家对话时的第一句引导语"
          onChange={(e) => onGreetingChange(e.target.value)}
        />
      </Field>
    </>
  );
}

export function SkillPublishSection({
  skillBody,
  extraSkillFiles,
  onSkillBodyChange,
}: {
  skillBody: string;
  extraSkillFiles: ReadonlyArray<{ path: string; content: string }>;
  onSkillBodyChange: (value: string) => void;
}) {
  const [developerMode] = useDeveloperMode();
  return (
    <div className="space-y-3 border-t border-border/70 pt-3.5">
      <Field
        label={developerMode ? "技能正文（SKILL.md）" : "技能正文"}
        required
        hint="支持 Markdown 格式；提交前将进行安全扫描，请勿包含真实密钥或内部令牌。"
      >
        <Textarea
          rows={8}
          value={skillBody}
          placeholder={"# 目标\n说明这个技能何时触发、执行步骤与输出要求…"}
          className="font-mono text-caption"
          onChange={(e) => onSkillBodyChange(e.target.value)}
        />
      </Field>
      {extraSkillFiles.length > 0 && (
        <div className="rounded-lg border border-border/70 bg-hover/40 px-3 py-2 text-caption text-muted">
          已保留 {extraSkillFiles.length} 个附属文件：
          <span className="ml-1 font-mono">
            {extraSkillFiles.map((f) => f.path).join(", ")}
          </span>
        </div>
      )}
    </div>
  );
}

export function ConnectorPublishBanner({
  onAskInChat,
  onOpenApiImport,
}: {
  onAskInChat?: () => void;
  onOpenApiImport?: () => void;
}) {
  return (
    <div
      data-testid="connector-publish-ai-card"
      className="flex flex-col gap-3 rounded-2xl border border-border bg-bg/55 p-4"
    >
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2 text-body font-semibold text-fg">
          <Sparkles size={15} className="shrink-0 text-accent" aria-hidden="true" />
          <span>让 AI 帮我生成并发布</span>
          <Badge tone="accent" size="sm">
            推荐
          </Badge>
        </div>
        <p className="text-meta leading-relaxed text-muted">
          不需要手写 JSON！告诉 AI 你想连接的 API 或贴上接口文档链接，AI 会自动生成配置、完成安全校验并列出清晰确认单，你确认一下即可提交。
        </p>
      </div>

      {(onAskInChat || onOpenApiImport) && (
        <div className="flex flex-wrap items-center gap-2">
          {onAskInChat && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="connector-publish-ai-assist"
              onClick={onAskInChat}
            >
              <Sparkles size={14} aria-hidden="true" />
              <span>让 AI 帮我生成并发布</span>
            </Button>
          )}
          {onOpenApiImport && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="connector-publish-openapi-import"
              onClick={onOpenApiImport}
            >
              <FileCode2 size={14} aria-hidden="true" />
              <span>导入 OpenAPI 3.x 自动生成</span>
            </Button>
          )}
        </div>
      )}

      <p className="text-caption leading-relaxed text-faint">
        如果只是自己连接现成的远程 MCP 服务，直接前往「插件 → 添加插件 → 粘贴 MCP 地址或配置」即可，无需发布到社区。
      </p>
    </div>
  );
}

export function ConnectorPublishSection({
  specText,
  securityDecisionText,
  specJsonState,
  securityDecisionJsonState,
  onSpecChange,
  onSecurityDecisionChange,
  onFillTemplate,
}: {
  specText: string;
  securityDecisionText: string;
  specJsonState: JsonParseState;
  securityDecisionJsonState: JsonParseState;
  onSpecChange: (value: string) => void;
  onSecurityDecisionChange: (value: string) => void;
  onFillTemplate: () => void;
}) {
  const previewId =
    specJsonState.value && typeof specJsonState.value.id === "string"
      ? specJsonState.value.id
      : "";
  const previewActions =
    specJsonState.value && Array.isArray(specJsonState.value.actions)
      ? specJsonState.value.actions.length
      : 0;

  return (
    <div className="space-y-3.5 border-t border-border/70 pt-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-meta font-medium text-fg">声明式连接器规格</span>
          {previewId && (
            <Badge tone="info" size="sm">
              {previewId} · {previewActions} 个动作
            </Badge>
          )}
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={onFillTemplate}>
          <Upload size={13} aria-hidden="true" />
          <span>填入标准示例模板</span>
        </Button>
      </div>

      <Field
        label="ConnectorSpec JSON"
        required
        hint="须包含 id、label、authMode、actions 与 identity 探针定义。"
        error={specJsonState.error ?? undefined}
      >
        <Textarea
          rows={8}
          value={specText}
          placeholder='{"id": "my-api-connector", "label": "示例插件", "authMode": "static-token", ...}'
          className="font-mono text-caption"
          onChange={(e) => onSpecChange(e.target.value)}
        />
      </Field>

      <Field
        label="SecurityDecision JSON"
        required
        hint="声明授权域名（apiOrigins / authorizationOrigins / tokenOrigins）建议；最终以平台审核签名为准。"
        error={securityDecisionJsonState.error ?? undefined}
      >
        <Textarea
          rows={5}
          value={securityDecisionText}
          placeholder='{"audience": {"authorizationOrigins": [], "tokenOrigins": [], "apiOrigins": ["https://api.example.com:443"], "unauthenticatedUploadOrigins": []}, "actions": {}}'
          className="font-mono text-caption"
          onChange={(e) => onSecurityDecisionChange(e.target.value)}
        />
      </Field>
    </div>
  );
}

export function PublishOptionalStorefrontSection({
  open,
  outcomeExamplesText,
  outcomeCount,
  humanMd,
  onToggle,
  onOutcomeExamplesChange,
  onHumanMdChange,
}: {
  open: boolean;
  outcomeExamplesText: string;
  outcomeCount: number;
  humanMd: string;
  onToggle: () => void;
  onOutcomeExamplesChange: (value: string) => void;
  onHumanMdChange: (value: string) => void;
}) {
  return (
    <div className="rounded-lg border border-border/70 bg-hover/25">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center justify-between px-3 py-2.5 text-left text-meta font-medium text-fg transition-colors hover:bg-hover/60"
      >
        <span>可选商品介绍（效果示例 / 详细介绍）</span>
        {open ? (
          <ChevronDown size={15} aria-hidden="true" className="text-muted" />
        ) : (
          <ChevronRight size={15} aria-hidden="true" className="text-muted" />
        )}
      </button>
      {open && (
        <div className="space-y-3 border-t border-border/60 px-3 py-3">
          <Field
            label="效果示例（每行 1 条，最多 4 条）"
            hint={`例如「输入原始会议纪要 → 输出结构化纪要与待办表」，每条不超过 ${OUTCOME_MAX_LEN} 字（当前 ${outcomeCount} / ${OUTCOMES_MAX} 条）`}
          >
            <Textarea
              rows={3}
              value={outcomeExamplesText}
              placeholder="输入 3 份项目周报原文 → 输出按风险等级排序的管理层汇总"
              onChange={(e) => onOutcomeExamplesChange(e.target.value)}
            />
          </Field>
          <Field
            label="详细介绍（Markdown，可选）"
            hint="展示在社区详情页的完整使用说明与注意事项，上限 16384 字"
          >
            <Textarea
              rows={4}
              value={humanMd}
              placeholder="补充适用前提、推荐用法与最佳实践…"
              onChange={(e) => onHumanMdChange(e.target.value)}
            />
          </Field>
        </div>
      )}
    </div>
  );
}

export function PublishRiskFlagsPanel({ flags }: { flags: readonly FriendlyFlag[] }) {
  if (flags.length === 0) return null;
  return (
    <div
      data-testid="publish-risk-flags"
      className="oc-callout oc-callout-danger space-y-2 rounded-xl p-3"
    >
      <div className="text-meta font-semibold text-danger">
        命中安全扫描规则，请按以下指引修正后重试：
      </div>
      <ul className="space-y-2">
        {flags.map((flag, idx) => (
          <li
            key={`${flag.label}-${idx}`}
            className="rounded-lg border border-border/70 bg-surface px-3 py-2 text-caption"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={flag.tone} size="sm">
                {flag.label}
              </Badge>
              <span className="font-medium text-fg">{flag.message}</span>
            </div>
            {flag.hint && <p className="mt-1 leading-relaxed text-muted">{flag.hint}</p>}
            {flag.sample && (
              <code className="mt-1 block truncate rounded bg-hover px-2 py-1 font-mono text-micro text-muted">
                {flag.sample}
              </code>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
