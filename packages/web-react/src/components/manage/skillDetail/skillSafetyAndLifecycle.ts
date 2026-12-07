import { updateAvailable } from "../../../lib/marketplace";
import { type FriendlyFlag, friendlyRiskFlags } from "../../../lib/riskFlags";
import type { MarketplaceDetail, MarketplaceInstalled } from "../../../lib/types";

export interface MarketplacePrecheckCheck {
  id: string;
  passed: boolean;
  severity: "low" | "medium" | "high";
  summary: string;
}

export interface MarketplacePrecheckResult {
  passed: boolean;
  riskLevel: "low" | "medium" | "high";
  checks: MarketplacePrecheckCheck[];
  estimatedSlaHours?: number;
}

export type MarketplaceDetailWithPrecheck = MarketplaceDetail & {
  precheck?: MarketplacePrecheckResult | null;
};

export interface SkillInstallSafetySummary {
  needsConfirm: boolean;
  hasScripts: boolean;
  scriptPaths: string[];
  riskLevel: "low" | "medium" | "high";
  reasons: string[];
  friendlyFlags: FriendlyFlag[];
}

/**
 * 汇总市场技能安装前安全预检结果（precheck + rawBundle 可执行脚本 + riskFlags）。
 * 纯文本且无风险项返回 needsConfirm=false（保留一键静默直装体验）；
 * 命中风险提示或包含 scripts/ 可执行脚本时返回 needsConfirm=true，要求用户二次确认。
 */
export function evaluateSkillInstallSafety(
  detail: MarketplaceDetailWithPrecheck | null | undefined,
  hubFiles?: readonly string[],
): SkillInstallSafetySummary {
  const bundlePaths = Object.keys(detail?.rawBundle ?? {});
  const allPaths = Array.from(new Set([...bundlePaths, ...(hubFiles ?? [])]));
  const scriptPaths = allPaths.filter((p) => p.startsWith("scripts/"));
  const hasScripts = scriptPaths.length > 0;
  const flags = friendlyRiskFlags(detail?.riskFlags);
  const precheck = detail?.precheck ?? null;
  const riskyChecks = (precheck?.checks ?? []).filter(
    (c) =>
      !c.passed ||
      c.severity === "high" ||
      (c.severity === "medium" && c.id !== "metadata_completeness"),
  );
  const hasPrecheckRisk =
    precheck?.passed === false ||
    precheck?.riskLevel === "high" ||
    riskyChecks.length > 0 ||
    (precheck?.riskLevel === "medium" && (precheck.checks?.length ?? 0) === 0);

  const needsConfirm = hasScripts || hasPrecheckRisk || flags.length > 0;
  const riskLevel: "low" | "medium" | "high" =
    precheck?.passed === false ||
    precheck?.riskLevel === "high" ||
    flags.some((f) => f.tone === "danger")
      ? "high"
      : needsConfirm
        ? "medium"
        : "low";

  const reasons: string[] = [];
  const seen = new Set<string>();
  const pushReason = (msg: string) => {
    const trimmed = msg.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    reasons.push(trimmed);
  };

  if (hasScripts) {
    const preview = scriptPaths.slice(0, 3).join("、");
    const suffix = scriptPaths.length > 3 ? ` 等 ${scriptPaths.length} 个脚本` : "";
    const scriptMeta = friendlyRiskFlags([
      { code: "bundle_scripts", category: "script", severity: "warn", block: false, message: "" },
    ])[0];
    pushReason(
      `${scriptMeta?.label ?? "脚本风险"}：包含可执行脚本（${preview}${suffix}），安装后助手可能在执行任务时运行这些脚本。`,
    );
  }
  for (const f of flags) {
    pushReason(`${f.label}：${f.message}${f.hint ? `（${f.hint}）` : ""}`);
  }
  for (const check of riskyChecks) {
    if (check.summary) pushReason(check.summary);
  }
  if (needsConfirm && reasons.length === 0) {
    pushReason("安全预检提示该社区技能存在需要关注的风险项，请确认来源可信后再安装。");
  }

  return {
    needsConfirm,
    hasScripts,
    scriptPaths,
    riskLevel,
    reasons,
    friendlyFlags: flags,
  };
}

