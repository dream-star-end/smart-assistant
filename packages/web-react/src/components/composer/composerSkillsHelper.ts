import { api, fetchJsonWithCredentials } from "../../lib/api";
import type { resolveSkillCatalogMeta as ResolveSkillCatalogMetaFn } from "../../lib/skillCatalogMeta";
import type { AuthSession, SkillSummary } from "../../lib/types";

let cachedResolveSkillCatalogMeta: typeof ResolveSkillCatalogMetaFn | null = null;
async function ensureSkillCatalogMeta(): Promise<void> {
  if (cachedResolveSkillCatalogMeta) return;
  try {
    const mod = await import("../../lib/skillCatalogMeta");
    cachedResolveSkillCatalogMeta = mod.resolveSkillCatalogMeta;
  } catch {
    // Fail-soft: fall back to skillDisplayTitle/description
  }
}
import { skillDisplayTitle } from "../manage/skillDisplay";

export type ComposerSkillAuthInput = AuthSession | Record<string, string> | null | undefined;

export const SKILLS_CATALOG_CHANGED_EVENT = "openclaude:skills-changed";

export function notifySkillsCatalogChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(SKILLS_CATALOG_CHANGED_EVENT));
  } catch {
    // Ignore environments without CustomEvent dispatch support
  }
}

export function subscribeSkillsCatalogChanged(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => listener();
  window.addEventListener(SKILLS_CATALOG_CHANGED_EVENT, handler);
  return () => {
    window.removeEventListener(SKILLS_CATALOG_CHANGED_EVENT, handler);
  };
}

function isAuthSession(auth: ComposerSkillAuthInput): auth is AuthSession {
  return (
    typeof auth === "object" &&
    auth !== null &&
    "snapshot" in auth &&
    typeof (auth as AuthSession).snapshot === "function"
  );
}

/**
 * 技能是否在当前工作区处于启用态：
 * - `agentIds === undefined`（新安装或旧数据）按默认 `["main"]` 视为启用；
 * - 显式 `agentIds: []` 表示用户已停用，不参与 `/` 联想与 `+` 菜单启用列表。
 */
export function isSkillEnabledForComposer(skill: Pick<SkillSummary, "agentIds">): boolean {
  if (skill.agentIds === undefined) return true;
  return skill.agentIds.some((id) => String(id || "").trim().length > 0);
}

export interface ComposerSkillDisplayItem {
  skill: SkillSummary;
  slug: string;
  title: string;
  summary: string;
}

export function formatComposerSkillDisplay(skill: SkillSummary): ComposerSkillDisplayItem {
  const meta = cachedResolveSkillCatalogMeta
    ? cachedResolveSkillCatalogMeta({
        slug: skill.name,
        name: skill.name,
        description: skill.description,
        tags: skill.tags,
      })
    : null;
  const display = skillDisplayTitle(skill);
  const title = meta?.matchedCatalog ? meta.displayName : display.title || skill.name;
  const rawSummary =
    (skill.description && !meta?.matchedCatalog ? display.rest || skill.description : null) ||
    meta?.summary ||
    skill.description ||
    "";
  const summary = rawSummary.trim() === title.trim() ? "" : rawSummary.trim();
  return {
    skill,
    slug: skill.name,
    title,
    summary,
  };
}

export function filterComposerSkills(
  skills: readonly SkillSummary[],
  rawQuery: string,
  opts?: { onlyEnabled?: boolean },
): ComposerSkillDisplayItem[] {
  const normalized = rawQuery.trim().replace(/^\/+/, "").toLowerCase();
  const base = opts?.onlyEnabled ? skills.filter((s) => isSkillEnabledForComposer(s)) : skills;
  const items = base.map((skill) => formatComposerSkillDisplay(skill));
  if (!normalized) return items;

  const scored: Array<{ item: ComposerSkillDisplayItem; score: number }> = [];
  for (const item of items) {
    const slugLower = item.slug.toLowerCase();
    const titleLower = item.title.toLowerCase();
    const summaryLower = item.summary.toLowerCase();
    const descLower = (item.skill.description ?? "").toLowerCase();
    const tagsLower = (item.skill.tags ?? []).map((t) => t.toLowerCase());

    let score = 0;
    if (slugLower === normalized || titleLower === normalized) {
      score = 100;
    } else if (slugLower.startsWith(normalized)) {
      score = 80;
    } else if (titleLower.startsWith(normalized)) {
      score = 70;
    } else if (slugLower.includes(normalized)) {
      score = 50;
    } else if (titleLower.includes(normalized)) {
      score = 45;
    } else if (tagsLower.some((t) => t.includes(normalized))) {
      score = 30;
    } else if (summaryLower.includes(normalized) || descLower.includes(normalized)) {
      score = 20;
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.item.title.localeCompare(b.item.title, "zh-CN") ||
      a.item.slug.localeCompare(b.item.slug),
  );
  return scored.map((entry) => entry.item);
}

export async function fetchComposerSkillsWithAuth(
  auth: ComposerSkillAuthInput,
): Promise<SkillSummary[]> {
  const [, skills] = await Promise.all([
    ensureSkillCatalogMeta(),
    (async () => {
      if (isAuthSession(auth)) {
        return api.listSkills(auth);
      }
      const headers = auth && typeof auth === "object" ? auth : undefined;
      const data = await fetchJsonWithCredentials<{ skills?: SkillSummary[] }>("/api/skills", headers);
      return Array.isArray(data?.skills) ? data.skills : [];
    })(),
  ]);
  return skills;
}

/**
 * 卸载/安装/升级市场技能后强制触发容器 Gateway 立即同步 `hub` 目录（绕过 5s TTL 缓存），
 * 确保卸载后的技能不再残留在容器磁盘中。失败静默降级，不阻断上层 `refreshData()`。
 */
export async function syncContainerHubSkills(auth: AuthSession): Promise<void> {
  const token = auth.snapshot().token;
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  try {
    await fetchJsonWithCredentials<{ skills?: SkillSummary[] }>("/api/skills?sync=1", headers);
  } catch {
    // Fail-soft: caller will still invoke refreshData() / api.listSkills(auth)
  }
}
