import type { CodexNativeSkill } from "@openclaude/protocol";
import {
  getSkillFeaturedWeight,
  marketplaceCardToMetaInput,
  resolveSkillCatalogMeta,
  type SkillMetaInput,
  type SkillStoreCategory,
} from "../../lib/skillCatalogMeta";
import type { MarketplaceCard, MarketplaceInstalled, SkillSummary } from "../../lib/types";
import { normalizeAgentScope } from "../AgentScopePicker";
import { resolveMarketplaceSkillLifecycle } from "./SkillDetailModal";
import { skillDisplayTitle } from "../../lib/skillDisplay";

export type MineSkillFilter = "all" | "created" | "hub" | "disabled" | "published";

export type SkillStoreFilter = SkillStoreCategory | "community";

export interface StoreSkillItem {
  id: string;
  slug: string;
  displayName: string;
  summary: string;
  category: SkillStoreCategory;
  tags: string[];
  version?: string;
  metaInput: SkillMetaInput;
  localSkill: SkillSummary | null;
  personalSkill?: CodexNativeSkill;
  marketplaceCard: MarketplaceCard | null;
  installedRecord: MarketplaceInstalled | null;
  installed: boolean;
  enabled: boolean;
  writable: boolean;
  isHub: boolean;
  isCommunity: boolean;
  isMine: boolean;
  hasUpdate: boolean;
  latestVersion: string | null;
  latestVersionId: string | null;
  listingState: string;
  isRevoked: boolean;
  isUnlisted: boolean;
  isRemovedFromStore: boolean;
  featuredScore: number;
}

