import { Sparkles, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, api, apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import {
  type LocalAgentRecord,
  expertLocalApi,
  slugifyPrivateExpertId,
} from "../../lib/expertLocalApi";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import type { AuthSession, PublicModel } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, Field, Input, Modal, Notice, Select, Textarea, useConfirm } from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";

type EmojiGroupId = "common" | "office" | "tech" | "creative";

interface EmojiPresetGroup {
  id: EmojiGroupId;
  label: string;
  emojis: readonly string[];
}

const AVATAR_EMOJI_GROUPS: readonly EmojiPresetGroup[] = [
  {
    id: "common",
    label: "常用",
    emojis: ["✨", "⚡", "🎯", "🧭", "📌", "🔖", "🗓️", "🚀"],
  },
  {
    id: "office",
    label: "写作办公",
    emojis: ["📝", "💼", "📊", "📈", "📑", "📧", "🗣️", "📋"],
  },
  {
    id: "tech",
    label: "研发科研",
    emojis: ["💻", "🔬", "🧪", "🧠", "📐", "🛠️", "🔍", "📡"],
  },
  {
    id: "creative",
    label: "创意生活",
    emojis: ["🎨", "📚", "🎓", "⚖️", "🌿", "☕", "🎬", "🌍"],
  },
];

function findEmojiGroupId(emoji: string): EmojiGroupId {
  const trimmed = emoji.trim();
  if (!trimmed) return "common";
  const matched = AVATAR_EMOJI_GROUPS.find((group) => group.emojis.includes(trimmed));
  return matched?.id ?? "common";
}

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

