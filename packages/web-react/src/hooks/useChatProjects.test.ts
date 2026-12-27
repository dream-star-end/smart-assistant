import { act, cleanup, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ToastProvider } from "../components/ui";
import { ApiError, api } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import type { ChatProject } from "../lib/types";
import { PROJECTS_RETRY_MS, useChatProjects, useFolderProjectHandoff } from "./useChatProjects";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function proj(id: string, sortOrder = 0): ChatProject {
  return { id, name: id, sortOrder, createdAt: 1, updatedAt: 1, sessionCount: 0 };
}

// S-12：项目列表一次失败此前只 console.warn 且不重试 → 分组会话整个会话期在侧栏消失。
describe("useChatProjects 列表拉取失败", () => {
  test("失败 → toast 告知 + projectsLoadFailed；到点自动重试成功后回填并清失败态", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const list = vi
      .spyOn(api, "listChatProjects")
      .mockRejectedValueOnce(new ApiError({ status: 503, message: "cold start" }))
      .mockResolvedValueOnce([proj("p-b", 1), proj("p-a", 0)]);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(
      () =>
        useChatProjects({
          demo: false,
          auth,
          authSession: auth,
          userId: "u1",
          promptText: async () => null,
          confirmDialog: async () => true,
        }),
      { wrapper: ToastProvider },
    );
    await waitFor(() => expect(result.current.projectsLoadFailed).toBe(true));
    expect(screen.getByRole("alert").textContent).toContain("项目列表加载失败");
    expect(result.current.projects).toEqual([]);

    await act(async () => {
      vi.advanceTimersByTime(PROJECTS_RETRY_MS + 10);
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.projectsLoadFailed).toBe(false));
    expect(result.current.projects.map((p) => p.id)).toEqual(["p-a", "p-b"]);
    // 连续失败不刷屏：只有首次失败的一条 alert。
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  test("切回前台（visibilitychange）立刻重试；reloadProjects 可手动重拉", async () => {
    const list = vi
      .spyOn(api, "listChatProjects")
      .mockRejectedValueOnce(new ApiError({ status: 500, message: "boom" }))
      .mockRejectedValueOnce(new ApiError({ status: 500, message: "boom again" }))
      .mockResolvedValue([proj("p-a")]);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(() =>
      useChatProjects({
        demo: false,
        auth,
        authSession: auth,
        userId: "u1",
        promptText: async () => null,
        confirmDialog: async () => true,
      }),
    );
    await waitFor(() => expect(result.current.projectsLoadFailed).toBe(true));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      // 让第二次（仍失败）的请求完全落定，再手动重拉。
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(result.current.projectsLoadFailed).toBe(true);
    await act(async () => {
      await result.current.reloadProjects();
    });
    expect(list).toHaveBeenCalledTimes(3);
    expect(result.current.projectsLoadFailed).toBe(false);
    expect(result.current.projects.map((p) => p.id)).toEqual(["p-a"]);
  });

  test("成功路径不进入失败态，也不装重试计时器", async () => {
    const list = vi.spyOn(api, "listChatProjects").mockResolvedValue([proj("p-a")]);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(() =>
      useChatProjects({
        demo: false,
        auth,
        authSession: auth,
        userId: "u1",
        promptText: async () => null,
        confirmDialog: async () => true,
      }),
    );
    await waitFor(() => expect(result.current.projects).toHaveLength(1));
    expect(result.current.projectsLoadFailed).toBe(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(list).toHaveBeenCalledTimes(1);
  });
});

// UCP-01：项目排序此前对 N 个项目并发 N 个 PATCH，任一失败再并发 N 个回滚（请求风暴 + 服务端中间态）。
describe("useChatProjects reorderProjects 串行写入", () => {
  function setup(initial: ChatProject[]) {
    vi.spyOn(api, "listChatProjects").mockResolvedValue(initial);
    const auth = createMemoryAuthSession(() => {}, "tok");
    return renderHook(
      () =>
        useChatProjects({
          demo: false,
          auth,
          authSession: auth,
          userId: "u1",
          promptText: async () => null,
          confirmDialog: async () => true,
        }),
      { wrapper: ToastProvider },
    );
  }

  test("只 PATCH sortOrder 真变了的项目，且一条接一条串行发出", async () => {
    const { result } = setup([proj("p-a", 0), proj("p-b", 1), proj("p-c", 2)]);
    await waitFor(() => expect(result.current.projects).toHaveLength(3));
    let inFlight = 0;
    let maxInFlight = 0;
    const patch = vi.spyOn(api, "patchChatProject").mockImplementation(async (_a, id, body) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 0));
      inFlight -= 1;
      return { ...proj(id), ...body } as ChatProject;
    });
    await act(async () => {
      // 把 p-c 挪到最前：p-a / p-b 各后移一位，三条都变了。
      await result.current.reorderProjects(["p-c", "p-a", "p-b"]);
    });
    expect(patch).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBe(1);
    expect(patch.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      ["p-c", { sortOrder: 0 }],
      ["p-a", { sortOrder: 1 }],
      ["p-b", { sortOrder: 2 }],
    ]);
    expect(result.current.projects.map((p) => p.id)).toEqual(["p-c", "p-a", "p-b"]);

    patch.mockClear();
    await act(async () => {
      // 只交换后两位：p-c 位置不变，不再为它发一次无意义的 PATCH。
      await result.current.reorderProjects(["p-c", "p-b", "p-a"]);
    });
    expect(patch.mock.calls.map((c) => c[1])).toEqual(["p-b", "p-a"]);
  });

  test("中途失败：在失败点停下，只回滚已改成功的那几条，本地顺序恢复并 toast", async () => {
    const { result } = setup([proj("p-a", 0), proj("p-b", 1), proj("p-c", 2)]);
    await waitFor(() => expect(result.current.projects).toHaveLength(3));
    const patch = vi.spyOn(api, "patchChatProject").mockImplementation(async (_a, id, body) => {
      if (id === "p-a" && body.sortOrder === 1) {
        throw new ApiError({ status: 500, message: "boom" });
      }
      return { ...proj(id), ...body } as ChatProject;
    });
    await act(async () => {
      await expect(result.current.reorderProjects(["p-c", "p-a", "p-b"])).rejects.toThrow("boom");
      await new Promise((r) => setTimeout(r, 0));
    });
    // 正向：p-c 成功、p-a 失败即停，p-b 根本没发；回滚：只回滚 p-c 到原来的 2。
    expect(patch.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      ["p-c", { sortOrder: 0 }],
      ["p-a", { sortOrder: 1 }],
      ["p-c", { sortOrder: 2 }],
    ]);
    expect(result.current.projects.map((p) => p.id)).toEqual(["p-a", "p-b", "p-c"]);
    expect(screen.getByRole("alert").textContent).toContain("调整项目顺序失败");
  });
});

