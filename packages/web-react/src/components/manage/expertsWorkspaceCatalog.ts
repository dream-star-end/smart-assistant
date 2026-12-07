import { type Agent, MAIN_AGENT, agentFromApiRow } from "../../lib/agents";
import {
  type ExpertTeamPreset,
  normalizeExpertCategory,
  resolveExpertMeta,
} from "../../lib/expertCatalog";
import { type LocalAgentRecord, localPrivateAgentToAgent } from "../../lib/expertLocalApi";
import type {
  MarketplaceCard,
  MarketplaceInstalled,
  MarketplaceMyAgent,
} from "../../lib/types";
import type { ExpertStoreItem } from "./ExpertDetailView";

export interface LocalInstallState {
  ready: boolean;
  needsAuthorization: readonly string[];
}

export const QUICK_CHAT_BTN_CLASS =
  "expert-quick-chat-btn ml-auto inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-full border border-border bg-hover px-2.5 text-caption font-medium leading-none text-fg transition-[transform,background-color,border-color,color] duration-150 hover:enabled:border-fg hover:enabled:bg-fg hover:enabled:text-bg active:enabled:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-55 data-[loading=true]:disabled:cursor-wait data-[active=true]:border-accent/25 data-[active=true]:bg-accent-soft data-[active=true]:text-accent data-[active=true]:hover:enabled:border-accent data-[active=true]:hover:enabled:bg-accent data-[active=true]:hover:enabled:text-accent-fg [@media(hover:none)]:min-h-8 [@media(hover:none)]:px-3";

export function mergeMarketCards(
  prev: readonly MarketplaceCard[],
  incoming: readonly MarketplaceCard[],
): MarketplaceCard[] {
  const seen = new Set(prev.map((c) => c.slug));
  const merged = [...prev];
  for (const card of incoming) {
    if (!seen.has(card.slug)) {
      seen.add(card.slug);
      merged.push(card);
    }
  }
  return merged;
}

export function hasMoreFromSearchResponse(
  res: { results?: readonly MarketplaceCard[]; hasMore?: boolean },
  pageSize: number,
): boolean {
  if (typeof res.hasMore === "boolean") return res.hasMore;
  return (res.results?.length ?? 0) >= pageSize;
}