function ExpertAvatarEmojiSection({
  emojiInputId,
  avatarEmoji,
  onAvatarEmojiChange,
  emojiGroup,
  onEmojiGroupChange,
}: {
  emojiInputId: string;
  avatarEmoji: string;
  onAvatarEmojiChange: (next: string) => void;
  emojiGroup: EmojiGroupId;
  onEmojiGroupChange: (next: EmojiGroupId) => void;
}) {
  const activeEmojiGroup =
    AVATAR_EMOJI_GROUPS.find((group) => group.id === emojiGroup) ?? AVATAR_EMOJI_GROUPS[0];
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={emojiInputId} className="text-body font-medium text-fg">
          头像图标
        </label>
        <div
          role="tablist"
          aria-label="头像图标分类"
          className="flex flex-wrap items-center gap-1"
        >
          {AVATAR_EMOJI_GROUPS.map((group) => (
            <button
              key={group.id}
              type="button"
              role="tab"
              aria-selected={activeEmojiGroup.id === group.id}
              data-testid={`expert-emoji-group-${group.id}`}
              onClick={() => onEmojiGroupChange(group.id)}
              className={cn(
                "rounded-full px-2.5 py-0.5 text-caption font-medium transition-colors",
                activeEmojiGroup.id === group.id
                  ? "bg-accent-soft text-accent"
                  : "text-faint hover:bg-hover hover:text-fg",
              )}
            >
              {group.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {activeEmojiGroup.emojis.map((emoji) => (
          <button
            key={emoji}
            type="button"
            aria-label={`选择图标 ${emoji}`}
            aria-pressed={avatarEmoji.trim() === emoji}
            onClick={() => onAvatarEmojiChange(emoji)}
            className={cn(
              "flex size-9 items-center justify-center rounded-lg border text-lg transition-colors",
              avatarEmoji.trim() === emoji
                ? "border-accent bg-accent-soft"
                : "border-border bg-surface hover:border-border-strong hover:bg-hover",
            )}
          >
            {emoji}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-2">
        <Input
          id={emojiInputId}
          aria-label="自定义头像 Emoji"
          data-testid="expert-private-emoji-input"
          value={avatarEmoji}
          onChange={(e) => onAvatarEmojiChange(e.target.value)}
          maxLength={16}
          placeholder="或手动输入自定义 Emoji（留空则使用名称首字）"
          className="h-8 text-meta"
        />
        {avatarEmoji.trim() && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="expert-private-emoji-clear"
            onClick={() => onAvatarEmojiChange("")}
            className="shrink-0 text-caption text-muted hover:text-fg"
          >
            改用首字
          </Button>
        )}
      </div>
    </div>
  );
}

function ExpertPersonaField({
  personaId,
  personaText,
  onPersonaTextChange,
  loadingPersona,
  personaLoadError,
  onRetryLoadPersona,
  onApplyStarter,
}: {
  personaId: string;
  personaText: string;
  onPersonaTextChange: (next: string) => void;
  loadingPersona: boolean;
  personaLoadError: string | null;
  onRetryLoadPersona: () => void;
  onApplyStarter: (starterPersona: string) => void;
}) {
  const disabled = loadingPersona || Boolean(personaLoadError);
  const placeholder = loadingPersona
    ? "正在读取现有人设…"
    : personaLoadError
      ? "人设加载失败，请先点击上方「重试加载」"
      : "例如：你是我的专属周报助理。每次收到零散条目时，先归类为「本周完成 / 下周计划 / 风险阻塞」，保持简洁克制，不编造数据。";
  return (
    <Field
      label="人设提示词"
      htmlFor={personaId}
      hint="用自然语言说明它的身份、回答风格与注意事项即可"
    >
      <div className="flex flex-col gap-2">
        {personaLoadError && (
          <Alert
            tone="danger"
            density="compact"
            data-testid="expert-private-persona-error"
            action={
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="expert-private-persona-retry"
                onClick={onRetryLoadPersona}
              >
                重试加载
              </Button>
            }
          >
            {personaLoadError}
          </Alert>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-caption text-faint">
            <Sparkles size={12} aria-hidden="true" />
            快速套用：
          </span>
          {PERSONA_STARTERS.map((starter) => (
            <button
              key={starter.label}
              type="button"
              disabled={disabled}
              onClick={() => onApplyStarter(starter.persona)}
              className="rounded-full border border-border bg-surface px-2.5 py-0.5 text-caption font-medium text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
            >
              {starter.label}
            </button>
          ))}
        </div>
        <Textarea
          id={personaId}
          data-testid="expert-private-persona-input"
          value={personaText}
          onChange={(e) => onPersonaTextChange(e.target.value)}
          rows={5}
          disabled={disabled}
          placeholder={placeholder}
        />
      </div>
    </Field>
  );
}

function ExpertPrivateFormFooter({
  canDelete,
  mode,
  confirmDelete,
  onSetConfirmDelete,
  saving,
  deleting,
  submitDisabled,
  onDelete,
  onCancel,
}: {
  canDelete: boolean;
  mode: "create" | "edit";
  confirmDelete: boolean;
  onSetConfirmDelete: (next: boolean) => void;
  saving: boolean;
  deleting: boolean;
  submitDisabled: boolean;
  onDelete: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 pt-3">
      {canDelete ? (
        confirmDelete ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={deleting}
              data-testid="expert-private-delete-confirm"
              onClick={onDelete}
            >
              确认删除
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={deleting}
              onClick={() => onSetConfirmDelete(false)}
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
            onClick={() => onSetConfirmDelete(true)}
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
          onClick={onCancel}
        >
          取消
        </Button>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          loading={saving}
          disabled={submitDisabled}
          data-testid="expert-private-submit"
        >
          {mode === "edit" ? "保存修改" : "创建专家"}
        </Button>
      </div>
    </div>
  );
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
  const emojiInputId = useId();
  const modelId = useId();
  const personaId = useId();

  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [avatarEmoji, setAvatarEmoji] = useState("✨");
  const [emojiGroup, setEmojiGroup] = useState<EmojiGroupId>("common");
  const [selectedModel, setSelectedModel] = useState("auto");
  const [personaText, setPersonaText] = useState("");
  const [models, setModels] = useState<PublicModel[]>([]);
  const [loadingPersona, setLoadingPersona] = useState(false);
  const [personaLoadError, setPersonaLoadError] = useState<string | null>(null);
  const [personaReloadNonce, setPersonaReloadNonce] = useState(0);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [developerMode] = useDeveloperMode();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const initialSnapshotRef = useRef({
    displayName: "",
    description: "",
    avatarEmoji: "✨",
    selectedModel: "auto",
    personaText: "",
  });

  useEffect(() => {
    if (!open) return;
    setError(null);
    setPersonaLoadError(null);
    setConfirmDelete(false);
    if (mode === "edit" && initialExpert) {
      const nextEmoji = initialExpert.avatarEmoji?.trim() ?? "";
      const nextName = initialExpert.name;
      const nextDesc = initialExpert.description ?? "";
      const nextModel = initialExpert.model?.trim() || "auto";
      setDisplayName(nextName);
      setDescription(nextDesc);
      setAvatarEmoji(nextEmoji);
      setEmojiGroup(findEmojiGroupId(nextEmoji));
      setSelectedModel(nextModel);
      setPersonaText("");
      initialSnapshotRef.current = {
        displayName: nextName,
        description: nextDesc,
        avatarEmoji: nextEmoji,
        selectedModel: nextModel,
        personaText: "",
      };
    } else {
      setDisplayName("");
      setDescription("");
      setAvatarEmoji("✨");
      setEmojiGroup("common");
      setSelectedModel("auto");
      setPersonaText("");
      initialSnapshotRef.current = {
        displayName: "",
        description: "",
        avatarEmoji: "✨",
        selectedModel: "auto",
        personaText: "",
      };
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
    void personaReloadNonce;
    if (!open || mode !== "edit" || !initialExpert?.id) {
      setLoadingPersona(false);
      setPersonaLoadError(null);
      return;
    }
    let alive = true;
    setLoadingPersona(true);
    setPersonaLoadError(null);
    expertLocalApi
      .getAgentPersona(auth, initialExpert.id)
      .then((doc) => {
        if (!alive) return;
        setPersonaText(doc.text);
        initialSnapshotRef.current = {
          ...initialSnapshotRef.current,
          personaText: doc.text,
        };
      })
      .catch((err) => {
        if (!alive) return;
        const status =
          err instanceof ApiError
            ? err.status
            : typeof (err as { status?: unknown })?.status === "number"
              ? (err as { status: number }).status
              : null;
        if (status === 404) {
          // 404 表示该私用专家尚未保存过人设文件，按空人设处理。
          setPersonaText("");
          setPersonaLoadError(null);
          return;
        }
        setPersonaLoadError(
          apiErrorMessage(err, "读取现有人设失败，请重试加载后再保存，以免意外清空原人设。"),
        );
      })
      .finally(() => {
        if (alive) setLoadingPersona(false);
      });
    return () => {
      alive = false;
    };
  }, [open, mode, initialExpert?.id, auth, personaReloadNonce]);

  const isDirty =
    open &&
    (displayName !== initialSnapshotRef.current.displayName ||
      description !== initialSnapshotRef.current.description ||
      avatarEmoji !== initialSnapshotRef.current.avatarEmoji ||
      selectedModel !== initialSnapshotRef.current.selectedModel ||
      (!personaLoadError && !loadingPersona && personaText !== initialSnapshotRef.current.personaText));

  const guardClose = useUnsavedChangesGuard(isDirty, confirmDialog, {
    title: "放弃未保存的专家配置？",
    body: "当前专家信息尚未保存，关闭后将丢失本次修改。",
  });

  const handleRequestClose = () => {
    if (saving || deleting) return;
    void guardClose(onClose);
  };

  const modelOptions = [
    { value: "auto", label: "默认跟随（自动）" },
    ...models.map((m) => {
      const displayNameText = typeof m.display_name === "string" ? m.display_name.trim() : "";
      return {
        value: m.id,
        label: developerMode
          ? displayNameText
            ? `${displayNameText}（${m.id}）`
            : m.id
          : displayNameText || m.id,
      };
    }),
  ];

  const handleApplyStarter = async (starterPersona: string) => {
    if (loadingPersona || Boolean(personaLoadError)) return;
    if (personaText.trim().length > 0 && personaText.trim() !== starterPersona.trim()) {
      const ok = await confirmDialog({
        title: "替换现有人设内容？",
        body: "快速套用模板将覆盖你当前已输入的人设提示词。",
        confirmText: "确认替换",
      });
      if (ok !== true) return;
    }
    setPersonaText(starterPersona);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || deleting || loadingPersona || personaLoadError) return;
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
      const trimmedEmoji = avatarEmoji.trim();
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

  const previewName = displayName.trim() || "未命名私用专家";
  const previewDesc =
    description.trim() || "仅你可见 · 创建后立即可在专家页与对话选择器中召唤";
  const previewSlug =
    mode === "edit" && initialExpert?.id
      ? initialExpert.id
      : displayName.trim()
        ? `private-preview-${displayName.trim()}`
        : "private-preview";

  return (
    <>
      {confirmDialogEl}
      <Modal
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) handleRequestClose();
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

        {/* 实时头像与卡片效果预览 */}
        <div
          data-testid="expert-private-avatar-preview"
          className="flex items-center gap-3.5 rounded-xl border border-border bg-surface-subtle/60 px-3.5 py-3"
        >
          <ExpertAvatar
            slug={previewSlug}
            name={previewName}
            fallbackEmoji={avatarEmoji.trim() || null}
            size={52}
            shape="circle"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-section font-semibold text-fg">{previewName}</span>
              <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                私用
              </span>
            </div>
            <p className="mt-0.5 line-clamp-1 text-caption text-muted">{previewDesc}</p>
          </div>
        </div>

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

        <ExpertAvatarEmojiSection
          emojiInputId={emojiInputId}
          avatarEmoji={avatarEmoji}
          onAvatarEmojiChange={setAvatarEmoji}
          emojiGroup={emojiGroup}
          onEmojiGroupChange={setEmojiGroup}
        />

        <Field label="默认模型" htmlFor={modelId} hint="默认跟随当前对话所选模型，也可以指定固定模型">
          <Select
            id={modelId}
            aria-label="默认模型"
            value={selectedModel}
            onValueChange={setSelectedModel}
            options={modelOptions}
          />
        </Field>

        <ExpertPersonaField
          personaId={personaId}
          personaText={personaText}
          onPersonaTextChange={setPersonaText}
          loadingPersona={loadingPersona}
          personaLoadError={personaLoadError}
          onRetryLoadPersona={() => setPersonaReloadNonce((n) => n + 1)}
          onApplyStarter={(starter) => void handleApplyStarter(starter)}
        />

        <ExpertPrivateFormFooter
          canDelete={mode === "edit" && Boolean(initialExpert?.id)}
          mode={mode}
          confirmDelete={confirmDelete}
          onSetConfirmDelete={setConfirmDelete}
          saving={saving}
          deleting={deleting}
          submitDisabled={deleting || loadingPersona || Boolean(personaLoadError)}
          onDelete={() => void handleDelete()}
          onCancel={handleRequestClose}
        />
      </form>
      </Modal>
    </>
  );
}
