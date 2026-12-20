/** Collaboration config wire types and UI helpers for solo/advisor/team/swarm. */
import { ADVISOR_AGENT_ID, ALLOWED_ADVISOR_MODEL_IDS, COLLABORATION_MODES, HIDDEN_REVIEWER_AGENT_ID, collabModeToSwarmMode, collabModeToTeamMode, isAllowedAdvisorModelId, isCollaborationMode, normalizeCollabMode, type AllowedAdvisorModelId, type CollaborationMode } from "@openclaude/protocol/collaboration";
import { sanitizeExpertTeamPayload, type ExpertTeamPayload } from "@openclaude/protocol/expertTeamTypes";

export {
  ALLOWED_ADVISOR_MODEL_IDS,
  COLLABORATION_MODES,
  collabModeToSwarmMode,
  collabModeToTeamMode,
  isAllowedAdvisorModelId,
  normalizeCollabMode,
  type AllowedAdvisorModelId,
};

export type CollabMode = CollaborationMode;

export type AdvisorModelOption = {
  id: string;
  label: string;
  engine: string;
};

export type CollaborationSession = {
  mode: CollabMode;
  advisorModel: string | null;
  configVersion: string;
  source: "session" | "default";
};

export type CollaborationConfigDoc = {
  engineOptions?: import("./modelPreferences").SessionEngineOptions;
  rev: number;
  defaultMode: CollabMode;
  defaultAdvisorModel: string | null;
  session: CollaborationSession;
  advisorModels?: AdvisorModelOption[];
  advisorUnavailableReason?: string;
  advisorConsultParents?: string[];
  advisorConsultParentReason?: string;
  advisorConsultAllowed?: boolean;
  parentEngine?: string;
};

export type CollabUiState = {
  rev: number;
  mode: CollabMode;
  advisorModel: string | null;
  configVersion: string;
  source: "session" | "default";
  advisorModels: AdvisorModelOption[];
  /** False for an initial/omitted catalog or a successful response reporting catalog-read failure. */
  advisorCatalogResolved?: boolean;
  advisorUnavailableReason?: string;
  advisorConsultParents: string[];
  advisorConsultParentReason?: string;
  advisorConsultAllowed?: boolean;
  parentEngine?: string;
};

export const EMPTY_COLLAB_UI: CollabUiState = {
  rev: 0,
  mode: "solo",
  advisorModel: null,
  configVersion: "",
  source: "default",
  advisorModels: [],
  advisorCatalogResolved: false,
  advisorConsultParents: [],
};

/** 父引擎不支持顾问时的默认说明。服务端若返回 advisorConsultParentReason 则优先生效。 */
export const ADVISOR_PARENT_BLOCK_REASON =
  "这个会话暂时不能开顾问。主模型不会被换掉。";

export const ADVISOR_ENABLED_HINT = "主模型不变，只多一个出主意的顾问";

export const ADVISOR_UNAVAILABLE_REASON = "暂时没有可用的顾问型号，不会自动改成别的。";

export const SWARM_UNSUPPORTED_REASON =
  "当前模型暂不支持蜂群，请选择列表中有蜂群图标的模型";

export const LEGACY_EXPERT_ADVISOR_UPGRADE_NOTICE =
  "当前运行环境正在升级，非默认专家的顾问模式将在本轮对话结束后自动生效";

const LEGACY_REQ_ID_SUFFIX_RE = /（追踪号\s+[^）]+）$/;

function legacyCollabApiErrorText(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { status?: unknown; body?: unknown; message?: unknown };
  if (e.status !== 400) return null;
  const body = e.body as { error?: unknown } | null | undefined;
  if (typeof body?.error === "string") return body.error.trim();
  if (body?.error && typeof body.error === "object") {
    const nested = (body.error as { message?: unknown }).message;
    if (typeof nested === "string") return nested.trim();
  }
  if (typeof e.message === "string") {
    return e.message.replace(LEGACY_REQ_ID_SUFFIX_RE, "").trim();
  }
  return null;
}

/**
 * Rolling-upgrade skew detection: host frontend (OCV5-1053+) talking to a live container
 * gateway still pinned to a pre-OCV5-1053 release (deferred recycle during active turns).
 */
export function isLegacySwarmModeUnsupportedError(err: unknown): boolean {
  const text = legacyCollabApiErrorText(err);
  return text !== null && /^mode must be solo\|advisor\|team$/i.test(text);
}

export function isLegacyMainOnlyCollabError(err: unknown): boolean {
  const text = legacyCollabApiErrorText(err);
  return text !== null && /^collaboration config is main-only$/i.test(text);
}

export function isCollabMode(value: unknown): value is CollabMode {
  return isCollaborationMode(value);
}

