import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, OrgDirectoryResponse, OrgMember, OrgTeam } from "../../lib/types";

vi.mock("../../lib/api", () => ({
  api: {
    getOrgDirectory: vi.fn(),
    listOrgTeams: vi.fn(),
    listOrgMembers: vi.fn(),
    createOrgTeam: vi.fn(),
    updateOrgTeam: vi.fn(),
    deleteOrgTeam: vi.fn(),
    setOrgTeamMembers: vi.fn(),
  },
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

import { api } from "../../lib/api";
import { TeamsTab } from "./TeamsTab";

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

const teamEngineering: OrgTeam = {
  id: "t1",
  name: "核心研发",
  slug: "engineering",
  description: "负责平台基础架构与核心产品",
  color: "ocean",
  monthly_budget: "50000",
  month_org_spent: "18500",
  member_count: 2,
  leads: [{ user_id: "u1", display_name: "林深", email: "lin@corp.cn" }],
  members: [
    {
      user_id: "u1",
      display_name: "林深",
      email: "lin@corp.cn",
      org_role: "admin",
      team_role: "lead",
      added_at: "2026-07-01T00:00:00Z",
    },
  ],
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-01T00:00:00Z",
};

const sampleMembers: OrgMember[] = [
  {
    user_id: "u1",
    email: "lin@corp.cn",
    display_name: "林深",
    org_role: "admin",
    status: "active",
    billing_enabled: true,
    billing_delegate: false,
    monthly_org_budget: null,
    month_org_spent: "10000",
    user_status: "active",
    invited_by: null,
    joined_at: "2026-07-01T00:00:00Z",
    teams: [{ id: "t1", name: "核心研发", slug: "engineering", color: "ocean", team_role: "lead" }],
  },
  {
    user_id: "u2",
    email: "chen@corp.cn",
    display_name: "陈一",
    org_role: "member",
    status: "active",
    billing_enabled: true,
    billing_delegate: false,
    monthly_org_budget: null,
    month_org_spent: "8500",
    user_status: "active",
    invited_by: null,
    joined_at: "2026-07-02T00:00:00Z",
    teams: [],
  },
];

describe("TeamsTab（角色自适应：member 通讯录 vs admin/owner 团队工作台）", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  test("member 视角：directory_enabled=false 时展示隐私说明空态", async () => {
    const dir: OrgDirectoryResponse = { directory_enabled: false, members: [], teams: [] };
    vi.mocked(api.getOrgDirectory).mockResolvedValue(dir);

    render(<TeamsTab auth={auth} callerRole="member" currentUserId="u2" />);
    expect(await screen.findByText("管理员已关闭成员通讯录可见性")).toBeInTheDocument();
    expect(api.listOrgTeams).not.toHaveBeenCalled();
  });

  test("member 视角：展示团队架构与脱敏同事通讯录，支持搜索与切换全部同事视图", async () => {
    const dir: OrgDirectoryResponse = {
      directory_enabled: true,
      teams: [teamEngineering],
      members: [
        {
          user_id: "u1",
          display_name: "林深",
          email: "l***@corp.cn",
          org_role: "admin",
          joined_at: "2026-07-01T00:00:00Z",
          teams: [{ id: "t1", name: "核心研发", slug: "engineering", color: "ocean", team_role: "lead" }],
        },
        {
          user_id: "u2",
          display_name: "陈一",
          email: "chen@corp.cn",
          org_role: "member",
          joined_at: "2026-07-02T00:00:00Z",
          teams: [],
        },
      ],
    };
    vi.mocked(api.getOrgDirectory).mockResolvedValue(dir);

    render(<TeamsTab auth={auth} callerRole="member" currentUserId="u2" />);
    expect(await screen.findByText("核心研发")).toBeInTheDocument();
    expect(screen.getByText("@engineering")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建团队" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "全部同事" }));
    expect(screen.getByText("l***@corp.cn")).toBeInTheDocument();
    expect(screen.getByText("陈一")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索同事或团队" }), {
      target: { value: "林深" },
    });
    expect(screen.getByText("林深")).toBeInTheDocument();
    expect(screen.queryByText("陈一")).not.toBeInTheDocument();
  });

  test("admin/owner 视角：展示预算进度条、支持新建团队与分配成员/负责人并触发 onTeamsChanged", async () => {
    const onTeamsChanged = vi.fn();
    vi.mocked(api.listOrgTeams).mockResolvedValue([teamEngineering]);
    vi.mocked(api.listOrgMembers).mockResolvedValue(sampleMembers);
    vi.mocked(api.createOrgTeam).mockResolvedValue({
      ...teamEngineering,
      id: "t2",
      name: "设计体验",
      slug: "design",
      color: "plum",
    });
    vi.mocked(api.setOrgTeamMembers).mockResolvedValue(teamEngineering);

    render(<TeamsTab auth={auth} callerRole="owner" onTeamsChanged={onTeamsChanged} />);
    expect(await screen.findByText("核心研发")).toBeInTheDocument();
    expect(screen.getAllByText(/18,500/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("progressbar", { name: "核心研发月度预算进度" })).toBeInTheDocument();

    // 新建团队弹窗明确提示团队月预算为软预算预警指标（不中断成员对话，硬限额在成员列表设置）
    fireEvent.click(screen.getByRole("button", { name: "新建团队" }));
    expect(screen.getByText(/软预算预警指标.*不中断成员对话.*成员列表设置/)).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/核心研发/), { target: { value: "设计体验" } });
    fireEvent.click(screen.getByRole("radio", { name: "梅紫" }));
    fireEvent.click(screen.getByRole("button", { name: "创建团队" }));

    await waitFor(() =>
      expect(api.createOrgTeam).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({ name: "设计体验", color: "plum" }),
      ),
    );
    await waitFor(() => expect(onTeamsChanged).toHaveBeenCalledTimes(1));

    // 管理团队成员并勾选新成员 + 设为负责人
    fireEvent.click(screen.getByRole("button", { name: "管理成员" }));
    const checkbox = await screen.findByRole("checkbox", { name: /陈一/ });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "设 陈一 为负责人" }));
    fireEvent.click(screen.getByRole("button", { name: "保存成员配置" }));

    await waitFor(() =>
      expect(api.setOrgTeamMembers).toHaveBeenCalledWith(
        auth,
        "t1",
        expect.arrayContaining([
          { user_id: "u1", team_role: "lead" },
          { user_id: "u2", team_role: "lead" },
        ]),
      ),
    );
  });

  test("超支团队卡片提示软预算预警且不中断成员对话", async () => {
    vi.mocked(api.listOrgTeams).mockResolvedValue([
      { ...teamEngineering, monthly_budget: "10000", month_org_spent: "18500" },
    ]);
    vi.mocked(api.listOrgMembers).mockResolvedValue(sampleMembers);

    render(<TeamsTab auth={auth} callerRole="owner" />);
    expect(await screen.findByText(/已超出团队月度参考预算（软预算预警，不中断成员对话）/)).toBeInTheDocument();
  });
});
