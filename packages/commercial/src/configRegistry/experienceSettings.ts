/** Server-wide feature switches only. User preferences and content decisions stay in their domains. */
export function isIntelligentUiServerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OC_INTELLIGENT_UI ?? "").trim().toLowerCase();
  return !["0", "off", "false", "no", "disabled"].includes(raw);
}

/** 输入预测总开关:env `OC_INPUT_PREDICTION`,取值规则同 OC_INTELLIGENT_UI。 */
export function isInputPredictionServerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OC_INPUT_PREDICTION ?? "").trim().toLowerCase();
  return !["0", "off", "false", "no", "disabled"].includes(raw);
}

/** 视觉审核开关：设为 off 时带图稿件一律转人工。 */
export function tutorialVisionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_TUTORIAL_MODERATION_VISION?.trim().toLowerCase() !== 'off'
}

export type TutorialModerationMode = 'off' | 'shadow' | 'on'

/** OC_TUTORIAL_AI_MODERATION=off|shadow|on，缺省 off（商业版默认关）。 */
export function tutorialModerationMode(env: NodeJS.ProcessEnv = process.env): TutorialModerationMode {
  const raw = env.OC_TUTORIAL_AI_MODERATION?.trim().toLowerCase()
  return raw === 'on' || raw === 'shadow' ? raw : 'off'
}

/**
 * OC_RESEARCH_WORKSPACE — R3.0 课题工作区灰度开关。
 * 对齐 OC_PROJECT_CONTEXT(storage/projectContext.ts):env 真值才开;
 * 还须 research_config.enabled,由调用方(proxy/handlers)组合判定。
 * 默认关:关时新路由 404、可选 projectId 忽略、CLI 旧用法字节不变。
 */
export const RESEARCH_WORKSPACE_FLAG = 'OC_RESEARCH_WORKSPACE'

export function isResearchWorkspaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[RESEARCH_WORKSPACE_FLAG] ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

/** Missing or malformed = defer to the boot-proven deployment flavor. */
export function containerLinkOverride(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  if (env.OC_CONTAINER_LINK === "0") return false;
  if (env.OC_CONTAINER_LINK === "1") return true;
  return undefined;
}

/** The sandbox owns the wire key; only that switch can be read here. */
export function taskboardToggle(
  key: "OC_TASKBOARD_ENABLED",
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env[key];
}

/** Preserve the request-start source even across a database await. Resolve the flag lazily. */
export function tutorialVisionReader(env: NodeJS.ProcessEnv = process.env): () => boolean {
  return () => tutorialVisionEnabled(env)
}

/** Exactly "true" in legacy public/relay paths; not the studio's DB-backed image2_enabled. */
export function legacyImage2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_IMAGE2_ENABLED === "true";
}

export const SEED_AUTHORITY_BY_REV_ENV = "OC_SEED_AUTHORITY_BY_REV";

export function seedByRevisionOverride(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  if (env[SEED_AUTHORITY_BY_REV_ENV] === "0") return false;
  if (env[SEED_AUTHORITY_BY_REV_ENV] === "1") return true;
  return undefined;
}

export function delegateInflightSurfaceAdvertised(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.OC_DELEGATE_INFLIGHT_SURFACE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

/** Dogfood-only opt-in for forwarding official Codex apps/plugins discovery & MCP paths (`/ps/*`, `/connectors/*`). Default off. */
export function codexRelayAppsPluginsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.OC_CODEX_RELAY_APPS_PLUGINS ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}
