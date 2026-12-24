import type { ProductFeatureId, SettingsDestinationSection } from "./productCapabilities";
import type { TutorialCaseId } from "./tutorialCaseId";
import { SIGNATURE_WORK_IDS, type SignatureWorkId } from "./tutorialSignatureWorkIds";

export type PanelParam = "settings" | "market" | "manage" | "org" | "help";

/**
 * 教程中心一级页签里需要进 URL 的：案例展厅是默认态，不写参数。`blog` = 经验分享（OCV5-577），
 * 它的文章详情复用 `community=<id>`（与 tab=blog 同在才算经验分享，否则仍是教程工作室）。
 */
export type TutorialTab = "start" | "cases" | "blog";

/**
 * 精选作品 id（`planet` / `gravity`）。只取轻量的 `tutorialSignatureWorkIds`，**不要**改回 import
 * `tutorialSignatureWorks`：它会把 tutorialCaseCatalog 拖进入口静态闭包，撞 first-screen-budget 门。
 */
export type TutorialWorkId = SignatureWorkId;

export const SETTINGS_SECTIONS: ReadonlySet<string> = new Set<SettingsDestinationSection>([
  "account",
  "usage",
  "api-access",
  "preferences",
  "memory",
  "hotkeys",
  "devices",
  "channels",
  "feedback",
  "about",
]);

/** 功能教程「跟着做」里的目标步骤（1 起算）；上限只是防御，越界由教程中心回退到顶部。 */
export const TUTORIAL_STEP_MAX = 99;
export const TUTORIAL_WORK_IDS: ReadonlySet<string> = new Set<string>(SIGNATURE_WORK_IDS);

export type TutorialPanelExtras = {
  tab?: TutorialTab | null;
  work?: TutorialWorkId | null;
  step?: number | null;
  settingsSection?: SettingsDestinationSection | null;
};

/**
 * 保留其他 query；community/case/topic 互斥；无选择即案例总览；离开 help 时全部清理。
 * `extras`：`work` 只在没有 community/case/topic 时写（作品详情本身就是案例展厅页签，故不再写 tab）；
 * `tab` 只在没有 work 时写；`step` 只跟着 topic 走；`settingsSection` 只在 `panel=settings` 且非默认 `account` 时写。
 */
export function withPanelParams(
  input: URLSearchParams,
  panel: PanelParam | null,
  topic?: ProductFeatureId | null,
  caseId?: TutorialCaseId | null,
  communityId?: string | null,
  extras?: TutorialPanelExtras,
): URLSearchParams {
  const next = new URLSearchParams(input);
  if (panel) next.set("panel", panel);
  else next.delete("panel");
  next.delete("tab");
  next.delete("work");
  next.delete("step");
  next.delete("section");
  if (
    panel === "settings" &&
    extras?.settingsSection &&
    extras.settingsSection !== "account" &&
    SETTINGS_SECTIONS.has(extras.settingsSection)
  ) {
    next.set("section", extras.settingsSection);
  }
  if (panel === "help" && communityId) {
    next.set("community", communityId);
    next.delete("case");
    next.delete("topic");
    if (extras?.tab === "blog") next.set("tab", "blog");
  } else if (panel === "help" && caseId) {
    next.set("case", caseId);
    next.delete("topic");
    next.delete("community");
  } else if (panel === "help" && topic) {
    next.set("topic", topic);
    next.delete("case");
    next.delete("community");
    const step = extras?.step;
    if (step && Number.isInteger(step) && step >= 1 && step <= TUTORIAL_STEP_MAX) {
      next.set("step", String(step));
    }
  } else {
    next.delete("case");
    next.delete("topic");
    next.delete("community");
    if (panel === "help") {
      if (extras?.work && TUTORIAL_WORK_IDS.has(extras.work)) next.set("work", extras.work);
      else if (extras?.tab === "start" || extras?.tab === "cases" || extras?.tab === "blog")
        next.set("tab", extras.tab);
    }
  }
  return next;
}

/**
 * 生成可复制/新标签打开的教程深链。与状态镜像共用 withPanelParams，确保 campaign、
 * 邀请码等无关 query 以及当前 pathname/hash 都不会被卡片链接静默丢掉。
 */
export function tutorialHref(
  locationLike: { pathname: string; search: string; hash: string },
  topic?: ProductFeatureId | null,
  caseId?: TutorialCaseId | null,
  communityId?: string | null,
  extras?: TutorialPanelExtras,
): string {
  const query = withPanelParams(
    new URLSearchParams(locationLike.search),
    "help",
    topic,
    caseId,
    communityId,
    extras,
  ).toString();
  return `${locationLike.pathname}${query ? `?${query}` : ""}${locationLike.hash}`;
}
