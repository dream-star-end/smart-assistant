import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "../../../lib/api";
import { useDeveloperMode } from "../../../lib/developerMode";
import type { AuthSession } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { notifySkillsCatalogChanged } from "../../../lib/composerSkillsHelper";
import { useUnsavedChangesGuard } from "../../../hooks/useUnsavedChangesGuard";
import { Alert, Button, Field, Input, Modal, Textarea, useConfirm, useToast } from "../../ui";
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  formatSkillErrorMessage,
  skillDisplayTitle,
  validateSkillDescription,
} from "../../../lib/skillDisplay";
import { suggestForkSlug } from "./skillSafetyAndLifecycle";

export type ForkSkillModalProps = {
  auth: AuthSession;
  open: boolean;
  onClose: () => void;
  sourceSlug: string;
  sourceTitle: string;
  initialDescription: string;
  initialTags: readonly string[];
  initialBody: string;
  onForked?: (created: { slug: string; description: string; tags: string[]; body: string }) => void;
};

function ForkSkillSlugField({
  developerMode,
  slug,
  normalizedSlug,
  slugValid,
  onSlugChange,
}: {
  developerMode: boolean;
  slug: string;
  normalizedSlug: string;
  slugValid: boolean;
  onSlugChange: (next: string) => void;
}) {
  const slugError =
    slug.trim().length > 0 && !slugValid ? "请输入 2~63 位小写字母、数字或连字符" : undefined;
  const slugInput = (
    <Input
      value={slug}
      onChange={(e) => onSlugChange(e.target.value)}
      placeholder="my-skill-custom"
      className="font-mono"
    />
  );
  if (developerMode) {
    return (
      <Field
        label="新技能标识（Slug）"
        required
        hint="小写字母、数字或连字符（如 my-skill-custom）"
        error={slugError}
      >
        {slugInput}
      </Field>
    );
  }
  return (
    <details open={!slugValid} className="rounded-xl border border-border/70 bg-bg/45 px-3 py-2.5">
      <summary className="cursor-pointer list-none text-caption font-medium text-muted select-none [&::-webkit-details-marker]:hidden">
        高级选项：自定义技能标识（已自动生成：{normalizedSlug || "待生成"}）
      </summary>
      <div className="mt-2.5 border-t border-border/50 pt-2.5">
        <Field
          label="新技能标识"
          required
          hint="小写字母、数字或连字符（如 my-skill-custom）"
          error={slugError}
        >
          {slugInput}
        </Field>
      </div>
    </details>
  );
}

type ForkSkillFieldsProps = {
  busy: boolean;
  developerMode: boolean;
  slug: string;
  normalizedSlug: string;
  slugValid: boolean;
  description: string;
  descValidation: ReturnType<typeof validateSkillDescription>;
  tagsRaw: string;
  body: string;
  onSlugChange: (next: string) => void;
  onDescriptionChange: (next: string) => void;
  onTagsRawChange: (next: string) => void;
  onBodyChange: (next: string) => void;
};

function ForkSkillFields(props: ForkSkillFieldsProps) {
  const { busy, developerMode, description, descValidation, tagsRaw, body } = props;
  return (
    <fieldset disabled={busy} className="flex flex-col gap-3.5">
      <ForkSkillSlugField
        developerMode={developerMode}
        slug={props.slug}
        normalizedSlug={props.normalizedSlug}
        slugValid={props.slugValid}
        onSlugChange={props.onSlugChange}
      />
      <Field
        label="技能简介"
        required
        hint={
          <span className="flex items-center justify-between gap-2">
            <span>简述技能用途与触发场景</span>
            <span
              data-testid="fork-skill-desc-count"
              className={cn(
                "shrink-0 tabular-nums",
                descValidation.isTooLong && "font-medium text-danger",
              )}
            >
              {descValidation.length} / {MAX_SKILL_DESCRIPTION_LENGTH}
            </span>
          </span>
        }
        error={descValidation.isTooLong ? descValidation.error : undefined}
      >
        <Input
          value={description}
          onChange={(e) => props.onDescriptionChange(e.target.value)}
          placeholder="简述技能用途与触发场景"
          aria-invalid={descValidation.isTooLong || undefined}
          className={cn(
            descValidation.isTooLong && "border-status-failed focus-visible:ring-status-failed",
          )}
        />
      </Field>
      <Field label="标签（可选）" hint="用逗号或空格分隔">
        <Input
          value={tagsRaw}
          onChange={(e) => props.onTagsRawChange(e.target.value)}
          placeholder="办公, 周报"
        />
      </Field>
      <Field label={developerMode ? "技能指令（Markdown）" : "技能指令"} required>
        <Textarea
          rows={7}
          value={body}
          onChange={(e) => props.onBodyChange(e.target.value)}
          className={cn("resize-y", developerMode && "font-mono")}
        />
      </Field>
    </fieldset>
  );
}

