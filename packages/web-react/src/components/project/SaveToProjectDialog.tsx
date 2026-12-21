import { useRef, useState } from "react";
import { useProjectScope } from "../../hooks/useProjectScope";
import { ApiError, apiErrorMessage } from "../../lib/api";
import {
  MEMORY_CONTENT_MAX,
  type SaveGuard,
  type SaveOutcome,
  composeMemoryContent,
  composeSkillBody,
  firstLine,
  memorySlugFor,
  saveMessageAsProjectMemory,
  saveMessageAsProjectSkill,
  skillNameFor,
  trimForMemory,
  validateMemorySlug,
  validateSkillDescription,
  validateSkillName,
} from "../../lib/projectSave";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, Field, Input, Modal, Textarea, useToast } from "../ui";

/** App 在点「记住这条 / 存为项目技能」时生成；auth + epoch 是发起时的身份。 */
export type SaveToProjectRequest = {
  kind: "memory" | "skill";
  text: string;
  sessionId: string;
  boardProjectId: string;
  projectName: string;
  auth: AuthSession;
  epoch: number;
  nonce: number;
};

export type SaveToProjectDialogProps = {
  request: SaveToProjectRequest | null;
  onClose: () => void;
  /** 当前登录身份（App 的 authRef.current）。与 request.auth / epoch 不一致即视为换号。 */
  currentAuth: () => AuthSession;
  /** 与项目主页同一条「准备看板」路径；失败时自己提示，返回 false。 */
  prepareBoard: (boardProjectId: string) => Promise<boolean>;
  /** 打开管理中心的记忆 / 技能页（项目范围由本组件先切好）。 */
  onShowSurface: (surface: "memory" | "skills") => void;
};

/**
 * P5b：把一条回答存到所在项目。「记住这条」写项目记忆；「存为项目技能」先建用户技能，
 * 再加进项目技能清单。成功后 toast 带一个直达记忆 / 技能页的入口。
 */
export function SaveToProjectDialog(props: SaveToProjectDialogProps) {
  const { request, onClose, currentAuth, prepareBoard, onShowSurface } = props;
  const scope = useProjectScope();
  const toast = useToast();

  const identityChangedFor = (req: SaveToProjectRequest) => () =>
    currentAuth() !== req.auth || req.auth.snapshot().epoch !== req.epoch;

  const openSurface = async (req: SaveToProjectRequest, surface: "memory" | "skills") => {
    if (identityChangedFor(req)()) return;
    // 和项目主页一样：刷新后的列表里确实有这块看板才切范围，否则会落到「全部项目」。
    const boards = await scope.refreshWorkProjects();
    if (identityChangedFor(req)()) return;
    if (!boards.some((b) => b.id === req.boardProjectId)) {
      toast("项目看板暂时没有加载出来，请稍后再试", "error");
      return;
    }
    scope.setToken(req.boardProjectId);
    onShowSurface(surface);
  };

  const onOutcome = (req: SaveToProjectRequest, outcome: SaveOutcome): string | null => {
    switch (outcome.kind) {
      case "saved":
        onClose();
        if (req.kind === "memory") {
          toast("已记到项目记忆", "success", {
            actionLabel: "打开记忆",
            onAction: () => void openSurface(req, "memory"),
          });
        } else {
          toast("已存为项目技能", "success", {
            actionLabel: "打开技能",
            onAction: () => void openSurface(req, "skills"),
          });
        }
        return null;
      case "aborted":
        onClose();
        return null;
      case "overlay_conflict":
        onClose();
        toast("技能已保存，但没能加进项目：项目设置刚被别处修改，请到「技能」里手动加入", "error", {
          actionLabel: "打开技能",
          onAction: () => void openSurface(req, "skills"),
        });
        return null;
      case "board_unavailable":
        return "项目看板暂时打不开，请稍后再试";
      case "name_taken":
        return "name_taken";
    }
  };

  if (!request) return null;
  const guard: SaveGuard = {
    auth: request.auth,
    boardProjectId: request.boardProjectId,
    prepareBoard: () => prepareBoard(request.boardProjectId),
    identityChanged: identityChangedFor(request),
  };
  return request.kind === "memory" ? (
    <MemoryForm key={request.nonce} request={request} guard={guard} onClose={onClose} onOutcome={onOutcome} />
  ) : (
    <SkillForm key={request.nonce} request={request} guard={guard} onClose={onClose} onOutcome={onOutcome} />
  );
}

type FormProps = {
  request: SaveToProjectRequest;
  guard: SaveGuard;
  onClose: () => void;
  /** 处理结果；返回需要留在弹窗里的错误（"name_taken" 由技能表单自己翻译）。 */
  onOutcome: (req: SaveToProjectRequest, outcome: SaveOutcome) => string | null;
};

