import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "../components/ui";
import { api, apiErrorMessage } from "../lib/api";
import {
  PROJECT_FOLDER_BOUND_EVENT,
  parseProjectFolderBoundDetail,
  projectFolderErrorMessage,
  supportsFolderProjects,
  triggerDesktopShellAction,
} from "../lib/desktopClientEnv";
import { DEFAULT_PROJECT_ID } from "../lib/projectConstants";
import {
  fenceAndDeleteProject,
  type LifecycleDeps,
  restoreDeletedProject,
  setProjectArchivedFenced,
} from "../lib/projectLifecycle";
import type { AuthSession, ChatProject, DeletedChatProject } from "../lib/types";
import type { UseDesktopExecutionEnvResult } from "./useDesktopExecutionEnv";

/**
 * 存的是「与默认折叠态相反」的分组 id：真实项目默认收起，在集合里 = 用户展开过；未分类默认展开，
 * 在集合里 = 收起（UI-1）。换了键名：旧键存的是「收起过的」，语义相反，不沿用。
 */
export function projectCollapsedStorageKey(userId: string): string {
  return `oc_v5_sidebar_project_toggled:${userId}`;
}

export function archivedExpandedStorageKey(userId: string): string {
  return `oc_v5_sidebar_archived_expanded:${userId}`;
}

function readCollapsed(userId: string): Set<string> {
  try {
    const raw = localStorage.getItem(projectCollapsedStorageKey(userId));
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((x): x is string => typeof x === "string"));
  } catch {
    return new Set();
  }
}

function writeCollapsed(userId: string, ids: Set<string>): void {
  try {
    localStorage.setItem(projectCollapsedStorageKey(userId), JSON.stringify([...ids]));
  } catch {
    /* private mode / quota */
  }
}

export type UseChatProjectsOptions = {
  demo: boolean;
  auth: AuthSession | null;
  authSession: AuthSession;
  userId: string | undefined;
  promptText: (opts: { title: string; initial?: string; placeholder?: string }) => Promise<
    string | null
  >;
  confirmDialog: (opts: {
    title: string;
    body?: React.ReactNode;
    confirmText?: string;
    altText?: string;
    danger?: boolean;
  }) => Promise<boolean | "alt">;
  /** 项目软删：立刻把其下会话改为未分组，返回被移出的会话 id（失败回滚用）。 */
  onUngroupProjectSessions?: (projectId: string) => string[];
  /** 删除项目失败：把 sessionIds 重新挂回该项目。 */
  onRestoreProjectSessions?: (projectId: string, sessionIds: string[]) => void;
};

export type CreateProjectInput = {
  name: string;
  instructions?: string;
  color?: string;
  /** 桌面版：创建后弹系统选择框关联本机文件夹；nameFromFolder = 用文件夹名作项目名。 */
  localFolder?: { nameFromFolder: boolean };
};

/** 项目列表拉取失败后的自动重试间隔（仅在失败态且标签可见时计时）。 */
export const PROJECTS_RETRY_MS = 30_000;

export type UseChatProjects = {
  projects: ChatProject[];
  collapsedIds: Set<string>;
  /**
   * 列表至少成功拉取过一次（demo 恒为 true）。判定「项目确实不存在」（深链 `/p/<id>`）的依据：
   * 首次拉取未到或失败重试中都不能下结论。
   */
  projectsLoaded: boolean;
  /** 最近一次列表拉取失败（正在按 PROJECTS_RETRY_MS 自动重试；也可手动 reloadProjects）。 */
  projectsLoadFailed: boolean;
  /** 手动重拉项目列表（失败态的重试入口；成功后清失败态）。 */
  reloadProjects: () => Promise<void>;
  reloadFolderProject: (projectId: string) => Promise<boolean>;
  toggleCollapsed: (projectId: string) => void;
  /**
   * 一步创建(名称 + 可选指令/颜色)。返回服务端记录;demo 返回本地乐观记录;失败 toast 并返回 null。
   */
  createProject: (input: CreateProjectInput) => Promise<ChatProject | null>;
  renameProjectPrompt: (p: ChatProject) => Promise<void>;
  deleteProjectConfirm: (p: ChatProject) => Promise<void>;
  /** Undo a delete (30 days): project, its chats/files, board and paused cron come back. */
  restoreProject: (projectId: string) => Promise<boolean>;
  listDeletedProjects: () => Promise<DeletedChatProject[]>;
  setProjectArchived: (p: ChatProject, archived: boolean) => Promise<void>;
  setProjectPinned: (p: ChatProject, pinned: boolean) => Promise<void>;
  updateProject: (
    id: string,
    patch: { name?: string; color?: string | null; instructions?: string | null },
  ) => Promise<void>;
  reorderProjects: (orderedIds: string[]) => Promise<void>;
};

