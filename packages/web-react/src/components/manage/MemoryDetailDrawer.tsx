import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,

  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";

import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Field,
  IconButton,
  Input,
  ListSkeleton,
  Sheet,

  Textarea,
  TimeAgo,
  useConfirm,
} from "../ui";
import {
  Disclosure,
  EMPTY_FRONT,
  memoryTitle,
  type MemoryFileMetaExt,
  type MemoryFront,
  TypeChips,
  deriveTitleFallback,
  formatMemorySource,
  parseMemoryDoc,
  serializeMemoryDoc,
  slugifyMemoryName,
  uniqueMemoryFile,
} from "./MemoryShared";

export type MemoryDetailDrawerProps =
  | {
      mode: "edit";
      open: boolean;
      auth: AuthSession;
      agentId: string;
      file: MemoryFileMetaExt;
      hasPrev?: boolean;
      hasNext?: boolean;
      onNavigate?: (dir: "prev" | "next") => void;
      onArchive?: (file: MemoryFileMetaExt) => Promise<boolean | void> | void;
      onReload: () => void;
      onClose: () => void;
      onDeleted: () => void;
    }
  | {
      mode: "create";
      open: boolean;
      auth: AuthSession;
      agentId: string;
      existing: string[];
      defaultType?: "user" | "feedback";
      onClose: () => void;
      onCreated: () => void;
    };

/**
 * 记忆右侧详情/新建抽屉（桌面端 420px 右侧滑出，移动端全屏）。
 * - 降低使用门槛：「什么时候想起它（description）」改为折叠选填，留空由后端/摘要自动兜底；
 * - 默认展示已保存内容、范围与可验证的来源，不展示文件标识或源码。
 * - 完整保留 409 乐观锁冲突处理与加载失败阻断写入保护。
 */
export function MemoryDetailDrawer(props: MemoryDetailDrawerProps) {
  if (!props.open) return null;
  if (props.mode === "create") {
    return <CreateMemoryDrawer {...props} />;
  }
  return <EditMemoryDrawer {...props} />;
}

