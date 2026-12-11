import type { PublicModel } from "./types";

/**
 * Engines driven in forced-unattended mode (`EngineCapabilities.permissionModel === 'forced-unattended'`).
 * Interactive single-step tool permission prompts do not reach these runtimes; platform safety rails remain active.
 */
export const FORCED_UNATTENDED_ENGINES: ReadonlySet<string> = new Set([
  "antigravity",
  "grok",
  "zcode",
  "pi",
]);

/**
 * Engines whose prompt pipeline is strictly text-only (`EngineCapabilities.multimodalInput === 'text-only'`),
 * replacing binary image blocks with text placeholders before execution without native image-file vision.
 *
 * Antigravity is intentionally excluded: web uploads are passed as saved local image paths read natively by
 * Antigravity's multimodal `read_file` tool (and remote Antigravity supports native multimodal blocks when
 * `supports_vision: true`), so Antigravity models rely on their catalog `supports_vision` flag (e.g. `true`
 * for Gemini 4 / Claude 5.5 / Orchestrator, `false` for `antigravity-gpt-oss-120b`).
 */
export const TEXT_ONLY_MULTIMODAL_ENGINES: ReadonlySet<string> = new Set([
  "grok",
  "zcode",
]);

export const IMAGE_CAPABILITY_NOTICE_TEXT =
  "当前模型不支持原生图片输入，发送后图片将被文字占位，建议切换支持视觉的模型";

export const FORCED_UNATTENDED_SETTINGS_HINT =
  "该模型由全自动无人值守引擎驱动，工具调用默认自动放行（不支持逐步权限审批）；平台高危安全护栏依然生效。";

export const FORCED_UNATTENDED_SWITCH_SUFFIX = "（该模型默认全自动执行，工具无需逐步审批）";

export function inferEngineFromModelId(modelId?: string | null): string | undefined {
  if (!modelId) return undefined;
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized.startsWith("antigravity-")) return "antigravity";
  if (normalized.startsWith("grok-")) return "grok";
  if (normalized.startsWith("zcode-")) return "zcode";
  if (normalized.startsWith("pi-") || normalized.startsWith("pi/")) return "pi";
  return undefined;
}

export function isForcedUnattendedModel(
  model?: Pick<PublicModel, "id" | "engine"> | null,
  fallbackModelId?: string | null,
): boolean {
  const engine = model?.engine ?? inferEngineFromModelId(model?.id ?? fallbackModelId);
  return Boolean(engine && FORCED_UNATTENDED_ENGINES.has(engine));
}

export function modelLacksNativeImageInput(
  model?: Pick<PublicModel, "id" | "engine" | "supports_vision"> | null,
  fallbackModelId?: string | null,
): boolean {
  if (model?.supports_vision === false) return true;
  const engine = model?.engine ?? inferEngineFromModelId(model?.id ?? fallbackModelId);
  if (engine && TEXT_ONLY_MULTIMODAL_ENGINES.has(engine)) return true;
  return false;
}
