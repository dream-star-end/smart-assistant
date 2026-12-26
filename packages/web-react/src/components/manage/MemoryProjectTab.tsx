import { Brain, ChevronRight, FolderKanban } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  type Project,
  type ProjectMemoryItem,
  taskboardApi,
} from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  InlineSelect,
  Input,
  ListGroup,
  ListRow,
  ListSkeleton,
  MetaLine,
  useConfirm,
  useToast,
} from "../ui";
import { DeprecatedProjectMemoryDisclosure } from "./MemoryContextHealthCard";
import { LeftoverBody, SectionHeading } from "./MemoryShared";
import { MemoryProjectDetail, projectNoteStatus, readProjectNote } from "./MemoryProjectDetail";

function ProjectMemoryProvenance({ item }: { item: ProjectMemoryItem }) {
  if (!item.expires && !item.sourceSession && !item.sourceTicket) return null;
  return (
    <MetaLine className="mt-1">
      {item.sourceSession ? <span>来自项目对话</span> : item.sourceTicket ? <span>来自项目任务</span> : null}
      {item.expires && <span className="tabular-nums">保留至 {item.expires}</span>}
    </MetaLine>
  );
}

/**
 * 单项目记忆管理区块（被 `MemoryProjectTab` 与 `ProjectSettings` 共同复用）。
 * 包含：待审核候选（采纳/忽略）、生效中记忆（含来源溯源与废弃）、已停用记忆恢复。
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
  const [query, setQuery] = useState("");
  const [detail, setDetail] = useState<ProjectMemoryItem | null>(null);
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
            official: (res.official ?? []).filter((o) => o.projectId === projectId),
            candidates: (res.candidates ?? []).filter((c) => c.projectId === projectId),
          });
        }
      })
      .catch(() => {
        if (alive) setErr("加载项目记忆失败，请稍后重试。");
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
      toast(`已采纳「${readProjectNote(c).title}」`, "success");
      reload();
    } catch {
      toast("采纳失败，请稍后重试。", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const reject = async (c: ProjectMemoryItem) => {
    const key = `reject:${c.id ?? c.slug}`;
    setBusyKey(key);
    try {
      await taskboardApi.rejectProjectMemory(auth, projectId, c.id ?? "", c.version);
      toast(`已忽略「${readProjectNote(c).title}」`, "success");
      reload();
    } catch {
      toast("忽略失败，请稍后重试。", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const deprecate = async (o: ProjectMemoryItem) => {
    const ok = await confirm({
      title: `停用记忆「${readProjectNote(o).title}」？`,
      body: "停用后这个项目将不再使用它。你可以从已停用的项目记忆中恢复。",
      confirmText: "停用",
      cancelText: "返回",
      danger: true,
    });
    if (!ok) return;
    const key = `deprecate:${o.slug}`;
    setBusyKey(key);
    try {
      await taskboardApi.deprecateProjectMemory(auth, projectId, o.slug, o.version);
      toast(`已停用「${readProjectNote(o).title}」`, "success");
      reload();
    } catch {
      toast("停用失败，请稍后重试。", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const candidates = (items?.candidates ?? []).filter(
    (c) => c.status === "pending" || c.status === "conflict",
  );
  const official = (items?.official ?? []).filter((o) => !o.deprecated);
  const activeCount = official.filter((o) => !projectNoteStatus(o)).length;
  const matches = official.filter((o) => !query.trim() ||
    readProjectNote(o).body.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div
      data-testid="project-memory-review"
      className={cn("flex flex-col gap-4", compact && "gap-3", className)}
    >
      {loading ? (
        <ListSkeleton rows={3} />
      ) : err ? (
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
                hint="审核通过后将自动带入该项目的后续对话与工单执行。"
              />
              <ListGroup>
                {candidates.map((c) => {
                  const idKey = c.id ?? c.file ?? c.slug;
                  return (
                    <ListRow key={idKey} className="flex flex-col gap-2 px-4 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-section font-medium text-fg">
                            {readProjectNote(c).title}
                          </span>
                          <Badge
                            tone={c.status === "conflict" ? "warning" : "info"}
                            size="sm"
                            className="oc-badge-craft"
                          >
                            {projectNoteStatus(c) ?? (c.status === "conflict" ? "内容冲突" : "待确认")}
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
                            disabled={busyKey !== null || Boolean(projectNoteStatus(c))}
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
                      {!c.tampered && c.content?.trim() && <LeftoverBody text={readProjectNote(c).body} />}
                      <ProjectMemoryProvenance item={c} />
                    </ListRow>
                  );
                })}
              </ListGroup>
            </section>
          )}

          <section className="flex flex-col gap-2" aria-label="项目记忆">
            <SectionHeading
              title={activeCount === official.length ? "已生效的项目记忆" : "项目记忆"}
              count={official.length}
              hint={
                activeCount !== official.length
                  ? `共 ${activeCount} 条生效。过期或无法读取的约定不会用于项目对话。`
                  : projectName
                  ? `「${projectName}」下生效的约定与规则，执行该项目任务时自动带入。`
                  : "执行该项目任务时自动带入；不再需要的可在此停用。"
              }
            />
            {official.length > 0 && (
              <Input type="search" aria-label="搜索项目约定" placeholder="搜索当前项目的约定…"
                value={query} onChange={(e) => setQuery(e.target.value)} />
            )}
            {official.length === 0 ? (
              <div className="oc-surface-card rounded-2xl">
                <EmptyState
                  icon={Brain}
                  title="还没有生效的项目记忆"
                  hint="在项目对话中沉淀的经验或通过审核的规则会展示在这里。"
                />
              </div>
            ) : (
              <ListGroup>
                {matches.length === 0 && <p className="px-4 py-3 text-body text-muted">当前项目中没有匹配的约定。</p>}
                {matches.map((o) => (
                  <ListRow
                    key={o.slug}
                    className="flex items-center justify-between gap-3 px-4 py-3"
                  >
                    <button type="button"
                      className="group min-h-11 min-w-0 flex-1 rounded-lg text-left hover:bg-hover"
                      disabled={Boolean(o.tampered) || !o.content?.trim() || busyKey !== null}
                      onClick={() => setDetail(o)}>
                      <span className="flex items-center justify-between gap-2">
                        <span className="line-clamp-2 text-section font-medium text-fg [overflow-wrap:anywhere]">
                          {o.tampered || !o.content?.trim() ? "暂时无法读取这条约定" : readProjectNote(o).title}
                        </span>
                        {projectNoteStatus(o) === "已过期" && <Badge tone="warning" size="sm">已过期</Badge>}
                        {!o.tampered && o.content?.trim() && <ChevronRight size={14} className="shrink-0 text-faint" />}
                      </span>
                      <ProjectMemoryProvenance item={o} />
                    </button>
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
                      停用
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
      {detail && (
        <MemoryProjectDetail item={detail} auth={auth} projectName={projectName}
          onClose={() => { setDetail(null); reload(); }}
          onSaved={() => {
            setDetail(null);
            reload();
            toast("项目约定已更新", "success");
          }} />
      )}
      {confirmEl}
    </div>
  );
}

/**
 * 记忆中心「项目记忆」顶层 Tab：
 * 聚合所有项目的长期记忆，支持项目切换、来源（专家/会话/工单）展示、采纳/忽略/废弃/恢复。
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
      .catch(() => {
        if (alive) setErr("加载项目列表失败，请稍后重试。");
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
            hint="创建项目后，专家在各项目中沉淀的规则与待确认记忆会集中展示在这里。"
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
