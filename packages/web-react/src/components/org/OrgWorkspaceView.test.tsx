import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type {
  AuthSession,
  OrgAuditEvent,
  OrgInvitationPreview,
  OrgMember,
  OrgSubscriptionInfo,
  OrgSummary,
  User,
} from "../../lib/types";
import { ToastProvider } from "../ui";

vi.mock("./MembersTab", () => ({
  MembersTab: () => <div data-testid="stub-members-tab">成员模块</div>,
}));
vi.mock("./TeamsTab", () => ({
  TeamsTab: () => <div data-testid="stub-teams-tab">团队模块</div>,
}));
vi.mock("./SkillsTab", () => ({
  SkillsTab: () => <div data-testid="stub-skills-tab">能力模块</div>,
}));
vi.mock("./ReportsTab", () => ({
  ReportsTab: () => <div data-testid="stub-reports-tab">报表模块</div>,
}));
vi.mock("./InvoicesTab", () => ({
  InvoicesTab: () => <div data-testid="stub-invoices-tab">账单模块</div>,
}));

vi.mock("../../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getOrg: vi.fn(),
      getOrgSubscription: vi.fn(),
      listOrgTeams: vi.fn(),
      getOrgPlans: vi.fn(),
      previewOrgInvitation: vi.fn(),
      acceptOrgInvitation: vi.fn(),
      listOrgAuditEvents: vi.fn(),
      updateOrgSettings: vi.fn(),
      listOrgMembers: vi.fn(),
      leaveOrg: vi.fn(),
      transferOrgOwner: vi.fn(),
    },
  };
});

import { api } from "../../lib/api";
import { AuditTab } from "./AuditTab";
import { CreateOrgWizard } from "./CreateOrgWizard";
import { OrgWorkspaceView } from "./OrgWorkspaceView";
import { SettingsTab } from "./SettingsTab";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

function makeOrgSummary(over: Partial<OrgSummary> = {}): OrgSummary {
  return {
    id: "org-1",
    name: "启序智能研究院",
    slug: "clarvy-lab",
    description: "专注代码与科研自动化的企业组织",
    avatar_color: "terracotta",
    status: "active",
    role: "owner",
    billing_enabled: true,
    billing_delegate: false,
    member_count: 6,
    max_members: 20,
    team_count: 2,
    credits: "180000",
    default_member_monthly_budget: "50000",
    default_billing_enabled: true,
    allowed_email_domains: ["clarvy.ai"],
    allow_member_directory: true,
    low_balance_threshold: "10000",
    my_membership: {
      org_role: "owner",
      billing_enabled: true,
      billing_delegate: false,
      monthly_org_budget: "100000",
      month_org_spent: "25000",
      joined_at: "2026-10-01T00:00:00.000Z",
      teams: [
        { id: "t-1", name: "核心算法组", slug: "core-ml", color: "forest", team_role: "lead" },
      ],
    },
    ...over,
  };
}

function makeSubInfo(): OrgSubscriptionInfo {
  return {
    subscription: {
      planCode: "team_pro",
      planName: "Team Pro",
      status: "active",
      seats: 10,
      periodStart: "2026-12-01T00:00:00.000Z",
      periodEnd: "2027-01-01T00:00:00.000Z",
      periodCredits: "320000",
    },
    plans: [
      {
        code: "team_pro",
        name: "Team Pro",
        seatPriceCents: "9900",
        perSeatCredits: "50000",
        minSeats: 2,
        periodDays: 30,
      },
    ],
  };
}

function makeUser(role: "owner" | "admin" | "member" | null = "owner"): User {
  return {
    id: "u-1",
    displayName: "林深",
    email: "lin@clarvy.ai",
    roles: ["user"],
    credits: "12000",
    org: role
      ? {
          id: "org-1",
          name: "启序智能研究院",
          role,
          status: "active",
          billing_enabled: true,
        }
      : null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/org");
  vi.mocked(api.getOrg).mockResolvedValue(makeOrgSummary());
  vi.mocked(api.getOrgSubscription).mockResolvedValue(makeSubInfo());
  vi.mocked(api.listOrgTeams).mockResolvedValue([]);
  vi.mocked(api.getOrgPlans).mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
});