/** 从只读 / 社区技能一键复制为可编辑的自建副本（Fork 闭环）。 */
export function ForkSkillModal({
  auth,
  open,
  onClose,
  sourceSlug,
  sourceTitle,
  initialDescription,
  initialTags,
  initialBody,
  onForked,
}: ForkSkillModalProps) {
  const toast = useToast();
  const [developerMode] = useDeveloperMode();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initialRef = useRef({ slug: "", description: "", tagsRaw: "", body: "" });

  useEffect(() => {
    if (!open) return;
    const nextSlug = suggestForkSlug(sourceSlug);
    const nextTags = initialTags.join(", ");
    setSlug(nextSlug);
    setDescription(initialDescription);
    setTagsRaw(nextTags);
    setBody(initialBody);
    setError(null);
    initialRef.current = {
      slug: nextSlug,
      description: initialDescription,
      tagsRaw: nextTags,
      body: initialBody,
    };
  }, [open, sourceSlug, initialDescription, initialTags, initialBody]);

  const isDirty =
    open &&
    (slug !== initialRef.current.slug ||
      description !== initialRef.current.description ||
      tagsRaw !== initialRef.current.tagsRaw ||
      body !== initialRef.current.body);

  const guardClose = useUnsavedChangesGuard(isDirty, confirmDialog, {
    title: "放弃未保存的副本草稿？",
    body: "当前技能副本尚未创建，关闭后将丢失你刚修改的内容。",
  });

  const handleRequestClose = () => {
    if (busy) return;
    void guardClose(onClose);
  };

  const normalizedSlug = slug.trim();
  const slugValid = /^[a-z0-9][a-z0-9-]{1,62}$/.test(normalizedSlug);
  const descValidation = validateSkillDescription(description);
  const canSubmit =
    slugValid &&
    !descValidation.isEmpty &&
    !descValidation.isTooLong &&
    body.trim().length > 0 &&
    !busy;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (descValidation.error) {
      setError(descValidation.error);
      return;
    }
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const tags = tagsRaw
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
    try {
      await api.createSkill(auth, normalizedSlug, {
        description: description.trim(),
        body: body.trim(),
        ...(tags.length > 0 ? { tags } : {}),
      });
      notifySkillsCatalogChanged();
      const createdTitle =
        skillDisplayTitle({ name: normalizedSlug, description: description.trim() }).title ||
        normalizedSlug;
      toast(`已复制为自建技能「${createdTitle}」`, "success");
      onClose();
      onForked?.({
        slug: normalizedSlug,
        description: description.trim(),
        tags,
        body: body.trim(),
      });
    } catch (err) {
      setError(formatSkillErrorMessage(err, "复制为自建技能失败", { slug: normalizedSlug }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {confirmDialogEl}
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next) handleRequestClose();
        }}
        title={`复制「${sourceTitle}」为自建技能`}
        description="将基于原技能的简介、标签和指令内容创建独立的可编辑副本，原技能不受影响。"
        size="lg"
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
          <ForkSkillFields
            busy={busy}
            developerMode={developerMode}
            slug={slug}
            normalizedSlug={normalizedSlug}
            slugValid={slugValid}
            description={description}
            descValidation={descValidation}
            tagsRaw={tagsRaw}
            body={body}
            onSlugChange={(next) => {
              setSlug(next);
              if (error) setError(null);
            }}
            onDescriptionChange={(next) => {
              setDescription(next);
              if (error) setError(null);
            }}
            onTagsRawChange={setTagsRaw}
            onBodyChange={setBody}
          />

          {error && (
            <Alert tone="danger" density="compact" onDismiss={() => setError(null)}>
              {error}
            </Alert>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={handleRequestClose} disabled={busy}>
              取消
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!canSubmit}>
              创建自建副本
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
