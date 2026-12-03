import { Bot, Brain, FolderKanban, MessageSquare, Ticket } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  type Project,
  type ProjectMemoryItem,
  taskboardApi,
  taskboardErrorMessage,
} from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  InlineSelect,
  ListGroup,
  ListRow,
  ListSkeleton,
  MetaLine,
  useConfirm,
  useToast,
} from "../ui";
import { DeprecatedProjectMemoryDisclosure } from "./MemoryContextHealthCard";
import { LeftoverBody, SectionHeading } from "./MemoryShared";

function projectMemoryTitle(slug: string): string {
  return slug.replace(/\.md$/i, "");
}

function ProjectMemoryProvenance({ item }: { item: ProjectMemoryItem }) {
  const hasAny = Boolean(
    item.sourceAgent || item.sourceSession || item.sourceTicket || item.expires,
  );
  if (!hasAny) return null;
  return (
    <MetaLine className="mt-1">
      {item.sourceAgent && (
        <span className="inline-flex items-center gap-1">
          <Bot size={11} strokeWidth={1.8} aria-hidden="true" />
          <span>智能体：{item.sourceAgent}</span>
        </span>
      )}
      {item.sourceSession && (
        <span className="inline-flex items-center gap-1">
          <MessageSquare size={11} strokeWidth={1.8} aria-hidden="true" />
          <span className="max-w-[14rem] truncate">会话：{item.sourceSession}</span>
        </span>
      )}
      {item.sourceTicket && (
        <span className="inline-flex items-center gap-1">
          <Ticket size={11} strokeWidth={1.8} aria-hidden="true" />
          <span>工单：{item.sourceTicket}</span>
        </span>
      )}
      {item.expires && <span className="tabular-nums">保留至 {item.expires}</span>}
    </MetaLine>
  );
}

/**
 * 单项目记忆管理区块（被 `MemoryProjectTab` 与 `ProjectSettings` 共同复用）。
 * 包含：待审核候选（采纳/忽略）、生效中记忆（含来源溯源与废弃）、已废弃记忆恢复。
 */
