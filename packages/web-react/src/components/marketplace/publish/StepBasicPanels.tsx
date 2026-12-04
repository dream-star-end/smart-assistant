import { MARKETPLACE_CATEGORIES } from "@openclaude/protocol/browser";
import { Check, ChevronDown, FileCode2, Settings2 } from "lucide-react";
import { useId } from "react";
import { suggestSlug } from "../../../lib/marketplace";
import type { SkillSummary } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { Alert, Badge, Button, Field, Input } from "../../ui";
import { SkillImportPicker } from "../SkillImportPicker";
import {
  AGENT_ID,
  type AgentDraft,
  CONNECTOR_ID,
  type ConnectorDraft,
  type DraftApi,
  type MetaErrors,
  SKILL_ID,
  SLUG_HINT,
  type SkillDraft,
  VERSION_HINT,
  parseTagList,
} from "./types";

/** 分类可视化选择网格（保留完整 a11y + Field aria-invalid 绑定）。 */
function CategoryGrid({
  id,
  value,
  onChange,
  error,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  error?: string;
}) {
  const selected = MARKETPLACE_CATEGORIES.find((c) => c.id === value);
  return (
    <Field
      label="分类"
      required
      htmlFor={id}
      hint={selected?.blurb ?? "选择最贴合这项能力的应用领域，帮助用户在市场中快速找到它。"}
      error={error}
    >
      <div
        id={id}
        role="radiogroup"
        aria-label="能力分类"
        tabIndex={-1}
        className="grid grid-cols-2 gap-2 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:grid-cols-3"
      >
        {MARKETPLACE_CATEGORIES.map((c) => {
          const active = value === c.id;
          return (
            <button
              key={c.id}
              type="button"
              // biome-ignore lint/a11y/useSemanticElements: tactile category card radio group
              role="radio"
              aria-checked={active}
              onClick={() => onChange(c.id)}
              className={cn(
                "oc-btn-tactile flex min-h-11 flex-col items-start justify-center rounded-xl border px-3 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "border-accent/45 bg-accent-soft/55 text-fg"
                  : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg",
              )}
            >
              <span className="flex w-full items-center justify-between gap-1.5 text-meta font-semibold tracking-tight">
                <span className="truncate">{c.label}</span>
                {active && (
                  <Check
                    size={13}
                    strokeWidth={2.2}
                    aria-hidden="true"
                    className="shrink-0 text-accent"
                  />
                )}
              </span>
              <span className="mt-0.5 line-clamp-1 text-caption text-faint">{c.blurb}</span>
            </button>
          );
        })}
      </div>
    </Field>
  );
}

