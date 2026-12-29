import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, OrgInviteLink, OrgMember, OrgTeam } from "../../lib/types";

vi.mock("../../lib/api", () => ({
  api: {
    listOrgMembers: vi.fn(),
    listOrgInvitations: vi.fn(),
    listOrgInviteLinks: vi.fn(),
    listOrgTeams: vi.fn(),
    patchOrgMember: vi.fn(),
    removeOrgMember: vi.fn(),
    createOrgInvitation: vi.fn(),
    createBatchOrgInvitations: vi.fn(),
    revokeOrgInvitation: vi.fn(),
    createOrgInviteLink: vi.fn(),
    revokeOrgInviteLink: vi.fn(),
  },
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

import { api } from "../../lib/api";
import { MEMBER_SEARCH_THRESHOLD, MembersTab, filterMembers } from "./MembersTab";
import { parseBatchEmails } from "./module-orgUi";

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

function mkMember(i: number, over: Partial<OrgMember> = {}): OrgMember {
  return {
    user_id: `u${i}`,
    email: `user${i}@example.com`,
    display_name: `成员${i}`,
    org_role: i === 0 ? "owner" : "member",
    status: "active",
    billing_enabled: true,
    billing_delegate: false,
    monthly_org_budget: null,
    month_org_spent: "0",
    user_status: "active",
    invited_by: null,
    joined_at: "2026-07-01T08:00:00.000Z",
    ...over,
  };
}

const sampleTeams: OrgTeam[] = [
  {
    id: "t1",
    name: "核心研发",
    slug: "core-eng",
    description: "平台架构",
    color: "ocean",
    monthly_budget: "50000",
    month_org_spent: "12000",
    member_count: 2,
    leads: [{ user_id: "u1", display_name: "成员1", email: "user1@example.com" }],
    created_at: "2026-07-01T08:00:00.000Z",
    updated_at: "2026-07-01T08:00:00.000Z",
  },
];

describe("filterMembers（客户端成员搜索）", () => {
  const members = [
    mkMember(0, { display_name: "Alice Zhang", email: "alice@corp.cn" }),
    mkMember(1, { display_name: null, email: "bob@corp.cn" }),
    mkMember(2, { display_name: "王小明", email: "xm@corp.cn" }),
  ];

  test("空 query 原样返回", () => {
    expect(filterMembers(members, "")).toBe(members);
    expect(filterMembers(members, "   ")).toBe(members);
  });

  test("按显示名 / 邮箱大小写不敏感子串匹配，display_name 为 null 不抛", () => {
    expect(filterMembers(members, "ALICE").map((m) => m.user_id)).toEqual(["u0"]);
    expect(filterMembers(members, "bob").map((m) => m.user_id)).toEqual(["u1"]);
    expect(filterMembers(members, "小明").map((m) => m.user_id)).toEqual(["u2"]);
    expect(filterMembers(members, "corp.cn")).toHaveLength(3);
    expect(filterMembers(members, "nobody")).toEqual([]);
  });
});

describe("parseBatchEmails（批量邀请解析）", () => {
  test("按逗号/空格/分号/换行拆分、大小写去重、最多 20 个", () => {
    const res = parseBatchEmails("a@c.com, B@c.com; a@c.com\nc@c.com d@c.com");
    expect(res.emails).toEqual(["a@c.com", "B@c.com", "c@c.com", "d@c.com"]);
    expect(res.truncated).toBe(false);

    const many = Array.from({ length: 25 }, (_, i) => `u${i}@c.com`).join("\n");
    const capped = parseBatchEmails(many);
    expect(capped.emails).toHaveLength(20);
    expect(capped.truncated).toBe(true);
  });
});

describe("MembersTab 成员列表与双模式邀请", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listOrgInvitations).mockResolvedValue([]);
    vi.mocked(api.listOrgInviteLinks).mockResolvedValue([]);
    vi.mocked(api.listOrgTeams).mockResolvedValue([]);
  });
  afterEach(cleanup);

  test("成员 ≤ 阈值：无搜索框、无分页；邮箱与加入时间分两行", async () => {
    vi.mocked(api.listOrgMembers).mockResolvedValue([mkMember(0), mkMember(1)]);
    render(<MembersTab auth={auth} callerRole="owner" />);
    expect(await screen.findByText("成员（2）")).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "搜索成员" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("pager-成员")).not.toBeInTheDocument();
    expect(screen.getByText("user1@example.com")).toBeInTheDocument();
    expect(screen.getAllByText(/^加入 /).length).toBe(2);
    expect(screen.queryByText(/user1@example\.com · 加入/)).not.toBeInTheDocument();
  });

  test("成员 > 阈值（5人）：搜索框立即出现；超过 10 人启用本地分页（每页 10）", async () => {
    expect(MEMBER_SEARCH_THRESHOLD).toBe(5);
    const many = Array.from({ length: 15 }, (_, i) => mkMember(i));
    vi.mocked(api.listOrgMembers).mockResolvedValue(many);
    render(<MembersTab auth={auth} callerRole="owner" />);
    expect(await screen.findByText(`成员（${many.length}）`)).toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "搜索成员" });
    expect(screen.getByTestId("pager-成员")).toHaveTextContent("第 1/2 页");
    expect(screen.getByText("成员9")).toBeInTheDocument();
    expect(screen.queryByText("成员10")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "成员·下一页" }));
    expect(screen.getByText("成员10")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "user12@" } });
    expect(screen.getByTestId("member-search-summary")).toHaveTextContent("匹配 1 / 15 位成员");
    expect(screen.getByText("成员12")).toBeInTheDocument();
    expect(screen.queryByText("成员9")).not.toBeInTheDocument();
    expect(screen.queryByTestId("pager-成员")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "nobody" } });
    expect(screen.getByText("没有匹配的成员。")).toBeInTheDocument();
  });

  test("owner 看到的角色下拉是 ui/Select，升降级管理员触发二次确认", async () => {
    vi.mocked(api.listOrgMembers).mockResolvedValue([mkMember(0), mkMember(1)]);
    vi.mocked(api.patchOrgMember).mockResolvedValue(undefined as never);
    render(<MembersTab auth={auth} callerRole="owner" />);
    await screen.findByText("成员（2）");
    const roleSelect = screen.getByRole("combobox", { name: "角色 · 成员1" });
    expect(roleSelect).toHaveAttribute("data-oc-select-trigger");
    expect(roleSelect.className).toContain("[@media(hover:none)]:min-h-11");
    fireEvent.click(roleSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="admin"]')!);
    expect(await screen.findByText("将「成员1」设为组织管理员？")).toBeInTheDocument();
    expect(api.patchOrgMember).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认设为管理员" }));
    await waitFor(() =>
      expect(api.patchOrgMember).toHaveBeenCalledWith(auth, "u1", { org_role: "admin" }),
    );
    expect(screen.getByRole("combobox", { name: "邀请角色" })).toHaveAttribute("data-value", "member");
    const inviteEmail = screen.getByRole("textbox", { name: "成员邮箱" });
    expect(inviteEmail).toHaveAttribute("placeholder", "成员邮箱");
    fireEvent.change(inviteEmail, { target: { value: "new@example.com" } });
    expect(screen.getByRole("textbox", { name: "成员邮箱" })).toHaveValue("new@example.com");
  });

  test("非 owner 的「组织结算」开关禁用并说明原因（审计 SET-40）", async () => {
    vi.mocked(api.listOrgMembers).mockResolvedValue([mkMember(0), mkMember(1)]);
    render(<MembersTab auth={auth} callerRole="admin" />);
    await screen.findByText("成员（2）");
    const switches = screen.getAllByRole("switch", { name: "组织结算" });
    expect(switches.length).toBe(2);
    for (const sw of switches) {
      expect(sw).toBeDisabled();
      const label = sw.closest("label");
      expect(label).toHaveAttribute("title", "仅组织拥有者可更改组织结算");
      expect(within(label as HTMLElement).getByText("（仅拥有者可改）")).toBeInTheDocument();
    }
    expect(screen.queryByRole("combobox", { name: /^角色 · / })).not.toBeInTheDocument();
  });

  test("支持角色/团队筛选、席位扩容联动与团队胶囊展示", async () => {
    const onAddSeats = vi.fn();
    vi.mocked(api.listOrgMembers).mockResolvedValue([
      mkMember(0),
      mkMember(1, {
        org_role: "admin",
        teams: [{ id: "t1", name: "核心研发", slug: "core-eng", color: "ocean", team_role: "lead" }],
      }),
    ]);
    render(
      <MembersTab
        auth={auth}
        callerRole="owner"
        teams={sampleTeams}
        subscription={{
          planCode: "pro",
          planName: "企业专业版",
          status: "active",
          seats: 5,
          periodStart: "2026-07-01T00:00:00Z",
          periodEnd: "2026-08-01T00:00:00Z",
          periodCredits: "10000",
        }}
        canManageBilling
        onAddSeats={onAddSeats}
      />,
    );
    await screen.findByText("成员（2）");
    expect(screen.getByTestId("member-seat-capsule")).toHaveTextContent("席位 2 / 5");
    expect(screen.getByText("核心研发")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "扩容席位" }));
    expect(onAddSeats).toHaveBeenCalledTimes(1);

    // 按角色快捷筛选（即使成员 ≤ 10 也生效）
    const roleBar = screen.getByRole("group", { name: "按角色筛选" });
    fireEvent.click(within(roleBar).getByRole("button", { name: /管理员/ }));
    expect(screen.getByText("成员1")).toBeInTheDocument();
    expect(screen.queryByText("成员0")).not.toBeInTheDocument();
  });

  test("双模式邀请：多邮箱走批量邀请并展示跳过原因；切换可分享链接模式可生成并复制链接", async () => {
    vi.mocked(api.listOrgMembers).mockResolvedValue([mkMember(0)]);
    vi.mocked(api.createBatchOrgInvitations).mockResolvedValue({
      invited: [{ id: "i1", email: "a@corp.cn", org_role: "member", expires_at: "2026-08-01T00:00:00Z" }],
      skipped: [{ email: "bad@other.cn", reason: "域名不在白名单" }],
    });
    const createdLink: OrgInviteLink = {
      id: "l1",
      label: "研发部新人",
      token_prefix: "ab12cd34",
      org_role: "member",
      team_id: "t1",
      team_name: "核心研发",
      max_uses: 10,
      used_count: 0,
      status: "active",
      expires_at: "2026-08-01T00:00:00Z",
      revoked_at: null,
      created_at: "2026-07-01T00:00:00Z",
      invite_url: "https://clarvy.ai/org?orgInvite=raw-secret-token",
      raw_token: "raw-secret-token",
    };
    vi.mocked(api.createOrgInviteLink).mockResolvedValue(createdLink);
    vi.mocked(api.listOrgInviteLinks).mockResolvedValueOnce([]).mockResolvedValueOnce([createdLink]);

    render(<MembersTab auth={auth} callerRole="owner" teams={sampleTeams} />);
    await screen.findByText("成员（1）");

    // 批量邮箱邀请
    const emailInput = screen.getByRole("textbox", { name: "成员邮箱" });
    fireEvent.change(emailInput, { target: { value: "a@corp.cn, bad@other.cn" } });
    fireEvent.click(screen.getByRole("button", { name: /批量发送 \(2\)/ }));
    await waitFor(() =>
      expect(api.createBatchOrgInvitations).toHaveBeenCalledWith(auth, {
        emails: ["a@corp.cn", "bad@other.cn"],
        org_role: "member",
        team_id: null,
      }),
    );
    expect(await screen.findByTestId("batch-invite-result")).toHaveTextContent("域名不在白名单");

    // 切换至可分享邀请链接模式
    fireEvent.click(screen.getByRole("radio", { name: "可分享邀请链接" }));
    fireEvent.change(screen.getByRole("textbox", { name: "邀请链接备注" }), {
      target: { value: "研发部新人" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成邀请链接" }));

    await waitFor(() => expect(api.createOrgInviteLink).toHaveBeenCalled());
    expect(await screen.findByTestId("created-invite-link-card")).toHaveTextContent(
      "https://clarvy.ai/org?orgInvite=raw-secret-token",
    );
  });
});
