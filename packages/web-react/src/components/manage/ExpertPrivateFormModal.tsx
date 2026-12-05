import { Sparkles, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import {
  type LocalAgentRecord,
  expertLocalApi,
  slugifyPrivateExpertId,
} from "../../lib/expertLocalApi";
import type { AuthSession, PublicModel } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button, Field, Input, Modal, Notice, Select, Textarea } from "../ui";

const AVATAR_EMOJI_PRESETS = [
  "✨",
  "📝",
  "💻",
  "🔬",
  "📊",
  "🎯",
  "🧠",
  "🎨",
  "📚",
  "💼",
  "⚡",
  "🧭",
] as const;

const PERSONA_STARTERS = [
  {
    label: "写作润色",
    persona:
      "你是我的专属中文写作与表达润色专家。先确认目标读者和语气，再提供逻辑清晰、自然克制的改写版本，并简短说明关键修改点。",
  },
  {
    label: "学习辅导",
    persona:
      "你是耐心清晰的个人学习教练。讲解概念时先给直觉类比，再给关键公式或步骤，最后出 1-2 道小测题帮我检验是否真正掌握。",
  },
  {
    label: "方案参谋",
    persona:
      "你是务实的个人决策与方案参谋。接到需求后先帮我厘清目标与约束，给出 2-3 个可对比方案（含优缺点和最小下一步行动），避免空泛套话。",
  },
] as const;

export interface ExpertPrivateFormInitial {
  id: string;
  name: string;
  description?: string;
  avatarEmoji?: string | null;
  model?: string | null;
}

export interface ExpertPrivateFormModalProps {
  open: boolean;
  auth: AuthSession;
  mode: "create" | "edit";
  initialExpert?: ExpertPrivateFormInitial | null;
  onClose: () => void;
  onSaved: (agent: LocalAgentRecord, mode: "create" | "edit") => void;
  onDeleted?: (agentId: string) => void;
}

