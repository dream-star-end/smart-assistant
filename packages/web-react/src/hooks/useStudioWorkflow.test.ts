import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { StudioApiError } from "../lib/studio/api";
import { projectDirectorTurns } from "../lib/studio/directorMessages";
import type { StudioProjectView } from "../lib/studio/types";
import { studioWorkflowApi } from "../lib/studio/workflowApi";
import type { DirectorTurnRecord, DirectorSseEvent } from "../lib/studio/workflowTypes";
import { useStudioWorkflow } from "./useStudioWorkflow";

const auth = createMemoryAuthSession(() => {}, "test");
const view = {
  workflow: {
    nodes: [], edges: [], timeline: { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" },
    directorTurns: [],
  },
  workflowTemplates: { builtins: [], mine: [] },
} as unknown as StudioProjectView;
const noop = () => {};
const start = { type: "turn_start", userTurnId: "u1", assistantTurnId: "a1", model: "director" } as const;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Director chat projection and stream fencing", () => {
  it("keeps live pings beyond 90s, then cancels a stalled reader and refreshes without replaying the director POST", async () => {
    vi.useFakeTimers();
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; }, cancel });
    const request = vi.fn().mockResolvedValue(new Response(stream));
    vi.stubGlobal("fetch", request);
    const refresh = vi.fn();
    const { result } = renderHook(() => useStudioWorkflow(auth, "p", view, refresh));
    let settled!: Promise<unknown>;
    await act(async () => {
      settled = expect(result.current.sendDirectorStream({ text: "检查" })).rejects.toMatchObject({ name: "TimeoutError" });
    });
    for (let i = 0; i < 7; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
        writer.enqueue(new TextEncoder().encode(": ping\n\n"));
      });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(89_999); });
    expect(result.current.streaming).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await settled;
    });
    expect(result.current.streaming).toBe(false);
    expect(result.current.streamError).toContain("核对画布");
    expect(cancel).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![1].method).toBe("POST");
    expect(request.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  it("hides synthesized director exceptions in both the stream and replay without erasing partial replies", () => {
    const failure: DirectorTurnRecord = {
      id: "a1", role: "assistant", projectId: "p", references: [], status: "failed",
      createdAt: "", updatedAt: "", model: "director", costCredits: "0",
      text: "导演处理请求时遇到异常：HTTP 503 WORKER_LOST",
      steps: [{ id: "s", kind: "tool", status: "failed", title: "查看画布", startedAt: 1, summary: "HTTP 503" }],
    };
    for (const status of ["streaming", "failed"] as const) {
      const rows = projectDirectorTurns([{ ...failure, status }]).messages;
      expect(rows.at(-1)?.text).toBe("导演响应中断，请核对画布后再试。");
      expect(JSON.stringify(rows)).not.toMatch(/HTTP 503|WORKER_LOST/);
    }
    expect(projectDirectorTurns([failure]).messages.at(-1)?._isError).toBe(true);
    const partial = "镜头描述：显示 HTTP 503，随后切换到海边。";
    expect(projectDirectorTurns([{ ...failure, text: partial }]).messages.at(-1)?.text).toBe(partial);
  });

  it("keeps intermediate prose with its steps; old replies and code fences stay whole", () => {
    const intro = "先检查画布。";
    const body = "已改好。\n\n" + "\x60\x60\x60ui\n{\"type\":\"studio_run_console\"}\n\x60\x60\x60";
    const turn: DirectorTurnRecord = {
      id: "a1", role: "assistant", projectId: "p", references: [], status: "done",
      createdAt: "2026-01-01T01:00:00Z", updatedAt: "2026-01-01T01:00:03Z",
      model: "director", costCredits: "18", text: intro + "\n\n" + body,
      steps: [{ id: "s", kind: "tool", status: "done", title: "改参数", startedAt: 100, textOffset: intro.length }],
    };
    const rows = projectDirectorTurns([turn]).messages;
    expect(rows.map(m => [m.role, m.text])).toEqual([["assistant", intro], ["tool", ""], ["assistant", body]]);
    expect(rows.filter(m => m.usage)).toHaveLength(1);
    expect(rows.at(-1)?.usage?.costCredits).toBe("18");
    const legacy = projectDirectorTurns([{ ...turn, steps: [{ ...turn.steps[0]!, textOffset: undefined }] }]);
    expect(legacy.messages.at(-1)?.text).toBe(turn.text);
  });

  it("projects real server status, ignores late/duplicate terminal frames, and survives a stale aggregate", async () => {
    let receive!: (event: DirectorSseEvent) => void;
    let finish!: () => void;
    const transport = vi.spyOn(studioWorkflowApi, "streamDirector").mockImplementation(
      async (_auth, _pid, _payload, accept) => {
        receive = accept;
        await new Promise<void>(resolve => { finish = resolve; });
      },
    );
    const { result, rerender } = renderHook((v: StudioProjectView) => useStudioWorkflow(auth, "p", v, noop), { initialProps: view });
    let promise!: Promise<void>;
    act(() => {
      promise = result.current.sendDirectorStream({ text: "检查" });
      void result.current.sendDirectorStream({ text: "检查" });
      receive(start);
      receive({ type: "tool_start", stepId: "t", tool: "inspect_workspace", title: "读画布" });
      receive({ type: "tool_result", stepId: "t", tool: "inspect_workspace", status: "done", summary: "已读取" });
      receive({ type: "tool_result", stepId: "bad", tool: "invalid", status: "failed", summary: "参数无效" });
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(result.current.directorTurns.at(-1)?.steps.map(s => s.status)).toEqual(["done", "failed"]);
    await act(async () => {
      receive({ type: "turn_done", turnId: "a1", text: "检查完成", steps: [], status: "done", costCredits: "9" });
      receive({ type: "text_delta", delta: "迟到" });
      receive({ type: "turn_done", turnId: "a1", text: "丢失", steps: [], status: "failed", costCredits: "0" });
      finish();
      await promise;
    });
    rerender({ ...view, workflow: { ...view.workflow!, directorTurns: [] } });
    expect(result.current.directorTurns).toHaveLength(2);
    expect(result.current.directorTurns.at(-1)).toMatchObject({ status: "done", costCredits: "9", text: "检查完成" });
  });

  it("OCV5-1581: drafts arrive before commit and never enter the editable graph or survive Stop", async () => {
    let receive!: (event: DirectorSseEvent) => void;
    vi.spyOn(studioWorkflowApi, "streamDirector").mockImplementation(async (_a, _p, _i, emit, signal) => {
      receive = emit;
      await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
    });
    const sync = vi.fn();
    const { result } = renderHook(() => useStudioWorkflow(auth, "p", view, noop, sync));
    let attempt!: Promise<void>;
    const draft = { type: "graph_preview", previewId: "p1", stage: "node",
      node: { id: "preview-1", kind: "gen_video", label: "开场", position: { x: 30, y: 60 } } } as const;
    act(() => {
      attempt = result.current.sendDirectorStream({ text: "制作分镜" });
      receive(start);
      receive({ type: "graph_preview", previewId: "p1", stage: "begin" });
      receive(draft);
    });
    expect(result.current.directorPreview?.nodes).toHaveLength(1);
    act(() => {
      receive({ type: "graph_preview", previewId: "p2", stage: "begin" });
      receive({ ...draft, previewId: "p2", node: { ...draft.node, label: "结尾" } });
    });
    expect(result.current.directorPreview?.nodes.map(n => n.label)).toEqual(["开场", "结尾"]);
    expect(new Set(result.current.directorPreview?.nodes.map(n => n.id)).size).toBe(2);
    act(() => receive({ type: "graph_preview", previewId: "p1", stage: "end" }));
    expect(result.current.directorPreview?.nodes.map(n => n.label)).toEqual(["结尾"]);
    expect(result.current.nodes).toEqual([]);
    expect(sync).not.toHaveBeenCalled();
    await act(async () => {
      result.current.stopDirectorStream();
      receive(draft);
      await expect(attempt).rejects.toMatchObject({ name: "AbortError" });
    });
    expect(result.current.directorPreview).toBeNull();
    expect(result.current.nodes).toEqual([]);
  });

  it("marks a truncated stream failed and releases the send latch; Stop cannot be undone by a late answer", async () => {
    const transport = vi.spyOn(studioWorkflowApi, "streamDirector")
      .mockImplementationOnce(async (_a, _p, _i, emit) => { emit(start); })
      .mockImplementationOnce(async (_a, _p, _i, emit, signal) => {
        await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
        emit({ type: "text_delta", delta: "不应出现" });
      });
    const { result } = renderHook(() => useStudioWorkflow(auth, "p", view, noop));
    await act(async () => {
      await expect(result.current.sendDirectorStream({ text: "检查" })).rejects.toThrow("中断");
    });
    expect(result.current.streaming).toBe(false);
    expect(result.current.directorTurns.at(-1)?.status).toBe("failed");
    await act(async () => {
      const attempt = result.current.sendDirectorStream({ text: "继续" });
      result.current.stopDirectorStream();
      await expect(attempt).rejects.toMatchObject({ name: "AbortError" });
    });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(result.current.directorTurns.at(-1)).toMatchObject({ status: "canceled", text: "" });
    expect(result.current.streaming).toBe(false);
  });
});


describe("Workflow submission receipts", () => {
  const accepted = { runId: "run", queuedNodeIds: ["cut"], immediateNodeIds: [] };

  it("checks without posting a second job; an explicit redo after confirmation has a new operation ID", async () => {
    const run = vi.spyOn(studioWorkflowApi, "runWorkflow")
      .mockRejectedValueOnce(new TypeError("lost response"))
      .mockResolvedValue(accepted);
    const sync = vi.fn();
    const refresh = vi.fn();
    const { result } = renderHook(() => useStudioWorkflow(auth, "p", view, refresh, sync));
    const submit = () => result.current.runNodes("single", ["cut"], false, "rev-1");
    await act(async () => {
      await expect(submit()).rejects.toMatchObject({ code: "STUDIO_RUN_NEEDS_RECEIPT" });
    });
    expect(result.current.runNotice?.phase).toBe("unknown");
    await act(async () => {
      await expect(submit()).rejects.toMatchObject({ code: "STUDIO_RUN_NEEDS_RECEIPT" });
    });
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => { expect(await result.current.runNotice!.check()).toBe(true); });
    const original = run.mock.calls[0]![2];
    expect(original).toMatchObject({ expectedRevisionId: "rev-1", operationId: expect.any(String) });
    expect(run.mock.calls[1]![2]).toEqual({ ...original, receiptOnly: true });
    expect(result.current.runNotice).toBeNull();
    expect(sync).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => { await submit(); });
    expect(run.mock.calls[2]![2].operationId).not.toEqual(original.operationId);
  });

  it("a missing receipt allows explicit retry with the same key, not a new job or stale optimistic state", async () => {
    const run = vi.spyOn(studioWorkflowApi, "runWorkflow")
      .mockResolvedValueOnce({ ...accepted, runId: "" })
      .mockRejectedValueOnce(new StudioApiError(404, "STUDIO_RECEIPT_MISSING", "not recorded"))
      .mockResolvedValue(accepted);
    const sync = vi.fn();
    const { result } = renderHook(() => useStudioWorkflow(auth, "p", view, noop, sync));
    const submit = () => result.current.runNodes("dirty", ["cut", "shot"], true, null);
    await act(async () => { await expect(submit()).rejects.toMatchObject({ code: "STUDIO_RUN_NEEDS_RECEIPT" }); });
    await act(async () => { expect(await result.current.runNotice!.check()).toBe(false); });
    expect(result.current.runNotice?.phase).toBe("missing");
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => { expect((await submit()).reconciled).toBe(true); });
    const original = run.mock.calls[0]![2];
    expect(original).toMatchObject({ restrictToNodeIds: true, expectedRevisionId: null });
    expect(run.mock.calls[1]![2]).toEqual({ ...original, receiptOnly: true });
    expect(run.mock.calls[2]![2]).toEqual(original);
    expect(result.current.runNotice).toBeNull();
    expect(sync).not.toHaveBeenCalled();
  });

  it("does not consume a new revision or project and never treats a rejected edit as a lost receipt", async () => {
    const run = vi.spyOn(studioWorkflowApi, "runWorkflow")
      .mockRejectedValueOnce(new StudioApiError(502, "HTTP_502", "gateway"))
      .mockResolvedValueOnce(accepted)
      .mockRejectedValueOnce(new StudioApiError(409, "STUDIO_REVISION_CHANGED", "head changed"))
      .mockResolvedValue(accepted);
    const { result, rerender } = renderHook((id: string) => useStudioWorkflow(auth, id, view, noop), { initialProps: "p" });
    const submit = (id: string) => result.current.runNodes("single", ["cut"], false, id);
    await act(async () => { await expect(submit("old")).rejects.toMatchObject({ code: "STUDIO_RUN_NEEDS_RECEIPT" }); });
    await act(async () => { await submit("new"); });
    expect(result.current.runNotice?.phase).toBe("unknown");
    rerender("other");
    expect(result.current.runNotice).toBeNull();
    await act(async () => { await expect(submit("old")).rejects.toMatchObject({ code: "STUDIO_REVISION_CHANGED" }); });
    expect(result.current.runNotice).toBeNull();
    await act(async () => { await submit("old"); });
    expect(new Set(run.mock.calls.map(([, , body]) => body.operationId)).size).toBe(4);
  });
});
