import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Agent, MAIN_AGENT } from "../lib/agents";
import { resolveNewSessionStarters } from "../lib/newSessionStarters";
import { EmptyState, NewSessionStarters, greetingFor, greetingName } from "./EmptyState";

afterEach(cleanup);

const CUSTOM_STARTERS_AGENT: Agent = {
  id: "custom-travel",
  name: "行程顾问",
  description: "为你定制高质量出行方案与预算清单。",
  starters: ["帮我规划一次旅行", "把这段话改得更礼貌", "压缩周报"],
  installed: true,
  ready: true,
};

const CODING_AGENT: Agent = {
  id: "coding-assistant",
  name: "编程助手",
  description: "读仓、定位根因、改码并跑测验证。",
  preset: true,
  installed: true,
  ready: true,
};

describe("EmptyState 极简聚焦问候与语义大纲（OCV5-1048 / S-10）", () => {
  it("标题是 h2 且带 oc-home-title，不与 App 的 sr-only h1 抢文档大纲，且零身份三重重复", () => {
    const onChangeAgent = vi.fn();
    const { container } = render(
      <EmptyState
        agent={MAIN_AGENT}
        now={new Date(2026, 9, 8, 9, 30)}
        onPrefill={() => {}}
        onChangeAgent={onChangeAgent}
      />,
    );

    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    const heading = screen.getByRole("heading", { level: 2, name: "上午好，今天推进什么？" });
    expect(heading).toHaveClass("oc-home-title");

    // 彻底移除正文里的重复切换胶囊与说明书废话
    expect(screen.queryByRole("button", { name: "换一个智能体" })).toBeNull();
    expect(screen.queryByText(/通用全能助手，内置工具齐全/)).toBeNull();
    expect(container.querySelector(".oc-starter-mark")).toBeInTheDocument();
  });

  it("main 深夜无用户名显示「夜深了，继续哪项工作？」，有用户名显示按时段问候", () => {
    const { rerender } = render(
      <EmptyState
        agent={MAIN_AGENT}
        now={new Date(2026, 9, 8, 23, 30)}
        onPrefill={() => {}}
      />,
    );
    expect(screen.getByRole("heading", { level: 2, name: "夜深了，继续哪项工作？" })).toBeInTheDocument();

    rerender(
      <EmptyState
        agent={MAIN_AGENT}
        userName="Alice"
        now={new Date(2026, 9, 8, 15, 0)}
        onPrefill={() => {}}
      />,
    );
    expect(screen.getByRole("heading", { level: 2, name: "下午好，Alice" })).toBeInTheDocument();

    rerender(
      <EmptyState
        agent={MAIN_AGENT}
        userName="Alice"
        now={new Date(2026, 9, 8, 2, 0)}
        onPrefill={() => {}}
      />,
    );
    expect(screen.getByRole("heading", { level: 2, name: "夜深了，Alice" })).toBeInTheDocument();
  });

  it("非 main 专家无用户名时显示智能体名 + 精简副标题 + subtle 头像", () => {
    const { container } = render(
      <EmptyState
        agent={CODING_AGENT}
        userName="  "
        onPrefill={() => {}}
      />,
    );
    expect(screen.getByRole("heading", { level: 2, name: "编程助手" })).toBeInTheDocument();
    expect(screen.getByText("读仓、定位根因、改码并跑测验证。")).toBeInTheDocument();
    expect(container.querySelector("[data-avatar-tone='subtle']")).toBeInTheDocument();
    expect(container.querySelector(".oc-starter-mark")).toBeNull();
  });

  it("时段划分与 greetingName 过滤规则保持一致", () => {
    const at = (h: number) => greetingFor(new Date(2026, 0, 1, h, 30));
    expect(at(3)).toBe("夜深了");
    expect(at(7)).toBe("上午好");
    expect(at(12)).toBe("中午好");
    expect(at(16)).toBe("下午好");
    expect(at(20)).toBe("晚上好");
    expect(at(23)).toBe("夜深了");

    expect(greetingName({ displayName: "Alice", email: "a@b.com" })).toBe("Alice");
    expect(greetingName({ displayName: "a@b.com", email: "a@b.com" })).toBeUndefined();
    expect(greetingName({ displayName: "用户" })).toBeUndefined();
    expect(greetingName({ displayName: " " })).toBeUndefined();
    expect(greetingName(null)).toBeUndefined();
  });
});