function EditMemoryDrawer({
  open,
  auth,
  agentId,
  file,
  hasPrev,
  hasNext,
  onNavigate,
  onArchive,
  onReload,
  onClose,
  onDeleted,
}: Extract<MemoryDetailDrawerProps, { mode: "edit" }>) {
  const [content, setContent] = useState("");
  const [baseline, setBaseline] = useState<{ content: string; version: string }>({
    content: "",
    version: "",
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState(false);
  const [showTrigger, setShowTrigger] = useState(false);

  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ content: string; version: string } | null>(null);
  const [retryKey, setRetryKey] = useState(0);

  const [confirm, confirmEl] = useConfirm();

  const normalizeFront = useCallback(
    (f: MemoryFront | null): MemoryFront =>
      f
        ? { ...f, type: f.type || file.type || "project" }
        : { ...EMPTY_FRONT, type: file.type || "project" },
    [file.type],
  );

  const doc = parseMemoryDoc(content);
  const front = normalizeFront(doc.front);
  const title = memoryTitle({ ...file, name: front.name.trim() || file.name, description: front.description || file.description });
  const picture = front.type === "user" ? "heart" : "notes";

  useEffect(() => {
    void retryKey;
    let alive = true;
    setLoading(true);
    setContent("");
    setBaseline({ content: "", version: "" });
    setSaved(false);
    setEditing(false);
    setLoadErr(null);
    setErr(null);
    setConflict(null);
    api
      .getMemoryFile(auth, agentId, file.file)
      .then((d) => {
        if (!alive) return;
        setContent(d.content);
        setBaseline({ content: d.content, version: d.version });
      })
      .catch((e) => {
        if (alive) setLoadErr(apiErrorMessage(e, "加载记忆内容失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, agentId, file.file, retryKey]);

  const dirty = content !== baseline.content;

  const setFront = useCallback(
    (patch: Partial<MemoryFront>) => {
      setContent((cur) => {
        const parsed = parseMemoryDoc(cur);
        return serializeMemoryDoc({ ...normalizeFront(parsed.front), ...patch }, parsed.body);
      });
    },
    [normalizeFront],
  );

  const setBody = useCallback(
    (next: string) => {
      setContent((cur) => {
        const parsed = parseMemoryDoc(cur);
        return parsed.front ? serializeMemoryDoc(normalizeFront(parsed.front), next) : next;
      });
    },
    [normalizeFront],
  );

  const runSave = useCallback(
    async (version: string) => {
      if (!version) {
        setErr("内容尚未加载完成，请先重新加载再保存。");
        return;
      }
      setSaving(true);
      setErr(null);
      try {
        const res = await api.putMemoryFile(auth, agentId, file.file, content, version);
        if (res.ok) {
          setBaseline({ content, version: res.version });
          setConflict(null);
          setSaved(true);
          setEditing(false);
          setTimeout(() => setSaved(false), 1500);
          onReload();
          return;
        }
        setConflict(res.conflict);
      } catch (e) {
        setErr(apiErrorMessage(e, "保存失败"));
      } finally {
        setSaving(false);
      }
    },
    [auth, agentId, file.file, content, onReload],
  );

  const save = useCallback(() => void runSave(baseline.version), [runSave, baseline.version]);

  const overwriteWithMine = useCallback(() => {
    const c = conflict;
    if (!c) return;
    setConflict(null);
    setBaseline((b) => ({ ...b, version: c.version }));
    void runSave(c.version);
  }, [conflict, runSave]);

  const loadLatest = useCallback(() => {
    const c = conflict;
    if (!c) return;
    setContent(c.content);
    setBaseline({ content: c.content, version: c.version });
    setConflict(null);
  }, [conflict]);

  const remove = useCallback(async () => {
    const ok = await confirm({
      title: "忘记这条记忆？",
      body: "这条记忆将被永久删除，无法恢复。原对话不会一起删除。",
      danger: true,
      confirmText: "确认删除",
    });
    if (!ok) return;
    setDeleting(true);
    setErr(null);
    try {
      await api.deleteMemoryFile(auth, agentId, file.file);
      onReload();
      onDeleted();
    } catch (e) {
      setErr(apiErrorMessage(e, "删除失败"));
      setDeleting(false);
    }
  }, [auth, agentId, file.file, confirm, onReload, onDeleted]);

  const handleArchive = useCallback(async () => {
    if (!onArchive || archiving) return;
    setArchiving(true);
    try {
      if ((await onArchive(file)) !== false) onClose();
    } finally {
      setArchiving(false);
    }
  }, [onArchive, archiving, file, onClose]);

  const guardDiscard = useCallback(
    (proceed: () => void) => {
      if (saving || archiving || deleting) return;
      if (!dirty) {
        proceed();
        return;
      }
      void confirm({
        title: "放弃未保存的修改？",
        body: "这条记忆的改动尚未保存，离开后将丢失。",
        danger: true,
        confirmText: "放弃修改",
        cancelText: "继续编辑",
      }).then((ok) => {
        if (ok) proceed();
      });
    },
    [dirty, confirm, saving, archiving, deleting],
  );

  const requestClose = useCallback(() => guardDiscard(onClose), [guardDiscard, onClose]);
  const requestNavigate = useCallback(
    (dir: "prev" | "next") => {
      if (!onNavigate) return;
      guardDiscard(() => onNavigate(dir));
    },
    [guardDiscard, onNavigate],
  );

  return (
    <>
      <Sheet
        open={open}
        onOpenChange={(next) => {
          if (!next) requestClose();
        }}
        side="right"
        srTitle={title}
        className="z-[var(--z-modal)] w-full max-w-full bg-surface sm:w-[420px] sm:max-w-[420px]"
        overlayClassName="z-[var(--z-modal)]"
      >
        <div
          data-testid="memory-detail-drawer"
          className="flex h-full min-h-0 flex-col bg-surface"
        >
          {/* 顶栏：标题 + 上下切换 + 关闭 */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 px-4 py-3">
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-section font-semibold tracking-tight text-fg">
                {editing ? "修改记忆" : "记忆详情"}
              </h2>
              {file.expired && (
                <Badge tone="warning" size="sm" className="oc-badge-craft mt-1">
                  已过期
                </Badge>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {onNavigate && (
                <>
                  <IconButton
                    size="sm"
                    shape="square"
                    aria-label="上一条记忆"
                    title="上一条"
                    disabled={!hasPrev || saving}
                    onClick={() => requestNavigate("prev")}
                    className="size-7 rounded-md text-muted hover:bg-hover hover:text-fg"
                  >
                    <ChevronUp size={15} strokeWidth={1.8} />
                  </IconButton>
                  <IconButton
                    size="sm"
                    shape="square"
                    aria-label="下一条记忆"
                    title="下一条"
                    disabled={!hasNext || saving}
                    onClick={() => requestNavigate("next")}
                    className="size-7 rounded-md text-muted hover:bg-hover hover:text-fg"
                  >
                    <ChevronDown size={15} strokeWidth={1.8} />
                  </IconButton>
                </>
              )}
              <IconButton
                size="sm"
                shape="square"
                aria-label="关闭抽屉"
                title="关闭"
                onClick={requestClose}
                className="size-7 rounded-md text-muted hover:bg-hover hover:text-fg"
              >
                <X size={16} strokeWidth={1.8} />
              </IconButton>
            </div>
          </div>

          {/* 主体滚动区 */}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
            <span className="sr-only" aria-live="polite">
              {saved ? "已保存" : ""}
            </span>

            {loading ? (
              <ListSkeleton rows={3} />
            ) : loadErr ? (
              <Alert
                tone="danger"
                className="oc-callout oc-callout-danger rounded-xl"
                title="没能读到这条记忆的内容"
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    className="oc-btn-tactile oc-btn-secondary-craft"
                    onClick={() => setRetryKey((k) => k + 1)}
                  >
                    重试
                  </Button>
                }
              >
                暂时无法查看，请稍后重试。
              </Alert>
            ) : (
              <div className="flex flex-col gap-4">
                {err && (
                  <Alert
                    tone="danger"
                    density="compact"
                    className="oc-callout oc-callout-danger rounded-xl"
                    onDismiss={() => setErr(null)}
                  >
                    {err}
                  </Alert>
                )}
                {conflict && (
                  <Alert
                    tone="warning"
                    density="compact"
                    className="oc-callout oc-callout-warning rounded-xl"
                    title="这条记忆在你编辑期间被专家更新了"
                  >
                    <p>你可以用自己的版本覆盖，或载入最新内容重新编辑。</p>
                    <Disclosure
                      label="查看专家写入的最新内容"
                      srLabel="服务端最新内容"
                      text={parseMemoryDoc(conflict.content).body}
                    />
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        className="oc-btn-tactile oc-btn-primary-craft"
                        onClick={overwriteWithMine}
                      >
                        用我的版本覆盖
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="oc-btn-tactile oc-btn-secondary-craft"
                        onClick={loadLatest}
                      >
                        放弃我的修改，载入最新
                      </Button>
                    </div>
                  </Alert>
                )}

                {!editing ? (
                  <>
                    <div className={`garden-detail oc-surface-card garden-${picture}`}>
                      <img src={`/memory-garden/${picture}.webp`} alt="" />
                      <span className="text-caption text-muted">{picture === "heart" ? "关于我" : "做事习惯"}</span>
                      <strong>{title}</strong>
                    </div>
                    <dl className="flex flex-col gap-3 text-body">
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">使用范围</dt>
                        <dd className="font-medium text-fg">所有适用对话</dd>
                      </div>
                      {file.source && (
                        <div className="flex justify-between gap-3">
                          <dt className="text-muted">来源</dt>
                          <dd>{formatMemorySource(file.source)}</dd>
                        </div>
                      )}
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">最近更新</dt>
                        <dd><TimeAgo value={file.mtimeMs} className="text-body text-fg" /></dd>
                      </div>
                      {file.expiresAt && (
                        <div className="flex justify-between gap-3">
                          <dt className="text-muted">保留至</dt><dd>{file.expiresAt}</dd>
                        </div>
                      )}
                    </dl>
                    <section className="border-t border-border pt-4">
                      <h3 className="text-section font-semibold text-fg">记忆内容</h3>
                      <p className="oc-surface-recessed mt-2 whitespace-pre-wrap rounded-xl px-4 py-3 text-body leading-relaxed text-fg [overflow-wrap:anywhere]">
                        {doc.body}
                      </p>
                      {front.description && front.description !== doc.body.trim() && (
                        <p className="mt-3 text-caption text-muted [overflow-wrap:anywhere]">摘要：{front.description}</p>
                      )}
                    </section>
                  </>
                ) : (

                  <div className="flex flex-col gap-3.5">
                    <Field label="标题">
                      <Input
                        value={front.name}
                        onChange={(e) => setFront({ name: e.target.value })}
                        placeholder="例如：我的写作习惯"
                        autoComplete="off"
                      />
                    </Field>
                    <TypeChips value={front.type} onChange={(type) => setFront({ type })} />
                    <Field label="记忆内容" required>
                      <Textarea
                        value={doc.body}
                        onChange={(e) => setBody(e.target.value)}
                        rows={8}
                        placeholder="写下希望专家长期记住的内容…"
                        className="resize-y"
                      />
                    </Field>

                    {/* 折叠选填：什么时候想起它 */}
                    <div className="border-t border-border/70 pt-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setShowTrigger((v) => !v)}
                        aria-expanded={showTrigger}
                        className="-ml-2.5 gap-1 font-normal text-muted"
                      >
                        <ChevronRight
                          size={13}
                          aria-hidden="true"
                          className={cn("transition-transform", showTrigger && "rotate-90")}
                        />
                        什么时候想起它（可选，留空自动）
                      </Button>
                      {showTrigger && (
                        <div className="mt-2">
                          <Field
                            label="使用提示"
                            hint="留空时会根据正文自动生成摘要，便于对话按需想起。"
                          >
                            <Input
                              value={front.description}
                              onChange={(e) => setFront({ description: e.target.value })}
                              placeholder="例如：写周报时参考"
                              autoComplete="off"
                            />
                          </Field>
                        </div>
                      )}
                    </div>
                  </div>
                )}

              </div>
            )}
          </div>

          {/* 底部操作栏 */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-surface px-4 py-3">
            <div className="flex items-center gap-1.5">
              {editing ? (
                <Button size="sm" variant="ghost" disabled={saving}
                  onClick={() => guardDiscard(() => {
                    setContent(baseline.content);
                    setConflict(null);
                    setErr(null);
                    setEditing(false);
                  })}>取消</Button>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={remove}
                  loading={deleting}
                  disabled={saving || archiving || loading || Boolean(loadErr)}
                  className="oc-btn-tactile gap-1 text-danger hover:bg-hover"
                >
                  <Trash2 size={14} strokeWidth={1.75} />
                  忘记这条记忆
                </Button>
              )}
              {onArchive && !editing && (

                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleArchive()}
                  loading={archiving}
                  disabled={saving || deleting || loading || Boolean(loadErr)}
                  className="oc-btn-tactile gap-1 text-muted hover:text-fg"
                  title="移入记忆回收站（随时可恢复）"
                >
                  <Archive size={14} strokeWidth={1.75} />
                  收纳
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {(dirty || saved) && (
                <span
                  className={cn(
                    "text-caption font-medium",
                    saved ? "text-success" : "text-warning",
                  )}
                >
                  {saved ? "已保存" : "未保存"}
                </span>
              )}
              <Button
                variant="primary"
                size="sm"
                className="oc-btn-tactile oc-btn-primary-craft"
                onClick={editing ? save : () => setEditing(true)}
                loading={saving}
                disabled={(editing && (!dirty || !doc.body.trim())) || loading || deleting || archiving || Boolean(conflict) || Boolean(loadErr)}
              >
                {saved ? <Check size={14} strokeWidth={1.9} /> : null}
                {editing ? "保存" : "修改记忆"}
              </Button>
            </div>
          </div>
        </div>
      </Sheet>
      {confirmEl}
    </>
  );
}

function CreateMemoryDrawer({
  open,
  auth,
  agentId,
  existing,
  defaultType = "user",
  onClose,
  onCreated,
}: Extract<MemoryDetailDrawerProps, { mode: "create" }>) {
  const [front, setFrontState] = useState<MemoryFront>({ ...EMPTY_FRONT, type: defaultType });
  const [body, setBody] = useState("");

  const [showTrigger, setShowTrigger] = useState(false);

  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [confirm, confirmEl] = useConfirm();

  const setFront = useCallback(
    (patch: Partial<MemoryFront>) => setFrontState((f) => ({ ...f, ...patch })),
    [],
  );

  const effectiveTitle = front.name.trim() || deriveTitleFallback(body);
  const filename = uniqueMemoryFile(slugifyMemoryName(effectiveTitle), existing);
  const canSubmit = body.trim().length > 0 && !saving;
  const dirty = Boolean(front.name || front.description || body);

  const submit = useCallback(async () => {
    if (!canSubmit) return;
    setSaving(true);
    setErr(null);
    try {
      const nextFront: MemoryFront = {
        ...front,
        name: effectiveTitle,
        extra: front.extra.some((l) => /^source\s*:/i.test(l))
          ? front.extra
          : [...front.extra, "source: manual"],
      };
      const res = await api.putMemoryFile(
        auth,
        agentId,
        filename,
        serializeMemoryDoc(nextFront, body),
        undefined,
      );
      if (res.ok) {
        onCreated();
        return;
      }
      setErr("已存在同名记忆，请换个标题后重试。");
    } catch (e) {
      setErr(apiErrorMessage(e, "创建失败"));
    } finally {
      setSaving(false);
    }
  }, [canSubmit, auth, agentId, filename, front, effectiveTitle, body, onCreated]);

  const requestClose = useCallback(() => {
    if (!dirty) {
      onClose();
      return;
    }
    void confirm({
      title: "放弃这条草稿？",
      body: "刚填的内容还没有保存，关闭后将丢失。",
      danger: true,
      confirmText: "放弃草稿",
      cancelText: "继续编辑",
    }).then((ok) => {
      if (ok) onClose();
    });
  }, [dirty, confirm, onClose]);

  return (
    <>
      <Sheet
        open={open}
        onOpenChange={(next) => {
          if (!next) requestClose();
        }}
        side="right"
        srTitle="记住新内容"
        className="z-[var(--z-modal)] w-full max-w-full bg-surface sm:w-[420px] sm:max-w-[420px]"
        overlayClassName="z-[var(--z-modal)]"
      >
        <div
          data-testid="memory-create-drawer"
          className="flex h-full min-h-0 flex-col bg-surface"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 px-4 py-3">
            <h2 className="truncate text-section font-semibold tracking-tight text-fg">
              记住新内容
            </h2>
            <IconButton
              size="sm"
              shape="square"
              aria-label="关闭抽屉"
              title="关闭"
              onClick={requestClose}
              className="size-7 rounded-md text-muted hover:bg-hover hover:text-fg"
            >
              <X size={16} strokeWidth={1.8} />
            </IconButton>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
            <div className="flex flex-col gap-3.5">
              {err && (
                <Alert
                  tone="danger"
                  density="compact"
                  className="oc-callout oc-callout-danger rounded-xl"
                  onDismiss={() => setErr(null)}
                >
                  {err}
                </Alert>
              )}

              <Field label="标题" hint="可选，留空时将从正文首句自动提取。">
                <Input
                  value={front.name}
                  onChange={(e) => setFront({ name: e.target.value })}
                  placeholder="例如：常用部署与代码规范"
                  autoComplete="off"
                />
              </Field>

              <TypeChips value={front.type} onChange={(type) => setFront({ type })} />

              <Field label="记忆内容" required>
                <Textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  rows={8}
                  placeholder="写下希望专家长期记住的习惯、规范或背景信息…"
                  className="resize-y"
                />
              </Field>

              <div className="border-t border-border/70 pt-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowTrigger((v) => !v)}
                  aria-expanded={showTrigger}
                  className="-ml-2.5 gap-1 font-normal text-muted"
                >
                  <ChevronRight
                    size={13}
                    aria-hidden="true"
                    className={cn("transition-transform", showTrigger && "rotate-90")}
                  />
                  什么时候想起它（可选，留空自动）
                </Button>
                {showTrigger && (
                  <div className="mt-2">
                    <Field
                      label="使用提示"
                      hint="留空时会根据正文自动生成摘要，便于对话按需想起。"
                    >
                      <Input
                        value={front.description}
                        onChange={(e) => setFront({ description: e.target.value })}
                        placeholder="例如：写周报时参考"
                        autoComplete="off"
                      />
                    </Field>
                  </div>
                )}
              </div>

            </div>
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border/80 bg-surface px-4 py-3">
            <Button
              variant="ghost"
              size="sm"
              className="oc-btn-tactile"
              onClick={requestClose}
              disabled={saving}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              className="oc-btn-tactile oc-btn-primary-craft"
              onClick={() => void submit()}
              loading={saving}
              disabled={!canSubmit}
            >
              记住
            </Button>
          </div>
        </div>
      </Sheet>
      {confirmEl}
    </>
  );
}
