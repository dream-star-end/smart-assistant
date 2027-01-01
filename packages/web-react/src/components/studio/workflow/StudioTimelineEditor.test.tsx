import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../../lib/authSession";
import type { StudioProjectView } from "../../../lib/studio/types";
import type { WorkflowNode, WorkflowTimeline } from "../../../lib/studio/workflowTypes";
import { StudioTimelineEditor } from "./StudioTimelineEditor";

vi.mock("../../../hooks/useBlobUrl", () => ({ useBlobUrl: (_: unknown, sha?: string) => sha || null }));

afterEach(cleanup);

function scene(timeline: WorkflowTimeline = {
  clips: [], audioTracks: [], resolution: "1080p", subtitles: "burn", revisionId: "current",
}) {
  const node = (id: string, kind: WorkflowNode["kind"], ms: number): WorkflowNode => ({
    id, projectId: "project", kind, label: id, position: { x: 0, y: 0 },
    status: "succeeded", outputData: { durationMs: ms }, activeTakeId: null, stale: false,
    config: kind === "compose_cut" ? { transition: "auto", resolution: "1080p", subtitles: "burn" } : {},
    lastError: null, progress: 100, progressLabel: "", groupId: null, createdAt: "", updatedAt: "",
  });
  const nodes = [
    node("a", "gen_video", 5000), node("b", "gen_video", 5000),
    node("vo1", "gen_tts", 2000), node("vo2", "gen_tts", 2000), node("cut", "compose_cut", 9667),
  ];
  const edges = nodes.slice(0, 4).map((n, i) => ({
    id: `edge-${i}`, sourceNodeId: n.id, targetNodeId: "cut", projectId: "project",
    sourcePort: i < 2 ? "video" : "audio", targetPort: i < 2 ? "video" : "audio",
  }));
  const view: StudioProjectView = {
    project: {
      id: "project", title: "两镜", brief: "", status: "draft", autonomy: "confirm", aspect: "16:9", fps: 24,
      targetSec: 10, budgetCredits: "0", spentCredits: "0", reservedCredits: "0", settings: {}, rev: 1,
      createdAt: "", updatedAt: "",
    },
    shots: [], lines: [], assets: [], events: [], takes: [],
    workflow: {
      timeline, nodes, edges, directorTurns: [], cutHistory: [
        { revisionId: "previous", composeNodeId: "cut", label: "初剪", createdAt: "2026-01-01T00:00:00Z" },
        { revisionId: "other", composeNodeId: "other", label: "其他分支", createdAt: "2026-01-01T00:00:00Z" },
      ],
    },
  };
  return {
    auth: createMemoryAuthSession(() => {}, "token"), view, nodes, edges, timeline,
    onSaveTimeline: vi.fn(), onExportCompose: vi.fn(),
  };
}

