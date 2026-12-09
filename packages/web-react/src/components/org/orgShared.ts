// 组织工作台共享纯函数与常量(唯一权威源)—— 零重组件依赖的叶子模块。
//
// 权威源迁移动机:向导 / 各业务 Tab / 侧栏入口只依赖本轻量 helper,不牵连 OrgWorkspaceView
// 或 OrgCenter 子树,杜绝跨分块拖重首屏或循环 import。
// OrgCenter.tsx 继续 re-export orgErrText / orgRoleLabel / OrgSection,兼容存量引用点。

import type { CSSProperties } from "react";
import { apiErrorMessage } from "../../lib/api";
import type { OrgAvatarColor, OrgRole, OrgStatus } from "../../lib/types";

export type OrgSection =
  | "overview"
  | "members"
  | "teams"
  | "skills"
  | "reports"
  | "invoices"
  | "audit"
  | "settings";

export const ORG_SECTIONS: readonly OrgSection[] = [
  "overview",
  "members",
  "teams",
  "skills",
  "reports",
  "invoices",
  "audit",
  "settings",
] as const;

const ORG_SECTION_SET: ReadonlySet<string> = new Set<string>(ORG_SECTIONS);

export function isOrgSection(value: string | null | undefined): value is OrgSection {
  return typeof value === "string" && ORG_SECTION_SET.has(value);
}

/** org 角色 → 中文标签。 */
export function orgRoleLabel(role: OrgRole): string {
  return role === "owner" ? "拥有者" : role === "admin" ? "管理员" : "成员";
}

export function isOrgOwnerRole(role?: OrgRole | null): boolean {
  return role === "owner";
}

export function isOrgAdminRole(role?: OrgRole | null): boolean {
  return role === "owner" || role === "admin";
}

/**
 * 按角色判定是否可访问对应组织工作台分区：
 * - owner / admin：全部 8 大分区
 * - member：概览 / 团队与通讯录 / 共享能力 / 我的配额与设置
 */
export function canAccessOrgSection(
  role: OrgRole | null | undefined,
  section: OrgSection,
): boolean {
  if (isOrgAdminRole(role)) return true;
  return (
    section === "overview" ||
    section === "teams" ||
    section === "skills" ||
    section === "settings"
  );
}

/** 将外部传入的 section 归一化为当前角色合法的 OrgSection（越权或未知值自动回落 overview）。 */
export function normalizeOrgSectionForRole(
  section: string | null | undefined,
  role?: OrgRole | null,
  hasOrg = true,
): OrgSection {
  if (!isOrgSection(section) || !hasOrg) return "overview";
  if (role && !canAccessOrgSection(role, section)) return "overview";
  return section;
}

/** org 状态 → 徽章文案与色调。 */
export function orgStatusMeta(status: OrgStatus): {
  label: string;
  tone: "success" | "warning" | "danger" | "neutral";
} {
  switch (status) {
    case "active":
      return { label: "运行中", tone: "success" };
    case "suspended":
      return { label: "已暂停", tone: "warning" };
    case "deleting":
      return { label: "注销中", tone: "danger" };
    case "deleted":
      return { label: "已注销", tone: "danger" };
    default:
      return { label: status, tone: "neutral" };
  }
}

/** 提取组织或团队名称的 1–2 字徽标首字母（中文取首字，英文取首词首字母组合）。 */
export function orgInitials(name?: string | null): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "O";
  const firstCode = trimmed.codePointAt(0) ?? 0;
  if (firstCode > 0x2e80) {
    return Array.from(trimmed)[0]?.toUpperCase() ?? "O";
  }
  const words = trimmed.split(/[\s_-]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

export interface OrgAvatarColorMeta {
  id: OrgAvatarColor;
  label: string;
  /** 纯语义 CSS Token / oklch 衍生主色（零硬编码 hex，双主题自适应）。 */
  toneVar: string;
  /** 柔和表面填充色。 */
  softBg: string;
  /** 1px 内描边色。 */
  ringColor: string;
  /** 徽标容器内联样式（适配明暗双主题）。 */
  badgeStyle: CSSProperties;
  /** 色板圆点内联样式。 */
  swatchStyle: CSSProperties;
}

function makeAvatarColorMeta(
  id: OrgAvatarColor,
  label: string,
  toneVar: string,
): OrgAvatarColorMeta {
  const softBg = `color-mix(in oklch, ${toneVar} 14%, var(--surface))`;
  const ringColor = `color-mix(in oklch, ${toneVar} 26%, transparent)`;
  return {
    id,
    label,
    toneVar,
    softBg,
    ringColor,
    badgeStyle: {
      backgroundColor: softBg,
      color: toneVar,
      boxShadow: `inset 0 0 0 1px ${ringColor}`,
    },
    swatchStyle: {
      backgroundColor: toneVar,
    },
  };
}

export const ORG_AVATAR_COLORS: readonly OrgAvatarColor[] = [
  "terracotta",
  "ink",
  "forest",
  "ocean",
  "amber",
  "plum",
] as const;

export const ORG_AVATAR_COLOR_META: Record<OrgAvatarColor, OrgAvatarColorMeta> = {
  terracotta: makeAvatarColorMeta(
    "terracotta",
    "暖陶土",
    "color-mix(in oklch, var(--danger) 56%, var(--warning))",
  ),
  ink: makeAvatarColorMeta("ink", "深炭墨", "var(--fg)"),
  forest: makeAvatarColorMeta("forest", "松林绿", "var(--success)"),
  ocean: makeAvatarColorMeta("ocean", "深海蓝", "var(--info)"),
  amber: makeAvatarColorMeta("amber", "琥珀金", "var(--warning)"),
  plum: makeAvatarColorMeta(
    "plum",
    "烟紫梅",
    "color-mix(in oklch, var(--info) 52%, var(--danger))",
  ),
};

export function getOrgAvatarColorMeta(
  color?: OrgAvatarColor | string | null,
): OrgAvatarColorMeta {
  if (color && color in ORG_AVATAR_COLOR_META) {
    return ORG_AVATAR_COLOR_META[color as OrgAvatarColor];
  }
  return ORG_AVATAR_COLOR_META.terracotta;
}

/**
 * 错误 → 展示文案：收口进全站唯一权威 apiErrorMessage（后端中文文案直显、英文/技术串回退到
 * 调用方 fallback + 追踪号），不再自带第二套 `e.message` 直露逻辑。
 */
export function orgErrText(e: unknown, fallback: string): string {
  return apiErrorMessage(e, fallback);
}