describe("EmptyState 去 AI 味与单色发丝美学契约", () => {
  it("不渲染发光光球、漂浮/呼吸光晕、扫光、旧厚重方卡或彩虹色图标", () => {
    const { container } = render(
      <EmptyState agent={MAIN_AGENT} userName="Alice" onPrefill={() => {}} onOpenGoal={() => {}} />,
    );
    expect(container.querySelector(".oc-home-glow")).toBeNull();
    expect(container.querySelector(".oc-float-gentle")).toBeNull();
    expect(container.querySelector(".oc-breathe-aura")).toBeNull();
    expect(container.querySelector(".oc-shimmer-sheen")).toBeNull();
    expect(container.querySelector(".oc-manus-starter-card")).toBeNull();
    expect(
      container.querySelector(
        ".oc-starter-tone-0, .oc-starter-tone-1, .oc-starter-tone-2, .oc-starter-tone-3, .oc-starter-tone-4",
      ),
    ).toBeNull();
  });
});

describe("NewSessionStarters 桌面端意图胶囊与智能模板抽屉", () => {
  it("展示 4 枚单色意图胶囊，点击展开抽屉并点选模板回填，再次点击收起", () => {
    const onPrefill = vi.fn();
    const model = resolveNewSessionStarters(MAIN_AGENT);
    expect(model.mode).toBe("categories");
    if (model.mode !== "categories") return;

    render(<NewSessionStarters layout="desktop" agent={MAIN_AGENT} onPrefill={onPrefill} />);

    const chipRow = screen.getByTestId("new-session-starter-chips");
    expect(within(chipRow).getByRole("button", { name: "代码与排障" })).toHaveClass("oc-starter-chip");
    expect(within(chipRow).getByRole("button", { name: "文献与调研" })).toBeInTheDocument();
    expect(within(chipRow).getByRole("button", { name: "文档与汇报" })).toBeInTheDocument();
    expect(within(chipRow).getByRole("button", { name: "建站与原型" })).toBeInTheDocument();
    expect(screen.queryByTestId("starter-template-drawer")).toBeNull();

    const codeChip = within(chipRow).getByRole("button", { name: "代码与排障" });
    expect(codeChip).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(codeChip);

    expect(codeChip).toHaveAttribute("aria-expanded", "true");
    expect(codeChip).toHaveAttribute("data-active", "true");
    const drawer = screen.getByTestId("starter-template-drawer");
    expect(drawer).toHaveClass("oc-starter-drawer");

    const firstTemplate = model.categories[0]!.templates[0]!;
    expect(within(drawer).getByText(firstTemplate.tag)).toBeInTheDocument();
    const tplBtn = within(drawer).getByRole("button", { name: firstTemplate.prompt });
    expect(tplBtn).toHaveAttribute("type", "button");

    fireEvent.click(tplBtn);
    expect(onPrefill).toHaveBeenCalledOnce();
    expect(onPrefill).toHaveBeenCalledWith(firstTemplate.prompt);
    expect(within(drawer).getByText("已填入 ↵")).toBeInTheDocument();

    // 再次点击当前激活胶囊收起抽屉
    fireEvent.click(codeChip);
    expect(codeChip).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("starter-template-drawer")).toBeNull();
  });

  it("传入 onOpenGoal 时桌面端展示 Button 原语目标入口（带 44px 触屏兜底），不传时不渲染", () => {
    const onOpenGoal = vi.fn();
    const { rerender } = render(
      <NewSessionStarters layout="desktop" agent={MAIN_AGENT} onPrefill={() => {}} />,
    );
    expect(screen.queryByRole("button", { name: "设定长目标" })).toBeNull();

    rerender(
      <NewSessionStarters
        layout="desktop"
        agent={MAIN_AGENT}
        onPrefill={() => {}}
        onOpenGoal={onOpenGoal}
      />,
    );
    const goalBtn = screen.getByRole("button", { name: "设定长目标" });
    expect(goalBtn.className).toContain("[@media(hover:none)]:min-h-11");
    expect(goalBtn.className).toContain("border-border/60");
    expect(goalBtn.className).toContain("lg:border-transparent");
    const chipRow = screen.getByTestId("new-session-starter-chips");
    const separator = chipRow.querySelector("span.w-px");
    expect(separator).not.toBeNull();
    expect(separator).toHaveClass("hidden", "lg:inline-block");
    expect(separator).not.toHaveClass("sm:inline-block");
    fireEvent.click(goalBtn);
    expect(onOpenGoal).toHaveBeenCalledTimes(1);
  });

  it("desktopHideStarters=true 时 EmptyState 不在内部渲染桌面胶囊区（避免与居中布局重复）", () => {
    render(
      <EmptyState
        agent={MAIN_AGENT}
        onPrefill={() => {}}
        onOpenGoal={() => {}}
        desktopHideStarters
      />,
    );
    expect(screen.queryByTestId("new-session-starter-chips")).toBeNull();
    expect(screen.getByTestId("mobile-starter-grid")).toBeInTheDocument();
  });
});