describe("精剪和直接合成使用同一个时钟", () => {
  test("提取原声不改画面，独立裁切、关键帧和按序效果随剪辑保存", async () => {
    const props = scene();
    render(<StudioTimelineEditor {...props} />);
    fireEvent.click(screen.getByText("提取原声"));
    fireEvent.click(screen.getByLabelText("a · 原声 精调音轨"));
    fireEvent.change(screen.getByLabelText("a · 原声 源入点"), { target: { value: "0.3" } });
    fireEvent.click(screen.getByText("在播放头添加音量点"));
    fireEvent.change(screen.getByLabelText("a · 原声 第 1 点增益"), { target: { value: "-7" } });
    fireEvent.click(screen.getByText("+ 高通"));
    fireEvent.click(screen.getByText("+ 压缩"));
    fireEvent.click(screen.getByLabelText("a · 原声 人声自动闪避"));
    fireEvent.change(screen.getByLabelText("a · 原声 闪避深度"), { target: { value: "9" } });
    fireEvent.click(screen.getByText("保存剪辑"));
    await screen.findByText("已保存");
    const saved = props.onSaveTimeline.mock.calls[0]![0] as WorkflowTimeline;
    expect(saved.clips[0]).toMatchObject({ nodeId: "a", inSec: 0, outSec: 5 });
    expect(saved.audioTracks.at(-1)).toMatchObject({
      kind: "sfx", nodeId: "a", inSec: 0.3, outSec: 5, startSec: 0,
      ducking: true, duckDb: 9, gainKeyframes: [{ atSec: 0, gainDb: -7 }],
      effects: [{ type: "highpass", hz: 100 }, { type: "compressor", thresholdDb: -18, ratio: 3 }],
    });
  });

  test("暂停修订不清空未保存草稿，恢复后仍按原版本保存", async () => {
    const props = scene();
    const restore = vi.fn();
    const onDirtyChange = vi.fn();
    const { rerender } = render(<StudioTimelineEditor {...props} onRestoreRevision={restore} onDirtyChange={onDirtyChange} />);
    fireEvent.change(screen.getByLabelText("入点"), { target: { value: "1.2" } });
    rerender(<StudioTimelineEditor {...props} onRestoreRevision={restore} onDirtyChange={onDirtyChange} revisionsEnabled={false} />);
    expect(screen.getByText(/精剪暂时只读/)).toBeVisible();
    expect(screen.getByLabelText("播放预览")).toBeEnabled();
    expect(screen.getByLabelText("预览第 2 段：b")).toBeEnabled();
    expect(screen.getByLabelText("入点")).toBeDisabled();
    expect(screen.getByLabelText("移除 a")).toBeDisabled();
    expect(screen.getByLabelText("vo1 起始时间")).toBeDisabled();
    expect(screen.getByLabelText("恢复历史剪辑")).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存剪辑" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "合成导出成片" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("恢复历史剪辑"), { target: { value: "previous" } });
    fireEvent.click(screen.getByText("保存剪辑"));
    fireEvent.click(screen.getByText("合成导出成片"));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(restore).not.toHaveBeenCalled();
    expect(props.onSaveTimeline).not.toHaveBeenCalled();
    expect(props.onExportCompose).not.toHaveBeenCalled();
    rerender(<StudioTimelineEditor {...props} onRestoreRevision={restore} onDirtyChange={onDirtyChange} />);
    expect(screen.getByLabelText("入点")).toHaveValue(1.2);
    fireEvent.click(screen.getByText("保存剪辑"));
    await screen.findByText("已保存");
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    expect(props.onSaveTimeline.mock.calls[0]![0]).toMatchObject({
      revisionId: "current", clips: [expect.objectContaining({ inSec: 1.2 }), expect.anything()],
    });
  });

  test("导出回执晚到不会清空其间提交的新编辑，再存时带回执版本", async () => {
    const props = scene();
    const onDirtyChange = vi.fn();
    let finish!: (value: WorkflowTimeline) => void;
    props.onExportCompose.mockReturnValue(new Promise<WorkflowTimeline>(resolve => { finish = resolve; }));
    render(<StudioTimelineEditor {...props} onDirtyChange={onDirtyChange} />);
    fireEvent.click(screen.getByText("合成导出成片"));
    const submitted = props.onExportCompose.mock.calls[0]![1] as WorkflowTimeline;
    // Emulate a queued input event landing at the request boundary.
    fireEvent.click(screen.getByLabelText("移除 b"));
    await act(async () => { finish({ ...submitted, revisionId: "submitted" }); });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("未保存")).toBeVisible();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByText("保存剪辑"));
    await screen.findByText("已保存");
    expect(props.onSaveTimeline.mock.calls[0]![0]).toMatchObject({
      revisionId: "submitted", clips: [expect.objectContaining({ nodeId: "a" })],
    });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  test("首次打开保持叠化和逐镜旁白，竖版与外挂字幕随本次导出", async () => {
    const props = scene();
    render(<StudioTimelineEditor {...props} />);
    expect(screen.getByRole("slider", { name: "时间轴播放进度" })).toHaveAttribute("aria-valuemax", "9.65");
    expect(screen.getByLabelText("vo1 起始时间")).toHaveValue(0.15);
    expect(screen.getByLabelText("vo2 起始时间")).toHaveValue(4.8);
    fireEvent.click(screen.getByText("竖屏 9:16"));
    fireEvent.click(screen.getByText("独立字幕文件 (.srt)"));
    fireEvent.click(screen.getByText("原片声音关"));
    fireEvent.click(screen.getByText("合成导出成片"));
    await waitFor(() => expect(props.onExportCompose).toHaveBeenCalledWith("cut", expect.objectContaining({
      revisionId: "current", exportMode: "timeline", resolution: "vertical", subtitles: "srt", keepVideoAudio: true,
      clips: [expect.objectContaining({ transition: "cut" }), expect.objectContaining({ transition: "fade" })],
      audioTracks: [expect.objectContaining({ startSec: 0.15 }), expect.objectContaining({ startSec: 4.8 })],
    })));
  });

  test("重排保留旁白绑定；同一素材可以重复，原声增益独立于附加音轨", async () => {
    const props = scene();
    render(<StudioTimelineEditor {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "淡入淡出" }));
    fireEvent.click(screen.getByLabelText("右移 a"));
    expect(screen.getByLabelText("vo1 起始时间")).toHaveValue(4.8);
    expect(screen.getByLabelText("vo2 起始时间")).toHaveValue(0.15);
    fireEvent.click(screen.getByText("重复片段"));
    fireEvent.click(screen.getByText("原片声音关"));
    fireEvent.change(screen.getByLabelText("原片音量"), { target: { value: "-6" } });
    fireEvent.click(screen.getByText("合成导出成片"));
    await waitFor(() => expect(props.onExportCompose).toHaveBeenCalledTimes(1));
    const saved = props.onExportCompose.mock.calls[0]![1] as WorkflowTimeline;
    expect(saved.clipAudioGainDb).toBe(-6);
    expect(saved.audioTracks[0]).toMatchObject({ clipId: "clip-a", clipOffsetSec: 0.15, gain: 1 });
    expect(saved.clips.map(c => c.nodeId)).toEqual(["b", "a", "a"]);
    expect(new Set(saved.clips.map(c => c.id)).size).toBe(3);
  });

  test("删除全部附加音轨后重开不再接回，手动静音保留素材", async () => {
    const props = scene();
    const ui = render(<StudioTimelineEditor {...props} />);
    fireEvent.click(screen.getByLabelText("静音 vo1"));
    expect(screen.getByLabelText("静音 vo1")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByLabelText("静音 vo1"));
    expect(screen.getByLabelText("静音 vo1")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByLabelText("移除音轨 vo1"));
    fireEvent.click(screen.getByLabelText("移除音轨 vo2"));
    fireEvent.click(screen.getByText("保存剪辑"));
    await waitFor(() => expect(props.onSaveTimeline).toHaveBeenCalledTimes(1));
    const saved = props.onSaveTimeline.mock.calls[0]![0] as WorkflowTimeline;
    expect(saved).toMatchObject({ audioMode: "manual", audioTracks: [], keepVideoAudio: false });
    ui.unmount();
    render(<StudioTimelineEditor {...scene(saved)} />);
    expect(screen.queryByLabelText("vo1 起始时间")).toBeNull();
    expect(screen.getByText("vo1")).toBeVisible();
  });

  test("成片拖动进度不切换回逐段模式，使用实际时长并跟随播放", () => {
    const props = scene();
    props.view.takes.push({
      id: "f", ownerKind: "final", ownerId: "cut", version: 1, provider: "compose", model: "ffmpeg",
      op: "compose", status: "succeeded", errorCode: null, costCredits: "0", qa: null,
      blobSha: "rendered.mp4", durationMs: 9100, createdAt: "", finishedAt: null,
    });
    const ui = render(<StudioTimelineEditor {...props} />);
    const mode = screen.getByText("成片预览");
    fireEvent.click(mode);
    const slider = screen.getByRole("slider", { name: "时间轴播放进度" });
    expect(slider).toHaveAttribute("aria-valuemax", "9.1");
    fireEvent.pointerDown(slider);
    fireEvent.pointerUp(slider);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    const film = ui.container.querySelector<HTMLVideoElement>('video[src="rendered.mp4"]')!;
    expect(film.currentTime).toBe(0.5);
    expect(mode).toHaveAttribute("aria-pressed", "true");
    film.currentTime = 2.75;
    fireEvent.timeUpdate(film);
    expect(slider).toHaveAttribute("aria-valuenow", "2.75");
  });

  test("打开旧分支只读其内容、按全局头提交，后续保存使用上一次回执而非旧推送", async () => {
    const props = scene();
    props.nodes.push({ ...props.nodes[4]!, id: "other", label: "其他合成" });
    props.timeline.composeNodeId = "other";
    props.timeline.revisionId = "newest";
    props.view.workflow!.branchTimelines = {
      cut: {
        composeNodeId: "cut", revisionId: "old", clips: [
          { id: "clip-a", label: "剪辑 A", inSec: 1, outSec: 3, durationSec: 5, nodeId: "a" },
        ],
        audioMode: "manual", audioTracks: [], resolution: "720p", subtitles: "srt", exportMode: "timeline",
      },
    };
    props.onSaveTimeline.mockImplementation(async (t: WorkflowTimeline) => ({ ...t, revisionId: "saved" }));
    render(<StudioTimelineEditor {...props} preferredComposeId="cut" />);
    expect(screen.getByLabelText("入点")).toHaveValue(1);
    expect(screen.getByRole("button", { name: "720p" })).toHaveAttribute("aria-pressed", "true");
    expect(props.onSaveTimeline).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("出点"), { target: { value: "4" } });
    fireEvent.click(screen.getByText("保存剪辑"));
    await screen.findByText("已保存");
    expect(props.onSaveTimeline.mock.calls[0]![0]).toMatchObject({ composeNodeId: "cut", revisionId: "newest" });
    fireEvent.change(screen.getByLabelText("入点"), { target: { value: "2" } });
    fireEvent.click(screen.getByText("保存剪辑"));
    await waitFor(() => expect(props.onSaveTimeline).toHaveBeenCalledTimes(2));
    expect(props.onSaveTimeline.mock.calls[1]![0]).toMatchObject({
      revisionId: "saved", clips: [expect.objectContaining({ inSec: 2, outSec: 4 })],
    });
  });

  test("只列本分支历史；取消恢复保留未保存剪辑，确认后才替换", async () => {
    const props = scene();
    const restore = vi.fn(async (): Promise<WorkflowTimeline> => ({
      ...props.timeline, revisionId: "restored", clipMode: "manual", audioMode: "manual", composeNodeId: "cut",
    }));
    render(<StudioTimelineEditor {...props} onRestoreRevision={restore} />);
    fireEvent.click(screen.getByText("竖屏 9:16"));
    const history = screen.getByLabelText("恢复历史剪辑");
    expect(screen.queryByText(/其他分支/)).toBeNull();
    fireEvent.change(history, { target: { value: "previous" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(restore).not.toHaveBeenCalled();
    expect(screen.getByText("未保存")).toBeVisible();
    fireEvent.change(history, { target: { value: "previous" } });
    fireEvent.click(screen.getByRole("button", { name: "恢复剪辑" }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith("previous"));
    await waitFor(() => expect(screen.getByText("合成导出成片").closest("button")).toBeDisabled());
    fireEvent.click(screen.getByText("保存剪辑"));
    await waitFor(() => expect(props.onSaveTimeline).toHaveBeenCalledWith(expect.objectContaining({
      revisionId: "restored", clips: [], audioTracks: [],
    })));
  });
});