/**
 * 侧栏聊天项目：列表拉取 + 新建/重命名/删除 + 折叠态按用户维度落 localStorage。
 * 失败乐观回滚；toast 不可用时 console.warn。
 */
export function useChatProjects(opts: UseChatProjectsOptions): UseChatProjects {
  const { demo, auth, userId } = opts;
  const cbRef = useRef(opts);
  cbRef.current = opts;
  const toast = useToast();

  const [projects, setProjects] = useState<ChatProject[]>([]);
  const [projectsLoadFailed, setProjectsLoadFailed] = useState(false);
  const [projectsLoaded, setProjectsLoaded] = useState(demo);
  const [toggledIds, setToggledIds] = useState<Set<string>>(() =>
    userId ? readCollapsed(userId) : new Set(),
  );
  const collapsedIds = useMemo(() => {
    const out = new Set(projects.filter((p) => !toggledIds.has(p.id)).map((p) => p.id));
    if (toggledIds.has(DEFAULT_PROJECT_ID)) out.add(DEFAULT_PROJECT_ID);
    return out;
  }, [projects, toggledIds]);
  // 列表请求代数：登出 / 换号 / 卸载后迟到的响应不再写入。
  const listGenRef = useRef(0);
  const listInflightRef = useRef(false);
  const listRequestRef = useRef(0);
  const listFailedRef = useRef(false);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  /** 刚建的「名称留空」本机文件夹项目：桌面回传文件夹名后用它重命名。 */
  const nameFromFolderRef = useRef(new Set<string>());

  const captureOwner = useCallback(() => {
    const gen = listGenRef.current;
    const authAtStart = cbRef.current.authSession;
    const epochAtStart = authAtStart.snapshot().epoch;
    return {
      authAtStart,
      isCurrent: () =>
        listGenRef.current === gen &&
        cbRef.current.authSession === authAtStart &&
        authAtStart.snapshot().epoch === epochAtStart,
    };
  }, []);

  useEffect(() => {
    setToggledIds(userId ? readCollapsed(userId) : new Set());
  }, [userId]);

  const canList = !demo && Boolean(auth) && Boolean(userId);

  // 项目列表拉取。此前一次失败只 console.warn 且不重试：projectId 指向未知项目的会话
  // 整个会话期在侧栏消失（S-12）。现在失败 toast 告知 + 暴露失败态 + 可见时按间隔自动重试。
  const loadProjects = useCallback(
    async (opts?: { silent?: boolean; fresh?: boolean }) => {
      if (!canList || (listInflightRef.current && !opts?.fresh)) return;
      const owner = captureOwner();
      const request = ++listRequestRef.current;
      listInflightRef.current = true;
      try {
        const list = await api.listChatProjects(owner.authAtStart);
        if (request !== listRequestRef.current || !owner.isCurrent()) return;
        setProjects(
          list.slice().sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt),
        );
        listFailedRef.current = false;
        setProjectsLoadFailed(false);
        setProjectsLoaded(true);
        return list;
      } catch (e) {
        if (request !== listRequestRef.current || !owner.isCurrent()) return;
        console.warn("listChatProjects failed", e);
        // 只在「首次失败」时 toast；自动重试连续失败不刷屏。
        if (!listFailedRef.current && !opts?.silent) {
          toast("项目列表加载失败，会自动重试", "error");
        }
        listFailedRef.current = true;
        setProjectsLoadFailed(true);
      } finally {
        if (request === listRequestRef.current) listInflightRef.current = false;
      }
    },
    [canList, captureOwner, toast],
  );

  useEffect(() => {
    listGenRef.current += 1;
    listInflightRef.current = false;
    listFailedRef.current = false;
    if (demo) {
      setProjectsLoaded(true);
      return;
    }
    setProjectsLoaded(false);
    if (!auth || !userId) {
      setProjects([]);
      setProjectsLoadFailed(false);
      return;
    }
    void loadProjects();
  }, [demo, auth, userId, loadProjects]);

  // 失败态下：标签可见时每 PROJECTS_RETRY_MS 重试一次；切回前台 / 窗口聚焦也立刻重试。成功即停。
  useEffect(() => {
    if (!projectsLoadFailed || !canList) return;
    const tick = () => {
      if (document.visibilityState === "visible") void loadProjects({ silent: true });
    };
    const timer = window.setInterval(tick, PROJECTS_RETRY_MS);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("focus", tick);
    };
  }, [projectsLoadFailed, canList, loadProjects]);

  const reloadProjects = useCallback(async () => { await loadProjects(); }, [loadProjects]);
  const reloadFolderProject = useCallback(async (id: string) => {
    const rows = await loadProjects({ fresh: true, silent: true });
    return !!rows?.some(p => p.id === id);
  }, [loadProjects]);

  const toggleCollapsed = useCallback(
    (projectId: string) => {
      setToggledIds((cur) => {
        const next = new Set(cur);
        if (next.has(projectId)) next.delete(projectId);
        else next.add(projectId);
        if (userId) writeCollapsed(userId, next);
        return next;
      });
    },
    [userId],
  );

  const createProject = useCallback(
    async (input: CreateProjectInput): Promise<ChatProject | null> => {
      const name = input.name.trim();
      if (!name) return null;
      const owner = captureOwner();
      const instructions = input.instructions?.trim() || undefined;
      const color = input.color || undefined;
      const tempId = `local-proj-${Date.now()}`;
      const optimistic: ChatProject = {
        id: tempId,
        name,
        ...(instructions ? { instructions } : {}),
        ...(color ? { color } : {}),
        sortOrder: projectsRef.current.length,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sessionCount: 0,
      };
      setProjects((c) => [...c, optimistic]);
      if (demo || !cbRef.current.auth) return optimistic;
      try {
        const created = await api.createChatProject(owner.authAtStart, {
          name,
          ...(instructions ? { instructions } : {}),
          ...(color ? { color } : {}),
        });
        if (!owner.isCurrent()) return null;
        setProjects((c) => c.map((p) => (p.id === tempId ? created : p)));
        if (input.localFolder) {
          if (input.localFolder.nameFromFolder) nameFromFolderRef.current.add(created.id);
          triggerDesktopShellAction({ type: "bind-project-folder", projectId: created.id });
        }
        return created;
      } catch (e) {
        if (!owner.isCurrent()) return null;
        setProjects((c) => c.filter((p) => p.id !== tempId));
        console.warn("createChatProject failed", e);
        toast(apiErrorMessage(e, "新建项目失败", "toast"), "error");
        return null;
      }
    },
    [demo, captureOwner, toast],
  );

  const renameProjectPrompt = useCallback(
    async (p: ChatProject) => {
      const owner = captureOwner();
      const name = (
        await cbRef.current.promptText({ title: "重命名项目", initial: p.name })
      )?.trim();
      if (!owner.isCurrent()) return;
      if (!name || name === p.name) return;
      const prev = p.name;
      setProjects((c) => c.map((x) => (x.id === p.id ? { ...x, name } : x)));
      if (demo) return;
      try {
        const updated = await api.patchChatProject(owner.authAtStart, p.id, { name });
        if (!owner.isCurrent()) return;
        setProjects((c) => c.map((x) => (x.id === p.id ? { ...x, ...updated } : x)));
      } catch (e) {
        if (!owner.isCurrent()) return;
        setProjects((c) => c.map((x) => (x.id === p.id ? { ...x, name: prev } : x)));
        console.warn("patchChatProject failed", e);
        toast("重命名项目失败，已恢复", "error");
      }
    },
    [demo, captureOwner, toast],
  );

  const makeLifecycleDeps = useCallback(
    (
      a: AuthSession,
      onRestored?: (r: { project: ChatProject; relinkedSessionIds: string[] }) => void,
    ): LifecycleDeps => ({
      listCron: (board) => api.listCron(a, { boardProjectId: board }),
      setCronEnabled: (id, enabled) => api.updateCron(a, id, { enabled }).then(() => undefined),
      // lib/taskboard stays out of the entry bundle (first-screen budget).
      setBoardArchived: async (board, archived) => {
        const { taskboardApi } = await import("../lib/taskboard");
        await taskboardApi.patchProject(a, board, { archivedAt: archived ? Date.now() : null });
      },
      isBoardArchived: async (board) => {
        const { taskboardApi } = await import("../lib/taskboard");
        return Boolean((await taskboardApi.getProject(a, board)).archivedAt);
      },
      setProjectArchived: (id, archived) => api.patchChatProject(a, id, { archived }).then(() => undefined),
      deleteProject: (id, paused) => api.deleteChatProject(a, id, paused),
      restoreProject: async (id) => {
        const r = await api.restoreChatProject(a, id);
        onRestored?.(r);
        return {
          boardProjectId: r.project.boardProjectId ?? null,
          pausedCronJobIds: r.pausedCronJobIds,
          archived: Boolean(r.project.archivedAt),
        };
      },
    }),
    [],
  );

  const restoreProject = useCallback(
    async (projectId: string): Promise<boolean> => {
      if (demo || !cbRef.current.auth) return false;
      const owner = captureOwner();
      let restored: { project: ChatProject; relinkedSessionIds: string[] } | null = null;
      try {
        const { cronNotResumed } = await restoreDeletedProject(
          makeLifecycleDeps(owner.authAtStart, (r) => {
            restored = r;
          }),
          projectId,
        );
        if (!owner.isCurrent()) return false;
        const found = restored as { project: ChatProject; relinkedSessionIds: string[] } | null;
        if (found) {
          setProjects((c) => [...c.filter((x) => x.id !== found.project.id), found.project]);
          cbRef.current.onRestoreProjectSessions?.(projectId, found.relinkedSessionIds);
        }
        toast(
          cronNotResumed.length > 0
            ? `项目已恢复；有 ${cronNotResumed.length} 个定时任务没能重新启用，请在定时任务里手动打开`
            : "项目已恢复",
          cronNotResumed.length > 0 ? "error" : "success",
        );
        return true;
      } catch (e) {
        if (!owner.isCurrent()) return false;
        console.warn("restoreChatProject failed", e);
        toast(apiErrorMessage(e, "恢复项目失败", "toast"), "error");
        return false;
      }
    },
    [demo, captureOwner, makeLifecycleDeps, toast],
  );

  const deleteProjectConfirm = useCallback(
    async (p: ChatProject) => {
      const owner = captureOwner();
      const ok = await cbRef.current.confirmDialog({
        title: "删除该项目?",
        body: `「${p.name}」将被删除。会话不会被删除，会移到未分类；项目里的定时任务会先暂停。30 天内可以恢复。`,
        confirmText: "删除",
        danger: true,
      });
      if (!ok || !owner.isCurrent()) return;
      const snapshot = projectsRef.current;
      setProjects((c) => c.filter((x) => x.id !== p.id));
      const movedIds = cbRef.current.onUngroupProjectSessions?.(p.id) ?? [];
      if (demo) return;
      try {
        await fenceAndDeleteProject(makeLifecycleDeps(owner.authAtStart), p);
        if (!owner.isCurrent()) return;
        toast(`已删除「${p.name}」`, "info", {
          actionLabel: "撤销",
          onAction: () => void restoreProject(p.id),
        });
      } catch (e) {
        if (!owner.isCurrent()) return;
        setProjects(snapshot);
        cbRef.current.onRestoreProjectSessions?.(p.id, movedIds);
        console.warn("deleteChatProject failed", e);
        toast(apiErrorMessage(e, "删除项目失败，已恢复", "toast"), "error");
      }
    },
    [demo, captureOwner, toast, makeLifecycleDeps, restoreProject],
  );

  const listDeletedProjects = useCallback(async (): Promise<DeletedChatProject[]> => {
    if (demo || !cbRef.current.auth) return [];
    const owner = captureOwner();
    try {
      const rows = await api.listDeletedChatProjects(owner.authAtStart);
      return owner.isCurrent() ? rows : [];
    } catch {
      return [];
    }
  }, [demo, captureOwner]);

  const setProjectArchived = useCallback(
    async (p: ChatProject, archived: boolean) => {
      const owner = captureOwner();
      const prev = p.archivedAt ?? null;
      setProjects((c) => c.map((x) => (x.id === p.id ? { ...x, archivedAt: archived ? Date.now() : null } : x)));
      if (demo || !cbRef.current.auth) return;
      try {
        await setProjectArchivedFenced(makeLifecycleDeps(owner.authAtStart), p, archived);
      } catch (e) {
        if (!owner.isCurrent()) return;
        setProjects((c) => c.map((x) => (x.id === p.id ? { ...x, archivedAt: prev } : x)));
        console.warn("archive project failed", e);
        toast(archived ? "归档项目失败，已恢复" : "取消归档失败，已恢复", "error");
      }
    },
    [demo, captureOwner, makeLifecycleDeps, toast],
  );

  const setProjectPinned = useCallback(
    async (p: ChatProject, pinned: boolean) => {
      const owner = captureOwner();
      const prev = p.pinnedAt ?? null;
      setProjects((c) => c.map((x) => (x.id === p.id ? { ...x, pinnedAt: pinned ? Date.now() : null } : x)));
      if (demo || !cbRef.current.auth) return;
      try {
        const updated = await api.patchChatProject(owner.authAtStart, p.id, { pinned });
        if (!owner.isCurrent()) return;
        setProjects((c) => c.map((x) => (x.id === p.id ? { ...x, ...updated } : x)));
      } catch (e) {
        if (!owner.isCurrent()) return;
        setProjects((c) => c.map((x) => (x.id === p.id ? { ...x, pinnedAt: prev } : x)));
        console.warn("pin project failed", e);
        toast(pinned ? "置顶失败，已恢复" : "取消置顶失败，已恢复", "error");
      }
    },
    [demo, captureOwner, toast],
  );

  const updateProject = useCallback(
    async (
      id: string,
      patch: {
        name?: string;
        color?: string | null;
        instructions?: string | null;
        boardProjectId?: string | null;
      },
    ) => {
      const owner = captureOwner();
      let snapshot: ChatProject[] = [];
      setProjects((c) => {
        snapshot = c;
        return c.map((p) => (p.id === id ? { ...p, ...patch, updatedAt: Date.now() } : p));
      });
      if (demo || !cbRef.current.auth) return;
      try {
        const updated = await api.patchChatProject(owner.authAtStart, id, patch);
        if (!owner.isCurrent()) return;
        setProjects((c) => c.map((x) => (x.id === id ? { ...x, ...updated } : x)));
      } catch (e) {
        if (!owner.isCurrent()) return;
        setProjects(snapshot);
        console.warn("patchChatProject failed", e);
        toast("更新项目失败，已恢复", "error");
        throw e;
      }
    },
    [demo, captureOwner, toast],
  );

  // 桌面版关联 / 取消本机文件夹的结果：名称留空的新项目用文件夹名回填，失败给出中文提示。
  useEffect(() => {
    const onBound = (e: Event) => {
      const detail = parseProjectFolderBoundDetail((e as CustomEvent).detail);
      if (!detail || detail.action === "open" || !projectsRef.current.some((p) => p.id === detail.projectId)) return;
      const pendingName = nameFromFolderRef.current.has(detail.projectId);
      if (detail.action === "bind" && (detail.ok || detail.cancelled)) nameFromFolderRef.current.delete(detail.projectId);
      if (detail.ok) {
        if (detail.action === "bind" && pendingName && detail.folderName) {
          void updateProject(detail.projectId, { name: detail.folderName.slice(0, 60) }).catch(() => {});
        }
        if (detail.action === "bind") toast(`已关联本机文件夹${detail.folderName ? `「${detail.folderName}」` : ""}`, "success");
        if (detail.action === "unbind") toast("已取消关联本机文件夹", "success");
        return;
      }
      if (detail.cancelled) {
        if (pendingName) toast("未选择文件夹，可稍后在项目设置里关联本机文件夹", "info");
        return;
      }
      const message = projectFolderErrorMessage(detail.error);
      if (message) toast(message, "error");
    };
    window.addEventListener(PROJECT_FOLDER_BOUND_EVENT, onBound);
    return () => window.removeEventListener(PROJECT_FOLDER_BOUND_EVENT, onBound);
  }, [toast, updateProject]);

  const reorderProjects = useCallback(
    async (orderedIds: string[]) => {
      const owner = captureOwner();
      const snapshot = projectsRef.current;
      const byId = new Map(snapshot.map((p) => [p.id, p]));
      const seen = new Set<string>();
      const next: ChatProject[] = [];
      for (const id of orderedIds) {
        const p = byId.get(id);
        if (!p || seen.has(id)) continue;
        seen.add(id);
        next.push({ ...p, sortOrder: seen.size - 1, updatedAt: Date.now() });
      }
      for (const p of snapshot) {
        if (!seen.has(p.id)) next.push(p);
      }
      setProjects(next);
      if (demo || !cbRef.current.auth) return;
      // 后端没有批量 sortOrder 接口，此前对 N 个项目并发 N 个 PATCH、任一失败再并发 N 个回滚
      // （请求风暴，且中途部分成功时服务端顺序停在中间态，UCP-01）。现在串行写：
      // 只 PATCH sortOrder 真变了的项目；在失败点停下，只回滚已经改成功的那几条。
      const changed = next.filter((p) => byId.get(p.id)?.sortOrder !== p.sortOrder);
      const done: ChatProject[] = [];
      try {
        for (const p of changed) {
          if (!owner.isCurrent()) return;
          await api.patchChatProject(owner.authAtStart, p.id, { sortOrder: p.sortOrder });
          done.push(p);
        }
      } catch (e) {
        if (!owner.isCurrent()) return;
        setProjects(snapshot);
        void (async () => {
          for (const p of done) {
            if (!owner.isCurrent()) break;
            const prev = byId.get(p.id);
            if (!prev) continue;
            try {
              await api.patchChatProject(owner.authAtStart, p.id, {
                sortOrder: prev.sortOrder,
              });
            } catch (rollbackErr) {
              console.warn("reorderChatProjects rollback failed", rollbackErr);
            }
          }
        })();
        console.warn("reorderChatProjects failed", e);
        toast("调整项目顺序失败，已恢复", "error");
        throw e;
      }
    },
    [demo, captureOwner, toast],
  );

  return {
    projects,
    collapsedIds,
    projectsLoaded,
    projectsLoadFailed,
    reloadProjects,
    reloadFolderProject,
    toggleCollapsed,
    createProject,
    renameProjectPrompt,
    deleteProjectConfirm,
    restoreProject,
    listDeletedProjects,
    setProjectArchived,
    setProjectPinned,
    updateProject,
    reorderProjects,
  };
}