describe("OrgWorkspaceView 独立工作台与角色分区裁剪", () => {
  it("owner 展示全部 8 大分区、顶栏快捷动作与 Bento 概览（三级级联池 + 本人配额卡）", async () => {
    const onSectionChange = vi.fn();
    const onAskInChat = vi.fn();

    render(
      <ToastProvider>
        <OrgWorkspaceView
          auth={auth}
          user={makeUser("owner")}
          section="overview"
          onSectionChange={onSectionChange}
          onAskInChat={onAskInChat}
        />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("org-overview-bento")).toBeInTheDocument();
    const tabs = screen.getAllByRole("tab").map((el) => el.textContent?.trim());
    expect(tabs).toEqual([
      "概览",
      "成员与邀请",
      "部门与团队",
      "共享能力",
      "用量洞察",
      "账单与发票",
      "审计日志",
      "组织设置",
    ]);

    // 扣费级联与本人配额卡片
    expect(screen.getByTestId("org-billing-cascade-card")).toHaveTextContent("期内订阅池");
    expect(screen.getByTestId("org-billing-cascade-card")).toHaveTextContent("组织钱包余额");
    expect(screen.getByTestId("org-billing-cascade-card")).toHaveTextContent("个人池兜底");
    expect(screen.getByTestId("org-my-quota-card")).toHaveTextContent("25,000");
    expect(screen.getByTestId("org-my-quota-card")).toHaveTextContent("核心算法组");

    // 顶栏快捷动作联动
    fireEvent.click(screen.getByRole("button", { name: "邀请成员" }));
    expect(onSectionChange).toHaveBeenCalledWith("members");

    fireEvent.click(screen.getByRole("button", { name: "让 AI 分析用量" }));
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("启序智能研究院"));
  });

  it("member 角色裁剪为 4 大分区，访问越权分区自动回落 overview", async () => {
    vi.mocked(api.getOrg).mockResolvedValue(
      makeOrgSummary({
        role: "member",
        my_membership: {
          org_role: "member",
          billing_enabled: true,
          billing_delegate: false,
          monthly_org_budget: "30000",
          month_org_spent: "9000",
          joined_at: "2026-11-01T00:00:00.000Z",
          teams: [],
        },
      }),
    );
    const onSectionChange = vi.fn();

    render(
      <ToastProvider>
        <OrgWorkspaceView
          auth={auth}
          user={makeUser("member")}
          section="audit"
          onSectionChange={onSectionChange}
        />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("org-overview-bento")).toBeInTheDocument();
    expect(onSectionChange).toHaveBeenCalledWith("overview");
    const tabs = screen.getAllByRole("tab").map((el) => el.textContent?.trim());
    expect(tabs).toEqual(["概览", "团队与通讯录", "共享能力", "我的配额与设置"]);
    expect(screen.queryByRole("button", { name: "邀请成员" })).toBeNull();
    // 普通成员视角：个人本月配额卡置顶于企业资金池状态卡片之前
    const quotaCard = screen.getByTestId("org-my-quota-card");
    const poolCard = screen.getByTestId("org-billing-cascade-card");
    expect(
      Boolean(quotaCard.compareDocumentPosition(poolCard) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it("已有组织用户打开新邀请链接时禁用接受邀请并提供前往当前组织设置入口", async () => {
    window.history.replaceState({}, "", "/org?orgInvite=tok_other_org");
    vi.mocked(api.previewOrgInvitation).mockResolvedValue({
      valid: true,
      kind: "link",
      org_name: "另一家公司",
      org_description: "协作空间",
      avatar_color: "ocean",
      org_role: "member",
      team_name: null,
      expires_at: "2026-12-30T00:00:00.000Z",
      email_hint: null,
      allowed_email_domains: [],
    });
    const onSectionChange = vi.fn();

    render(
      <ToastProvider>
        <OrgWorkspaceView
          auth={auth}
          user={makeUser("member")}
          section="overview"
          onSectionChange={onSectionChange}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("另一家公司")).toBeInTheDocument();
    expect(screen.getByTestId("org-accept-invite-btn")).toBeDisabled();
    fireEvent.click(screen.getByTestId("org-goto-current-settings-btn"));
    expect(onSectionChange).toHaveBeenCalledWith("settings");
  });

  it.each([false, true])("无组织用户携带 ?orgInvite=<token> 时预览并接受邀请；刷新 /api/me 失败（%s）也不能重复提交", async (refreshFailed) => {
    window.history.replaceState({}, "", "/org?orgInvite=tok_clarvy_2026&utm=invite");
    const preview: OrgInvitationPreview = {
      valid: true,
      kind: "link",
      org_name: "深海智能实验室",
      org_description: "跨学科科研团队",
      avatar_color: "ocean",
      org_role: "member",
      team_name: "视觉研究组",
      expires_at: "2026-12-30T00:00:00.000Z",
      email_hint: null,
      allowed_email_domains: ["clarvy.ai"],
    };
    vi.mocked(api.previewOrgInvitation).mockResolvedValue(preview);
    vi.mocked(api.acceptOrgInvitation).mockResolvedValue({
      org_id: "org-2",
      org_role: "member",
    });
    const onRefreshMe = vi.fn(async () => {
      if (refreshFailed) throw new Error("refresh failed: ECONNRESET");
    });

    render(
      <ToastProvider>
        <OrgWorkspaceView
          auth={auth}
          user={makeUser(null)}
          section="overview"
          onSectionChange={() => {}}
          onRefreshMe={onRefreshMe}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("深海智能实验室")).toBeInTheDocument();
    expect(screen.getByText(/视觉研究组/)).toBeInTheDocument();
    expect(api.previewOrgInvitation).toHaveBeenCalledWith(auth, "tok_clarvy_2026");

    fireEvent.click(screen.getByRole("button", { name: "接受邀请" }));
    await waitFor(() =>
      expect(api.acceptOrgInvitation).toHaveBeenCalledWith(auth, "tok_clarvy_2026"),
    );
    expect(await screen.findByText(refreshFailed ? "已加入组织，请刷新页面查看。" : "已加入组织")).toBeVisible();
    expect(document.body).not.toHaveTextContent(/接受组织邀请失败|ECONNRESET/);
    expect(api.acceptOrgInvitation).toHaveBeenCalledTimes(1);
    expect(onRefreshMe).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?utm=invite");
  });
});

describe("AuditTab 企业审计时间线", () => {
  it("非开发者默认隐藏 target_type:target_id 与原始 JSON，人话化展示变更并可展开技术详情", async () => {
    window.localStorage.removeItem("oc_developer_mode");
    const sampleEvents: OrgAuditEvent[] = [
      {
        id: "ev-1",
        action: "team.created",
        target_type: "team",
        target_id: "t-9",
        summary: "创建了部门团队「平台架构组」",
        metadata: { slug: "platform-arch", monthly_budget: "120000" },
        actor_user_id: "u-1",
        actor_name: "林深",
        actor_email: "lin@clarvy.ai",
        created_at: "2026-12-09T08:00:00.000Z",
      },
    ];
    vi.mocked(api.listOrgAuditEvents).mockResolvedValue(sampleEvents);

    render(<AuditTab auth={auth} />);

    expect(await screen.findByText("创建了部门团队「平台架构组」")).toBeInTheDocument();
    expect(api.listOrgAuditEvents).toHaveBeenCalledWith(auth, { limit: 50, category: "all" });
    expect(screen.queryByText("team:t-9")).not.toBeInTheDocument();
    expect(screen.getByText("120,000 积分")).toBeInTheDocument();

    // 展开技术详情查看原始 JSON 与对象标识
    fireEvent.click(screen.getByRole("button", { name: "查看技术详情" }));
    expect(screen.getByTestId("audit-tech-details")).toHaveTextContent(/"platform-arch"/);
    expect(screen.getByTestId("audit-tech-details")).toHaveTextContent("team:t-9");

    // 切换分类胶囊
    fireEvent.click(screen.getByRole("radio", { name: "团队" }));
    await waitFor(() =>
      expect(api.listOrgAuditEvents).toHaveBeenCalledWith(auth, { limit: 50, category: "team" }),
    );
  });
});

describe("SettingsTab 治理表单与危险操作二次确认", () => {
  it("admin 保存时仅提交实际改动字段 + expected_settings_version（不覆盖未改策略、不带 default_billing_enabled），并支持退出组织二次确认", async () => {
    const org = makeOrgSummary({
      role: "admin",
      settings_version: 5,
      updated_at: "2026-12-09T12:00:00.000Z",
    });
    vi.mocked(api.updateOrgSettings).mockResolvedValue(org);
    vi.mocked(api.leaveOrg).mockResolvedValue(undefined);
    const onRefreshAll = vi.fn();

    render(
      <ToastProvider>
        <SettingsTab
          auth={auth}
          callerRole="admin"
          currentUserId="u-2"
          org={org}
          onRefreshAll={onRefreshAll}
        />
      </ToastProvider>,
    );

    const billingSwitch = screen.getByRole("switch", {
      name: "新成员默认开启组织钱包结算",
    });
    expect(billingSwitch).toBeDisabled();

    // 添加邮箱域名标签并保存
    const domainInput = screen.getByLabelText("邮箱域名白名单");
    fireEvent.change(domainInput, { target: { value: "@partner.org" } });
    fireEvent.click(screen.getByRole("button", { name: "添加域名" }));
    expect(screen.getByText("@partner.org")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("org-settings-save-btn"));
    await waitFor(() => expect(api.updateOrgSettings).toHaveBeenCalledTimes(1));
    const sentPatch = vi.mocked(api.updateOrgSettings).mock.calls[0]?.[1];
    expect(sentPatch).toEqual({
      allowed_email_domains: ["clarvy.ai", "partner.org"],
      expected_settings_version: 5,
    });

    // 退出组织二次确认
    fireEvent.click(screen.getByTestId("org-open-leave-btn"));
    fireEvent.click(await screen.findByTestId("org-confirm-leave-btn"));
    await waitFor(() => expect(api.leaveOrg).toHaveBeenCalledWith(auth));
    expect(onRefreshAll).toHaveBeenCalledTimes(1);
  });

  it("owner 支持修改默认钱包结算并经组织名二次确认转让所有权", async () => {
    const org = makeOrgSummary({ role: "owner" });
    const members: OrgMember[] = [
      {
        user_id: "u-2",
        email: "bob@clarvy.ai",
        display_name: "Bob",
        org_role: "admin",
        status: "active",
        billing_enabled: true,
        billing_delegate: false,
        monthly_org_budget: null,
        month_org_spent: "0",
        user_status: "active",
        invited_by: "u-1",
        joined_at: "2026-10-05T00:00:00.000Z",
      },
    ];
    vi.mocked(api.listOrgMembers).mockResolvedValue(members);
    vi.mocked(api.transferOrgOwner).mockResolvedValue(undefined);
    const onRefreshAll = vi.fn();

    render(
      <ToastProvider>
        <SettingsTab
          auth={auth}
          callerRole="owner"
          currentUserId="u-1"
          org={org}
          onRefreshAll={onRefreshAll}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByTestId("org-open-transfer-btn"));
    const confirmInput = await screen.findByPlaceholderText("启序智能研究院");
    const confirmBtn = screen.getByTestId("org-confirm-transfer-btn");
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(confirmInput, { target: { value: "启序智能研究院" } });
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(api.transferOrgOwner).toHaveBeenCalledWith(auth, "u-2"));
    expect(onRefreshAll).toHaveBeenCalledTimes(1);
  });

  it("单人组织拥有者在危险操作区看到清晰的退出/解散双路径说明，不再陷入死循环", () => {
    const soloOrg = makeOrgSummary({ role: "owner", member_count: 1 });
    render(
      <ToastProvider>
        <SettingsTab auth={auth} callerRole="owner" currentUserId="u-1" org={soloOrg} />
      </ToastProvider>,
    );
    expect(screen.getByTestId("org-solo-owner-guidance")).toHaveTextContent("解散 / 注销组织");
    expect(screen.getByLabelText("组织短号（选填）")).toBeInTheDocument();
  });
});

describe("CreateOrgWizard 文案与套餐单选语义", () => {
  it("组织名步骤提示可在组织设置中随时修改，选档步骤具备 radiogroup/radio 语义", async () => {
    vi.mocked(api.getOrgPlans).mockResolvedValue([
      {
        code: "team",
        name: "团队版",
        seatPriceCents: "9900",
        perSeatCredits: "50000",
        minSeats: 2,
        periodDays: 30,
      },
    ]);
    render(
      <ToastProvider>
        <CreateOrgWizard auth={auth} onCreated={() => {}} />
      </ToastProvider>,
    );
    expect(screen.getByText(/创建后可随时在「组织设置」中修改/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("组织名称"), { target: { value: "新组织" } });
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    expect(await screen.findByRole("radiogroup", { name: "选择企业套餐" })).toBeInTheDocument();
    const card = screen.getByRole("radio", { name: /团队版/ });
    expect(card).toHaveAttribute("aria-checked", "false");
    fireEvent.click(card);
    expect(card).toHaveAttribute("aria-checked", "true");
  });
});
