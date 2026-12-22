import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileCode2,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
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
  Switch,
  Textarea,
  TimeAgo,
  useConfirm,
} from "../ui";
import {
  Disclosure,
  EMPTY_FRONT,
  MEMORY_FILE_RE,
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
      onArchive?: (file: MemoryFileMetaExt) => Promise<void> | void;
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
      onClose: () => void;
      onCreated: () => void;
    };

/**
 * 记忆右侧详情/新建抽屉（桌面端 420px 右侧滑出，移动端全屏）。
 * - 降低使用门槛：「什么时候想起它（description）」改为折叠选填，留空由后端/摘要自动兜底；
 * - 底部折叠「来源与使用情况」与「高级（查看/编辑源码或存储标识）」；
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
  const [sourceMode, setSourceMode] = useState(false);
  const [showTrigger, setShowTrigger] = useState(false);
  const [showProvenance, setShowProvenance] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ content: string; version: string } | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [developerMode] = useDeveloperMode();
  const [confirm, confirmEl] = useConfirm();
  const sourceId = useId();
  const effectiveSourceMode = developerMode && sourceMode;

  const normalizeFront = useCallback(
    (f: MemoryFront | null): MemoryFront =>
      f
        ? { ...f, type: f.type || file.type || "project" }
        : { ...EMPTY_FRONT, type: file.type || "project" },
    [file.type],
  );

  const doc = parseMemoryDoc(content);
  const front = normalizeFront(doc.front);
  const title = front.name.trim() || file.name?.trim() || file.file.replace(/\.md$/i, "");

  useEffect(() => {
    void retryKey;
    let alive = true;
    setLoading(true);
    setContent("");
    setBaseline({ content: "", version: "" });
    setSaved(false);
    setSourceMode(false);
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
      title: `删除记忆「${title}」？`,
      body: "删除后这条记忆将不再注入专家上下文，且无法恢复。",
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
  }, [auth, agentId, file.file, title, confirm, onReload, onDeleted]);

  const handleArchive = useCallback(async () => {
    if (!onArchive || archiving) return;
    setArchiving(true);
    try {
      await onArchive(file);
      onClose();
    } finally {
      setArchiving(false);
    }
  }, [onArchive, archiving, file, onClose]);

  const guardDiscard = useCallback(
    (proceed: () => void) => {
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
    [dirty, confirm],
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
                {title}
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
                {loadErr}（可能是专家正在启动）。为避免覆盖服务端上的真实内容，加载成功前不能编辑。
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
                      text={conflict.content}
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

                {effectiveSourceMode ? (
                  <div className="flex flex-col gap-2">
                    <div className="oc-code-shell rounded-xl">
                      <div className="oc-code-shell-header flex items-center gap-2 px-3.5 py-2 text-caption font-medium text-muted">
                        <FileCode2
                          size={13}
                          strokeWidth={1.75}
                          aria-hidden="true"
                          className="text-accent"
                        />
                        <span>存储原文（源码模式）</span>
                      </div>
                      <Textarea
                        value={content}
                        onChange={(e) => setContent(e.target.value)}
                        rows={14}
                        spellCheck={false}
                        aria-label="记忆源码"
                        placeholder={"---\nname: …\ndescription: …\ntype: project\n---\n正文…"}
                        className="min-h-64 resize-y rounded-none border-0 bg-transparent font-mono shadow-none focus:ring-0"
                      />
                    </div>
                    <p className="text-caption text-muted">
                      源码模式直接编辑存储原文（含首部字段块）。改坏了字段块会影响标题与召回。
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-col gap-3.5">
                    <Field label="标题">
                      <Input
                        value={front.name}
                        onChange={(e) => setFront({ name: e.target.value })}
                        placeholder="例如：常用项目栈"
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
                            label="召回提示"
                            hint="留空时会根据记忆内容自动生成摘要，用于对话按需召回。"
                          >
                            <Input
                              value={front.description}
                              onChange={(e) => setFront({ description: e.target.value })}
                              placeholder="例如：涉及部署与代码规范时参考"
                              autoComplete="off"
                            />
                          </Field>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* 底部折叠：来源与使用情况 */}
                <div className="border-t border-border/70 pt-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowProvenance((v) => !v)}
                    aria-expanded={showProvenance}
                    className="-ml-2.5 gap-1 font-normal text-muted"
                  >
                    <ChevronRight
                      size={13}
                      aria-hidden="true"
                      className={cn("transition-transform", showProvenance && "rotate-90")}
                    />
                    来源与使用情况
                  </Button>
                  {showProvenance && (
                    <dl className="oc-surface-recessed mt-2 grid grid-cols-2 gap-x-3 gap-y-2 rounded-xl px-3.5 py-3 text-caption">
                      <div>
                        <dt className="text-faint">来源</dt>
                        <dd className="mt-0.5 font-medium text-fg">
                          {formatMemorySource(file.source)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-faint">近 30 天使用</dt>
                        <dd className="mt-0.5 font-medium tabular-nums text-fg">
                          {typeof file.hitCount30d === "number" ? `${file.hitCount30d} 次` : "暂无记录"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-faint">最近更新</dt>
                        <dd className="mt-0.5 text-muted">
                          <TimeAgo value={file.mtimeMs} className="text-caption text-muted" />
                        </dd>
                      </div>
                      {file.expiresAt && (
                        <div>
                          <dt className="text-faint">保留截止</dt>
                          <dd
                            className={cn(
                              "mt-0.5 tabular-nums",
                              file.expired ? "font-medium text-warning" : "text-muted",
                            )}
                          >
                            {file.expiresAt}
                            {file.expired ? "（已过期）" : ""}
                          </dd>
                        </div>
                      )}
                      {developerMode && file.sourceSessionId && (
                        <div className="col-span-2">
                          <dt className="text-faint">关联会话</dt>
                          <dd className="mt-0.5 truncate font-mono text-caption text-muted">
                            {file.sourceSessionId}
                          </dd>
                        </div>
                      )}
                    </dl>
                  )}
                </div>

                {/* 底部折叠：高级（查看/编辑源码）— 仅开启开发者模式时展示 */}
                {developerMode && (
                  <div className="border-t border-border/70 pt-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowAdvanced((v) => !v)}
                      aria-expanded={showAdvanced}
                      className="-ml-2.5 gap-1 font-normal text-muted"
                    >
                      <ChevronRight
                        size={13}
                        aria-hidden="true"
                        className={cn("transition-transform", showAdvanced && "rotate-90")}
                      />
                      高级（查看/编辑源码）
                    </Button>
                    {showAdvanced && (
                      <div className="oc-surface-recessed mt-2 flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5">
                        <label
                          htmlFor={sourceId}
                          className="cursor-pointer text-caption font-medium text-muted"
                        >
                          编辑源码
                        </label>
                        <Switch id={sourceId} checked={sourceMode} onCheckedChange={setSourceMode} />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 底部操作栏 */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-surface px-4 py-3">
            <div className="flex items-center gap-1.5">
              <Button
                variant="ghost"
                size="sm"
                onClick={remove}
                loading={deleting}
                disabled={saving || archiving}
                className="oc-btn-tactile gap-1 text-danger hover:bg-hover"
              >
                <Trash2 size={14} strokeWidth={1.75} />
                删除
              </Button>
              {onArchive && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleArchive()}
                  loading={archiving}
                  disabled={saving || deleting}
                  className="oc-btn-tactile gap-1 text-muted hover:text-fg"
                  title="移入已收纳记录（随时可恢复）"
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
                onClick={save}
                loading={saving}
                disabled={!dirty || loading || deleting || Boolean(conflict) || Boolean(loadErr)}
              >
                {saved ? <Check size={14} strokeWidth={1.9} /> : null}
                {saved ? "已保存" : "保存"}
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
  onClose,
  onCreated,
}: Extract<MemoryDetailDrawerProps, { mode: "create" }>) {
  const [front, setFrontState] = useState<MemoryFront>({ ...EMPTY_FRONT, type: "user" });
  const [body, setBody] = useState("");
  const [customFile, setCustomFile] = useState("");
  const [showTrigger, setShowTrigger] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [developerMode] = useDeveloperMode();
  const [confirm, confirmEl] = useConfirm();

  const setFront = useCallback(
    (patch: Partial<MemoryFront>) => setFrontState((f) => ({ ...f, ...patch })),
    [],
  );

  const effectiveTitle = front.name.trim() || deriveTitleFallback(body);
  const autoFile = uniqueMemoryFile(slugifyMemoryName(effectiveTitle), existing);
  const trimmedCustom = customFile.trim();
  const normalizedCustom = trimmedCustom
    ? /\.md$/i.test(trimmedCustom)
      ? trimmedCustom
      : `${trimmedCustom}.md`
    : "";
  const customInvalid = Boolean(normalizedCustom) && !MEMORY_FILE_RE.test(normalizedCustom);
  const customDuplicate = Boolean(normalizedCustom) && existing.includes(normalizedCustom);
  const fileError = customInvalid
    ? "标识需以字母或数字开头，只能含字母、数字、- 与 _"
    : customDuplicate
      ? "已存在同名记忆，请换一个"
      : null;
  const filename = normalizedCustom && !fileError ? normalizedCustom : autoFile;

  // 零门槛：只需填写记忆内容即可保存，标题与触发描述均可留空自动生成。
  const canSubmit = body.trim().length > 0 && !fileError && !saving;
  const dirty = Boolean(front.name || front.description || body || customFile);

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
                      label="召回提示"
                      hint="无需手写，留空时后端会自动从正文首句生成摘要。"
                    >
                      <Input
                        value={front.description}
                        onChange={(e) => setFront({ description: e.target.value })}
                        placeholder="例如：处理前端构建与测试时参考"
                        autoComplete="off"
                      />
                    </Field>
                  </div>
                )}
              </div>

              {developerMode && (
                <div className="border-t border-border/70 pt-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowAdvanced((v) => !v)}
                    aria-expanded={showAdvanced}
                    className="-ml-2.5 gap-1 font-normal text-muted"
                  >
                    <ChevronRight
                      size={13}
                      aria-hidden="true"
                      className={cn("transition-transform", showAdvanced && "rotate-90")}
                    />
                    高级（自定义存储标识）
                  </Button>
                  {showAdvanced && (
                    <div className="oc-surface-recessed mt-2 rounded-xl p-3">
                      <Field
                        label="存储标识"
                        hint={`留空则自动使用 ${filename.replace(/\.md$/i, "")}。`}
                        error={fileError ?? undefined}
                      >
                        <Input
                          value={customFile}
                          onChange={(e) => setCustomFile(e.target.value)}
                          placeholder="例如 user-preferences"
                          autoComplete="off"
                          spellCheck={false}
                        />
                      </Field>
                    </div>
                  )}
                </div>
              )}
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
