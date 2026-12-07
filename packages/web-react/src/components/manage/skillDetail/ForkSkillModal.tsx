import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../../lib/api";
import type { AuthSession } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { notifySkillsCatalogChanged } from "../../../lib/composerSkillsHelper";
import { Alert, Button, Field, Input, Modal, Textarea, useToast } from "../../ui";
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
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSlug(suggestForkSlug(sourceSlug));
    setDescription(initialDescription);
    setTagsRaw(initialTags.join(", "));
    setBody(initialBody);
    setError(null);
  }, [open, sourceSlug, initialDescription, initialTags, initialBody]);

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
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={`复制「${sourceTitle}」为自建技能`}
      description="将基于原技能的简介、标签和 Markdown 正文创建独立的可写本地副本，原技能不受影响。"
      size="lg"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
        <fieldset disabled={busy} className="flex flex-col gap-3.5">
          <Field
            label="新技能标识（Slug）"
            required
            hint="小写字母、数字或连字符（如 my-skill-custom）"
            error={
              slug.trim().length > 0 && !slugValid
                ? "请输入 2~63 位小写字母、数字或连字符"
                : undefined
            }
          >
            <Input
              value={slug}
              onChange={(e) => {
                setSlug(e.target.value);
                if (error) setError(null);
              }}
              placeholder="my-skill-custom"
              className="font-mono"
            />
          </Field>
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
              onChange={(e) => {
                setDescription(e.target.value);
                if (error) setError(null);
              }}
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
              onChange={(e) => setTagsRaw(e.target.value)}
              placeholder="办公, 周报"
            />
          </Field>
          <Field label="技能指令（Markdown）" required>
            <Textarea
              rows={7}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              className="resize-y font-mono"
            />
          </Field>
        </fieldset>

        {error && (
          <Alert tone="danger" density="compact" onDismiss={() => setError(null)}>
            {error}
          </Alert>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!canSubmit}>
            创建自建副本
          </Button>
        </div>
      </form>
    </Modal>
  );
}
