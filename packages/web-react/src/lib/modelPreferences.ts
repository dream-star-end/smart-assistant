import { DEFAULT_CODEX_ENGINE_MODEL } from "@openclaude/protocol/engineModels";
import { ASSISTANT_PRIMARY_MODEL_PREFERENCE, isAssistantPrimarySessionId, isCodexLocalUltraModel, remoteCodexBaseId } from "@openclaude/protocol/browser";
import { type ServiceTier, supportedServiceTiers } from "@openclaude/protocol/serviceTiers";
import { type ExecutionEnv, isRemotePoolModel } from "./modelExecutionEnv";
import type { PublicModel } from "./types";

export type PreferenceEffort = "low" | "medium" | "high" | "xhigh" | "max";

// The extra chat effort is not an account preference or a preheat parameter.
export type SessionEffort = PreferenceEffort | "ultra";
/** Only explicit, session-scoped fields cross devices. null clears an override, absence makes no change. */
export type SessionEngineOptions = {
  effort?: SessionEffort | null;
  contextTier?: import("@openclaude/protocol/browser").CursorContextTier;
  serviceTier?: import("@openclaude/protocol/browser").ServiceTier | null;
  swarmAllowCrossFamily?: boolean;
};
export type UltraContext = { enabled: boolean; mode: string; serviceTier?: string | null };

/** The remote slug identifies a sibling, not a grant. Old catalogs and desktop
 * runners must not inherit native or paid options from the local model. */
export function codexTurnModel(model: PublicModel | null | undefined, option: "ultra" | "persistent") {
  if (model?.engine !== "codex" || model.degraded) return undefined;
  if (!isRemotePoolModel(model)) return model.id;
  if (model.placement !== "remote_pool" || model.remote_codex_options?.[option] !== true) return undefined;
  return remoteCodexBaseId(model.id);
}

export function sessionServiceTiersFor(model?: PublicModel, env: ExecutionEnv = "cloud"): readonly ServiceTier[] {
  if (!model) return [];
  const supported = supportedServiceTiers(model.id);
  if (!isRemotePoolModel(model)) return supported;
  const offered = model.remote_codex_options?.service_tiers;
  if (env !== "cloud" || model.degraded || model.placement !== "remote_pool" ||
      model.engine !== "codex" || !remoteCodexBaseId(model.id) || !Array.isArray(offered)) return [];
  return supported.filter(tier => offered.includes(tier));
}

export function sessionServiceTierFor(
  model: PublicModel | undefined,
  tier?: ServiceTier | null,
  env?: ExecutionEnv,
): ServiceTier | null {
  return tier && sessionServiceTiersFor(model, env).includes(tier) ? tier : null;
}

export function sessionEffortsFor(model?: PublicModel, ultra?: UltraContext): SessionEffort[] {
  const supported = model?.supported_efforts ?? [];
  return ultra?.enabled && !ultra.serviceTier && ultra.mode !== "advisor" &&
    isCodexLocalUltraModel(codexTurnModel(model, "ultra"))
    ? [...supported, "ultra"]
    : supported;
}

/** 思考深度档位（preferences.default_effort 枚举；具体模型支持集由 API 决定）。 */
export const EFFORT_OPTIONS: {
  value: PreferenceEffort;
  label: string;
}[] = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "很高" },
  { value: "max", label: "最高" },
];

/** preferences 内层快照（后端 strict allowlist；theme enum 用 auto 而非 system）。 */
export type PrefsView = {
  theme?: "light" | "dark" | "auto";
  default_model?: string;
  /** 本次会话期内用户在设置/系统助手显式修改 default_model 的本地时刻（epoch ms）。 */
  default_model_updated_at?: number;
  default_effort?: PreferenceEffort;
  default_swarm_mode?: boolean;
  running_send_behavior?: "steer" | "queue" | "interrupt";
  notify_email?: boolean;
  notify_telegram?: boolean;
  qq_proactive_push?: boolean;
  wechat_show_tool_calls?: boolean;
  wechat_proactive_push?: boolean;
  auto_dream_enabled?: boolean;
  auto_dream_enhanced?: boolean;
  auto_optimizer_enabled?: boolean;
  hotkeys?: Record<string, string>;
  system_assistant_profile?: { enabled: boolean; nickname: string; sessionId: string };
  system_assistant_recommendations?: boolean;
};