export function isTopLevelCollabAgent(agentId: string): boolean {
  const id = agentId.trim();
  return Boolean(id) && id !== ADVISOR_AGENT_ID && id !== HIDDEN_REVIEWER_AGENT_ID;
}

/**
 * 过滤并按协议白名单顺序排列顾问模型（仅展示三强模型）。
 * 滚动升级过渡期即使旧网关返回多余型号，前端也只展示白名单内的型号。
 */
export function filterAllowedAdvisorModels(
  models: readonly AdvisorModelOption[] | undefined,
): AdvisorModelOption[] {
  if (!Array.isArray(models) || models.length === 0) return [];
  const byId = new Map<AllowedAdvisorModelId, AdvisorModelOption>();
  for (const row of models) {
    const id = typeof row?.id === "string" ? row.id.trim() : "";
    if (!isAllowedAdvisorModelId(id) || byId.has(id)) continue;
    byId.set(id, { ...row, id });
  }
  const ordered: AdvisorModelOption[] = [];
  for (const allowedId of ALLOWED_ADVISOR_MODEL_IDS) {
    const matched = byId.get(allowedId);
    if (matched) ordered.push(matched);
  }
  return ordered;
}

export function docToUiState(doc: CollaborationConfigDoc): CollabUiState {
  const mode: CollabMode = isCollaborationMode(doc.session.mode) ? doc.session.mode : "solo";
  return {
    rev: doc.rev,
    mode,
    advisorModel: mode === "advisor" ? doc.session.advisorModel : null,
    configVersion: doc.session.configVersion,
    source: doc.session.source,
    advisorModels: filterAllowedAdvisorModels(doc.advisorModels),
    advisorCatalogResolved: Array.isArray(doc.advisorModels) && !/^catalog unavailable(?::|$)/i.test(doc.advisorUnavailableReason ?? ""),
    advisorUnavailableReason: doc.advisorUnavailableReason,
    advisorConsultParents: Array.isArray(doc.advisorConsultParents) ? doc.advisorConsultParents : [],
    advisorConsultParentReason: doc.advisorConsultParentReason,
    advisorConsultAllowed: doc.advisorConsultAllowed,
    parentEngine: doc.parentEngine,
  };
}

/**
 * A failed collaboration-config save must never lock the user out of solo/team/swarm.
 * Those modes travel per turn on the send frame and need no server-side configVersion,
 * so the user's pick stays; only advisor depends on the saved config and rolls back.
 */
export function keepCollabChoiceOnSaveFailure(mode: CollabMode): boolean {
  return mode !== "advisor";
}

/** Ignore in-flight GET/PUT that started before a newer user action or session switch. */
export function isStaleCollabEpoch(started: number, current: number): boolean {
  return started !== current;
}

export function recommendedAdvisorModel(state: CollabUiState): string | null {
  const listed = state.advisorModels;
  if (listed.length === 0) return null;
  const preferred = listed.find((row) => row.id === "gpt-6.3-astra");
  return (preferred ?? listed[0]).id;
}

/** PUT body: asDefault is included only when explicitly true; omitting sessionId is only for default writes. */
export function collaborationPutBody(input: {
  sessionId?: string;
  mode: CollabMode;
  advisorModel?: string | null;
  expectedRev?: number;
  asDefault?: boolean;
}): {
  sessionId?: string;
  mode: CollabMode;
  advisorModel?: string | null;
  expectedRev?: number;
  asDefault?: true;
} {
  const body: {
    sessionId?: string;
    mode: CollabMode;
    advisorModel?: string | null;
    expectedRev?: number;
    asDefault?: true;
  } = { mode: input.mode };
  if (input.sessionId) body.sessionId = input.sessionId;
  if (input.mode === "advisor" || input.advisorModel !== undefined) {
    body.advisorModel = input.advisorModel ?? null;
  }
  if (typeof input.expectedRev === "number") body.expectedRev = input.expectedRev;
  if (input.asDefault === true) body.asDefault = true;
  return body;
}

/** Current selected model engine wins over a stale GET allowed=false. Unknown engine stays fail-closed when parents are known. */
export function advisorParentCapabilityAllowed(input: {
  parentEngine?: string | null
  advisorConsultParents?: readonly string[]
  advisorConsultAllowed?: boolean
}): boolean {
  const parents = input.advisorConsultParents ?? []
  const engine = (input.parentEngine ?? "").trim()
  if (parents.length > 0) return Boolean(engine && parents.includes(engine))
  if (input.advisorConsultAllowed === false) return false
  return true
}