function MemoryForm({ request, guard, onClose, onOutcome }: FormProps) {
  const [openedAt] = useState(() => new Date());
  const [title, setTitle] = useState(() => firstLine(request.text, 60));
  const [slugDraft, setSlugDraft] = useState("");
  const [content, setContent] = useState(() => trimForMemory(request.text));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoSlug = memorySlugFor(title.trim() || request.text, openedAt);
  const effectiveSlug = slugDraft.trim() || autoSlug;
  const titleError = title.trim() ? null : "请填写标题";
  const slugError = slugDraft.trim() ? validateMemorySlug(slugDraft) : null;
  const over = content.length > MEMORY_CONTENT_MAX;
  const canSave = !titleError && !slugError && content.trim().length > 0 && !over && !saving;

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const outcome = await saveMessageAsProjectMemory(guard, {
        slug: effectiveSlug,
        content: composeMemoryContent(title, content),
        sessionId: request.sessionId,
      });
      const msg = onOutcome(request, outcome);
      if (msg) setError(msg);
    } catch (e) {
      setError(apiErrorMessage(e, "没有记住，请稍后再试"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(o) => {
        if (!o && !saving) onClose();
      }}
      title="记住这条"
      description={`存进「${request.projectName}」的项目记忆，之后这个项目里的会话都能用到。`}
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={!canSave} loading={saving}>
            记住
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="oc-surface-recessed rounded-xl p-3.5">
          <Field label="标题" required error={titleError ?? undefined}>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="给这条记忆起个容易认的名字"
              autoComplete="off"
            />
          </Field>
        </div>
        <Field
          label={
            <span className="flex items-center justify-between gap-2">
              <span>内容</span>
              <span className={cn("oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums", over ? "text-danger" : "text-faint")}>
                {content.length} / {MEMORY_CONTENT_MAX}
              </span>
            </span>
          }
          hint="可以删掉不需要记住的部分。"
          error={over ? `最多 ${MEMORY_CONTENT_MAX} 字` : undefined}
        >
          <Textarea value={content} rows={10} onChange={(e) => setContent(e.target.value)} aria-label="记忆内容" />
        </Field>
        <details data-testid="save-memory-advanced" className="oc-surface-recessed rounded-xl p-3.5">
          <summary className="cursor-pointer select-none text-meta font-medium text-muted">
            高级（文件名：{effectiveSlug}.md）
          </summary>
          <div className="mt-3 border-t border-border/60 pt-3">
            <Field
              label="文件名"
              hint={`可选，留空自动生成。保存为 ${effectiveSlug}.md；只能用英文字母、数字、- 和 _。`}
              error={slugError ?? undefined}
            >
              <Input
                data-testid="save-memory-slug"
                value={slugDraft}
                placeholder={autoSlug}
                onChange={(e) => setSlugDraft(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
              />
            </Field>
          </div>
        </details>
        {error && <Alert tone="danger">{error}</Alert>}
      </form>
    </Modal>
  );
}

function SkillForm({ request, guard, onClose, onOutcome }: FormProps) {
  const [openedAt] = useState(() => new Date());
  const [title, setTitle] = useState(() => firstLine(request.text, 60));
  const [idDraft, setIdDraft] = useState("");
  const [description, setDescription] = useState(() => firstLine(request.text, 200));
  const [body, setBody] = useState(() => request.text.trim());
  const [idTaken, setIdTaken] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const autoId = skillNameFor(title.trim() || request.text, openedAt);
  const effectiveId = idDraft.trim() || autoId;
  const titleError = title.trim() ? null : "请填写名称";
  const idError =
    (idDraft.trim() ? validateSkillName(idDraft.trim()) : null) ??
    (idTaken === effectiveId ? "已有同名技能，请在「高级」里换一个技能 ID" : null);
  const descriptionError = validateSkillDescription(description);
  const canSave = !titleError && !idError && !descriptionError && body.trim().length > 0 && !saving;

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const outcome = await saveMessageAsProjectSkill(guard, {
        name: effectiveId,
        description,
        body: composeSkillBody(title, body),
      });
      const msg = onOutcome(request, outcome);
      if (msg === "name_taken") {
        setIdTaken(effectiveId);
        if (!idDraft.trim()) setIdDraft(effectiveId);
        if (advancedRef.current) advancedRef.current.open = true;
      } else if (msg) {
        setError(msg);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 400 && /reserved/i.test(e.message)) {
        if (advancedRef.current) advancedRef.current.open = true;
        setError("这个技能 ID 是平台保留的，请在「高级」里换一个");
      } else {
        setError(apiErrorMessage(e, "没有保存成功，请稍后再试"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(o) => {
        if (!o && !saving) onClose();
      }}
      title="存为项目技能"
      description={`存成一个技能，并加进「${request.projectName}」的项目技能。`}
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={!canSave} loading={saving}>
            保存
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-3.5">
          <Field label="名称" required error={titleError ?? undefined}>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：周报整理、发版检查"
              autoComplete="off"
            />
          </Field>
          <Field label="什么时候用" required hint="一句话说明，专家靠它判断要不要用这个技能。" error={descriptionError ?? undefined}>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} autoComplete="off" />
          </Field>
        </div>
        <Field label="技能内容" error={body.trim() ? undefined : "请填写技能内容"}>
          <Textarea value={body} rows={10} onChange={(e) => setBody(e.target.value)} aria-label="技能内容" />
        </Field>
        <details ref={advancedRef} data-testid="save-skill-advanced" className="oc-surface-recessed rounded-xl p-3.5">
          <summary className="cursor-pointer select-none text-meta font-medium text-muted">
            高级（技能 ID：{effectiveId}）
          </summary>
          <div className="mt-3 border-t border-border/60 pt-3">
            <Field
              label="技能 ID"
              hint="可选，留空自动生成。只能用小写英文字母、数字和 -，例如 weekly-report。"
              error={idError ?? undefined}
            >
              <Input
                data-testid="save-skill-id"
                value={idDraft}
                placeholder={autoId}
                onChange={(e) => setIdDraft(e.target.value.toLowerCase())}
                maxLength={80}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
              />
            </Field>
          </div>
        </details>
        {error && <Alert tone="danger">{error}</Alert>}
      </form>
    </Modal>
  );
}
