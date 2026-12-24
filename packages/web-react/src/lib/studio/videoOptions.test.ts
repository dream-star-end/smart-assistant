import { describe, expect, it } from "vitest";
import { selectedVideo, videoRange } from "./videoOptions";
import { buildStoryboardWorkflowPatch } from "./storyboardExpand";

describe("OCV5-1581 video controls and actual storyboard patch", () => {
  it("retains 15s for Omni, respects interpolation and Veo, and follows a project model", () => {
    const omni = { id: "omni-1.2-flash" };
    expect(videoRange(omni).seconds).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(videoRange(omni, true).max).toBe(10);
    expect(videoRange(selectedVideo(undefined, { videoModel: "veo-lite" }, "", "")).seconds).toEqual([4, 6, 8]);
    expect(videoRange({ id: "test", pricing: { mode: "quote", maxCredits: 40, minSec: 2, maxSec: 6 }, durationStep: 2 }).seconds).toEqual([2, 4, 6]);
    const patch = buildStoryboardWorkflowPatch({ shots: [
      { no: "1", prompt: "梦境", line: "", videoModel: omni.id, duration: 15 },
      { no: "2", prompt: "森林", line: "", videoModel: "veo-lite", duration: 5 },
    ] });
    expect(patch.nodes.filter(n => n.kind === "gen_video").map(n => n.config?.durationSec)).toEqual([15, 6]);
  });
});
