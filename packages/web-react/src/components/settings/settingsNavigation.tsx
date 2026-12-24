import { type ReactNode, useMemo } from "react";
import type { Theme } from "../../hooks/useTheme";
import type { ManageTab } from "../../lib/manageTabs";
import type { ProductFeatureId, SettingsDestinationSection } from "../../lib/productCapabilities";
import type { User } from "../../lib/types";
import type { UsageView } from "./UsageTab";

export type SettingsSection = SettingsDestinationSection;

/**
 * 历史深链 / URL 兼容映射：将旧版 usage/feedback 深链映射到对应一级分区，不破坏外部深链。
 */
export function normalizeSettingsSection(section?: SettingsSection): SettingsSection {
  if (!section) return "account";
  if (section === "usage") return "account";
  if (section === "feedback") return "about";
  return section;
}

export type SectionDef = {
  id: SettingsSection;
  label: string;
  /** 右侧内容顶栏 / 移动端二级顶栏展示的标题；缺省同 label。 */
  heading?: string;
  icon: ReactNode;
  keywords?: string[];
  featureId?: ProductFeatureId;
  /** 移动端分组列表首页归属；未设置则不在移动端首页列表中展示（如 account 走顶部主卡、hotkeys 在移动端隐藏）。 */
  mobileGroup?: "common" | "support";
  /** 移动端首页行左侧圆角图标块的语义色盘。 */
  mobileIconClass?: string;
};

export const MOBILE_SECTION_GROUPS: { id: NonNullable<SectionDef["mobileGroup"]>; label: string }[] = [
  { id: "common", label: "常用设置" },
  { id: "support", label: "更多" },
];

/** 已移除点击即强关设置弹窗的工作区直达伪分区，避免用户迷失；保留空数组兼容既有导出签名。 */
export const MANAGE_SHORTCUTS: { tab: ManageTab; label: string; icon: ReactNode; keywords: string[] }[] = [];

export type SubSectionDef = {
  id: string;
  section: SettingsSection;
  anchorId: string;
  label: string;
  sectionLabel: string;
  keywords: string[];
  usageView?: UsageView;
};

export const SETTINGS_SUBSECTIONS: readonly SubSectionDef[] = [
  {
    id: "sub-pref-theme",
    section: "preferences",
    anchorId: "settings-pref-theme",
    label: "外观与主题",
    sectionLabel: "通用",
    keywords: ["外观", "主题", "深色", "浅色", "跟随系统", "自动", "暗黑", "theme", "dark", "light"],
  },
  {
    id: "sub-pref-model",
    section: "preferences",
    anchorId: "settings-pref-model",
    label: "默认模型与思考深度",
    sectionLabel: "通用",
    keywords: ["默认模型", "模型", "思考", "思考深度", "effort", "model"],
  },
  {
    id: "sub-pref-iui",
    section: "preferences",
    anchorId: "settings-pref-iui",
    label: "智能交互与输入预测",
    sectionLabel: "通用",
    keywords: ["交互", "智能交互", "交互式回答", "输入预测", "补全", "iui", "prediction"],
  },
  {
    id: "sub-pref-send-key",
    section: "preferences",
    anchorId: "settings-pref-send-key",
    label: "发送键与字号",
    sectionLabel: "通用",
    keywords: ["发送键", "发送", "编辑", "enter", "换行", "字号", "输入"],
  },
  {
    id: "sub-pref-notify",
    section: "preferences",
    anchorId: "settings-pref-notify",
    label: "通知提醒",
    sectionLabel: "通用",
    keywords: ["通知", "提醒", "桌面通知", "邮件通知", "notify"],
  },
  {
    id: "sub-pref-hotkeys",
    section: "hotkeys",
    anchorId: "settings-pref-hotkeys",
    label: "键盘快捷键",
    sectionLabel: "快捷键",
    keywords: ["快捷键", "键盘", "录制", "绑定", "hotkeys", "shortcuts"],
  },
  {
    id: "sub-usage-daily",
    section: "account",
    anchorId: "settings-usage-daily",
    label: "按日用量明细",
    sectionLabel: "账户",
    keywords: ["按日", "每日", "按日明细", "按日查看", "日消耗", "积分历史", "daily"],
    usageView: "daily",
  },
  {
    id: "sub-usage-by-model",
    section: "account",
    anchorId: "settings-usage-by-model",
    label: "按模型用量",
    sectionLabel: "账户",
    keywords: ["按模型", "模型用量", "模型消耗"],
    usageView: "by-model",
  },
  {
    id: "sub-developer-mode",
    section: "api-access",
    anchorId: "settings-developer-mode",
    label: "开发者模式",
    sectionLabel: "开发者",
    keywords: ["开发者", "开发者模式", "MCP", "OpenAPI", "源码模式", "调试", "斜杠", "developer"],
  },
];

export function matchesNavQuery(
  query: string,
  groupLabel: string,
  item: { label: string; keywords?: readonly string[] },
): boolean {
  if (!query) return true;
  if (item.label.toLowerCase().includes(query)) return true;
  if (groupLabel.toLowerCase().includes(query)) return true;
  if (item.keywords?.some((kw) => kw.toLowerCase().includes(query))) return true;
  return false;
}

export function isAdminUser(user: User | null): boolean {
  return user?.role === "admin" || user?.roles.includes("admin") === true;
}

export function themeSummaryLabel(theme: Theme): string {
  if (theme === "dark") return "深色";
  if (theme === "light") return "浅色";
  return "跟随系统";
}

export function userInitial(name?: string | null): string {
  const trimmed = name?.trim();
  if (!trimmed) return "U";
  return Array.from(trimmed)[0]?.toUpperCase() ?? "U";
}

export function useVisibleSections(user: User | null, canAccessDeveloperApi: boolean, allSections: SectionDef[]) {
  void user;
  void canAccessDeveloperApi;
  return useMemo(() => {
    const visible = allSections;
    const groups = visible.length > 0 ? [{ label: "", items: visible }] : [];
    return {
      sections: visible,
      groups,
    };
  }, [allSections]);
}
