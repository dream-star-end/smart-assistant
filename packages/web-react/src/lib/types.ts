/** OCV5-1167: moved to @openclaude/client-core (zero-DOM). Thin re-export keeps legacy import paths stable. */
import type {
  OrgMemberUsage,
  OrgModelUsage,
  OrgRole,
  OrgStatus,
  OrgUsageTotals,
  OrgUsageTrendPoint,
  OrgUsageWindow,
  User as ClientCoreUser,
} from "@openclaude/client-core/types";

export * from "@openclaude/client-core/types";

export type User = ClientCoreUser & {
  /** 极简个人助理按用户可用性提示（白名单/商业门控）。 */
  assistantModeAvailable?: boolean;
};

// ─── OCV5-1176: 独立组织工作台扩展契约（100% 向后兼容既有字段，大数一律 string） ───

export type OrgAvatarColor = "terracotta" | "ink" | "forest" | "ocean" | "amber" | "plum";

export interface OrgMemberTeamBadge {
  id: string;
  name: string;
  slug: string;
  color: OrgAvatarColor;
  team_role: "lead" | "member";
}

export interface OrgMyMembership {
  org_role: OrgRole;
  billing_enabled: boolean;
  billing_delegate: boolean;
  monthly_org_budget: string | null;
  month_org_spent: string;
  joined_at: string;
  teams: OrgMemberTeamBadge[];
}

export interface OrgSummary {
  id: string;
  name: string;
  status: OrgStatus;
  role: OrgRole;
  billing_enabled: boolean;
  billing_delegate?: boolean;
  member_count: number;
  max_members: number;
  credits: string;
  slug?: string | null;
  description?: string;
  avatar_color?: OrgAvatarColor;
  team_count?: number;
  default_member_monthly_budget?: string | null;
  default_billing_enabled?: boolean;
  allowed_email_domains?: string[];
  allow_member_directory?: boolean;
  low_balance_threshold?: string;
  settings_version?: number;
  created_at?: string;
  updated_at?: string;
  my_membership?: OrgMyMembership;
}

export interface OrgMember {
  user_id: string;
  email: string;
  display_name: string | null;
  org_role: OrgRole;
  status: "active" | "suspended";
  billing_enabled: boolean;
  billing_delegate: boolean;
  monthly_org_budget: string | null;
  month_org_spent: string;
  user_status: string;
  invited_by: string | null;
  joined_at: string;
  teams?: OrgMemberTeamBadge[];
}

export interface OrgInvitation {
  id: string;
  email: string;
  org_role: OrgRole;
  status: "pending" | "accepted" | "revoked" | "expired";
  invited_by: string | null;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
  created_at: string;
  team_id?: string | null;
  team_name?: string | null;
}

export interface OrgTeamMemberItem {
  user_id: string;
  display_name: string | null;
  email: string;
  org_role: OrgRole;
  team_role: "lead" | "member";
  added_at: string;
}

export interface OrgTeam {
  id: string;
  name: string;
  slug: string;
  description: string;
  color: OrgAvatarColor;
  monthly_budget: string | null;
  month_org_spent: string;
  member_count: number;
  leads: Array<{ user_id: string; display_name: string | null; email: string }>;
  members?: OrgTeamMemberItem[];
  created_at: string;
  updated_at: string;
}

export interface OrgDirectoryMember {
  user_id: string;
  display_name: string | null;
  email: string;
  org_role: OrgRole;
  joined_at: string;
  teams: OrgMemberTeamBadge[];
}

export interface OrgDirectoryResponse {
  directory_enabled: boolean;
  members: OrgDirectoryMember[];
  teams: OrgTeam[];
}

export interface OrgInviteLink {
  id: string;
  label: string;
  token_prefix: string;
  org_role: Exclude<OrgRole, "owner">;
  team_id: string | null;
  team_name: string | null;
  max_uses: number | null;
  used_count: number;
  status: "active" | "revoked" | "expired" | "exhausted";
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  /** 仅 POST 创建成功当次响应携带完整可复制 invite_url 与 raw_token */
  invite_url?: string;
  raw_token?: string;
}

export interface OrgInvitationPreview {
  valid: boolean;
  kind: "email" | "link";
  org_name: string;
  org_description: string;
  avatar_color: OrgAvatarColor;
  org_role: Exclude<OrgRole, "owner">;
  team_name: string | null;
  expires_at: string;
  email_hint: string | null;
  allowed_email_domains: string[];
}

export interface OrgBatchInviteResult {
  invited: Array<{ id: string; email: string; org_role: OrgRole; expires_at: string }>;
  skipped: Array<{ email: string; reason: string }>;
}

export interface OrgAuditEvent {
  id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  summary: string;
  metadata: Record<string, unknown>;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  created_at: string;
}

export interface OrgSettingsPatch {
  name?: string;
  slug?: string | null;
  description?: string;
  avatar_color?: OrgAvatarColor;
  default_member_monthly_budget?: string | number | null;
  default_billing_enabled?: boolean;
  allowed_email_domains?: string[];
  allow_member_directory?: boolean;
  low_balance_threshold?: string | number;
  expected_settings_version?: number;
  if_unmodified_since?: string;
}

export interface OrgUsageByTeamRow {
  team_id: string;
  name: string;
  color: OrgAvatarColor;
  member_count: number;
  spent_credits: string;
  monthly_budget: string | null;
  request_count: number;
}

export interface OrgUsageReport {
  window: OrgUsageWindow;
  summary: OrgUsageTotals;
  members: OrgMemberUsage[];
  models: OrgModelUsage[];
  trend: OrgUsageTrendPoint[];
  by_team?: OrgUsageByTeamRow[];
}