export function ProjectMemorySection({
  auth,
  projectId,
  projectName,
  compact = false,
  className,
}: {
  auth: AuthSession;
  projectId: string;
  projectName?: string;
  compact?: boolean;
  className?: string;
}) {
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [items, setItems] = useState<{
    official: ProjectMemoryItem[];
    candidates: ProjectMemoryItem[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    void reloadKey;
    if (!projectId) return;
    let alive = true;
    setLoading(true);
    setErr(null);
    void taskboardApi
      .listProjectMemories(auth, projectId)
      .then((res) => {
        if (alive) {
          setItems({
            official: res.official ?? [],
            candidates: res.candidates ?? [],
          });
        }
      })
      .catch((e) => {
        if (alive) setErr(taskboardErrorMessage(e, "加载项目记忆失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, projectId, reloadKey]);

  const promote = async (c: ProjectMemoryItem) => {
    const key = `promote:${c.id ?? c.slug}`;
    setBusyKey(key);
    try {
      await taskboardApi.promoteProjectMemory(auth, projectId, c.id ?? "", c.version);
      toast(`已采纳「${projectMemoryTitle(c.slug)}」`, "success");
      reload();
    } catch (e) {
      toast(taskboardErrorMessage(e, "采纳失败"), "error");
    } finally {
      setBusyKey(null);
    }
  };

  const reject = async (c: ProjectMemoryItem) => {
    const key = `reject:${c.id ?? c.slug}`;
    setBusyKey(key);
    try {
      await taskboardApi.rejectProjectMemory(auth, projectId, c.id ?? "", c.version);
      toast(`已忽略「${projectMemoryTitle(c.slug)}」`, "success");
      reload();
    } catch (e) {
      toast(taskboardErrorMessage(e, "忽略失败"), "error");
    } finally {
      setBusyKey(null);
    }
  };

  const deprecate = async (o: ProjectMemoryItem) => {
    const ok = await confirm({
      title: `废弃记忆「${projectMemoryTitle(o.slug)}」？`,
      body: "废弃后这条记忆将不再自动注入该项目任务，稍后仍可在「已废弃的项目记忆」中恢复。",
      confirmText: "废弃",
      cancelText: "返回",
      danger: true,
    });
    if (!ok) return;
    const key = `deprecate:${o.slug}`;
    setBusyKey(key);
    try {
      await taskboardApi.deprecateProjectMemory(auth, projectId, o.slug, o.version);
      toast(`已废弃「${projectMemoryTitle(o.slug)}」`, "success");
      reload();
    } catch (e) {
      toast(taskboardErrorMessage(e, "废弃失败"), "error");
    } finally {
      setBusyKey(null);
    }
  };

  const candidates = (items?.candidates ?? []).filter(
    (c) => c.status === "pending" || c.status === "conflict",
  );
  const activeOfficial = (items?.official ?? []).filter((o) => !o.deprecated);

  return (
    <div
      data-testid="project-memory-review"
      className={cn("flex flex-col gap-4", compact && "gap-3", className)}
    >
      {loading && !items ? (
        <ListSkeleton rows={3} />
      ) : err && !items ? (
        <Alert
          tone="danger"
          density="compact"
          className="oc-callout oc-callout-danger rounded-xl"
          action={
            <Button size="sm" variant="secondary" onClick={reload}>
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      ) : (
        <>
          {candidates.length > 0 && (
            <section className="flex flex-col gap-2" aria-label="待审核候选记忆">
              <SectionHeading
                title="待确认的项目记忆"
                count={candidates.length}
                hint="审核通过后将自动注入该项目的后续对话与工单执行。"
              />
              <ListGroup>
                {candidates.map((c) => {
                  const idKey = c.id ?? c.file ?? c.slug;
                  return (
                    <ListRow key={idKey} className="flex flex-col gap-2 px-4 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-section font-medium text-fg">
                            {projectMemoryTitle(c.slug)}
                          </span>
                          <Badge
                            tone={c.status === "conflict" ? "warning" : "info"}
                            size="sm"
                            className="oc-badge-craft"
                          >
                            {c.status === "conflict" ? "内容冲突" : "待确认"}
                          </Badge>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            className="oc-btn-tactile oc-btn-primary-craft"
                            data-testid={`project-memory-promote-${c.id}`}
                            loading={busyKey === `promote:${c.id ?? c.slug}`}
                            disabled={busyKey !== null}
                            onClick={() => void promote(c)}
                          >
                            采纳
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            className="oc-btn-tactile oc-btn-secondary-craft"
                            loading={busyKey === `reject:${c.id ?? c.slug}`}
                            disabled={busyKey !== null}
                            onClick={() => void reject(c)}
                          >
                            忽略
                          </Button>
                        </div>
                      </div>
                      {c.content?.trim() && <LeftoverBody text={c.content.trim()} />}
                      <ProjectMemoryProvenance item={c} />
                    </ListRow>
                  );
                })}
              </ListGroup>
            </section>
          )}

          <section className="flex flex-col gap-2" aria-label="生效中的项目记忆">
            <SectionHeading
              title="已生效的项目记忆"
              count={activeOfficial.length}
              hint={
                projectName
                  ? `「${projectName}」下生效的约定与规则，执行该项目任务时自动带入。`
                  : "执行该项目任务时自动带入；不再需要的可在此废弃。"
              }
            />
            {activeOfficial.length === 0 ? (
              <div className="oc-surface-card rounded-2xl">
                <EmptyState
                  icon={Brain}
                  title="还没有生效的项目记忆"
                  hint="在项目对话中沉淀的经验或通过审核的规则会展示在这里。"
                />
              </div>
            ) : (
              <ListGroup>
                {activeOfficial.map((o) => (
                  <ListRow
                    key={o.slug}
                    className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-section font-medium text-fg">
                          {projectMemoryTitle(o.slug)}
                        </span>
                        {o.tampered && (
                          <Badge tone="warning" size="sm" className="oc-badge-craft">
                            文件被改动，未注入
                          </Badge>
                        )}
                      </div>
                      {o.content?.trim() && <LeftoverBody text={o.content.trim()} />}
                      <ProjectMemoryProvenance item={o} />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="oc-btn-tactile oc-btn-secondary-craft shrink-0"
                      data-testid={`project-memory-deprecate-${o.slug}`}
                      loading={busyKey === `deprecate:${o.slug}`}
                      disabled={busyKey !== null}
                      onClick={() => void deprecate(o)}
                    >
                      废弃
                    </Button>
                  </ListRow>
                ))}
              </ListGroup>
            )}
          </section>

          <DeprecatedProjectMemoryDisclosure
            auth={auth}
            projectId={projectId}
            onRestored={reload}
          />
        </>
      )}
      {confirmEl}
    </div>
  );
}

/**
 * 记忆中心「项目记忆」顶层 Tab：
 * 聚合所有项目的长期记忆，支持项目切换、来源（智能体/会话/工单）展示、采纳/忽略/废弃/恢复。
 */
export function MemoryProjectTab({
  auth,
  className,
}: {
  auth: AuthSession;
  className?: string;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    void reloadKey;
    let alive = true;
    setLoading(true);
    setErr(null);
    void taskboardApi
      .listProjects(auth, false)
      .then((list) => {
        if (!alive) return;
        const active = (list ?? []).filter((p) => !p.archivedAt);
        setProjects(active);
        setSelectedId((prev) =>
          prev && active.some((p) => p.id === prev) ? prev : (active[0]?.id ?? ""),
        );
      })
      .catch((e) => {
        if (alive) setErr(taskboardErrorMessage(e, "加载项目列表失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, reloadKey]);

  const activeProject = projects.find((p) => p.id === selectedId) ?? projects[0] ?? null;

  return (
    <div
      data-testid="memory-project-tab"
      className={cn("flex flex-col gap-4 pt-5 pb-6", className)}
    >
      {loading ? (
        <ListSkeleton rows={3} />
      ) : err ? (
        <Alert
          tone="danger"
          density="compact"
          className="oc-callout oc-callout-danger rounded-xl"
          action={
            <Button size="sm" variant="secondary" onClick={() => setReloadKey((k) => k + 1)}>
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      ) : projects.length === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={FolderKanban}
            title="还没有项目"
            hint="创建项目后，智能体在各项目中沉淀的规则与待确认记忆会集中展示在这里。"
          />
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span
                className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg"
                aria-hidden="true"
              >
                <FolderKanban size={14} strokeWidth={1.8} />
              </span>
              {projects.length > 1 ? (
                <InlineSelect
                  aria-label="选择项目"
                  value={activeProject?.id ?? ""}
                  onValueChange={setSelectedId}
                  options={projects.map((p) => ({
                    value: p.id,
                    label: p.key ? `${p.key} · ${p.name}` : p.name,
                  }))}
                />
              ) : (
                <span className="text-section font-semibold text-fg">
                  {activeProject?.key ? `${activeProject.key} · ${activeProject.name}` : activeProject?.name}
                </span>
              )}
            </div>
            <span className="text-caption text-faint">
              共 {projects.length} 个活跃项目
            </span>
          </div>

          {activeProject && (
            <ProjectMemorySection
              key={activeProject.id}
              auth={auth}
              projectId={activeProject.id}
              projectName={activeProject.name}
            />
          )}
        </>
      )}
    </div>
  );
}
