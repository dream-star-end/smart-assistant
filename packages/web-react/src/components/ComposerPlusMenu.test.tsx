import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ComposerPlusMenu, type ComposerRecentSession } from "./ComposerPlusMenu";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function ControlledPlusMenu({
  recentSessions = [],
  onSelectSkill = vi.fn(),
  onSelectRecentSession = vi.fn(),
  onSelectLibraryFile = vi.fn(),
}: {
  recentSessions?: readonly ComposerRecentSession[];
  onSelectSkill?: (skill: { name: string; description?: string }) => void;
  onSelectRecentSession?: (session: ComposerRecentSession) => void;
  onSelectLibraryFile?: (file: { id: string; name: string }) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <ComposerPlusMenu
      open={open}
      onOpenChange={setOpen}
      canGoal={false}
      visibleGoal={null}
      onOpenGoal={() => {}}
      auth={{ Authorization: "Bearer tok" }}
      recentSessions={recentSessions}
      onSelectSkill={onSelectSkill}
      onSelectRecentSession={onSelectRecentSession}
      onSelectLibraryFile={onSelectLibraryFile}
    />
  );
}

describe("ComposerPlusMenu (OCV5-997 术语统一 / 暗色浮层 / 二级面板键盘导航)", () => {
  test("统一使用「会话」术语且弹层使用 oc-surface-popover（无重复 bg-surface/shadow-lg）", () => {
    render(<ControlledPlusMenu recentSessions={[]} />);

    const content = screen.getByTestId("composer-plus-menu-content");
    expect(content.className).toContain("oc-surface-popover");
    expect(content.className).not.toContain("bg-surface");
    expect(content.className).not.toContain("shadow-lg");
    // OCV5-998: + 菜单不再包含重复的「本地文件」上传项（由底栏回形针唯一承接）
    expect(screen.queryByTestId("composer-menu-local-files")).toBeNull();
    expect(screen.queryByText("本地文件")).toBeNull();

    const recentBtn = screen.getByTestId("composer-menu-recent-tasks");
    expect(recentBtn).toHaveTextContent("最近会话");
    expect(recentBtn).not.toHaveTextContent("最近的任务");

    fireEvent.click(recentBtn);
    const tasksPanel = screen.getByTestId("composer-menu-tasks-panel");
    expect(tasksPanel).toHaveTextContent("最近会话");
    expect(screen.getByPlaceholderText("搜索最近会话…")).toBeInTheDocument();
    expect(tasksPanel).toHaveTextContent("暂无最近会话");
    expect(tasksPanel.textContent).not.toContain("任务");
  });

  test("最近会话空搜索过滤与未命名会话兜底均使用「会话」术语", () => {
    render(
      <ControlledPlusMenu
        recentSessions={[
          { id: "s1", title: "架构评审", updatedAt: Date.now() - 60_000 },
          { id: "s2", title: "", updatedAt: Date.now() - 120_000 },
        ]}
      />,
    );

    fireEvent.click(screen.getByTestId("composer-menu-recent-tasks"));
    expect(screen.getByTestId("composer-task-option-s2")).toHaveTextContent("未命名会话");

    const search = screen.getByPlaceholderText("搜索最近会话…");
    fireEvent.change(search, { target: { value: "不存在的关键词" } });
    expect(screen.getByTestId("composer-menu-tasks-panel")).toHaveTextContent("没有匹配的会话");
  });

  test("最近会话二级面板支持 ArrowDown / ArrowUp / Home / End 循环移动焦点与 Escape 返回", () => {
    render(
      <ControlledPlusMenu
        recentSessions={[
          { id: "s1", title: "会话一" },
          { id: "s2", title: "会话二" },
          { id: "s3", title: "会话三" },
        ]}
      />,
    );

    fireEvent.click(screen.getByTestId("composer-menu-recent-tasks"));
    const search = screen.getByPlaceholderText("搜索最近会话…");
    const opt1 = screen.getByTestId("composer-task-option-s1");
    const opt2 = screen.getByTestId("composer-task-option-s2");
    const opt3 = screen.getByTestId("composer-task-option-s3");

    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(opt1);

    fireEvent.keyDown(opt1, { key: "ArrowDown" });
    expect(document.activeElement).toBe(opt2);

    fireEvent.keyDown(opt2, { key: "ArrowDown" });
    expect(document.activeElement).toBe(opt3);

    // 末尾再按 ArrowDown 循环回第一项
    fireEvent.keyDown(opt3, { key: "ArrowDown" });
    expect(document.activeElement).toBe(opt1);

    // 首项按 ArrowUp 循环到末项
    fireEvent.keyDown(opt1, { key: "ArrowUp" });
    expect(document.activeElement).toBe(opt3);

    // Home / End 跳转首尾
    fireEvent.keyDown(opt3, { key: "Home" });
    expect(document.activeElement).toBe(opt1);
    fireEvent.keyDown(opt1, { key: "End" });
    expect(document.activeElement).toBe(opt3);

    // Escape 返回一级菜单
    fireEvent.keyDown(opt3, { key: "Escape" });
    expect(screen.queryByTestId("composer-menu-tasks-panel")).toBeNull();
    expect(screen.getByTestId("composer-menu-recent-tasks")).toBeInTheDocument();
  });

  test("使用技能与资料库文件二级面板同样支持 ArrowDown / ArrowUp 键盘焦点切换", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes("/api/skills")) {
        return {
          ok: true,
          json: async () => ({
            skills: [
              { name: "alpha", description: "技能 A" },
              { name: "beta", description: "技能 B" },
            ],
          }),
        } as Response;
      }
      if (String(url).includes("/api/project-assets")) {
        return {
          ok: true,
          json: async () => ({
            assets: [
              { id: "a1", name: "doc-1.pdf", source: "upload", sizeBytes: 1024 },
              { id: "a2", name: "doc-2.md", source: "output", sizeBytes: 512 },
            ],
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ControlledPlusMenu />);

    // 1) 技能面板
    fireEvent.click(screen.getByTestId("composer-menu-skills"));
    const s1 = await screen.findByTestId("composer-skill-option-alpha");
    const s2 = screen.getByTestId("composer-skill-option-beta");
    const skillSearch = screen.getByPlaceholderText("搜索已安装技能…");
    skillSearch.focus();
    fireEvent.keyDown(skillSearch, { key: "ArrowDown" });
    expect(document.activeElement).toBe(s1);
    fireEvent.keyDown(s1, { key: "ArrowDown" });
    expect(document.activeElement).toBe(s2);
    fireEvent.keyDown(s2, { key: "Escape" });

    // 2) 资料库面板
    fireEvent.click(screen.getByTestId("composer-menu-library"));
    const a1 = await screen.findByTestId("composer-library-option-a1");
    const a2 = screen.getByTestId("composer-library-option-a2");
    const libSearch = screen.getByPlaceholderText("搜索上传资料或产出文件…");
    libSearch.focus();
    fireEvent.keyDown(libSearch, { key: "ArrowUp" });
    expect(document.activeElement).toBe(a2);
    fireEvent.keyDown(a2, { key: "ArrowUp" });
    expect(document.activeElement).toBe(a1);
  });
});
