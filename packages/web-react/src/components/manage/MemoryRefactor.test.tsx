import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { taskboardApi } from "../../lib/taskboard";
import type { AuthSession, ContextHealthReport } from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import { ContextArchiveDrawer } from "./ContextArchiveDrawer";
import { ContextSlimModal } from "./ContextSlimModal";
import {
  parseAboutMeProfile,
  serializeAboutMeProfile,
} from "./MemoryAboutMeTab";
import { MemoryAutomationModal } from "./MemoryAutomationModal";
import { ContextHealthSummaryCard, _resetAutoDreamRunningForTest } from "./MemoryContextHealthCard";
import { MemoryProjectTab } from "./MemoryProjectTab";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  _resetAutoDreamRunningForTest();
});

describe("MemoryAboutMeTab · 双向无损序列化", () => {
  test("纯非结构化旧 user.md 原样往返不丢内容", () => {
    const legacy = "叫我老王\n常用 Python 和 Rust\n\n讨厌废话";
    const parsed = parseAboutMeProfile(legacy);
    expect(parsed).toEqual({
      identity: "",
      stack: "",
      style: "",
      notes: legacy,
    });
    expect(serializeAboutMeProfile(parsed)).toBe(legacy);
  });

  test("结构化字段与自定义小节混排时无损保留自定义内容", () => {
    const mixed = [
      "## 称呼与身份",
      "Alice，全栈工程师",
      "",
      "## 常用技术栈与工作领域",
      "TypeScript / React",
      "",
      "## 自定义习惯",
      "每周五不发版",
    ].join("\n");
    const parsed = parseAboutMeProfile(mixed);
    expect(parsed.identity).toBe("Alice，全栈工程师");
    expect(parsed.stack).toBe("TypeScript / React");
    expect(parsed.notes).toContain("## 自定义习惯\n每周五不发版");

    const serialized = serializeAboutMeProfile(parsed);
    const reparsed = parseAboutMeProfile(serialized);
    expect(reparsed.identity).toBe("Alice，全栈工程师");
    expect(reparsed.stack).toBe("TypeScript / React");
    expect(reparsed.notes).toContain("## 自定义习惯\n每周五不发版");
  });
});

describe("MemoryProjectTab · 项目记忆收编与来源追溯", () => {
  test("支持多项目切换、来源（智能体/会话/工单）展示，以及采纳/废弃操作", async () => {
    vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([
      { id: "p1", key: "ALPHA", name: "Alpha 项目", archivedAt: null } as never,
      { id: "p2", key: "BETA", name: "Beta 项目", archivedAt: null } as never,
    ]);
    const listMem = vi.spyOn(taskboardApi, "listProjectMemories").mockImplementation(
      async (_a, pid) =>
        pid === "p1"
          ? {
              projectId: "p1",
              official: [
                {
                  projectId: "p1",
                  slug: "deploy-rule",
                  contentSha256: "h1",
                  version: 2,
                  content: "发布前必须跑完回归测试",
                  sourceAgent: "devops",
                  sourceSession: "sess-alpha-1",
                  sourceTicket: "ALPHA-42",
                },
              ],
              candidates: [
                {
                  id: "cand-1",
                  projectId: "p1",
                  slug: "code-style",
                  contentSha256: "h2",
                  status: "pending",
                  version: 1,
                  content: "禁止使用 any",
                  sourceAgent: "coder",
                },
              ],
            }
          : {
              projectId: "p2",
              official: [
                {
                  projectId: "p2",
                  slug: "beta-spec",
                  contentSha256: "h3",
                  version: 1,
                  content: "Beta 项目约定",
                },
              ],
              candidates: [],
            },
    );
    const promoteSpy = vi.spyOn(taskboardApi, "promoteProjectMemory").mockResolvedValue({
      ok: true,
      official: { projectId: "p1", slug: "code-style", contentSha256: "h2", version: 2 },
    });
    const deprecateSpy = vi.spyOn(taskboardApi, "deprecateProjectMemory").mockResolvedValue({
      ok: true,
      official: { projectId: "p1", slug: "deploy-rule", contentSha256: "h1", version: 3, deprecated: true },
    });

    render(
      <TooltipProvider>
        <ToastProvider>
          <MemoryProjectTab auth={auth} />
        </ToastProvider>
      </TooltipProvider>,
    );

    expect(await screen.findByText("deploy-rule")).toBeInTheDocument();
    expect(screen.getByText(/智能体：devops/)).toBeInTheDocument();
    expect(screen.getByText(/会话：sess-alpha-1/)).toBeInTheDocument();
    expect(screen.getByText(/工单：ALPHA-42/)).toBeInTheDocument();

    // 采纳候选记忆
    fireEvent.click(screen.getByTestId("project-memory-promote-cand-1"));
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledWith(auth, "p1", "cand-1", 1));

    // 废弃已生效记忆（带确认）
    fireEvent.click(screen.getByTestId("project-memory-deprecate-deploy-rule"));
    fireEvent.click(await screen.findByRole("button", { name: "废弃" }));
    await waitFor(() => expect(deprecateSpy).toHaveBeenCalledWith(auth, "p1", "deploy-rule", 2));

    // 切换项目到 Beta
    fireEvent.change(screen.getByLabelText("选择项目"), { target: { value: "p2" } });
    expect(await screen.findByText("beta-spec")).toBeInTheDocument();
    expect(listMem).toHaveBeenCalledWith(auth, "p2");
  });
});