export type AutoDreamFeatureView = {
  eligible: boolean;
  available: boolean;
  enabled: boolean;
  optimizer_enabled?: boolean;
  enhanced_available?: boolean;
  legacy_enabled?: boolean;
  effective: boolean;
  minimum_plan_code: string;
  min_interval_hours: number;
  min_new_sessions: number;
};

/** preferences 快照 → 内层 prefs（兼容 {prefs,updated_at} 包裹 / 平铺历史形态）。 */
export function extractPrefs(snap: unknown): PrefsView {
  if (!snap || typeof snap !== "object") return {};
  const obj = snap as Record<string, unknown>;
  const inner = obj.prefs;
  if (inner && typeof inner === "object") return inner as PrefsView;
  return obj as PrefsView;
}

export function extractAutoDreamFeature(snap: unknown): AutoDreamFeatureView | null {
  if (!snap || typeof snap !== "object") return null;
  const feature = (snap as { features?: { auto_dream?: unknown } }).features?.auto_dream;
  if (!feature || typeof feature !== "object") return null;
  const row = feature as Record<string, unknown>;
  if (
    typeof row.eligible !== "boolean" ||
    typeof row.available !== "boolean" ||
    typeof row.enabled !== "boolean" ||
    typeof row.effective !== "boolean" ||
    typeof row.minimum_plan_code !== "string" ||
    typeof row.min_interval_hours !== "number" ||
    typeof row.min_new_sessions !== "number"
  ) return null;
  // 显式重建公开投影，旧版本服务端即使暂时仍返回 model_* 也不会流入 UI 状态。
  return {
    eligible: row.eligible,
    available: row.available,
    enabled: row.enabled,
    ...(typeof row.optimizer_enabled === "boolean"
      ? { optimizer_enabled: row.optimizer_enabled }
      : {}),
    ...(typeof row.legacy_enabled === "boolean"
      ? { legacy_enabled: row.legacy_enabled }
      : {}),
    ...(row.enhanced_available === true ? { enhanced_available: true } : {}),
    effective: row.effective,
    minimum_plan_code: row.minimum_plan_code,
    min_interval_hours: row.min_interval_hours,
    min_new_sessions: row.min_new_sessions,
  };
}

/** 无 user_preferences.default_model 时的平台默认（与 commercial platformDefaults 对齐）。 */
export const PLATFORM_NEW_USER_MODEL = "deepseek-v4-flash";

/** 只接受当前用户模型列表中仍可见且健康的偏好；否则回落平台默认，再回落首个健康模型。 */
export function initialModelFromPreferences(
  models: PublicModel[],
  prefs: PrefsView,
): string | undefined {
  const preferred = prefs.default_model
    ? models.find((m) => m.id === prefs.default_model && m.degraded !== true)
    : undefined;
  if (preferred?.id) return preferred.id;
  const platformDefault = models.find(
    (m) => m.id === PLATFORM_NEW_USER_MODEL && m.degraded !== true,
  );
  return platformDefault?.id ?? models.find((m) => m.degraded !== true)?.id ?? models[0]?.id;
}

/**
 * 会话打开/切换时的选择器恢复解析:**会话自己的持久化选择优先**,其次用户
 * default_model 偏好,再回落首个健康模型(与 initialModelFromPreferences 同口径)。
 * 会话存的 modelId 只是 UI 恢复提示 —— 恢复时必须仍在当前用户可见列表且未降级,
 * 否则视为不存在(模型下架/撤权/降级后不粘死,也杜绝脏值流入发送帧)。
 */
export function resolveSessionModel(
  models: PublicModel[],
  sessionModelId: string | undefined,
  prefs: PrefsView,
): string | undefined {
  const own = sessionModelId
    ? models.find((m) => m.id === sessionModelId && m.degraded !== true)
    : undefined;
  return own?.id ?? initialModelFromPreferences(models, prefs);
}

