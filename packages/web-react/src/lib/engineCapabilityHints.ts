import type { PublicModel } from "./types";

type Engine = NonNullable<PublicModel["engine"]>;
type EngineHints = {
  forcedUnattended?: true;
  textOnly?: true;
  swarm?: true;
  studioPlugins?: true;
};

// Browser-side presentation only. A new catalog engine must explicitly choose
// its hints; none of these grant execution or override the model's vision flag.
const ENGINE_HINTS: Record<Engine, EngineHints> = {
  ccb: {},
  codex: { studioPlugins: true },
  cursor: {},
  // Both local read_file and remote multimodal input follow supports_vision.
  antigravity: { forcedUnattended: true, swarm: true },
  grok: { forcedUnattended: true, textOnly: true },
  zcode: { forcedUnattended: true, textOnly: true },
  pi: { forcedUnattended: true },
};

export function engineUiHints(engine?: string): Readonly<EngineHints> | undefined {
  return typeof engine === "string" && Object.hasOwn(ENGINE_HINTS, engine)
    ? ENGINE_HINTS[engine as Engine] : undefined;
}

export const IMAGE_CAPABILITY_NOTICE_TEXT =
  "当前模型暂不支持直接看图，发送后无法识别图片内容，建议切换支持看图的模型";

export const IMAGE_CAPABILITY_NOTICE_DEV_TEXT =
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
  return engineUiHints(engine)?.forcedUnattended === true;
}

export function modelLacksNativeImageInput(
  model?: Pick<PublicModel, "id" | "engine" | "supports_vision"> | null,
  fallbackModelId?: string | null,
): boolean {
  if (model?.supports_vision === false) return true;
  const engine = model?.engine ?? inferEngineFromModelId(model?.id ?? fallbackModelId);
  return engineUiHints(engine)?.textOnly === true;
}