export function buildExpertStoreItems(args: {
  myAgents: readonly MarketplaceMyAgent[];
  myAgentsLoaded: boolean;
  privateAgents: readonly LocalAgentRecord[];
  installedRows: readonly MarketplaceInstalled[];
  marketCards: readonly MarketplaceCard[];
  knownAgents: readonly Agent[];
  locallyInstalled: ReadonlyMap<string, LocalInstallState>;
}): ExpertStoreItem[] {
  const {
    myAgents,
    myAgentsLoaded,
    privateAgents,
    installedRows,
    marketCards,
    knownAgents,
    locallyInstalled,
  } = args;

  const myBySlug = new Map<string, MarketplaceMyAgent>();
  for (const row of myAgents) {
    const key = (row.slug || row.id || "").trim();
    if (key) myBySlug.set(key, row);
  }

  const privateBySlug = new Map<string, LocalAgentRecord>();
  for (const row of privateAgents) {
    if (row.source !== "private") continue;
    const key = row.id.trim();
    if (key) privateBySlug.set(key, row);
  }

  const installedBySlug = new Map<string, MarketplaceInstalled>();
  for (const row of installedRows) {
    if (row.kind !== "agent") continue;
    const key = row.slug.trim();
    if (key) installedBySlug.set(key, row);
  }

  const knownBySlug = new Map<string, Agent>();
  for (const agent of knownAgents) {
    const key = agent.id.trim();
    if (key) knownBySlug.set(key, agent);
  }

  const marketBySlug = new Map<string, MarketplaceCard>();
  for (const card of marketCards) {
    if (card.kind !== "agent") continue;
    const key = card.slug.trim();
    if (!key) continue;
    // Platform presets gated off by backend (absent from authoritative myAgents)
    // must not sneak back in through generic marketplace search results.
    if (card.preset && myAgentsLoaded && !myBySlug.has(key)) continue;
    marketBySlug.set(key, card);
  }

  const orderedSlugs: string[] = [];
  const seen = new Set<string>();
  const pushSlug = (slug: string) => {
    const normalized = slug.trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    orderedSlugs.push(normalized);
  };

  // Authoritative sources only — NEVER fabricate installed experts from EXPERT_CATALOG.
  for (const row of myAgents) pushSlug(row.slug || row.id);
  for (const row of privateAgents) {
    if (row.source === "private") pushSlug(row.id);
  }
  if (!myAgentsLoaded) {
    for (const agent of knownAgents) pushSlug(agent.id);
  }
  for (const [slug] of marketBySlug) {
    pushSlug(slug);
  }

  return orderedSlugs.map((slug) => {
    const myRow = myBySlug.get(slug);
    const privateRow = privateBySlug.get(slug);
    const installedRow = installedBySlug.get(slug);
    const knownRow = myAgentsLoaded ? undefined : knownBySlug.get(slug);
    const marketRow = marketBySlug.get(slug);
    const isPrivate = Boolean(privateRow && !myRow && slug !== "main");

    const rawTags = marketRow?.tags?.filter((t) => Boolean(t.trim())) ?? [];
    const rawUseCases = marketRow?.useCases?.filter((u) => Boolean(u.trim())) ?? [];
    const fallbackCapabilities = isPrivate
      ? ["个人私用", "定制人设"]
      : rawTags.length > 0
        ? rawTags.slice(0, 4)
        : rawUseCases.slice(0, 3);

    const authoritativeName =
      myRow?.name || privateRow?.displayName || knownRow?.name || marketRow?.name;
    const authoritativeDescription =
      myRow?.description ||
      privateRow?.description ||
      knownRow?.description ||
      marketRow?.description;

    const meta = resolveExpertMeta(slug, {
      displayName: authoritativeName,
      nickname: isPrivate ? "私用专家" : undefined,
      description: authoritativeDescription,
      category: marketRow?.category
        ? normalizeExpertCategory(marketRow.category)
        : knownRow?.category
          ? normalizeExpertCategory(knownRow.category)
          : undefined,
      capabilities: fallbackCapabilities.length > 0 ? fallbackCapabilities : undefined,
      samplePrompts: knownRow?.starters?.length ? knownRow.starters : undefined,
    });

    const localInstall = locallyInstalled.get(slug);
    const isDefault = slug === "main" || Boolean(myRow?.isDefault || knownRow?.isDefault);
    const preset = Boolean(
      !isPrivate && (myRow?.preset || knownRow?.preset || marketRow?.preset),
    );
    const installed = Boolean(
      isDefault ||
        isPrivate ||
        preset ||
        myRow?.installed ||
        Boolean(installedRow) ||
        knownRow?.installed ||
        Boolean(localInstall),
    );
    const ready = isPrivate
      ? true
      : (myRow?.capabilityReadiness?.ready ??
        installedRow?.capabilityReadiness?.ready ??
        knownRow?.ready ??
        localInstall?.ready ??
        true);
    const needsAuthorization = isPrivate
      ? []
      : (myRow?.capabilityReadiness?.needsAuthorization ??
        installedRow?.capabilityReadiness?.needsAuthorization ??
        knownRow?.needsAuthorization ??
        localInstall?.needsAuthorization ??
        []);

    // Keep displayName strictly aligned with authoritative backend / AgentPicker naming.
    const displayName = authoritativeName?.trim() || meta.displayName;
    const description = authoritativeDescription?.trim() || meta.description;
    const source: ExpertStoreItem["source"] = isDefault
      ? "default"
      : isPrivate
        ? "private"
        : preset
          ? "preset"
          : "marketplace";

    const version = installedRow?.version ?? null;
    const latestVersion = installedRow?.latestVersion ?? null;
    const latestVersionId = installedRow?.latestVersionId ?? null;
    const hasUpdate = Boolean(
      installed &&
        !isPrivate &&
        !isDefault &&
        latestVersionId &&
        installedRow?.versionId &&
        latestVersionId !== installedRow.versionId &&
        latestVersion &&
        latestVersion !== version,
    );

    const baseAgent: Agent = isDefault
      ? MAIN_AGENT
      : isPrivate && privateRow
        ? {
            ...localPrivateAgentToAgent(privateRow),
            name: displayName,
            description,
            starters: [...meta.samplePrompts],
          }
        : knownRow
          ? {
              ...knownRow,
              name: displayName,
              description,
              installed,
              preset,
              ready,
              needsAuthorization: [...needsAuthorization],
              starters: knownRow.starters?.length ? knownRow.starters : [...meta.samplePrompts],
            }
          : {
              ...agentFromApiRow({
                id: slug,
                name: displayName,
                description,
                avatarEmoji: myRow?.avatarEmoji ?? null,
                installed,
                isDefault,
                preset,
                capabilityReadiness: {
                  ready,
                  needsAuthorization: [...needsAuthorization],
                },
              }),
              tagline: meta.tagline,
              category: meta.category,
              starters: [...meta.samplePrompts],
            };

    return {
      slug,
      name: displayName,
      nickname: isPrivate ? "私用专家" : meta.nickname,
      avatarUrl: isPrivate ? "" : meta.avatarUrl,
      avatarEmoji:
        privateRow?.avatarEmoji ?? myRow?.avatarEmoji ?? knownRow?.avatarEmoji ?? null,
      category: marketRow?.category
        ? normalizeExpertCategory(marketRow.category)
        : meta.category,
      tagline: isPrivate ? description : meta.tagline,
      description,
      capabilities: meta.capabilities,
      samplePrompts: meta.samplePrompts,
      installed,
      preset,
      isDefault,
      ready,
      needsAuthorization,
      fromMarketplace: Boolean(marketRow || installedRow) && !isPrivate,
      source,
      model: privateRow?.model ?? null,
      version,
      latestVersion,
      latestVersionId,
      hasUpdate,
      installCount: marketRow?.installCount,
      users30d: marketRow?.users30d,
      agent: baseAgent,
    };
  });
}

export function matchesQuery(query: string, fields: readonly (string | undefined)[]): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return fields.some((field) => Boolean(field?.toLowerCase().includes(q)));
}

export function isExpertQuickChatReady(item: ExpertStoreItem): boolean {
  return Boolean(
    item.installed && item.ready !== false && item.needsAuthorization.length === 0,
  );
}

export function isTeamQuickChatReady(
  team: ExpertTeamPreset,
  expertsBySlug: ReadonlyMap<string, ExpertStoreItem>,
): boolean {
  const leadSlug = team.memberSlugs[0] ?? "main";
  const leadItem = expertsBySlug.get(leadSlug);
  if (!leadItem) return true;
  return isExpertQuickChatReady(leadItem);
}
