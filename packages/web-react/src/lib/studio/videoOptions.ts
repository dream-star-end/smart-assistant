import { flowProviderKind } from "./flow";
import type { ProviderModel, ProvidersView } from "./types";

export function selectedVideo(
  providers: ProvidersView | undefined,
  settings: Record<string, unknown> | undefined,
  provider: string,
  model: string,
): ProviderModel | undefined {
  const entries = providers?.kinds.find(k => k.kind === "video")?.providers ?? [];
  const auto = !provider && !model;
  const target = auto ? settings?.videoProvider : provider;
  const choice = auto && typeof settings?.videoModel === "string" ? settings.videoModel : model;
  const match = (p: typeof entries[number]) =>
    (!target || p.id === target) && (!choice || p.models.some(m => m.id === choice));
  const entry = entries.find(p => p.state === "ready" && match(p)) ?? entries.find(match);
  if (choice) return entry?.models.find(m => m.id === choice) ?? { id: choice, label: choice, ops: [] };
  return entry?.models.find(m => m.isDefault) ?? entry?.models[0];
}

export function isFlowVideo(model?: Pick<ProviderModel, "id">, provider?: string): boolean {
  return flowProviderKind(provider) === "video" || /^(omni|veo)/.test(model?.id ?? "");
}

/** Same capability range in the canvas, storyboard expansion, inspector and Flow composer. */
export function videoRange(model?: Pick<ProviderModel, "id" | "pricing" | "maxEndFrameSec" | "durationStep"> | null, endFrame = false) {
  const p = model?.pricing;
  const veo = /^veo/i.test(model?.id ?? "");
  const min = (p && "minSec" in p ? p.minSec : undefined) ?? (veo ? 4 : 3);
  const max = (p && "maxSec" in p ? p.maxSec : undefined) ?? (veo ? 8 : 15);
  const step = model?.durationStep ?? (veo ? 2 : 1);
  const limit = endFrame ? Math.min(max, model?.maxEndFrameSec ?? 10) : max;
  const seconds = Array.from({ length: Math.floor((limit - min) / step) + 1 }, (_, i) => min + step * i);
  const nearest = (value: number) => seconds.find(n => n >= Math.round(value)) ?? limit;
  return { min, max: limit, step, seconds, nearest, defaultSec: nearest(5) };
}