/** 轻量标签输入 + 实时胶囊预览。 */
function TagsField({
  id,
  value,
  onChange,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
}) {
  const parsed = parseTagList(value);
  return (
    <div className="flex flex-col gap-2">
      <Field label="标签" hint="选填，用逗号分隔，建议 3–5 个关键词。">
        <Input
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
        />
      </Field>
      {parsed.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" aria-label="标签预览">
          {Array.from(new Set(parsed)).map((tag) => (
            <Badge key={tag} tone="neutral" size="sm">
              {tag}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

/** 默认折叠的高级标识设置（slug + version）；有错误或重新提交时自动展开。 */
function AdvancedIdentitySection({
  open,
  onOpenChange,
  slug,
  version,
  slugId,
  versionId,
  slugError,
  versionError,
  onSlugChange,
  onVersionChange,
  showSlug = true,
  slugPlaceholder,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  slug?: string;
  version: string;
  slugId?: string;
  versionId: string;
  slugError?: string;
  versionError?: string;
  onSlugChange?: (next: string) => void;
  onVersionChange: (next: string) => void;
  showSlug?: boolean;
  slugPlaceholder?: string;
}) {
  const bodyId = useId();
  const hasError = Boolean(slugError || versionError);

  return (
    <div className="oc-surface-recessed rounded-xl border border-border/80">
      <button
        type="button"
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left outline-none transition-colors hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Settings2 size={14} strokeWidth={1.85} aria-hidden="true" className="shrink-0 text-faint" />
          <span className="text-meta font-medium text-fg">高级标识设置</span>
          <span className="truncate font-mono text-caption text-faint">
            {showSlug ? `${slug || "自动推导"} · v${version || "1.0.0"}` : `v${version || "1.0.0"}`}
          </span>
          {hasError && (
            <Badge tone="danger" size="sm">
              需修正
            </Badge>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-caption text-muted">
          {open ? "收起" : "自定义"}
          <ChevronDown
            size={14}
            strokeWidth={1.85}
            aria-hidden="true"
            className={cn("transition-transform duration-150", open && "rotate-180")}
          />
        </span>
      </button>

      {open && (
        <div id={bodyId} className="border-t border-border/70 px-3.5 py-3.5">
          <div className={cn("grid grid-cols-1 gap-3", showSlug && "md:grid-cols-2")}>
            {showSlug && slugId && onSlugChange && (
              <Field label="标识 slug" required hint={SLUG_HINT} error={slugError}>
                <Input
                  id={slugId}
                  value={slug ?? ""}
                  onChange={(e) => onSlugChange(e.target.value)}
                  placeholder={slugPlaceholder ?? "my-capability"}
                  className="font-mono"
                />
              </Field>
            )}
            <Field label="版本号" required hint={VERSION_HINT} error={versionError}>
              <Input
                id={versionId}
                value={version}
                onChange={(e) => onVersionChange(e.target.value)}
                placeholder="1.0.0"
                className="font-mono"
              />
            </Field>
          </div>
        </div>
      )}
    </div>
  );
}

export function StepSkillBasic({
  draft,
  mySkills,
  skillsFailed,
  onReloadSkills,
  importing,
  importNote,
  onImportSkill,
  advancedOpen,
  onAdvancedOpenChange,
  fieldErr,
  metaErrors,
}: {
  draft: DraftApi<SkillDraft>;
  mySkills: SkillSummary[];
  skillsFailed: boolean;
  onReloadSkills: () => void;
  importing: string | null;
  importNote: { tone: "info" | "warning"; text: string } | null;
  onImportSkill: (skill: SkillSummary) => void;
  advancedOpen: boolean;
  onAdvancedOpenChange: (next: boolean) => void;
  fieldErr: (id: string) => string | undefined;
  metaErrors: MetaErrors;
}) {
  const d = draft.value;

  return (
    <div className="flex flex-col gap-5">
      {(mySkills.length > 0 || skillsFailed) && (
        <div className="oc-surface-recessed flex flex-col gap-2 rounded-xl border border-border/80 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-meta font-semibold text-fg">
              <FileCode2 size={14} strokeWidth={1.85} aria-hidden="true" className="text-accent" />
              从我已有的技能一键导入
            </span>
            <span className="text-caption text-faint">自动填好名称、简介、正文与附属文件</span>
          </div>
          {skillsFailed ? (
            <p className="text-caption text-faint">
              没能读到你的技能列表。
              <Button variant="link" size="sm" onClick={onReloadSkills}>
                重试
              </Button>
            </p>
          ) : (
            <SkillImportPicker
              skills={mySkills}
              importing={importing}
              onSelect={onImportSkill}
            />
          )}
          {importNote && (
            <p
              className={cn(
                "text-caption",
                importNote.tone === "warning" ? "text-warning" : "text-muted",
              )}
            >
              {importNote.text}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-col gap-4">
        <Field label="显示名称" required error={fieldErr(SKILL_ID.name)}>
          <Input
            id={SKILL_ID.name}
            value={d.name}
            onChange={(e) =>
              draft.set((cur) => ({
                name: e.target.value,
                ...(cur.slugTouched ? {} : { slug: suggestSlug(e.target.value) }),
              }))
            }
            placeholder="例：学术翻译"
          />
        </Field>

        <Field label="一句话简介" required error={fieldErr(SKILL_ID.description)}>
          <Input
            id={SKILL_ID.description}
            value={d.description}
            onChange={(e) => draft.set({ description: e.target.value })}
            placeholder="把中文学术论文翻译成地道英文，保留术语。"
          />
        </Field>

        <CategoryGrid
          id={`${SKILL_ID.meta}-category`}
          value={d.meta.category}
          onChange={(category) => draft.set({ meta: { ...d.meta, category } })}
          error={metaErrors.category}
        />

        <TagsField
          id={SKILL_ID.tags}
          value={d.tags}
          onChange={(tags) => draft.set({ tags })}
          placeholder="翻译, 学术"
        />

        <AdvancedIdentitySection
          open={advancedOpen}
          onOpenChange={onAdvancedOpenChange}
          slug={d.slug}
          version={d.version}
          slugId={SKILL_ID.slug}
          versionId={SKILL_ID.version}
          slugError={fieldErr(SKILL_ID.slug)}
          versionError={fieldErr(SKILL_ID.version)}
          slugPlaceholder="academic-translate"
          onSlugChange={(slug) => draft.set({ slug, slugTouched: true })}
          onVersionChange={(version) => draft.set({ version })}
        />
      </div>
    </div>
  );
}

export function StepAgentBasic({
  draft,
  advancedOpen,
  onAdvancedOpenChange,
  fieldErr,
  metaErrors,
}: {
  draft: DraftApi<AgentDraft>;
  advancedOpen: boolean;
  onAdvancedOpenChange: (next: boolean) => void;
  fieldErr: (id: string) => string | undefined;
  metaErrors: MetaErrors;
}) {
  const d = draft.value;

  return (
    <div className="flex flex-col gap-4">
      <Alert tone="info" density="compact">
        智能体 = 推荐模型 + 工具权限 + 人设 + 可组合的技能 / 插件。安装时必需能力与智能体原子落地，插件账号仍由用户在管理中心授权。
      </Alert>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_140px]">
        <Field label="智能体名称" required error={fieldErr(AGENT_ID.name)}>
          <Input
            id={AGENT_ID.name}
            value={d.name}
            onChange={(e) =>
              draft.set((cur) => ({
                name: e.target.value,
                ...(cur.slugTouched ? {} : { slug: suggestSlug(e.target.value) }),
              }))
            }
            placeholder="例：法律顾问"
          />
        </Field>
        <Field label="头像 Emoji" hint="选填">
          <Input
            id={AGENT_ID.avatar}
            value={d.avatarEmoji}
            onChange={(e) => draft.set({ avatarEmoji: e.target.value })}
            placeholder="🤖"
          />
        </Field>
      </div>

      <Field label="一句话简介" required error={fieldErr(AGENT_ID.description)}>
        <Input
          id={AGENT_ID.description}
          value={d.description}
          onChange={(e) => draft.set({ description: e.target.value })}
          placeholder="面向合同审阅与合规问答的法律顾问。"
        />
      </Field>

      <CategoryGrid
        id={`${AGENT_ID.meta}-category`}
        value={d.meta.category}
        onChange={(category) => draft.set({ meta: { ...d.meta, category } })}
        error={metaErrors.category}
      />

      <TagsField
        id={AGENT_ID.tags}
        value={d.tags}
        onChange={(tags) => draft.set({ tags })}
        placeholder="法律, 咨询"
      />

      <AdvancedIdentitySection
        open={advancedOpen}
        onOpenChange={onAdvancedOpenChange}
        slug={d.slug}
        version={d.version}
        slugId={AGENT_ID.slug}
        versionId={AGENT_ID.version}
        slugError={fieldErr(AGENT_ID.slug)}
        versionError={fieldErr(AGENT_ID.version)}
        slugPlaceholder="legal-advisor"
        onSlugChange={(slug) => draft.set({ slug, slugTouched: true })}
        onVersionChange={(version) => draft.set({ version })}
      />
    </div>
  );
}

export function StepConnectorBasic({
  draft,
  advancedOpen,
  onAdvancedOpenChange,
  fieldErr,
  metaErrors,
}: {
  draft: DraftApi<ConnectorDraft>;
  advancedOpen: boolean;
  onAdvancedOpenChange: (next: boolean) => void;
  fieldErr: (id: string) => string | undefined;
  metaErrors: MetaErrors;
}) {
  const d = draft.value;

  return (
    <div className="flex flex-col gap-4">
      <Alert tone="info" density="compact" title="插件 · AI 自动审核">
        当前支持无需运行自定义代码的声明式插件。名称与标识将自动读取自第 2 步的 ConnectorSpec 声明；平台会独立核对固定网络来源、凭据位置与每个动作的读写效果，高风险项转人工复核。OAuth2 社区插件须自带 OAuth 应用（BYOA）。
      </Alert>

      <CategoryGrid
        id={`${CONNECTOR_ID.meta}-category`}
        value={d.meta.category}
        onChange={(category) => draft.set({ meta: { ...d.meta, category } })}
        error={metaErrors.category}
      />

      <TagsField
        id={CONNECTOR_ID.tags}
        value={d.tags}
        onChange={(tags) => draft.set({ tags })}
        placeholder="插件, 文档"
      />

      <AdvancedIdentitySection
        open={advancedOpen}
        onOpenChange={onAdvancedOpenChange}
        showSlug={false}
        version={d.version}
        versionId={CONNECTOR_ID.version}
        versionError={fieldErr(CONNECTOR_ID.version)}
        onVersionChange={(version) => draft.set({ version })}
      />
    </div>
  );
}
