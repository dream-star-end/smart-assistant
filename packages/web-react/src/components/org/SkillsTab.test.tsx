import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, OrgSkillsResponse } from "../../lib/types";

vi.mock("../../lib/api", () => ({
  api: {
    getOrgSkills: vi.fn(),
    installOrgSkill: vi.fn(),
    uninstallOrgSkill: vi.fn(),
  },
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

import { api } from "../../lib/api";
import { SkillsTab } from "./SkillsTab";

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

const sampleSkills: OrgSkillsResponse = {
  installed: [
    {
      slug: "code-review-pro",
      name: "代码审查专家",
      summary: "自动按照团队规范检查 PR 变更与安全隐患",
      version: "2.1.0",
      installed_at: "2026-07-01T08:00:00.000Z",
    },
  ],
  available: [
    {
      slug: "sql-analyst",
      name: "SQL 数据分析",
      summary: "快速生成报表 SQL 与指标解释",
      version: "1.4.0",
    },
  ],
};

describe("SkillsTab（组织共享技能与能力中心）", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  test("member 视角：隐藏安装/移除写操作，支持搜索与「在对话中使用」联动", async () => {
    vi.mocked(api.getOrgSkills).mockResolvedValue(sampleSkills);
    const onAskInChat = vi.fn();

    render(<SkillsTab auth={auth} callerRole="member" onAskInChat={onAskInChat} />);
    expect(await screen.findByText("代码审查专家")).toBeInTheDocument();
    expect(screen.getByTestId("org-skill-icon-installed")).toBeInTheDocument();
    expect(screen.getByTestId("org-skill-icon-available")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: "为全组织安装" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /移除技能/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "在对话中使用" }));
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("代码审查专家"));
    expect(onAskInChat).toHaveBeenCalledWith(expect.not.stringContaining("code-review-pro"));
    expect(screen.queryByText("code-review-pro")).not.toBeInTheDocument();

    // 实时搜索过滤
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索组织技能" }), {
      target: { value: "SQL" },
    });
    expect(screen.getByText("SQL 数据分析")).toBeInTheDocument();
    expect(screen.queryByText("代码审查专家")).not.toBeInTheDocument();
  });

  test("admin/owner 视角：支持一键为全组织安装与移除技能", async () => {
    vi.mocked(api.getOrgSkills).mockResolvedValue(sampleSkills);
    vi.mocked(api.installOrgSkill).mockResolvedValue(undefined);
    vi.mocked(api.uninstallOrgSkill).mockResolvedValue(undefined);

    render(<SkillsTab auth={auth} callerRole="admin" />);
    expect(await screen.findByText("SQL 数据分析")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "为全组织安装" }));
    await waitFor(() => expect(api.installOrgSkill).toHaveBeenCalledWith(auth, "sql-analyst"));

    fireEvent.click(screen.getByRole("button", { name: "移除技能 代码审查专家" }));
    const confirmBtn = await screen.findByRole("button", { name: "移除" });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(api.uninstallOrgSkill).toHaveBeenCalledWith(auth, "code-review-pro"));
  });
});
