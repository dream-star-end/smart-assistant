import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AuthSession, RepoSelection } from "../lib/types";
import { createMemoryAuthSession } from "../lib/authSession";

const getRepoSelection = vi.fn();
const putRepoSelection = vi.fn();
const deleteRepoSelection = vi.fn();
vi.mock("../lib/api", () => ({
  api: {
    getRepoSelection: (...a: unknown[]) => getRepoSelection(...a),
    putRepoSelection: (...a: unknown[]) => putRepoSelection(...a),
    deleteRepoSelection: (...a: unknown[]) => deleteRepoSelection(...a),
  },
}));

import { useRepoBinding } from "./useRepoBinding";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

function setup(over: Partial<Parameters<typeof useRepoBinding>[0]> = {}) {
  const sendRepoBind = vi.fn();
  const sendRepoUnbind = vi.fn();
  const toast = vi.fn();
  const hook = renderHook((props: Parameters<typeof useRepoBinding>[0]) => useRepoBinding(props), {
    initialProps: {
      auth,
      activeId: "s1",
      agentId: "main",
      enabled: true,
      sendRepoBind,
      sendRepoUnbind,
      toast,
      ...over,
    },
  });
  return { hook, sendRepoBind, sendRepoUnbind, toast };
}

describe("useRepoBinding", () => {
  test("boot 拉 selection；confirm 走 PUT + sendRepoBind + 本地 pending", async () => {
    getRepoSelection.mockResolvedValue({ selected: false } as RepoSelection);
    putRepoSelection.mockResolvedValue({
      selected: true,
      owner: "o",
      repo: "r",
      branch: "main",
      status: "pending",
      selection_version: 7,
    } as RepoSelection);
    const { hook, sendRepoBind } = setup();
    await waitFor(() => expect(getRepoSelection).toHaveBeenCalled());

    await act(async () => {
      await hook.result.current.confirm("o", "r", "main");
    });
    expect(putRepoSelection).toHaveBeenCalledWith(auth, "s1", { owner: "o", repo: "r", branch: "main" });
    expect(sendRepoBind).toHaveBeenCalledWith("s1", "main", 7);
    expect(hook.result.current.selection).toMatchObject({ selected: true, status: "pending" });
  });

  test("onRepoStatus 版本门控：stale 帧被丢弃，同/新版本更新状态", async () => {
    getRepoSelection.mockResolvedValue({
      selected: true,
      owner: "o",
      repo: "r",
      branch: "main",
      status: "pending",
      selection_version: 5,
    } as RepoSelection);
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.selection?.selected).toBe(true));

    // stale（version 3 < 已知 5）→ 丢弃，状态保持 pending
    act(() => {
      hook.result.current.onRepoStatus({
        type: "outbound.control.session_repo_status",
        sessionId: "s1",
        selectionVersion: 3,
        status: "ready",
      });
    });
    expect(hook.result.current.selection).toMatchObject({ status: "pending" });

    // 同版本 cloning → 接受
    act(() => {
      hook.result.current.onRepoStatus({
        type: "outbound.control.session_repo_status",
        sessionId: "s1",
        selectionVersion: 5,
        status: "cloning",
      });
    });
    expect(hook.result.current.selection).toMatchObject({ status: "cloning" });
  });

  // RB-03：failed 状态帧此前 toast + 横幅双重提示；现在失败原因落进 selection 由横幅就地展示，不再 toast。
  test("failed 帧把错误原因写进 selection 供横幅展示，且不再另弹 toast", async () => {
    getRepoSelection.mockResolvedValue({
      selected: true,
      owner: "o",
      repo: "r",
      branch: "main",
      status: "cloning",
      selection_version: 5,
    } as RepoSelection);
    const { hook, toast } = setup();
    await waitFor(() => expect(hook.result.current.selection?.selected).toBe(true));
    act(() => {
      hook.result.current.onRepoStatus({
        type: "outbound.control.session_repo_status",
        sessionId: "s1",
        selectionVersion: 5,
        status: "failed",
        errorCode: "clone_failed",
      });
    });
    expect(hook.result.current.selection).toMatchObject({
      status: "failed",
      error_code: "clone_failed",
      error_message: "仓库克隆失败，请稍后重试",
    });
    expect(hook.result.current.showBanner).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });

  test("非当前会话的 status 帧不动当前 UI", async () => {
    getRepoSelection.mockResolvedValue({
      selected: true,
      owner: "o",
      repo: "r",
      branch: "main",
      status: "pending",
      selection_version: 2,
    } as RepoSelection);
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.selection?.selected).toBe(true));
    act(() => {
      hook.result.current.onRepoStatus({
        type: "outbound.control.session_repo_status",
        sessionId: "OTHER",
        selectionVersion: 9,
        status: "ready",
      });
    });
    expect(hook.result.current.selection).toMatchObject({ status: "pending" });
  });

  test("unbind 走 DELETE + sendRepoUnbind + 清 selection", async () => {
    getRepoSelection.mockResolvedValue({
      selected: true,
      owner: "o",
      repo: "r",
      branch: "main",
      status: "ready",
      selection_version: 4,
    } as RepoSelection);
    deleteRepoSelection.mockResolvedValue({ cleared: true });
    const { hook, sendRepoUnbind } = setup();
    await waitFor(() => expect(hook.result.current.selection?.selected).toBe(true));

    await act(async () => {
      await hook.result.current.unbind();
    });
    expect(deleteRepoSelection).toHaveBeenCalledWith(auth, "s1");
    expect(sendRepoUnbind).toHaveBeenCalledWith("s1", 4);
    expect(hook.result.current.selection).toEqual({ selected: false });

    // unbind 后哨兵封顶：迟到的同版本 status 帧被丢弃，不复活 UI
    act(() => {
      hook.result.current.onRepoStatus({
        type: "outbound.control.session_repo_status",
        sessionId: "s1",
        selectionVersion: 4,
        status: "ready",
      });
    });
    expect(hook.result.current.selection).toEqual({ selected: false });
  });

  test("R2: 150ms switch debounce coalesces 5 rapid session switches and aborts superseded getRepoSelection", async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | undefined> = [];
    getRepoSelection.mockImplementation((_auth: unknown, _id: string, opts?: { signal?: AbortSignal }) => {
      signals.push(opts?.signal);
      return new Promise((resolve, reject) => {
        if (signals.length === 1) {
          opts?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
          return;
        }
        resolve({ selected: false } as RepoSelection);
      });
    });

    const { hook } = setup({ activeId: "s0" });
    expect(getRepoSelection).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    for (const id of ["s1", "s2", "s3", "s4", "s5"]) {
      hook.rerender({
        auth,
        activeId: id,
        agentId: "main",
        enabled: true,
        sendRepoBind: vi.fn(),
        sendRepoUnbind: vi.fn(),
        toast: vi.fn(),
      });
      await act(() => vi.advanceTimersByTimeAsync(40));
    }
    expect(signals[0]?.aborted).toBe(true);
    expect(getRepoSelection).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(getRepoSelection).toHaveBeenCalledTimes(2);
    expect(getRepoSelection.mock.calls[1]?.[1]).toBe("s5");
  });
});