// Desktop has committed both the native grant and server binding. Before
// routing, verify the current account owns the project and the exact device.
// Never let an old in-flight list erase a newly opened local project.
export function useFolderProjectHandoff({
  auth, userId, refresh, reloadFolderProject, onOpen, hasOtherDevice, reloadProjects,
}: {
  auth: AuthSession | null;
  userId?: string;
  refresh: UseDesktopExecutionEnvResult["refresh"];
  reloadFolderProject: UseChatProjects["reloadFolderProject"];
  onOpen: (projectId: string) => void;
  hasOtherDevice: boolean;
  reloadProjects: UseChatProjects["reloadProjects"];
}) {
  const toast = useToast();
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  // A project added on another PC must be available on returning to this tab.
  // No timer, and no extra requests for users without a paired computer.
  useEffect(() => {
    if (!auth || !userId || !hasOtherDevice) return;
    let last = 0;
    const onReturn = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 2_000) return;
      last = Date.now();
      void reloadProjects();
      void refresh({ force: true, silent: true });
    };
    window.addEventListener("focus", onReturn);
    window.addEventListener("online", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      window.removeEventListener("online", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [auth, userId, hasOtherDevice, reloadProjects, refresh]);
  useEffect(() => {
    if (!auth || !userId || !supportsFolderProjects()) return;
    let request = 0;
    const open = async (event: Event) => {
      const detail = parseProjectFolderBoundDetail((event as CustomEvent).detail);
      if (detail?.action !== "open" || !detail.ok || detail.cancelled || !detail.deviceId) return;
      const epoch = auth.snapshot().epoch;
      const here = ++request;
      const [hasProject, first] = await Promise.all([
        reloadFolderProject(detail.projectId),
        refresh({ force: true, silent: true }),
      ]);
      if (request !== here || auth.snapshot().epoch !== epoch) return;
      // A native readiness transition can supersede our forced request. Join
      // the newer request instead of treating that race as a missing binding.
      const res = first ?? await refresh({ force: false, silent: true });
      if (request !== here || auth.snapshot().epoch !== epoch) return;
      const native = res?.native_local;
      const device = res?.devices.find(d => d.id === detail.deviceId);
      if (!hasProject || native?.account !== userId || native.device_id !== detail.deviceId ||
          !device?.project_roots.some(r => r.project_id === detail.projectId)) {
        toast("未能确认项目和这台电脑的关联，请重新打开文件夹。", "error");
        return;
      }
      onOpenRef.current(detail.projectId);
    };
    window.addEventListener(PROJECT_FOLDER_BOUND_EVENT, open);
    return () => {
      request++;
      window.removeEventListener(PROJECT_FOLDER_BOUND_EVENT, open);
    };
  }, [auth, userId, refresh, reloadFolderProject, toast]);
}
