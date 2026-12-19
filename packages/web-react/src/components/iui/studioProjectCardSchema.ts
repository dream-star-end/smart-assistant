/**
 * 媒体工坊轻量成果总览卡 (`studio_project_card`) schema 与容错校验（OCV5-1392）。
 */

import { needsSignedSrc } from "../../lib/chat/media";

type Sub = { subtitle?: string };
type ProjectScoped = { projectId?: string };
type Ctx = { notes: string[]; partial: boolean };

export type StudioProjectOutputKind = "image" | "video" | "audio";

export type StudioProjectCardOutput = {
  kind: StudioProjectOutputKind;
  label?: string;
  blobSha?: string;
  src?: string;
  takeId?: string;
  nodeId?: string;
  model?: string;
  durationSec?: number;
  resolution?: string;
};

export type StudioProjectCardAction = "open_canvas" | "open_timeline" | "export" | "run_dirty";

export type StudioProjectCardSpec = Sub & ProjectScoped & {
  type: "studio_project_card";
  title?: string;
  status?: string;
  aspect?: string;
  durationSec?: number;
  shotCount?: number;
  nodeCount?: number;
  creditsUsed?: number;
  summary?: string;
  outputs: StudioProjectCardOutput[];
  actions?: StudioProjectCardAction[];
};

const PROJECT_CARD_ACTIONS: ReadonlySet<StudioProjectCardAction> = new Set([
  "open_canvas",
  "open_timeline",
  "export",
  "run_dirty",
]);

const OUTPUT_COUNT_BOUND = 12;

export interface ProjectCardSchemaHelpers {
  str: (v: unknown, max?: number) => string | undefined;
  num: (v: unknown) => number | undefined;
  arr: (v: unknown) => unknown[];
  cap: <T>(items: T[], max: number, ctx: Ctx, what: string) => T[];
  optional: <K extends string, V>(key: K, value: V | undefined) => { [P in K]?: V };
  isPlainObject: (v: unknown) => v is Record<string, unknown>;
  safeSha: (v: unknown) => string | undefined;
  safeProjectId: (raw: Record<string, unknown>) => string | undefined;
  resolveMediaKind: (v: unknown) => StudioProjectOutputKind;
}

function safeOutputSrc(str: ProjectCardSchemaHelpers["str"], v: unknown): string | undefined {
  const s = str(v, 2000);
  if (!s) return undefined;
  if (/^https?:\/\/[^\s"'<>]+$/i.test(s) || needsSignedSrc(s)) return s;
  return undefined;
}

export function validateStudioProjectCard(
  raw: Record<string, unknown>,
  ctx: Ctx,
  h: ProjectCardSchemaHelpers,
): StudioProjectCardSpec | null {
  const projectId = h.safeProjectId(raw);
  const title = h.str(raw.title);
  const summary = h.str(raw.summary ?? raw.description ?? raw.brief ?? raw.note, 800);

  const outputs: StudioProjectCardOutput[] = [];
  for (const it of h.arr(raw.outputs ?? raw.media ?? raw.deliverables ?? raw.items)) {
    if (!h.isPlainObject(it)) continue;
    const blobSha = h.safeSha(it.blobSha ?? it.blob_sha ?? it.sha256);
    const src = safeOutputSrc(h.str, it.src ?? it.url ?? it.path);
    const takeId = h.str(it.takeId ?? it.take_id, 64);
    const nodeId = h.str(it.nodeId ?? it.node_id, 64);
    const label = h.str(it.label ?? it.title ?? it.name, 80);
    if (!blobSha && !src && !takeId && !label) continue;
    const durSec = h.num(it.durationSec ?? it.duration_sec ?? it.duration);
    const durMs = h.num(it.durationMs ?? it.duration_ms);
    const durationSec =
      durSec !== undefined && durSec > 0
        ? durSec
        : durMs !== undefined && durMs > 0
          ? Math.round((durMs / 1000) * 10) / 10
          : undefined;
    outputs.push({
      kind: h.resolveMediaKind(it.kind ?? it.mediaKind ?? it.media_kind ?? it.type),
      ...h.optional("label", label),
      ...h.optional("blobSha", blobSha),
      ...h.optional("src", src),
      ...h.optional("takeId", takeId),
      ...h.optional("nodeId", nodeId),
      ...h.optional("model", h.str(it.model ?? it.provider, 100)),
      ...h.optional("durationSec", durationSec),
      ...h.optional("resolution", h.str(it.resolution ?? it.size, 32)),
    });
  }

  if (!projectId && !title && !summary && outputs.length === 0 && !ctx.partial) return null;

  const durationSec = h.num(raw.durationSec ?? raw.duration_sec ?? raw.targetSec ?? raw.target_sec);
  const shotCount = h.num(raw.shotCount ?? raw.shot_count);
  const nodeCount = h.num(raw.nodeCount ?? raw.node_count);
  const creditsUsed = h.num(raw.creditsUsed ?? raw.credits_used ?? raw.spentCredits ?? raw.spent_credits);

  const actions: StudioProjectCardAction[] = [];
  const seenActions = new Set<StudioProjectCardAction>();
  for (const it of h.arr(raw.actions)) {
    if (typeof it !== "string") continue;
    const a = it.trim().toLowerCase() as StudioProjectCardAction;
    if (PROJECT_CARD_ACTIONS.has(a) && !seenActions.has(a)) {
      seenActions.add(a);
      actions.push(a);
    }
  }

  return {
    type: "studio_project_card",
    ...h.optional("projectId", projectId),
    ...h.optional("title", title),
    ...h.optional("status", h.str(raw.status, 32)),
    ...h.optional("aspect", h.str(raw.aspect ?? raw.aspectRatio ?? raw.aspect_ratio, 24)),
    ...h.optional("durationSec", durationSec !== undefined && durationSec > 0 ? durationSec : undefined),
    ...h.optional("shotCount", shotCount !== undefined && shotCount >= 0 ? Math.trunc(shotCount) : undefined),
    ...h.optional("nodeCount", nodeCount !== undefined && nodeCount >= 0 ? Math.trunc(nodeCount) : undefined),
    ...h.optional("creditsUsed", creditsUsed !== undefined && creditsUsed >= 0 ? creditsUsed : undefined),
    ...h.optional("summary", summary),
    outputs: h.cap(outputs, OUTPUT_COUNT_BOUND, ctx, "作品产物"),
    ...(actions.length > 0 ? { actions } : {}),
  };
}