/**
 * 个人助理主会话（web-assistant-*）模型解析：助理模式隐藏模型选择器，优先选用
 * GPT-6.3-Astra 标准版优先，400K 仅作为可用的显式/历史档位回落；若当前账号无权
 * 使用或不可用，则平滑回落至 resolveSessionModel。
 */
export function resolveAssistantPrimaryModel(
  models: PublicModel[],
  sessionModelId: string | undefined,
  prefs: PrefsView,
): string | undefined {
  // Assistant preference is a default for a new session, not a migration
  // policy. Keep a healthy model already persisted on this session exactly as
  // selected; changing it here later appears as a user model switch.
  const persisted = sessionModelId
    ? models.find((m) => m.id === sessionModelId && m.degraded !== true)?.id
    : undefined;
  if (persisted) return persisted;
  for (const candidate of ASSISTANT_PRIMARY_MODEL_PREFERENCE) {
    const preferred = models.find((m) => m.id === candidate && m.degraded !== true);
    if (preferred?.id) return preferred.id;
  }
  return resolveSessionModel(models, sessionModelId, prefs);
}

export type SessionModelHistoryEntry = {
  id?: string;
  modelId?: string;
  messageCount?: number;
  lastAt?: number;
  updatedAt?: string;
};

function sessionActivityAt(entry: SessionModelHistoryEntry): number {
  if (typeof entry.lastAt === "number" && Number.isFinite(entry.lastAt)) return entry.lastAt;
  if (typeof entry.updatedAt === "string" && entry.updatedAt.length > 0) {
    const parsed = Date.parse(entry.updatedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** 明确设置的账号默认跨端优先。未设置时才跟随最近使用，不让个人助理的固定路由接管普通对话。 */
export function resolveNewSessionModel(
  models: PublicModel[],
  prefs: PrefsView,
  sessions: readonly SessionModelHistoryEntry[] = [],
): string | undefined {
  const preferred = prefs.default_model && models.find(
    (model) => model.id === prefs.default_model && model.degraded !== true,
  );
  if (preferred) return preferred.id;
  let latestSession: SessionModelHistoryEntry | undefined;
  let latestAt = -1;
  for (const session of sessions) {
    if ((session.messageCount ?? 0) <= 0 || isAssistantPrimarySessionId(session.id)) continue;
    const at = sessionActivityAt(session);
    if (latestSession === undefined || at > latestAt) {
      latestSession = session;
      latestAt = at;
    }
  }
  const latestHealthy = latestSession?.modelId
    ? models.find((m) => m.id === latestSession.modelId && m.degraded !== true)
    : undefined;
  return latestHealthy?.id ?? initialModelFromPreferences(models, prefs);
}

/**
 * 用户全局 effort 仅在当前执行模型的 API capability 投影允许时发送。
 * unsupported / 未设置均返回 undefined，让具体模型沿用自身默认。
 */
export function effortForModel(
  models: PublicModel[],
  modelId: string | undefined,
  // null(会话显式「跟随模型默认」)与 undefined(未设置)在函数内同路径:都落到
  // 返回 null = 发送显式清除,让 runner 回模型自身默认。
  preferred: SessionEffort | null | undefined,
  ultra?: UltraContext,
): SessionEffort | null | undefined {
  if (!modelId) return undefined;
  const model = models.find((m) => m.id === modelId);
  if (!model) return undefined;
  if (!preferred) return null;
  return sessionEffortsFor(model, ultra).includes(preferred) ? preferred : null;
}

/** Team mode keeps the user's selected model as leader; only falls back when no model is chosen. */
export function effectiveEffortModelId(
  selectedModelId: string | undefined,
  teamLeaderActive: boolean,
  teamLeaderModelId?: string,
): string | undefined {
  if (selectedModelId) return selectedModelId;
  if (!teamLeaderActive) return selectedModelId;
  const serverLeader =
    typeof teamLeaderModelId === "string" && teamLeaderModelId.trim()
      ? teamLeaderModelId.trim()
      : undefined;
  return serverLeader ?? DEFAULT_CODEX_ENGINE_MODEL;
}
