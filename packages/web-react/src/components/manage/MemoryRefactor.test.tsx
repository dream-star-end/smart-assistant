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
  MemoryAboutMeTab,
  parseAboutMeProfile,
  reconstructNotesWithSystemComments,
  serializeAboutMeProfile,
  splitSystemCommentsFromNotes,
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

  test("智能隔离系统 HTML 注释与内部路径收敛说明，保存时 100% 无损保留", () => {
    const sysComment =
      "<!-- 2026-11-24: 按单一权威源原则收敛至 /home/agent/.openclaude/agents/main/CLAUDE.md -->";
    const separatedOnlyComment = splitSystemCommentsFromNotes(sysComment);
    expect(separatedOnlyComment.userNotes).toBe("");
    expect(separatedOnlyComment.systemComments).toEqual([sysComment]);
    expect(reconstructNotesWithSystemComments(separatedOnlyComment, "")).toBe(sysComment);
    expect(reconstructNotesWithSystemComments(separatedOnlyComment, "工作时区 UTC+8")).toBe(
      `${sysComment}\n\n工作时区 UTC+8`,
    );

    const mixedNotes = `${sysComment}\n\n常驻北京时区`;
    const separatedMixed = splitSystemCommentsFromNotes(mixedNotes);
    expect(separatedMixed.userNotes).toBe("常驻北京时区");
    expect(reconstructNotesWithSystemComments(separatedMixed, "常驻北京时区")).toBe(mixedNotes);
  });

  test("MemoryAboutMeTab 编辑级名片：实时预览、标签输入、偏好矩阵切换、注释隐藏与 ⌘S 保存/还原", async () => {
    const sysComment =
      "<!-- 2026-11-24: 按单一权威源原则收敛 /home/agent/.openclaude/agents/main/CLAUDE.md -->";
    vi.spyOn(api, "getMemory").mockResolvedValue({
      target: "user",
      text: sysComment,
      version: "v1",
      limit: 4000,
    });
    const putSpy = vi.spyOn(api, "putMemory").mockResolvedValue({ ok: true, version: "v2" });

    render(
      <TooltipProvider>
        <ToastProvider>
          <MemoryAboutMeTab auth={auth} agentId="main" />
        </ToastProvider>
      </TooltipProvider>,
    );

    // 系统注释原样往返，但普通页面不能显示系统注释或原始文档
    const notesBox = await screen.findByLabelText("关于我自由补充");
    expect(notesBox).toHaveValue("");
    expect(screen.queryByTestId("about-me-system-comments")).not.toBeInTheDocument();
    expect(screen.queryByTestId("about-me-raw-preview")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(sysComment);
    // 无改动时不展示禁用态「保存更改」按钮
    expect(screen.queryByRole("button", { name: "保存更改" })).not.toBeInTheDocument();

    // 填写身份 + 点选技术栈建议 + 点选沟通偏好胶囊 → 顶部实时名片同步更新
    fireEvent.change(screen.getByPlaceholderText(/叫我 Alice/), {
      target: { value: "叫我小林，算法工程师" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Python" }));
    const stackInput = screen.getByLabelText("常用领域与技术栈");
    fireEvent.change(stackInput, { target: { value: "PyTorch" } });
    fireEvent.keyDown(stackInput, { key: "Enter" });

    const conciseBtn = screen.getByRole("button", { name: "简洁直接" });
    fireEvent.click(conciseBtn);
    expect(conciseBtn).toHaveAttribute("aria-pressed", "true");

    const preview = screen.getByTestId("about-me-preview-card");
    expect(preview).toHaveTextContent("叫我小林，算法工程师");
    expect(preview).toHaveTextContent("Python");
    expect(preview).toHaveTextContent("PyTorch");
    expect(preview).toHaveTextContent("简洁直接");
    expect(screen.getByTestId("about-me-sync-status")).toHaveTextContent("有未保存更改");

    // ⌘S / Ctrl+S 保存，payload 完整保留被隔离的系统注释
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    const savedPayload = putSpy.mock.calls[0]![3];
    expect(savedPayload).toContain("## 称呼与身份\n叫我小林，算法工程师");
    expect(savedPayload).toContain("## 常用技术栈与工作领域\nPython、PyTorch");
    expect(savedPayload).toContain("## 沟通与输出风格\n简洁直接");
    expect(savedPayload).toContain(sysComment);

    // 再次编辑后点「还原」恢复到已保存基线
    fireEvent.change(notesBox, { target: { value: "临时备注" } });
    expect(screen.getByRole("button", { name: "还原" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "还原" }));
    expect(notesBox).toHaveValue("");
    expect(screen.queryByRole("button", { name: "保存更改" })).not.toBeInTheDocument();
  });
});

describe("MemoryProjectTab · 项目记忆收编与来源追溯", () => {
  test("过期与无法读取的约定不算生效；已停用列表只显示本项目的正文标题", async () => {
    vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([
      { id: "p1", name: "项目一", archivedAt: null } as never,
    ]);
    const item = { projectId: "p1", slug: "internal", contentSha256: "h", version: 2 };
    vi.spyOn(taskboardApi, "listProjectMemories").mockImplementation(async (_a, pid, status) => ({
      projectId: pid,
      official: status === "deprecated" ? [
        { ...item, slug: "internal-4", deprecated: true, content: "旧的合同规则" },
        { ...item, projectId: "p2", deprecated: true, content: "其他项目规则" },
      ] : [
        { ...item, content: "本周规则" },
        { ...item, slug: "internal-2", content: "旧的发布约定", expires: "2000-01-01" },
        { ...item, slug: "internal-3", content: "不可信内容", tampered: true },
      ],
      candidates: [],
    }));
    render(<TooltipProvider><ToastProvider><MemoryProjectTab auth={auth} /></ToastProvider></TooltipProvider>);
    expect(await screen.findByText(/共 1 条生效/)).toBeInTheDocument();
    expect(screen.getByText("已过期")).toBeInTheDocument();
    fireEvent.click(screen.getByText("查看已停用的项目记忆"));
    expect(await screen.findByText("旧的合同规则")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/internal|其他项目规则|不可信内容/);
  });

  test("支持多项目切换、来源（专家/会话/工单）展示，以及采纳/废弃操作", async () => {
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

    expect(await screen.findByText("发布前必须跑完回归测试")).toBeInTheDocument();
    expect(screen.getByText("来自项目对话")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/devops|sess-alpha-1|ALPHA-42|deploy-rule/);

    // 采纳候选记忆
    fireEvent.click(screen.getByTestId("project-memory-promote-cand-1"));
    await waitFor(() => expect(promoteSpy).toHaveBeenCalledWith(auth, "p1", "cand-1", 1));

    // 废弃已生效记忆（带确认）
    fireEvent.click(screen.getByTestId("project-memory-deprecate-deploy-rule"));
    fireEvent.click(await screen.findByRole("button", { name: "停用" }));
    await waitFor(() => expect(deprecateSpy).toHaveBeenCalledWith(auth, "p1", "deploy-rule", 2));

    // 切换项目到 Beta
    fireEvent.change(screen.getByLabelText("选择项目"), { target: { value: "p2" } });
    expect(await screen.findByText("Beta 项目约定")).toBeInTheDocument();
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

    fireEvent.click(screen.getByRole("tab", { name: "最近变化" }));
    expect(await screen.findByText("最近一次学习")).toBeVisible();
    expect(screen.getByText("已提炼部署偏好")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "回收站" }));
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
    fireEvent.click(screen.getByRole("tab", { name: "最近变化" }));
    await waitFor(() => expect(reportSpy).toHaveBeenCalled());
    expect(await screen.findByText("暂无学习记录")).toBeVisible();
    expect(screen.queryByText("最近一次学习")).not.toBeInTheDocument();
    expect(screen.queryByText("最近一次自动学习记忆回执")).not.toBeInTheDocument();
    expect(screen.queryByText(/本次整理未完成/)).not.toBeInTheDocument();
  });
});