export function sendCollabFields(input: {
  agentId: string;
  mode: CollabMode;
  advisorModel: string | null;
  configVersion: string;
  advisorUnavailableReason?: string;
  parentEngine?: string | null;
  advisorConsultParents?: readonly string[];
  advisorConsultAllowed?: boolean;
  advisorConsultParentReason?: string;
  expertTeam?: (Pick<
    ExpertTeamPayload,
    "id" | "name" | "collabMode" | "systemHint" | "playbookId" | "executionMode"
  > & { memberSlugs: readonly string[]; leadAgentId?: string }) | null;
  swarmSupported?: boolean;
}): {
  teamMode: boolean;
  swarmMode?: boolean;
  collabMode: CollabMode;
  advisorModel?: string;
  collabConfigVersion?: string;
  expertTeam?: ExpertTeamPayload;
  blockedReason?: string;
  swarmFallbackToSolo?: boolean;
} {
  if (input.expertTeam && isTopLevelCollabAgent(input.agentId)) {
    const safeTeam = sanitizeExpertTeamPayload({
      id: input.expertTeam.id,
      name: input.expertTeam.name,
      leadAgentId: input.agentId || input.expertTeam.leadAgentId,
      memberSlugs: input.expertTeam.memberSlugs,
      collabMode: input.expertTeam.collabMode,
      systemHint: input.expertTeam.systemHint,
      ...(input.expertTeam.playbookId ? { playbookId: input.expertTeam.playbookId } : {}),
      ...(input.expertTeam.executionMode
        ? { executionMode: input.expertTeam.executionMode }
        : {}),
    });
    if (safeTeam) {
      const useNativeSwarm =
        safeTeam.collabMode === "swarm" && input.swarmSupported === true;
      if (useNativeSwarm) {
        return {
          teamMode: false,
          swarmMode: true,
          collabMode: "swarm",
          expertTeam: safeTeam,
        };
      }
      // Active expert team explicitly runs real team collaboration (or falls back from
      // swarm to team on non-Antigravity models), scoped to the turn without mutating global prefs.
      return { teamMode: true, collabMode: "team", expertTeam: safeTeam };
    }
  }
  const mode: CollabMode =
    isTopLevelCollabAgent(input.agentId) && isCollaborationMode(input.mode) ? input.mode : "solo";
  if (mode === "swarm") {
    if (input.swarmSupported === false) {
      return {
        teamMode: false,
        swarmMode: false,
        collabMode: "solo",
        swarmFallbackToSolo: true,
      };
    }
    return { teamMode: false, swarmMode: true, collabMode: "swarm" };
  }
  if (mode !== "advisor") {
    return { teamMode: collabModeToTeamMode(mode), collabMode: mode };
  }
  const parentReason = input.advisorConsultParentReason || ADVISOR_PARENT_BLOCK_REASON;
  if (
    !advisorParentCapabilityAllowed({
      parentEngine: input.parentEngine,
      advisorConsultParents: input.advisorConsultParents,
      advisorConsultAllowed: input.advisorConsultAllowed,
    })
  ) {
    return { teamMode: false, collabMode: "advisor", blockedReason: parentReason };
  }
  if (input.advisorUnavailableReason) {
    return {
      teamMode: false,
      collabMode: "advisor",
      blockedReason: input.advisorUnavailableReason,
    };
  }
  const model = (input.advisorModel ?? "").trim();
  const version = (input.configVersion ?? "").trim();
  if (!model || !version) {
    return {
      teamMode: false,
      collabMode: "advisor",
      blockedReason: "顾问配置尚未从服务端同步，请重新选择协作方式后再发送",
    };
  }
  return {
    teamMode: false,
    collabMode: "advisor",
    advisorModel: model,
    collabConfigVersion: version,
  };
}


/** Only a resolved empty catalog proves that the former advisor cannot run. */
export function continuePrimaryWithoutAdvisor(state: CollabUiState): boolean {
  return state.mode === "advisor" && state.advisorCatalogResolved === true && state.advisorModels.length === 0;
}

/** Refresh availability, never inherit another endpoint's new team or advisor choice. */
export function refreshOriginalAdvisorForSend(original: CollabUiState, doc: CollaborationConfigDoc, parentEngine?: string): {
  state: CollabUiState; continueSolo: boolean;
} {
  const fresh = docToUiState(doc);
  const originalAdvisor = original.advisorModel;
  const restored = original.mode === "advisor" && fresh.mode === "advisor" && !!originalAdvisor && fresh.advisorModel === originalAdvisor
    && !!fresh.configVersion && !fresh.advisorUnavailableReason
    && fresh.advisorModels.some((row) => row.id === originalAdvisor)
    && advisorParentCapabilityAllowed({ ...fresh, parentEngine: parentEngine ?? fresh.parentEngine });
  if (restored) return { state: fresh, continueSolo: false };
  const state = { ...fresh, mode: original.mode, advisorModel: originalAdvisor, configVersion: "" };
  return {
    state,
    continueSolo: continuePrimaryWithoutAdvisor(original)
      || continuePrimaryWithoutAdvisor({ ...fresh, mode: original.mode }),
  };
}