describe("useChatProjects createProject", () => {
  test("一步创建：名称、指令、颜色一起提交，返回服务端记录并替换乐观行", async () => {
    const created: ChatProject = {
      id: "p-real",
      name: "新项目",
      instructions: "用学术中文",
      color: "info",
      sortOrder: 0,
      createdAt: 1,
      updatedAt: 1,
      sessionCount: 0,
    };
    vi.spyOn(api, "listChatProjects").mockResolvedValue([]);
    const createSpy = vi.spyOn(api, "createChatProject").mockResolvedValue(created);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(() =>
      useChatProjects({
        demo: false,
        auth,
        authSession: auth,
        userId: "u1",
        promptText: async () => null,
        confirmDialog: async () => true,
      }),
    );
    await waitFor(() => expect(api.listChatProjects).toHaveBeenCalled());
    let got: ChatProject | null = null;
    await act(async () => {
      got = await result.current.createProject({ name: " 新项目 ", instructions: " 用学术中文 ", color: "info" });
    });
    expect(createSpy).toHaveBeenCalledWith(auth, { name: "新项目", instructions: "用学术中文", color: "info" });
    expect(got).toEqual(created);
    expect(result.current.projects.map((p) => p.id)).toEqual(["p-real"]);
  });

  test("失败时撤回乐观行并返回 null", async () => {
    vi.spyOn(api, "listChatProjects").mockResolvedValue([]);
    vi.spyOn(api, "createChatProject").mockRejectedValue(new Error("boom"));
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(() =>
      useChatProjects({
        demo: false,
        auth,
        authSession: auth,
        userId: "u1",
        promptText: async () => null,
        confirmDialog: async () => true,
      }),
    );
    await waitFor(() => expect(api.listChatProjects).toHaveBeenCalled());
    let got: ChatProject | null = { id: "x" } as ChatProject;
    await act(async () => {
      got = await result.current.createProject({ name: "坏项目" });
    });
    expect(got).toBeNull();
    expect(result.current.projects).toEqual([]);
  });

  test("demo 分支只建本地记录，不调接口", async () => {
    const createSpy = vi.spyOn(api, "createChatProject");
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(() =>
      useChatProjects({
        demo: true,
        auth,
        authSession: auth,
        userId: "u1",
        promptText: async () => null,
        confirmDialog: async () => true,
      }),
    );
    let got: ChatProject | null = null;
    await act(async () => {
      got = await result.current.createProject({ name: "演示项目" });
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect((got as ChatProject | null)?.name).toBe("演示项目");
  });

  test("桌面版本机文件夹项目：创建后唤起绑定，桌面回传文件夹名后把占位名改成文件夹名", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 ClarvyDesktop/1.2.3 (darwin; arm64)");
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const created: ChatProject = { ...proj("p-local"), name: "本机项目" };
    vi.spyOn(api, "listChatProjects").mockResolvedValue([]);
    vi.spyOn(api, "createChatProject").mockResolvedValue(created);
    const patchSpy = vi
      .spyOn(api, "patchChatProject")
      .mockImplementation(async (_a, id, patch) => ({ ...created, id, ...(patch as { name: string }) }));
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(
      () =>
        useChatProjects({
          demo: false,
          auth,
          authSession: auth,
          userId: "u1",
          promptText: async () => null,
          confirmDialog: async () => true,
        }),
      { wrapper: ToastProvider },
    );
    await waitFor(() => expect(api.listChatProjects).toHaveBeenCalled());
    await act(async () => {
      await result.current.createProject({ name: "本机项目", localFolder: { nameFromFolder: true } });
    });
    expect(openSpy).toHaveBeenCalledWith("/__desktop/open-project?projectId=p-local", "_blank");
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("clarvy:project-folder-bound", {
          detail: { projectId: "p-local", ok: true, cancelled: false, action: "bind", folderName: "my-app", deviceId: "d1", error: null },
        }),
      );
    });
    await waitFor(() => expect(patchSpy).toHaveBeenCalledWith(auth, "p-local", { name: "my-app" }));
    expect(result.current.projects.find((p) => p.id === "p-local")?.name).toBe("my-app");
    // 之后的「更换文件夹」不再改名。
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("clarvy:project-folder-bound", {
          detail: { projectId: "p-local", ok: true, cancelled: false, action: "bind", folderName: "other", deviceId: "d1", error: null },
        }),
      );
    });
    expect(patchSpy).toHaveBeenCalledTimes(1);
  });

  test("网页版普通项目不唤起桌面动作", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    vi.spyOn(api, "listChatProjects").mockResolvedValue([]);
    vi.spyOn(api, "createChatProject").mockResolvedValue(proj("p-cloud"));
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(() =>
      useChatProjects({
        demo: false,
        auth,
        authSession: auth,
        userId: "u1",
        promptText: async () => null,
        confirmDialog: async () => true,
      }),
    );
    await waitFor(() => expect(api.listChatProjects).toHaveBeenCalled());
    await act(async () => {
      await result.current.createProject({ name: "云端" });
    });
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe("useChatProjects archive / pin / fenced delete / restore", () => {
  function setup(projects: ChatProject[]) {
    vi.spyOn(api, "listChatProjects").mockResolvedValue(projects);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const restored: Array<[string, string[]]> = [];
    const hook = renderHook(
      () =>
        useChatProjects({
          demo: false,
          auth,
          authSession: auth,
          userId: "u1",
          promptText: async () => null,
          confirmDialog: async () => true,
          onUngroupProjectSessions: () => ["s1"],
          onRestoreProjectSessions: (pid, ids) => void restored.push([pid, ids]),
        }),
      { wrapper: ToastProvider },
    );
    return { ...hook, restored };
  }
  const bound: ChatProject = { ...proj("p-bound"), boardProjectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };

  test("delete pauses the project's cron and archives its board before deleting, and offers undo", async () => {
    const order: string[] = [];
    vi.spyOn(api, "listCron").mockResolvedValue([{ id: "j1", enabled: true }, { id: "j2", enabled: false }] as never);
    vi.spyOn(api, "updateCron").mockImplementation(async (_a, id, patch) => {
      order.push(`cron ${id} ${(patch as { enabled: boolean }).enabled}`);
      return { ok: true } as never;
    });
    const tb = await import("../lib/taskboard");
    vi.spyOn(tb.taskboardApi, "getProject").mockResolvedValue({ archivedAt: null } as never);
    vi.spyOn(tb.taskboardApi, "patchProject").mockImplementation(async (_a, _id, body) => {
      order.push(`board ${body.archivedAt ? "archived" : "open"}`);
      return { ok: true } as never;
    });
    const del = vi.spyOn(api, "deleteChatProject").mockImplementation(async (_a, _id, paused) => {
      order.push(`delete ${(paused ?? []).join(",")}`);
    });
    const { result } = setup([bound]);
    await waitFor(() => expect(result.current.projects).toHaveLength(1));
    await act(async () => {
      await result.current.deleteProjectConfirm(bound);
    });
    expect(order).toEqual(["cron j1 false", "board archived", "delete j1"]);
    expect(del).toHaveBeenCalledTimes(1);
    expect(result.current.projects).toEqual([]);
    expect(await screen.findByRole("button", { name: "撤销" })).toBeTruthy();
  });

  test("restore brings the project back, re-files exactly the re-linked chats and resumes the paused cron", async () => {
    vi.spyOn(api, "restoreChatProject").mockResolvedValue({
      project: bound,
      pausedCronJobIds: ["j1"],
      relinkedSessionIds: ["s1"],
    });
    const cron = vi.spyOn(api, "updateCron").mockResolvedValue({ ok: true } as never);
    const tb = await import("../lib/taskboard");
    vi.spyOn(tb.taskboardApi, "patchProject").mockResolvedValue({ ok: true } as never);
    const { result, restored } = setup([]);
    await waitFor(() => expect(api.listChatProjects).toHaveBeenCalled());
    let ok = false;
    await act(async () => {
      ok = await result.current.restoreProject("p-bound");
    });
    expect(ok).toBe(true);
    expect(result.current.projects.map((p) => p.id)).toEqual(["p-bound"]);
    expect(restored).toEqual([["p-bound", ["s1"]]]);
    expect(cron).toHaveBeenCalledWith(expect.anything(), "j1", { enabled: true });
  });

  test("archive and pin update the list; a failed archive rolls back", async () => {
    const tb = await import("../lib/taskboard");
    vi.spyOn(tb.taskboardApi, "getProject").mockResolvedValue({ archivedAt: null } as never);
    vi.spyOn(tb.taskboardApi, "patchProject").mockResolvedValue({ ok: true } as never);
    vi.spyOn(api, "patchChatProject")
      .mockResolvedValueOnce({ ...bound, pinnedAt: 5 })
      .mockRejectedValueOnce(new Error("500"));
    const { result } = setup([bound]);
    await waitFor(() => expect(result.current.projects).toHaveLength(1));
    await act(async () => {
      await result.current.setProjectPinned(bound, true);
    });
    expect(result.current.projects[0]?.pinnedAt).toBe(5);
    await act(async () => {
      await result.current.setProjectArchived(bound, true);
    });
    expect(result.current.projects[0]?.archivedAt ?? null).toBe(null);
  });
});

describe("folder project handoff", () => {
  test("a late pre-picker list cannot erase a project opened by the native shell", async () => {
    let finish!: (projects: ChatProject[]) => void;
    const old = new Promise<ChatProject[]>(resolve => { finish = resolve; });
    vi.spyOn(api, "listChatProjects").mockReturnValueOnce(old).mockResolvedValue([proj("p-new")]);
    const auth = createMemoryAuthSession(() => {}, "tok");
    const { result } = renderHook(() => useChatProjects({
      demo: false, auth, authSession: auth, userId: "u1", promptText: async () => null, confirmDialog: async () => true,
    }));
    await act(async () => {
      expect(await result.current.reloadFolderProject("p-new")).toBe(true);
      finish([]);
    });
    expect(result.current.projects.map(row => row.id)).toEqual(["p-new"]);
  });

  test("a paired web tab refreshes once on return without navigating or accepting native open events", async () => {
    const auth = createMemoryAuthSession(() => {}, "tok");
    const refresh = vi.fn().mockResolvedValue(null);
    const reloadProjects = vi.fn().mockResolvedValue(undefined);
    const reloadFolderProject = vi.fn();
    const onOpen = vi.fn();
    const { rerender } = renderHook((paired: boolean) => useFolderProjectHandoff({
      auth, userId: "u1", refresh, reloadProjects, reloadFolderProject, hasOtherDevice: paired, onOpen,
    }), { initialProps: false });
    window.dispatchEvent(new Event("focus"));
    expect(refresh).not.toHaveBeenCalled();
    rerender(true);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new CustomEvent("clarvy:project-folder-bound", {
      detail: { action: "open", projectId: "p1", deviceId: "d1", ok: true },
    }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reloadProjects).toHaveBeenCalledTimes(1);
    expect(reloadFolderProject).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });

  test("a concurrent native readiness refresh does not lose a successful project binding", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("ClarvyDesktop/0.6.2 (darwin; arm64)");
    const auth = createMemoryAuthSession(() => {}, "tok");
    const refresh = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
      native_local: { account: "u1", device_id: "d1" },
      devices: [{ id: "d1", project_roots: [{ project_id: "p1" }] }],
    });
    const onOpen = vi.fn();
    renderHook(() => useFolderProjectHandoff({
      auth, userId: "u1", refresh, reloadProjects: vi.fn(), reloadFolderProject: async () => true,
      hasOtherDevice: false, onOpen,
    }), { wrapper: ToastProvider });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("clarvy:project-folder-bound", {
        detail: { action: "open", projectId: "p1", deviceId: "d1", ok: true },
      }));
    });
    expect(refresh).toHaveBeenLastCalledWith({ force: false, silent: true });
    expect(onOpen).toHaveBeenCalledWith("p1");
  });

  test("mismatched device or account switch while loading never opens the folder", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("ClarvyDesktop/0.6.2 (darwin; arm64)");
    const auth = createMemoryAuthSession(() => {}, "tok");
    const refresh = vi.fn().mockResolvedValue({
      native_local: { account: "u1", device_id: "d1" },
      devices: [{ id: "d1", project_roots: [{ project_id: "p1" }] }],
    });
    const onOpen = vi.fn();
    const { rerender } = renderHook((userId: string) => useFolderProjectHandoff({
      auth, userId, refresh, reloadProjects: vi.fn(), reloadFolderProject: async () => true,
      hasOtherDevice: false, onOpen,
    }), { initialProps: "u1", wrapper: ToastProvider });
    const emit = (deviceId: string) => window.dispatchEvent(new CustomEvent("clarvy:project-folder-bound", {
      detail: { action: "open", projectId: "p1", deviceId, ok: true },
    }));
    await act(async () => { emit("d2"); });
    expect(screen.getByRole("alert").textContent).toContain("未能确认");
    emit("d1");
    rerender("u2");
    await act(async () => {});
    expect(onOpen).not.toHaveBeenCalled();
  });
});
