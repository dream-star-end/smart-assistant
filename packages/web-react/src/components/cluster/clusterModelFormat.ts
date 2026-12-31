import type { PublicModel } from "../../lib/types";

const COMPACT_MODEL_BADGE_MAX = 20; // limit-registered: web.cluster-model-badge-max-chars
const MODEL_PREFIX_RE = /^(?:antigravity-|models\/|openai\/|anthropic\/|google\/)/i;

export function getModelDisplayName(model: PublicModel): string {
  const dn = typeof model.display_name === "string" ? model.display_name.trim() : "";
  return dn || model.id;
}

export function formatModelOptionLabel(model: PublicModel): string {
  const parts: string[] = [getModelDisplayName(model)];
  if (typeof model.cost_x === "number" && Number.isFinite(model.cost_x)) {
    parts.push(`${model.cost_x.toFixed(1)}x`);
  }
  const base = parts.join(" · ");
  return model.degraded ? `${base} (暂不可用)` : base;
}

export function resolveSelectedModelLabel(
  modelId: string,
  models?: readonly PublicModel[],
): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  const match = models?.find((m) => m.id === trimmed);
  return match ? getModelDisplayName(match) : trimmed;
}

export function formatCompactModelBadge(rawModel: string): string {
  const trimmed = rawModel.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(MODEL_PREFIX_RE, "") || trimmed;
  if (stripped.length <= COMPACT_MODEL_BADGE_MAX) return stripped;
  return `${stripped.slice(0, COMPACT_MODEL_BADGE_MAX - 1)}…`;
}
