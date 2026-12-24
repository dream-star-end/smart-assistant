import type { StudioTake } from "./types";
import type { WorkflowNode as WorkflowNodeModel } from "./workflowTypes";

function asString(value: unknown) {
  return typeof value === "string" ? value : "";
}

export function resolveNodeTakes(node: WorkflowNodeModel, takes: readonly StudioTake[]): StudioTake[] {
  const shotId = typeof node.config.shotId === "string" ? node.config.shotId : null;
  const matched = takes.filter(
    (t) =>
      t.ownerId === node.id ||
      t.id === node.activeTakeId ||
      (shotId !== null && t.ownerId === shotId &&
        ((node.kind === "gen_image" && t.ownerKind === "shot_frame") ||
          (node.kind === "gen_video" && t.ownerKind === "shot_video"))),
  );
  matched.sort((a, b) => a.version - b.version || a.createdAt.localeCompare(b.createdAt));
  return matched;
}

export function resolvePreviewTake(
  node: WorkflowNodeModel,
  nodeTakes: readonly StudioTake[],
): StudioTake | null {
  if (node.activeTakeId) {
    const active = nodeTakes.find((t) => t.id === node.activeTakeId);
    if (active?.status === "succeeded" && active.blobSha) return active;
  }
  const latestSucceeded = [...nodeTakes].reverse().find((t) => t.status === "succeeded" && t.blobSha);
  // A project snapshot contains only the newest 500 takes. Do not replace the
  // adopted version by a different success while its archive page is loading.
  if (latestSucceeded && !node.activeTakeId) return latestSucceeded;

  const fallbackSha =
    asString(node.outputData?.blobSha) ||
    asString(node.config.blobSha);
  if (!fallbackSha) return null;

  const isVideo =
    node.kind === "gen_video" ||
    node.kind === "compose_cut" ||
    (node.kind === "source_asset" && node.config.mediaKind === "video") ||
    (node.kind === "proc_upscale" && node.outputData?.mediaKind === "video");

  return {
    id: node.activeTakeId ?? `synthetic-${node.id}`,
    ownerKind: isVideo ? (node.kind === "compose_cut" ? "final" : "shot_video") : "shot_frame",
    ownerId: node.id,
    version: node.activeTakeId ? 0 : 1,
    provider: asString(node.outputData?.provider) || asString(node.config.provider),
    model: asString(node.outputData?.model) || asString(node.config.model),
    op: node.kind,
    status: "succeeded",
    errorCode: null,
    costCredits: "0",
    qa: null,
    blobSha: fallbackSha,
    createdAt: node.updatedAt,
    finishedAt: node.updatedAt,
  };
}
