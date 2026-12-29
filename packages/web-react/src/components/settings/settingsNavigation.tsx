import { type ReactNode, useMemo } from "react";
import type { Theme } from "../../hooks/useTheme";
import type { ManageTab } from "../../lib/manageTabs";
import type { ProductFeatureId, SettingsDestinationSection } from "../../lib/productCapabilities";
import type { User } from "../../lib/types";
import type { MemoryWorkspaceTab } from "../manage/MemoryWorkspaceView";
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
  accountSubTab?: "billing" | "usage";
  aboutSubTab?: "about" | "feedback";
  memoryTab?: MemoryWorkspaceTab;
};

export const SETTINGS_SUBSECTIONS: readonly SubSectionDef[] = [
  {
    id: "sub-pref-theme",
    section: "preferences",
    anchorId: "settings-pref-theme",
    label: "外观",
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
    label: "智能交互",
    sectionLabel: "通用",
    keywords: ["交互", "智能交互", "交互式回答", "输入预测", "补全", "iui", "prediction"],
  },
  {
    id: "sub-pref-send-key",
    section: "preferences",
    anchorId: "settings-pref-send-key",
    label: "输入与显示",
    sectionLabel: "通用",
    keywords: ["发送键", "发送", "编辑", "enter", "换行", "字号", "输入", "显示"],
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
    id: "sub-account-quota",
    section: "account",
    anchorId: "settings-account-quota",
    label: "套餐与积分余额",
    sectionLabel: "账户",
    keywords: ["套餐", "积分", "余额", "加量包", "升级", "钱包", "订阅", "quota", "credits"],
    accountSubTab: "billing",
  },
  {
    id: "sub-account-security",
    section: "account",
    anchorId: "settings-account-security",
    label: "账号安全与退出登录",
    sectionLabel: "账户",
    keywords: ["安全", "密码", "修改密码", "重置密码", "退出", "退出登录", "登出", "邮箱", "password", "security", "logout"],
    accountSubTab: "billing",
  },
  {
    id: "sub-account-org",
    section: "account",
    anchorId: "settings-account-org",
    label: "组织与团队",
    sectionLabel: "账户",
    keywords: ["组织", "团队", "企业", "发票", "org", "team"],
    accountSubTab: "billing",
  },
  {
    id: "sub-account-ledger",
    section: "account",
    anchorId: "settings-account-ledger",
    label: "账单流水",
    sectionLabel: "账户",
    keywords: ["账单", "流水", "扣费记录", "充值记录", "收支", "ledger", "billing"],
    accountSubTab: "billing",
  },
  {
    id: "sub-usage-daily",
    section: "account",
    anchorId: "settings-usage-daily",
    label: "按日用量明细",
    sectionLabel: "账户",
    keywords: ["按日", "每日", "按日明细", "按日查看", "日消耗", "积分历史", "daily"],
    accountSubTab: "usage",
    usageView: "daily",
  },
  {
    id: "sub-usage-by-model",
    section: "account",
    anchorId: "settings-usage-by-model",
    label: "按模型用量",
    sectionLabel: "账户",
    keywords: ["按模型", "模型用量", "模型消耗"],
    accountSubTab: "usage",
    usageView: "by-model",
  },
  {
    id: "sub-memory-about-me",
    section: "memory",
    anchorId: "settings-memory-about-me",
    label: "关于我（个人名片）",
    sectionLabel: "个性化",
    keywords: ["关于我", "个人名片", "称呼", "职业", "沟通风格", "画像", "偏好", "about"],
    memoryTab: "about-me",
  },
  {
    id: "sub-memory-long-term",
    section: "memory",
    anchorId: "settings-memory-workspace",
    label: "长期记忆与回收站",
    sectionLabel: "个性化",
    keywords: ["长期记忆", "记忆", "自动学习", "记住", "记忆设置", "回收站", "做事习惯", "memory"],
    memoryTab: "long-term",
  },
  {
    id: "sub-memory-projects",
    section: "memory",
    anchorId: "settings-memory-projects",
    label: "项目约定",
    sectionLabel: "个性化",
    keywords: ["项目记忆", "项目约定", "项目规范", "project memory"],
    memoryTab: "projects",
  },
  {
    id: "sub-devices-list",
    section: "devices",
    anchorId: "settings-devices",
    label: "已绑定电脑与桌面版下载",
    sectionLabel: "我的电脑",
    keywords: ["我的电脑", "电脑", "桌面版", "下载", "安装包", "绑定", "配对", "授权文件夹", "本机", "Windows", "macOS", "desktop"],
  },
  {
    id: "sub-channels-apps",
    section: "channels",
    anchorId: "settings-channels-section",
    label: "微信 / 飞书 / 钉钉 / 企微 / QQ",
    sectionLabel: "消息渠道",
    keywords: ["消息渠道", "微信", "飞书", "钉钉", "企业微信", "企微", "QQ", "机器人", "通知偏好", "免打扰", "channels"],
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
    id: "sub-developer-mode",
    section: "api-access",
    anchorId: "settings-developer-mode",
    label: "开发者模式",
    sectionLabel: "开发者",
    keywords: ["开发者", "开发者模式", "MCP", "OpenAPI", "源码模式", "调试", "斜杠", "developer"],
  },
  {
    id: "sub-developer-api",
    section: "api-access",
    anchorId: "settings-developer-api",
    label: "开发者 API 与密钥",
    sectionLabel: "开发者",
    keywords: ["API", "密钥", "API Key", "OpenAI", "Anthropic", "Gemini", "Playground", "在线调试", "审计", "SDK"],
  },
  {
    id: "sub-about-version",
    section: "about",
    anchorId: "settings-about-version",
    label: "产品版本与更新日志",
    sectionLabel: "关于",
    keywords: ["版本", "更新", "检查更新", "更新日志", "用户协议", "隐私政策", "公众号", "about"],
    aboutSubTab: "about",
  },
  {
    id: "sub-about-feedback",
    section: "about",
    anchorId: "settings-about-feedback",
    label: "意见反馈",
    sectionLabel: "关于",
    keywords: ["反馈", "意见反馈", "问题反馈", "功能建议", "体验问题", "feedback"],
    aboutSubTab: "feedback",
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
