import { fetchWithExecutionGuard } from './api/browserTransport'
import type { Agent } from "./agents";
import { bearerHeaders, callWithRefresh, jsonOrThrow } from "./api";
import type { AuthSession, MarketplaceCard } from "./types";

export interface MarketplaceAgentSearchPage {
  results: MarketplaceCard[];
  method?: string;
  total?: number;
  offset?: number;
  limit?: number;
  hasMore?: boolean;
}

export interface MyPublishDraftDetail {
  versionId: string;
  slug: string;
  kind: "skill" | "agent" | "connector";
  artifactKind?: "skill" | "agent" | "plugin";
  pluginType?: string | null;
  version: string;
  name: string;
  description: string;
  tags: string[];
  status: string;
  reviewNote: string | null;
  reviewSource?: string | null;
  createdAt: string;
  reviewedAt?: string | null;
  isCurrent: boolean;
  listingState: string;
  rawArtifact: string;
  rawSkillMd: string | null;
  manifest: unknown;
  rawBundle: Record<string, string> | null;
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null;
  category: string | null;
  useCases: string[];
  outcomeExamples: string[];
  humanMd: string | null;
}

export interface LocalAgentRecord {
  id: string;
  displayName?: string;
  description?: string;
  avatarEmoji?: string;
  greeting?: string;
  model?: string;
  source?: "marketplace" | "private";
  updatedAt?: string;
}

export interface CreatePrivateAgentInput {
  id: string;
  displayName: string;
  description?: string;
  avatarEmoji?: string;
  model?: string;
  personaText?: string;
}

export interface UpdatePrivateAgentInput {
  displayName?: string;
  description?: string;
  avatarEmoji?: string;
  model?: string;
  personaText?: string;
}

export interface AgentPersonaDocument {
  text: string;
  path: string;
}

const RESERVED_EXPERT_SLUGS = new Set([
  "main",
  "team-reviewer",
  "coding-assistant",
  "office-assistant",
  "research-assistant",
  "general-assistant",
]);

function shortSlugHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(36).slice(0, 6);
}

/**
 * Derive a valid agent slug (`^[a-z0-9][a-z0-9-]{0,48}$`) from a human-friendly name.
 * Non-ASCII names (e.g. Chinese titles) receive a deterministic-friendly unique `private-*` slug.
 */
export function slugifyPrivateExpertId(displayName: string, nowMs = Date.now()): string {
  const ascii = displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);

  if (ascii.length >= 2) {
    const candidate = RESERVED_EXPERT_SLUGS.has(ascii) ? `my-${ascii}` : ascii;
    return candidate.slice(0, 48).replace(/-+$/g, "");
  }

  const stamp = Math.abs(Math.floor(nowMs)).toString(36).slice(-5);
  const hash = shortSlugHash(displayName || String(nowMs));
  return `private-${stamp}-${hash}`.slice(0, 48);
}

export function localPrivateAgentToAgent(row: LocalAgentRecord): Agent {
  const displayName = row.displayName?.trim() || row.id;
  const description = row.description?.trim() || "个人私用专属专家，仅对自己可见。";
  return {
    id: row.id,
    name: displayName,
    avatarEmoji: row.avatarEmoji?.trim() || null,
    avatarUrl: null,
    grad: "from-accent to-accent-strong",
    description,
    installed: true,
    preset: false,
    isDefault: false,
    ready: true,
    needsAuthorization: [],
  };
}

export const expertLocalApi = {
  async listLocalAgents(auth: AuthSession): Promise<LocalAgentRecord[]> {
    const result = await jsonOrThrow<{ agents?: LocalAgentRecord[] } | LocalAgentRecord[]>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard("/api/agents", {
          credentials: "include",
          headers: bearerHeaders(token),
        }),
      ),
    );
    const list = Array.isArray(result) ? result : Array.isArray(result?.agents) ? result.agents : [];
    return list.filter((row): row is LocalAgentRecord => Boolean(row && typeof row.id === "string"));
  },

  async createPrivateAgent(
    auth: AuthSession,
    input: CreatePrivateAgentInput,
  ): Promise<LocalAgentRecord> {
    const result = await jsonOrThrow<{ agent?: LocalAgentRecord }>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard("/api/agents", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(token, true),
          body: JSON.stringify(input),
        }),
      ),
    );
    if (!result?.agent || typeof result.agent.id !== "string") {
      throw new Error("服务端未返回已创建的专家信息");
    }
    return result.agent;
  },

  async updatePrivateAgent(
    auth: AuthSession,
    id: string,
    input: UpdatePrivateAgentInput,
  ): Promise<LocalAgentRecord> {
    const result = await jsonOrThrow<{ agent?: LocalAgentRecord }>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(id)}`, {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(token, true),
          body: JSON.stringify(input),
        }),
      ),
    );
    if (!result?.agent || typeof result.agent.id !== "string") {
      throw new Error("服务端未返回已更新的专家信息");
    }
    return result.agent;
  },

  async deletePrivateAgent(auth: AuthSession, id: string): Promise<void> {
    const result = await jsonOrThrow<{ ok?: boolean }>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(id)}`, {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(token),
        }),
      ),
    );
    if (result?.ok === false) {
      throw new Error("删除私用专家失败");
    }
  },

  async getAgentPersona(auth: AuthSession, id: string): Promise<AgentPersonaDocument> {
    const doc = await jsonOrThrow<AgentPersonaDocument>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(id)}/persona`, {
          credentials: "include",
          headers: bearerHeaders(token),
        }),
      ),
    );
    return {
      text: typeof doc?.text === "string" ? doc.text : "",
      path: typeof doc?.path === "string" ? doc.path : "",
    };
  },

  async saveAgentPersona(auth: AuthSession, id: string, text: string): Promise<void> {
    const result = await jsonOrThrow<{ ok?: boolean }>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard(`/api/agents/${encodeURIComponent(id)}/persona`, {
          method: "PUT",
          credentials: "include",
          headers: bearerHeaders(token, true),
          body: JSON.stringify({ text }),
        }),
      ),
    );
    if (result?.ok !== true) {
      throw new Error("人设保存未确认");
    }
  },

  async searchMarketplaceAgentsPage(
    auth: AuthSession,
    params: { q: string; limit: number; offset: number },
  ): Promise<MarketplaceAgentSearchPage> {
    const queryStr = new URLSearchParams({
      q: params.q,
      kind: "agent",
      limit: String(params.limit),
      offset: String(params.offset),
    }).toString();
    const res = await jsonOrThrow<MarketplaceAgentSearchPage>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard(`/api/marketplace/search?${queryStr}`, {
          credentials: "include",
          headers: bearerHeaders(token),
        }),
      ),
    );
    return {
      results: Array.isArray(res?.results) ? res.results : [],
      method: res?.method,
      total: typeof res?.total === "number" ? res.total : undefined,
      offset: typeof res?.offset === "number" ? res.offset : params.offset,
      limit: typeof res?.limit === "number" ? res.limit : params.limit,
      hasMore: typeof res?.hasMore === "boolean" ? res.hasMore : undefined,
    };
  },

  async getMyPublishDraft(
    auth: AuthSession,
    versionId: string,
  ): Promise<MyPublishDraftDetail> {
    const res = await jsonOrThrow<{ detail?: MyPublishDraftDetail }>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard(`/api/marketplace/my-publishes/${encodeURIComponent(versionId)}`, {
          credentials: "include",
          cache: "no-store",
          headers: bearerHeaders(token),
        }),
      ),
    );
    if (!res?.detail) {
      throw new Error("未读取到该发布版本的草稿详情");
    }
    return res.detail;
  },
};