export function buildInstallRiskConfirmOptions(
  displayName: string,
  safety: SkillInstallSafetySummary,
) {
  const title =
    safety.riskLevel === "high"
      ? `安全风险提示：确认安装「${displayName}」？`
      : safety.hasScripts
        ? `含可执行脚本：确认安装「${displayName}」？`
        : `安全预检提醒：确认安装「${displayName}」？`;
  return {
    title,
    body: `${safety.reasons.join("\n")}\n\n请确认来源可信后再继续安装。`,
    confirmText: "确认并安装",
    cancelText: "取消",
    danger: safety.riskLevel === "high",
  };
}

export interface MarketplaceSkillLifecycle {
  listingState: string;
  isRevoked: boolean;
  isUnlisted: boolean;
  isRemovedFromStore: boolean;
  hasUpdate: boolean;
  installedVersion: string | null;
  latestVersion: string | null;
  latestVersionId: string | null;
}

/**
 * 统一解析已安装市场技能的生命周期状态（版本可升级 / 已下架 / 已被管理员撤销）。
 * - `revoked` / `unlisted` / `delisted` 均视为已从商店移除，不再提示可更新，而是展示风险警示与卸载入口。
 */
export function resolveMarketplaceSkillLifecycle(
  installedRecord?: MarketplaceInstalled | null,
  marketDetail?: Pick<MarketplaceDetail, "state" | "version" | "versionId"> | null,
): MarketplaceSkillLifecycle {
  const rawState = (installedRecord?.listingState ?? marketDetail?.state ?? "active")
    .trim()
    .toLowerCase();
  const isRevoked = rawState === "revoked";
  const isUnlisted = rawState === "unlisted" || rawState === "delisted";
  const isRemovedFromStore = isRevoked || isUnlisted;

  const installedVersion = installedRecord?.version ?? null;
  const recordHasUpdate =
    !isRemovedFromStore &&
    Boolean(
      installedRecord &&
        (updateAvailable(installedRecord) ||
          (rawState === "active" &&
            Boolean(installedRecord.latestVersion) &&
            Boolean(installedRecord.version) &&
            installedRecord.latestVersion !== installedRecord.version)),
    );
  const detailHasUpdate =
    !isRemovedFromStore &&
    Boolean(
      installedRecord &&
        marketDetail &&
        (marketDetail.state ?? "active").toLowerCase() === "active" &&
        Boolean(marketDetail.versionId) &&
        marketDetail.versionId !== installedRecord.versionId,
    );
  const hasUpdate = recordHasUpdate || detailHasUpdate;

  const latestVersion = hasUpdate
    ? installedRecord?.latestVersion || marketDetail?.version || null
    : (installedRecord?.latestVersion ?? null);
  const latestVersionId = hasUpdate
    ? installedRecord?.latestVersionId || marketDetail?.versionId || null
    : (installedRecord?.latestVersionId ?? null);

  return {
    listingState: rawState,
    isRevoked,
    isUnlisted,
    isRemovedFromStore,
    hasUpdate,
    installedVersion,
    latestVersion,
    latestVersionId,
  };
}

export function suggestForkSlug(sourceSlug: string): string {
  const base = sourceSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const clean = base && /^[a-z0-9]/.test(base) ? base : "skill";
  const suffix = clean.endsWith("-custom") ? "-copy" : "-custom";
  const maxBaseLen = 63 - suffix.length;
  const candidate = `${clean.slice(0, maxBaseLen).replace(/-+$/g, "")}${suffix}`;
  return /^[a-z0-9][a-z0-9-]{1,62}$/.test(candidate) ? candidate : "skill-custom";
}
