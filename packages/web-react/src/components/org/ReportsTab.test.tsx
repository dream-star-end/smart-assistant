import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AuthSession, OrgUsageReport, OrgUsageTrendPoint } from "../../lib/types";
import { createMemoryAuthSession } from "../../lib/authSession";

// chart.js 走 canvas，jsdom 无 2d context —— 轻量桩替掉，避免 useChart 抛错。
vi.mock("chart.js/auto", () => ({
  default: class {
    destroy() {}
  },
}));

vi.mock("../../lib/api", () => ({
  api: { getOrgUsage: vi.fn() },
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

import { api } from "../../lib/api";
import { buildUsageCsv, ReportsTab, sortByCreditsDesc, trendMax } from "./ReportsTab";

const mockedGetOrgUsage = vi.mocked(api.getOrgUsage);

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

describe("sortByCreditsDesc（按扣费降序，BigInt 精确）", () => {
  test("大数降序（越过 2^53 仍正确，不 Number 化）", () => {
    const rows = [
      { credits: "100" },
      { credits: "9007199254740993" },
      { credits: "9007199254740992" },
      { credits: "0" },
    ];
    const out = sortByCreditsDesc(rows).map((r) => r.credits);
    expect(out).toEqual(["9007199254740993", "9007199254740992", "100", "0"]);
  });

  test("非纯数字项按 0 处理，不抛错", () => {
    const rows = [{ credits: "abc" }, { credits: "50" }, { credits: "" }];
    expect(sortByCreditsDesc(rows).map((r) => r.credits)).toEqual(["50", "abc", ""]);
  });

  test("不修改原数组（返回新数组）", () => {
    const rows = [{ credits: "1" }, { credits: "2" }];
    const out = sortByCreditsDesc(rows);
    expect(out).not.toBe(rows);
    expect(rows.map((r) => r.credits)).toEqual(["1", "2"]);
  });
});

describe("trendMax（趋势字段最大值，字符串大数）", () => {
  const mk = (credits: string, requests: string): OrgUsageTrendPoint => ({
    bucket: "2026-07-06T00:00:00Z",
    credits,
    requests,
  });

  test("取 credits 最大值", () => {
    const trend = [mk("30", "5"), mk("120", "2"), mk("7", "9")];
    expect(trendMax(trend, "credits")).toBe("120");
  });

  test("取 requests 最大值", () => {
    const trend = [mk("30", "5"), mk("120", "2"), mk("7", "9")];
    expect(trendMax(trend, "requests")).toBe("9");
  });

  test("全零 / 空 → '0'", () => {
    expect(trendMax([], "credits")).toBe("0");
    expect(trendMax([mk("0", "0"), mk("0", "0")], "credits")).toBe("0");
  });

  test("超大值不丢精度", () => {
    const trend = [mk("9007199254740993", "0"), mk("100", "0")];
    expect(trendMax(trend, "credits")).toBe("9007199254740993");
  });
});

describe("buildUsageCsv（CSV 导出与防注入）", () => {
  test("包含成员、部门团队、模型与趋势，且转义公式前缀", () => {
    const csv = buildUsageCsv(
      {
        window: "7d",
        summary: {
          requests: "20",
          input_tokens: "1000",
          output_tokens: "500",
          cache_read_tokens: "0",
          cache_write_tokens: "0",
          credits: "800",
        },
        members: [
          {
            user_id: "u1",
            email: "a@b.c",
            display_name: "=SUM(A1:A2)",
            requests: "20",
            input_tokens: "1000",
            output_tokens: "500",
            cache_read_tokens: "0",
            cache_write_tokens: "0",
            credits: "800",
          },
        ],
        by_team: [
          {
            team_id: "t1",
            name: "核心研发",
            color: "ocean",
            member_count: 3,
            spent_credits: "800",
            monthly_budget: "5000",
            request_count: 20,
          },
        ],
        models: [
          {
            model: "claude-sonnet",
            requests: "20",
            input_tokens: "1000",
            output_tokens: "500",
            cache_read_tokens: "0",
            cache_write_tokens: "0",
            credits: "800",
          },
        ],
        trend: [{ bucket: "2026-07-06T00:00:00Z", requests: "20", credits: "800" }],
      },
      "启序实验室",
    );
    expect(csv).toContain("启序实验室");
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain("核心研发");
    expect(csv).toContain("claude-sonnet");
  });
});

describe("ReportsTab 三维用量洞察与趋势图", () => {
  afterEach(cleanup);
  beforeEach(() => vi.clearAllMocks());

  const report: OrgUsageReport = {
    window: "24h",
    summary: {
      requests: "10",
      input_tokens: "100",
      output_tokens: "50",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      credits: "500",
    },
    members: [
      {
        user_id: "u1",
        email: "a@b.c",
        display_name: "A",
        requests: "10",
        input_tokens: "100",
        output_tokens: "50",
        cache_read_tokens: "0",
        cache_write_tokens: "0",
        credits: "500",
      },
    ],
    by_team: [
      {
        team_id: "t1",
        name: "核心研发",
        color: "ocean",
        member_count: 3,
        spent_credits: "500",
        monthly_budget: "2000",
        request_count: 10,
      },
    ],
    models: [
      {
        model: "glm-5.2",
        requests: "10",
        input_tokens: "100",
        output_tokens: "50",
        cache_read_tokens: "0",
        cache_write_tokens: "0",
        credits: "500",
      },
    ],
    trend: [
      { bucket: "2026-07-06T00:00:00Z", requests: "3", credits: "200" },
      { bucket: "2026-07-06T01:00:00Z", requests: "7", credits: "300" },
    ],
  };

  test("趋势区渲染为共享 canvas 图表，标题按扣费口径", async () => {
    mockedGetOrgUsage.mockResolvedValue(report);
    const { container } = render(<ReportsTab auth={auth} />);
    await waitFor(() => expect(mockedGetOrgUsage).toHaveBeenCalledWith(auth, "24h"));
    expect(await screen.findByText("趋势 · 按扣费")).toBeInTheDocument();
    expect(container.querySelector("canvas")).not.toBeNull();
    const trendTable = screen.getByRole("table", { name: "组织扣费趋势，近 24 小时" });
    expect(within(trendTable).getByRole("cell", { name: "300 积分" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "按成员用量表，可横向滚动" })).toHaveAttribute(
      "tabindex",
      "0",
    );
    expect(screen.getAllByText("表格可左右滑动查看更多").length).toBeGreaterThan(0);
  });

  test("摘要卡走共用 StatTile，「Token 构成」标题不被 uppercase 改写", async () => {
    mockedGetOrgUsage.mockResolvedValue(report);
    render(<ReportsTab auth={auth} />);
    const all = await screen.findAllByText("500");
    const credits = all.find((el) => el.parentElement?.classList.contains("text-accent"));
    expect(credits).toBeDefined();
    expect(credits?.parentElement).toHaveTextContent(/500\s*积分/);
    expect(screen.getByText("Token 构成")).toHaveClass("normal-case");
    expect(screen.getByText("Token 构成")).not.toHaveClass("uppercase");
  });

  test("支持切换按部门团队/按模型三维明细、AI 深度解读与导出 CSV", async () => {
    mockedGetOrgUsage.mockResolvedValue(report);
    const onAskInChat = vi.fn();
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-csv");
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    render(<ReportsTab auth={auth} orgName="启序实验室" onAskInChat={onAskInChat} />);
    await screen.findByText("趋势 · 按扣费");

    // 切到按部门团队
    fireEvent.click(screen.getByRole("radio", { name: "按部门团队" }));
    expect(screen.getByText("核心研发")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "核心研发 预算使用率" })).toBeInTheDocument();

    // 切到按模型
    fireEvent.click(screen.getByRole("radio", { name: "按模型" }));
    expect(screen.getByText("glm-5.2")).toBeInTheDocument();

    // 点击 AI 深度解读
    fireEvent.click(screen.getByRole("button", { name: "让 AI 深度解读本周期用量" }));
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("启序实验室"));

    // 点击导出 CSV
    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
    expect(createUrlSpy).toHaveBeenCalledTimes(1);

    createUrlSpy.mockRestore();
    revokeUrlSpy.mockRestore();
  });

  test("首屏失败可原地重试并恢复完整报表", async () => {
    mockedGetOrgUsage
      .mockRejectedValueOnce(new Error("backend unavailable"))
      .mockResolvedValueOnce(report);
    render(<ReportsTab auth={auth} />);

    expect(await screen.findByText("加载组织报表失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("总请求数")).toBeInTheDocument();
    await waitFor(() => expect(mockedGetOrgUsage).toHaveBeenCalledTimes(2));
  });
});