export function ExpertPrivateFormModal({
  open,
  auth,
  mode,
  initialExpert = null,
  onClose,
  onSaved,
  onDeleted,
}: ExpertPrivateFormModalProps) {
  const nameId = useId();
  const descId = useId();
  const modelId = useId();
  const personaId = useId();

  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [avatarEmoji, setAvatarEmoji] = useState("✨");
  const [selectedModel, setSelectedModel] = useState("auto");
  const [personaText, setPersonaText] = useState("");
  const [models, setModels] = useState<PublicModel[]>([]);
  const [loadingPersona, setLoadingPersona] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setConfirmDelete(false);
    if (mode === "edit" && initialExpert) {
      setDisplayName(initialExpert.name);
      setDescription(initialExpert.description ?? "");
      setAvatarEmoji(initialExpert.avatarEmoji?.trim() || "✨");
      setSelectedModel(initialExpert.model?.trim() || "auto");
      setPersonaText("");
    } else {
      setDisplayName("");
      setDescription("");
      setAvatarEmoji("✨");
      setSelectedModel("auto");
      setPersonaText("");
    }
  }, [open, mode, initialExpert]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    api
      .getPublicModels(auth)
      .then((res) => {
        if (!alive) return;
        setModels(Array.isArray(res?.models) ? res.models : []);
      })
      .catch(() => {
        if (alive) setModels([]);
      });
    return () => {
      alive = false;
    };
  }, [open, auth]);

  useEffect(() => {
    if (!open || mode !== "edit" || !initialExpert?.id) {
      setLoadingPersona(false);
      return;
    }
    let alive = true;
    setLoadingPersona(true);
    expertLocalApi
      .getAgentPersona(auth, initialExpert.id)
      .then((doc) => {
        if (!alive) return;
        setPersonaText(doc.text);
      })
      .catch(() => {
        // Private agent may not have a persona file yet.
      })
      .finally(() => {
        if (alive) setLoadingPersona(false);
      });
    return () => {
      alive = false;
    };
  }, [open, mode, initialExpert?.id, auth]);

  const modelOptions = [
    { value: "auto", label: "默认跟随（自动）" },
    ...models.map((m) => ({
      value: m.id,
      label: m.display_name ? `${m.display_name}（${m.id}）` : m.id,
    })),
  ];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || deleting) return;
    const trimmedName = displayName.trim();
    if (!trimmedName) {
      setError("请填写专家名称");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const normalizedModel = selectedModel.trim() || "auto";
      const trimmedDesc = description.trim();
      const trimmedEmoji = avatarEmoji.trim() || "✨";
      if (mode === "edit" && initialExpert?.id) {
        const updated = await expertLocalApi.updatePrivateAgent(auth, initialExpert.id, {
          displayName: trimmedName,
          description: trimmedDesc,
          avatarEmoji: trimmedEmoji,
          model: normalizedModel,
          personaText,
        });
        onSaved(updated, "edit");
        onClose();
      } else {
        const id = slugifyPrivateExpertId(trimmedName);
        const created = await expertLocalApi.createPrivateAgent(auth, {
          id,
          displayName: trimmedName,
          description: trimmedDesc,
          avatarEmoji: trimmedEmoji,
          model: normalizedModel,
          personaText,
        });
        onSaved(created, "create");
        onClose();
      }
    } catch (err) {
      setError(apiErrorMessage(err, mode === "edit" ? "保存私用专家失败" : "创建私用专家失败"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (mode !== "edit" || !initialExpert?.id || deleting || saving) return;
    setError(null);
    setDeleting(true);
    try {
      await expertLocalApi.deletePrivateAgent(auth, initialExpert.id);
      onDeleted?.(initialExpert.id);
      onClose();
    } catch (err) {
      setError(apiErrorMessage(err, "删除私用专家失败"));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving && !deleting) onClose();
      }}
      title={mode === "edit" ? "编辑个人私用专家" : "新建个人私用专家"}
      description="仅保存在你自己的工作空间，无需发布审核，创建后立即可以在对话和专家选择器中召唤。"
      className="max-w-xl"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        data-testid="expert-private-form"
        className="flex flex-col gap-4"
      >
        {error && (
          <Notice tone="failed" title="操作未完成" data-testid="expert-private-form-error">
            {error}
          </Notice>
        )}

        <Field label="专家名称" htmlFor={nameId} required>
          <Input
            id={nameId}
            data-testid="expert-private-name-input"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            maxLength={60}
            placeholder="例如：周报写作官、英语口语教练"
            autoFocus
          />
        </Field>

        <Field label="一句话简介" htmlFor={descId} hint="展示在专家卡片与选择器中（可选）">
          <Input
            id={descId}
            data-testid="expert-private-desc-input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={300}
            placeholder="例如：把零散进展提炼成结构化周报，语气简洁直接"
          />
        </Field>

        <div className="flex flex-col gap-2">
          <span className="text-body font-medium text-fg">头像图标</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {AVATAR_EMOJI_PRESETS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                aria-label={`选择图标 ${emoji}`}
                aria-pressed={avatarEmoji === emoji}
                onClick={() => setAvatarEmoji(emoji)}
                className={cn(
                  "flex size-9 items-center justify-center rounded-lg border text-lg transition-colors",
                  avatarEmoji === emoji
                    ? "border-accent bg-accent-soft"
                    : "border-border bg-surface hover:border-border-strong hover:bg-hover",
                )}
              >
                {emoji}
              </button>
            ))}
          </div>
        </div>

        <Field label="默认模型" htmlFor={modelId} hint="默认跟随当前对话所选模型，也可以指定固定模型">
          <Select
            id={modelId}
            aria-label="默认模型"
            value={selectedModel}
            onValueChange={setSelectedModel}
            options={modelOptions}
          />
        </Field>

        <Field
          label="人设提示词"
          htmlFor={personaId}
          hint="用自然语言说明它的身份、回答风格与注意事项即可"
        >
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 text-caption text-faint">
                <Sparkles size={12} aria-hidden="true" />
                快速套用：
              </span>
              {PERSONA_STARTERS.map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  onClick={() => setPersonaText(starter.persona)}
                  className="rounded-full border border-border bg-surface px-2.5 py-0.5 text-caption font-medium text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg"
                >
                  {starter.label}
                </button>
              ))}
            </div>
            <Textarea
              id={personaId}
              data-testid="expert-private-persona-input"
              value={personaText}
              onChange={(e) => setPersonaText(e.target.value)}
              rows={5}
              disabled={loadingPersona}
              placeholder={
                loadingPersona
                  ? "正在读取现有人设…"
                  : "例如：你是我的专属周报助理。每次收到零散条目时，先归类为「本周完成 / 下周计划 / 风险阻塞」，保持简洁克制，不编造数据。"
              }
            />
          </div>
        </Field>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 pt-3">
          {mode === "edit" && initialExpert?.id ? (
            confirmDelete ? (
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  loading={deleting}
                  data-testid="expert-private-delete-confirm"
                  onClick={() => void handleDelete()}
                >
                  确认删除
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={deleting}
                  onClick={() => setConfirmDelete(false)}
                >
                  取消
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="expert-private-delete-trigger"
                disabled={saving || deleting}
                onClick={() => setConfirmDelete(true)}
                className="text-danger hover:bg-danger-soft/50 hover:text-danger"
              >
                <Trash2 size={14} aria-hidden="true" />
                删除私用专家
              </Button>
            )
          ) : (
            <span className="text-caption text-faint">保存后可随时回来修改或删除</span>
          )}

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={saving || deleting}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={saving}
              disabled={deleting || loadingPersona}
              data-testid="expert-private-submit"
            >
              {mode === "edit" ? "保存修改" : "创建专家"}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