describe("NewSessionStarters 移动端拇指区 2×2 发丝轻卡与原地模板面板", () => {
  it("传入 onOpenGoal 时第 4 格收编为「设定长目标」，不传时展示第 4 个场景", () => {
    const onOpenGoal = vi.fn();
    const { rerender } = render(
      <NewSessionStarters
        layout="mobile"
        agent={MAIN_AGENT}
        onPrefill={() => {}}
        onOpenGoal={onOpenGoal}
      />,
    );

    const grid = screen.getByTestId("mobile-starter-grid");
    const buttons = within(grid).getAllByRole("button");
    expect(buttons).toHaveLength(4);
    expect(within(grid).getByRole("button", { name: /代码与排障/ })).toHaveClass("oc-starter-mobile-card");
    expect(within(grid).getByRole("button", { name: /文献与调研/ })).toBeInTheDocument();
    expect(within(grid).getByRole("button", { name: /文档与汇报/ })).toBeInTheDocument();
    const goalCard = within(grid).getByRole("button", { name: /设定长目标/ });
    expect(goalCard).toHaveTextContent("拆解里程碑 · 异步推进");
    fireEvent.click(goalCard);
    expect(onOpenGoal).toHaveBeenCalledTimes(1);

    rerender(<NewSessionStarters layout="mobile" agent={MAIN_AGENT} onPrefill={() => {}} />);
    const gridNoGoal = screen.getByTestId("mobile-starter-grid");
    expect(within(gridNoGoal).queryByRole("button", { name: /设定长目标/ })).toBeNull();
    expect(within(gridNoGoal).getByRole("button", { name: /建站与原型/ })).toBeInTheDocument();
  });

  it("点击移动端场景卡原地切为模板列表（min-h-11），点击模板回填，点击关闭返回网格", () => {
    const onPrefill = vi.fn();
    const model = resolveNewSessionStarters(MAIN_AGENT);
    if (model.mode !== "categories") throw new Error("expected categories");

    render(
      <NewSessionStarters
        layout="mobile"
        agent={MAIN_AGENT}
        onPrefill={onPrefill}
        onOpenGoal={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /代码与排障/ }));
    expect(screen.queryByTestId("mobile-starter-grid")).toBeNull();

    const drawer = screen.getByTestId("mobile-starter-drawer");
    const firstTemplate = model.categories[0]!.templates[0]!;
    const tplBtn = within(drawer).getByRole("button", { name: firstTemplate.prompt });
    expect(tplBtn.className).toContain("min-h-11");

    fireEvent.click(tplBtn);
    expect(onPrefill).toHaveBeenCalledWith(firstTemplate.prompt);
    expect(within(drawer).getByText("已填入 ↵")).toBeInTheDocument();

    fireEvent.click(within(drawer).getByRole("button", { name: "收起代码与排障模板" }));
    expect(screen.getByTestId("mobile-starter-grid")).toBeInTheDocument();
  });
});

describe("EmptyState 自定义 agent starters 与兜底回落", () => {
  it("外部自定义 starters 展示为单色胶囊，显式 type=button，点击直接回填", () => {
    const onPrefill = vi.fn();
    render(<EmptyState agent={CUSTOM_STARTERS_AGENT} onPrefill={onPrefill} />);

    const card = screen.getByRole("button", { name: "帮我规划一次旅行" });
    expect(card).toHaveAttribute("type", "button");
    expect(card).toHaveClass("oc-starter-chip");
    fireEvent.click(card);
    expect(onPrefill).toHaveBeenCalledOnce();
    expect(onPrefill).toHaveBeenCalledWith("帮我规划一次旅行");
  });

  it("自定义未知智能体 starters 为空数组时回落为通用结构化场景类别", () => {
    render(
      <EmptyState
        agent={{ ...CUSTOM_STARTERS_AGENT, id: "custom-empty", starters: [] }}
        onPrefill={() => {}}
      />,
    );
    const chipRow = screen.getByTestId("new-session-starter-chips");
    expect(within(chipRow).getAllByRole("button").length).toBeGreaterThanOrEqual(3);
  });
});