describe("MemoryAutomationModal & scope=memory 技能彻底剥离", () => {
  const MIXED_REPORT: ContextHealthReport = {
    agentId: "main",
    generatedAt: "2026-12-03T00:00:00.000Z",
    status: "warning",
    totalBytes: 20_000,
    reclaimableBytes: 12_000,
    slots: [],
    summary: {
      coreMemoryCount: 5,
      coreMemoryBytes: 4_000,
      coreMemoryIndexBytes: 800,
      expiredMemoryCount: 1,
      oversizedMemoryCount: 0,
      activeSkillCount: 14,
      activeSkillBytes: 16_000,
      coldSkillCount: 2,
      oversizedSkillCount: 0,
      skillHistoryCount: 4,
      skillHistoryBytes: 2_000,
      claudeMdBytes: 500,
      userMdBytes: 400,
      archivalCount: 0,
      archivalBytes: 0,
      staleArchivalCount: 0,
      archivedMemoryCount: 1,
      archivedSkillCount: 3,
    },
    slimCandidates: [
      {
        id: "exp-1",
        kind: "expired_memory",
        target: "old.md",
        label: "已过期会议纪要",
        bytes: 1_200,
        reason: "已过期",
        safeAutoArchive: true,
        reversible: true,
        actionable: true,
      },
      {
        id: "cold-1",
        kind: "cold_skill",
        target: "cold-demo",
        label: "冷门技能A",
        bytes: 8_000,
        reason: "超过60天未使用",
        safeAutoArchive: true,
        reversible: true,
        actionable: true,
      },
    ],
    recentRuns: [],
  };

  test("ContextHealthSummaryCard / ContextSlimModal / ContextArchiveDrawer 在 scope=memory 下彻底隐藏技能", async () => {
    const listSkills = vi.spyOn(api, "listArchivedSkills").mockResolvedValue({ items: [] });
    vi.spyOn(api, "listArchivedMemories").mockResolvedValue({ items: [] });

    render(
      <TooltipProvider>
        <ToastProvider>
          <ContextHealthSummaryCard
            report={MIXED_REPORT}
            autoEnabled={true}
            scope="memory"
            onOpenSlim={vi.fn()}
            onOpenArchive={vi.fn()}
          />
        </ToastProvider>
      </TooltipProvider>,
    );

    const card = screen.getByTestId("context-health-summary-card");
    expect(within(card).queryByText(/已启用技能/)).not.toBeInTheDocument();
    expect(within(card).getByText("已收纳记忆")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /已收纳记忆（1）/ })).toBeInTheDocument();

    cleanup();
    render(
      <TooltipProvider>
        <ToastProvider>
          <ContextSlimModal
            open
            onOpenChange={vi.fn()}
            auth={auth}
            agentId="main"
            report={MIXED_REPORT}
            scope="memory"
            onSlimmed={vi.fn()}
          />
        </ToastProvider>
      </TooltipProvider>,
    );

    const slimModal = screen.getByTestId("context-slim-modal");
    expect(within(slimModal).getByText("已过期会议纪要")).toBeInTheDocument();
    expect(within(slimModal).queryByText("冷门技能A")).not.toBeInTheDocument();

    cleanup();
    render(
      <TooltipProvider>
        <ToastProvider>
          <ContextArchiveDrawer
            open
            onOpenChange={vi.fn()}
            auth={auth}
            agentId="main"
            scope="memory"
            onRestored={vi.fn()}
          />
        </ToastProvider>
      </TooltipProvider>,
    );

    await screen.findByText("暂无已收纳的长期记忆");
    expect(screen.queryByRole("tab", { name: /技能/ })).not.toBeInTheDocument();
    expect(listSkills).not.toHaveBeenCalled();
  });

  test("MemoryAutomationModal 聚合开关、回执与仅限记忆的回收站并支持恢复", async () => {
    vi.spyOn(api, "getPreferences").mockResolvedValue({
      prefs: { auto_dream_enabled: true },
      features: {
        auto_dream: {
          eligible: true,
          available: true,
          enabled: true,
          effective: true,
          legacy_enabled: true,
          minimum_plan_code: "pro",
          min_interval_hours: 24,
          min_new_sessions: 3,
        },
      },
    });
    vi.spyOn(api, "getAutoDreamReport").mockResolvedValue({
      status: "success",
      pendingSessions: 1,
      lastReport: {
        status: "success",
        finishedAt: new Date().toISOString(),
        sessionsReviewed: 4,
        summary: "已提炼部署偏好",
        created: [{ file: "deploy.md", action: "created", type: "project" }],
        updated: [],
        deleted: [],
      },
    });
    const healthSpy = vi.spyOn(api, "getContextHealth").mockResolvedValue(MIXED_REPORT);
    vi.spyOn(api, "listArchivedMemories").mockResolvedValue({
      items: [
        {
          id: "arch-m1",
          batchId: "batch-1",
          slug: "old-note",
          file: "old-note.md",
          originalRelPath: "memory/old-note.md",
          archivedRelPath: "memory-archive/old-note.md",
          archivedAt: new Date().toISOString(),
          reason: "manual_archive",
          actor: "user",
          bytes: 120,
          title: "已收纳笔记",
        },
      ],
    });
    const restoreSpy = vi.spyOn(api, "restoreArchivedMemories").mockResolvedValue({
      ok: true,
      restored: [
        {
          id: "arch-m1",
          batchId: "batch-1",
          slug: "old-note",
          file: "old-note.md",
          originalRelPath: "memory/old-note.md",
          archivedRelPath: "memory-archive/old-note.md",
          archivedAt: new Date().toISOString(),
          reason: "manual_archive",
          actor: "user",
          bytes: 120,
          title: "已收纳笔记",
        },
      ],
      skipped: [],
    });
    const onChanged = vi.fn();

    render(
      <TooltipProvider>
        <ToastProvider>
          <MemoryAutomationModal
            open
            onOpenChange={vi.fn()}
            auth={auth}
            agentId="main"
            onChanged={onChanged}
          />
        </ToastProvider>
      </TooltipProvider>,
    );

    expect(await screen.findByText("最近一次自动学习回执")).toBeInTheDocument();
    expect(await screen.findByText("已收纳笔记")).toBeInTheDocument();
    expect(healthSpy).toHaveBeenCalledWith(auth, "main", { scope: "memory" });

    fireEvent.click(screen.getByRole("button", { name: "恢复原样" }));
    await waitFor(() => expect(restoreSpy).toHaveBeenCalledWith(auth, "main", { id: "arch-m1" }));
    expect(onChanged).toHaveBeenCalled();
  });

  test("全面优化模式不再展示永远不会更新的旧版失败回执", async () => {
    vi.spyOn(api, "getPreferences").mockResolvedValue({
      prefs: { auto_dream_enabled: true },
      features: {
        auto_dream: {
          eligible: true,
          available: true,
          enabled: true,
          effective: true,
          legacy_enabled: true,
          minimum_plan_code: "pro",
          min_interval_hours: 24,
          min_new_sessions: 3,
        },
      },
    });
    const reportSpy = vi.spyOn(api, "getAutoDreamReport").mockResolvedValue({
      status: "failed",
      mode: "optimizer_v2",
      pendingSessions: 5,
      lastReport: {
        status: "failed",
        finishedAt: new Date().toISOString(),
        sessionsReviewed: 5,
        summary: "本次整理未完成，没有改动记忆。",
        created: [],
        updated: [],
        deleted: [],
      },
    });
    vi.spyOn(api, "getContextHealth").mockResolvedValue(MIXED_REPORT);
    vi.spyOn(api, "listArchivedMemories").mockResolvedValue({ items: [] });

    render(
      <TooltipProvider>
        <ToastProvider>
          <MemoryAutomationModal
            open
            onOpenChange={vi.fn()}
            auth={auth}
            agentId="main"
            onChanged={vi.fn()}
          />
        </ToastProvider>
      </TooltipProvider>,
    );

    expect(await screen.findByTestId("memory-automation-modal")).toBeInTheDocument();
    await waitFor(() => expect(reportSpy).toHaveBeenCalled());
    expect(screen.queryByText("最近一次自动学习回执")).not.toBeInTheDocument();
    expect(screen.queryByText(/本次整理未完成/)).not.toBeInTheDocument();
  });
});