export function buildUnifiedCatalog(
  localSkills: readonly SkillSummary[],
  marketplaceCards: readonly MarketplaceCard[],
  installedList: readonly MarketplaceInstalled[],
  optimisticInstalled: Readonly<Record<string, boolean>>,
  optimisticEnabled: Readonly<Record<string, boolean>>,
  personalSkills: readonly CodexNativeSkill[] = [],
): StoreSkillItem[] {
  const installedMap = new Map<string, MarketplaceInstalled>();
  for (const inst of installedList) {
    if (inst.kind === "skill" || inst.artifactKind === "skill") {
      installedMap.set(inst.slug.toLowerCase(), inst);
    }
  }

  const marketMap = new Map<string, MarketplaceCard>();
  for (const card of marketplaceCards) {
    if (card.kind === "skill" || card.artifactKind === "skill") {
      marketMap.set(card.slug.toLowerCase(), card);
    }
  }

  const merged = new Map<string, StoreSkillItem>();

  // 1. 先合并本地可用技能（含自建、平台与已安装 hub 技能）
  for (const sk of localSkills) {
    const key = sk.name.toLowerCase();
    const card = marketMap.get(key) ?? null;
    const inst = installedMap.get(key) ?? null;
    const isHub = sk.layer === "hub" || Boolean(inst);
    const metaInput: SkillMetaInput = {
      slug: card?.slug ?? sk.name,
      name: sk.name,
      description: sk.description ?? card?.description,
      tags: Array.from(new Set([...(sk.tags ?? []), ...(card?.tags ?? [])])),
      category: card?.category ?? null,
      useCases: card?.useCases ?? null,
    };
    const meta = resolveSkillCatalogMeta(metaInput);
    const display = skillDisplayTitle(sk);
    const displayName = meta.matchedCatalog
      ? meta.displayName
      : card?.name || display.title || sk.name;
    const summary =
      (sk.description && !meta.matchedCatalog ? display.rest || sk.description : null) ||
      (card?.description && !meta.matchedCatalog ? card.description : null) ||
      meta.summary ||
      sk.description ||
      "";
    const baseInstalled = optimisticInstalled[key] ?? true;
    const baseEnabled =
      optimisticEnabled[key] ?? (baseInstalled && normalizeAgentScope(sk.agentIds).length > 0);
    const lifecycle = resolveMarketplaceSkillLifecycle(inst);

    merged.set(key, {
      id: key,
      slug: sk.name,
      displayName,
      summary,
      category: meta.category,
      tags: metaInput.tags ?? [],
      version: inst?.version ?? sk.version,
      metaInput,
      localSkill: sk,
      marketplaceCard: card,
      installedRecord: inst,
      installed: baseInstalled,
      enabled: baseEnabled,
      writable: sk.writable === true,
      isHub,
      isCommunity: Boolean(card && !card.official),
      isMine: true,
      hasUpdate: baseInstalled && lifecycle.hasUpdate,
      latestVersion: lifecycle.latestVersion,
      latestVersionId: lifecycle.latestVersionId,
      listingState: lifecycle.listingState,
      isRevoked: baseInstalled && lifecycle.isRevoked,
      isUnlisted: baseInstalled && lifecycle.isUnlisted,
      isRemovedFromStore: baseInstalled && lifecycle.isRemovedFromStore,
      featuredScore: getSkillFeaturedWeight({
        ...metaInput,
        featuredRank: card?.featuredRank,
        useCount30d: sk.useCount30d ?? card?.usage30d,
        users30d: card?.users30d,
        installCount: card?.installCount,
        official: card?.official,
      }),
    });
  }

  // 已有的本地/市场安装保留原管理方式；独立技能不再生成同名安装入口。
  // 插件附带技能随包管理，不能在这里作为独立技能再装一次。
  for (const skill of personalSkills) {
    const key = skill.name.toLowerCase();
    if (skill.scope === "plugin" || merged.has(key) || installedMap.has(key)) continue;
    const metaInput = { slug: skill.name, name: skill.name, description: skill.description };
    const meta = resolveSkillCatalogMeta(metaInput);
    merged.set(key, {
      ...resolveMarketplaceSkillLifecycle(),
      id: `personal:${skill.id}`,
      slug: skill.name,
      displayName: meta.displayName,
      summary: skill.description || meta.summary,
      category: meta.category,
      tags: [],
      metaInput,
      personalSkill: skill,
      localSkill: null,
      marketplaceCard: null,
      installedRecord: null,
      installed: true,
      enabled: skill.enabled,
      writable: false,
      isHub: false,
      isCommunity: false,
      isMine: true,
      featuredScore: meta.featuredWeight,
    });
  }

  // 2. 补充社区市场中尚未在本地列表出现的技能（自动去重）
  for (const card of marketplaceCards) {
    if (card.kind !== "skill" && card.artifactKind !== "skill") continue;
    const key = card.slug.toLowerCase();
    if (merged.has(key)) continue;
    const inst = installedMap.get(key) ?? null;
    const metaInput = marketplaceCardToMetaInput(card);
    const meta = resolveSkillCatalogMeta(metaInput);
    const installed = optimisticInstalled[key] ?? Boolean(inst);
    const enabled =
      optimisticEnabled[key] ?? (installed && normalizeAgentScope(inst?.agentIds).length > 0);
    const lifecycle = resolveMarketplaceSkillLifecycle(inst);

    merged.set(key, {
      id: key,
      slug: card.slug,
      displayName: card.name || meta.displayName,
      summary: card.description || meta.summary,
      category: meta.category,
      tags: card.tags ?? [],
      version: inst?.version,
      metaInput,
      localSkill: null,
      marketplaceCard: card,
      installedRecord: inst,
      installed,
      enabled,
      writable: false,
      isHub: true,
      isCommunity: !card.official,
      isMine: installed,
      hasUpdate: installed && lifecycle.hasUpdate,
      latestVersion: lifecycle.latestVersion,
      latestVersionId: lifecycle.latestVersionId,
      listingState: lifecycle.listingState,
      isRevoked: installed && lifecycle.isRevoked,
      isUnlisted: installed && lifecycle.isUnlisted,
      isRemovedFromStore: installed && lifecycle.isRemovedFromStore,
      featuredScore: getSkillFeaturedWeight({
        ...metaInput,
        featuredRank: card.featuredRank,
        useCount30d: card.usage30d,
        users30d: card.users30d,
        installCount: card.installCount,
        official: card.official,
      }),
    });
  }

  // 3. 补充已安装但已下架/撤销（不在推荐流或本地目录中）的市场技能，确保用户在「我的技能」中可见警示并卸载
  for (const inst of installedMap.values()) {
    const key = inst.slug.toLowerCase();
    if (merged.has(key)) continue;
    const metaInput: SkillMetaInput = {
      slug: inst.slug,
      name: inst.name || inst.slug,
      description: "",
      tags: [],
    };
    const meta = resolveSkillCatalogMeta(metaInput);
    const installed = optimisticInstalled[key] ?? true;
    const enabled =
      optimisticEnabled[key] ?? (installed && normalizeAgentScope(inst.agentIds).length > 0);
    const lifecycle = resolveMarketplaceSkillLifecycle(inst);

    merged.set(key, {
      id: key,
      slug: inst.slug,
      displayName: inst.name || meta.displayName || inst.slug,
      summary: lifecycle.isRevoked
        ? "该市场技能已被管理员撤销，建议立即卸载。"
        : lifecycle.isUnlisted
          ? "该市场技能已被作者下架，不再提供更新。"
          : meta.summary,
      category: meta.category,
      tags: [],
      version: inst.version,
      metaInput,
      localSkill: null,
      marketplaceCard: null,
      installedRecord: inst,
      installed,
      enabled,
      writable: false,
      isHub: true,
      isCommunity: true,
      isMine: installed,
      hasUpdate: installed && lifecycle.hasUpdate,
      latestVersion: lifecycle.latestVersion,
      latestVersionId: lifecycle.latestVersionId,
      listingState: lifecycle.listingState,
      isRevoked: installed && lifecycle.isRevoked,
      isUnlisted: installed && lifecycle.isUnlisted,
      isRemovedFromStore: installed && lifecycle.isRemovedFromStore,
      featuredScore: getSkillFeaturedWeight(metaInput),
    });
  }

  return [...merged.values()].sort(
    (a, b) =>
      b.featuredScore - a.featuredScore || a.displayName.localeCompare(b.displayName, "zh-CN"),
  );
}

/** 构造传入 SkillDetailModal 的标准 SkillSummary（兼容社区未安装技能）。 */
export function toDetailSkillSummary(item: StoreSkillItem): SkillSummary {
  if (item.localSkill) {
    return item.localSkill;
  }
  return {
    name: item.slug,
    description: item.summary,
    version: item.version,
    tags: item.tags,
    layer: item.isHub ? "hub" : "shared",
    writable: item.writable,
    agentIds:
      item.installedRecord?.agentIds !== undefined
        ? item.installedRecord.agentIds
        : item.enabled
          ? ["main"]
          : [],
  };
}
