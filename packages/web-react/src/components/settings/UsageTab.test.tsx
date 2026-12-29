/**
 * UsageTab 测试。
 *
 * 覆盖：
 *   1. 图表化窗口口径（顶部 pill 切换调 getMyUsageReport、stat 卡渲染窗口数据、
 *      按模型 top5 + 「其他」合并逻辑、Token/趋势图桩化 canvas 不崩）；
 *   2. 组队(delegate)归组展示（原有用例全部保留）：
 *      - 无 delegate → 与现状一致；旧后端缺字段兼容；
 *      - 含 delegate 父行 → 徽标 + 展开 per-agent；delegate_only pill。
 *
 * api 网络层全 mock；useChart 走保留 deps/ref effect 语义的可观测桩。
 */

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { DependencyList, RefObject } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  AuthSession,
  SessionMeta,
  UsageReport,
  UsageReportWindow,
  UsageResponse,
  UsageSessionRow,
} from "../../lib/types";
import { UsageTab, appendSessionRows, topModelsWithOther } from "./UsageTab";

const { chartConstructed } = vi.hoisted(() => ({ chartConstructed: vi.fn() }));

// 精确保留 useChart 的 effect/deps/ref 语义，仅把真实 Chart.js 构造替换为可观测桩。
vi.mock("../charts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../charts")>();
  const { useEffect } = await import("react");
  return {
    ...actual,
    useChart: (
      canvasRef: RefObject<HTMLCanvasElement | null>,
      _configBuilder: unknown,
      deps: DependencyList,
    ) => {
      useEffect(() => {
        if (canvasRef.current) chartConstructed(canvasRef.current);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps);
    },
  };
});

vi.mock("../../lib/api", () => ({
  api: {
    getUsage: vi.fn(),
    getMyUsageReport: vi.fn(),
    listSessions: vi.fn().mockResolvedValue([]),
  },
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { setDeveloperModeEnabled } from "../../lib/developerMode";

const mockedGetUsage = vi.mocked(api.getUsage);
const mockedGetReport = vi.mocked(api.getMyUsageReport);
const mockedListSessions = vi.mocked(api.listSessions);

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeResponse(rows: UsageSessionRow[]): UsageResponse {
  return {
    summary: {
      input_tokens: "1000",
      output_tokens: "500",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      requests_total: "3",
      billed_credits: "220",
      // 累计实际扣费用独立值，避免与会话行 billed "220" 文本碰撞。
      debited_credits: "999",
    },
    legacy_unattributed: {
      requests: "0",
      input_tokens: "0",
      output_tokens: "0",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      billed_credits: "0",
    },
    savings: {
      savings_credits: "0",
      savings_is_estimate: false,
      savings_unavailable: false,
      savings_rows_skipped: 0,
    },
    cache: { hit_rate: null },
    sessions: { rows, limit: 20, offset: 0, has_more: false },
    ledger: { rows: [], next_before: null },
    cutoff_started_at: "2026-07-01T00:00:00.000Z",
  };
}

function makeReport(window: UsageReportWindow = "7d"): UsageReport {
  return {
    window,
    summary: {
      requests: "42",
      input_tokens: "123456",
      output_tokens: "7890",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      credits: "888",
    },
    trend: [
      { bucket: "2026-07-04", requests: "10", credits: "200" },
      { bucket: "2026-07-05", requests: "32", credits: "688" },
    ],
    models: [
      { model: "glm-5.2", requests: "30", credits: "600", input_tokens: "1000", output_tokens: "200", cache_read_tokens: "10", cache_write_tokens: "2" },
      { model: "gpt-5.5", requests: "12", credits: "288", input_tokens: "400", output_tokens: "80", cache_read_tokens: "0", cache_write_tokens: "0" },
    ],
    ledger: {
      trend: [
        { bucket: "2026-07-04", credited: "0", debited: "200" },
        { bucket: "2026-07-05", credited: "1000", debited: "688" },
      ],
      by_reason: [{ reason: "charge", debited: "888" }],
    },
  };
}

function chatRow(overrides: Partial<UsageSessionRow> = {}): UsageSessionRow {
  return {
    session_id: "uuid-chat-1",
    requests: "2",
    input_tokens: "800",
    output_tokens: "400",
    cache_read_tokens: "0",
    cache_write_tokens: "0",
    billed_credits: "220",
    last_used_at: "2026-07-04T12:00:00.000Z",
    delegate_credits: "0",
    delegate_requests: "0",
    delegate_only: false,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  setDeveloperModeEnabled(false);
});
beforeEach(() => {
  vi.clearAllMocks();
  // 默认两端点都成功（个别用例可覆盖）。
  mockedGetUsage.mockResolvedValue(makeResponse([chatRow()]));
  mockedGetReport.mockResolvedValue(makeReport("7d"));
  mockedListSessions.mockResolvedValue([]);
});

describe("UsageTab 图表化窗口口径", () => {
  test("首屏用量失败可原地重试并恢复，失败态不伪装成空数据", async () => {
    mockedGetUsage
      .mockRejectedValueOnce(new Error("backend unavailable"))
      .mockResolvedValueOnce(makeResponse([chatRow()]));
    render(<UsageTab auth={auth} />);
    expect(await screen.findByText("加载用量统计失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("累计请求")).toBeInTheDocument();
    expect(mockedGetUsage).toHaveBeenCalledTimes(2);
  });

  test("报表先于用量摘要返回时，摘要完成后仍会首次绘制四张图", async () => {
    const usage = deferred<UsageResponse>();
    const report = deferred<UsageReport>();
    mockedGetUsage.mockReturnValue(usage.promise);
    mockedGetReport.mockReturnValue(report.promise);

    render(<UsageTab auth={auth} />);

    await act(async () => {
      report.resolve(makeReport("7d"));
      await report.promise;
      // 冲刷报表状态与对应 useChart effect；此时摘要仍 loading，canvas 尚未挂载。
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
    expect(chartConstructed).not.toHaveBeenCalled();

    await act(async () => {
      usage.resolve(makeResponse([chatRow()]));
      await usage.promise;
    });

    // 默认模式渲染 3 张核心图表（隐藏 Token 构成）；展开技术明细后渲染全部 4 张图
    await waitFor(() => expect(document.querySelectorAll("canvas")).toHaveLength(3));
    await waitFor(() => expect(chartConstructed).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByTestId("usage-tech-details-toggle"));
    await waitFor(() => expect(document.querySelectorAll("canvas")).toHaveLength(4));
  });

  test("首屏默认 7d 拉取，stat 卡默认展示请求与积分；展开技术明细后显示 token", async () => {
    render(<UsageTab auth={auth} />);
    // 首屏默认窗口 7d
    await waitFor(() => expect(mockedGetReport).toHaveBeenCalledWith(auth, "7d"));
    expect(await screen.findByText("42")).toBeInTheDocument();
    expect(screen.getAllByText("888").length).toBeGreaterThan(0);
    // 默认隐藏原始 token 统计
    expect(screen.queryByText("输入 token")).toBeNull();
    expect(screen.queryByText("输出 token")).toBeNull();

    // 展开技术明细后可见输入/输出 token
    fireEvent.click(screen.getByTestId("usage-tech-details-toggle"));
    expect(screen.getAllByText("12.3万").length).toBeGreaterThan(0);
    expect(screen.getAllByText("7,890").length).toBeGreaterThan(0);
    const trendTable = screen.getByRole("table", { name: "积分消耗趋势，近 7 天" });
    expect(within(trendTable).getByRole("cell", { name: "688 积分" })).toBeInTheDocument();
  });

  test("切换窗口分段控件 → 以新窗口重拉 getMyUsageReport；主视图走 underline Tabs", async () => {
    render(<UsageTab auth={auth} />);
    await screen.findByText("42");
    expect(screen.getByRole("tablist", { name: "用量视图" })).toHaveAttribute(
      "data-tabs-variant",
      "underline",
    );
    expect(screen.getByRole("tab", { name: "用量概览" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "总览" })).toBeNull();
    expect(screen.getByTestId("usage-tech-details-toggle")).toHaveClass("[@media(hover:none)]:min-h-11");
    expect(screen.getByText(/重复上下文复用比例/)).toBeInTheDocument();
    mockedGetReport.mockResolvedValue(makeReport("30d"));
    fireEvent.click(screen.getByRole("radio", { name: "30 天" }));
    await waitFor(() => expect(mockedGetReport).toHaveBeenCalledWith(auth, "30d"));
  });

  test("累计口径不回退：累计请求 + 累计实际扣费保留（全生命周期）", async () => {
    render(<UsageTab auth={auth} />);
    // requests_total=3 / debited_credits=999（全量口径，独立于窗口）
    expect(await screen.findByText("累计请求")).toBeInTheDocument();
    expect(screen.getByText("累计实际扣费")).toBeInTheDocument();
    expect(screen.getByText("999")).toBeInTheDocument();
  });
});

describe("topModelsWithOther（按积分降序 top5 + 合并其他）", () => {
  test("不足 5 项：原样降序，丢弃 0 积分项", () => {
    const tokens = { input_tokens: "1", output_tokens: "1", cache_read_tokens: "0", cache_write_tokens: "0" };
    const out = topModelsWithOther([
      { model: "a", requests: "1", credits: "30", ...tokens },
      { model: "b", requests: "1", credits: "70", ...tokens },
      { model: "c", requests: "1", credits: "0", ...tokens },
    ]);
    expect(out).toEqual([
      { label: "b", credits: 70 },
      { label: "a", credits: 30 },
    ]);
  });

  test("超过 5 项：前 5 保留，其余合并为「其他」", () => {
    const models = Array.from({ length: 7 }, (_, i) => ({
      model: `m${i}`,
      requests: "1",
      credits: String((7 - i) * 10), // 70,60,50,40,30,20,10
      input_tokens: "1",
      output_tokens: "1",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
    }));
    const out = topModelsWithOther(models);
    expect(out.map((o) => o.label)).toEqual(["m0", "m1", "m2", "m3", "m4", "其他"]);
    // 其他 = m5(20) + m6(10) = 30
    expect(out[5]).toEqual({ label: "其他", credits: 30 });
  });

  test("全零 → 空数组（调用方显示空态）", () => {
    expect(
      topModelsWithOther([{ model: "a", requests: "0", credits: "0", input_tokens: "0", output_tokens: "0", cache_read_tokens: "0", cache_write_tokens: "0" }]),
    ).toEqual([]);
  });
});

describe("UsageTab delegate 归组展示与技术明细收纳", () => {
  test("无 delegate 数据:默认隐藏 session_id 与 token；展开技术明细后可见 session_id 且无组队控件", async () => {
    mockedGetUsage.mockResolvedValue(makeResponse([chatRow()]));
    render(<UsageTab auth={auth} />);

    expect(await screen.findByText("未命名对话")).toBeInTheDocument();
    expect(screen.queryByText("uuid-chat-1")).toBeNull();
    expect(screen.queryByText(/token/)).toBeNull();

    fireEvent.click(screen.getByTestId("usage-tech-details-toggle"));
    expect(screen.getByText("uuid-chat-1")).toBeInTheDocument();
    expect(screen.queryByText(/含组队/)).not.toBeInTheDocument();
    expect(screen.queryByText("组队")).not.toBeInTheDocument();
  });

  test("旧后端兼容:行缺 delegate 字段也按无组队渲染", async () => {
    const legacy = chatRow();
    delete legacy.delegate_credits;
    delete legacy.delegate_requests;
    delete legacy.delegate_only;
    mockedGetUsage.mockResolvedValue(makeResponse([legacy]));
    render(<UsageTab auth={auth} />);

    expect(await screen.findByText("未命名对话")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("usage-tech-details-toggle"));
    expect(screen.getByText("uuid-chat-1")).toBeInTheDocument();
    expect(screen.queryByText(/含组队/)).not.toBeInTheDocument();
    expect(screen.queryByText("组队")).not.toBeInTheDocument();
  });

  test("含组队父会话行:默认收起子代理明细，展开技术明细后支持查看 per-agent 明细并可收起", async () => {
    mockedGetUsage.mockResolvedValue(
      makeResponse([
        chatRow({
          session_id: "webmr-p1",
          requests: "5",
          billed_credits: "220",
          delegate_credits: "120",
          delegate_requests: "4",
          delegate_only: false,
          delegates: [
            {
              delegate_agent_id: "coder",
              model: "glm-5.2",
              requests: "2",
              billed_credits: "60",
            },
            {
              delegate_agent_id: "hidden-reviewer",
              model: "glm-5.2",
              requests: "1",
              billed_credits: "50",
            },
          ],
        }),
      ]),
    );
    render(<UsageTab auth={auth} />);

    expect(await screen.findByText("220")).toBeInTheDocument();
    // 默认模式隐藏子代理拆解按钮
    expect(screen.queryByRole("button", { name: /含组队 120 积分/ })).toBeNull();

    fireEvent.click(screen.getByTestId("usage-tech-details-toggle"));
    expect(screen.getByText("webmr-p1")).toBeInTheDocument();
    // 徽标 = 展开按钮
    const badge = screen.getByRole("button", { name: /含组队 120 积分/ });
    expect(badge).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("质量审查员")).not.toBeInTheDocument();

    fireEvent.click(badge);
    expect(badge).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("质量审查员")).toBeInTheDocument();
    expect(screen.getByText("coder")).toBeInTheDocument();
    expect(screen.getByText(/glm-5\.2 · 2 次/)).toBeInTheDocument();
    expect(screen.getByText("60")).toBeInTheDocument();
    expect(screen.getByText("50")).toBeInTheDocument();

    fireEvent.click(badge);
    expect(badge).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("质量审查员")).not.toBeInTheDocument();
  });

  test("delegate_only 行:开启开发者模式后直接展示「组队」pill 与子代理明细", async () => {
    setDeveloperModeEnabled(true);
    mockedGetUsage.mockResolvedValue(
      makeResponse([
        chatRow({
          session_id: "dlg-orphan-1",
          requests: "1",
          billed_credits: "25",
          delegate_credits: "25",
          delegate_requests: "1",
          delegate_only: true,
          delegates: [
            {
              delegate_agent_id: "coder",
              model: "glm-5.2",
              requests: "1",
              billed_credits: "25",
            },
          ],
        }),
      ]),
    );
    render(<UsageTab auth={auth} />);

    expect(await screen.findByText("dlg-orphan-1")).toBeInTheDocument();
    expect(screen.getByText("组队")).toBeInTheDocument();
    const badge = screen.getByRole("button", { name: /含组队 25 积分/ });
    fireEvent.click(badge);
    expect(screen.getByText("coder")).toBeInTheDocument();
  });

  test("早期未归属请求默认隐藏，展开技术明细后展示", async () => {
    const res = makeResponse([chatRow()]);
    res.legacy_unattributed.requests = "7";
    mockedGetUsage.mockResolvedValue(res);
    render(<UsageTab auth={auth} />);

    expect(await screen.findByText("未命名对话")).toBeInTheDocument();
    expect(screen.queryByText(/早期请求未归属/)).toBeNull();

    fireEvent.click(screen.getByTestId("usage-tech-details-toggle"));
    expect(screen.getByText(/另有 7 次早期请求未归属到具体会话/)).toBeInTheDocument();
  });
});

describe("UsageTab 总览 / 按模型切换", () => {
  test("按模型视图列出每个型号的请求与积分，不再把长尾收成其他", async () => {
    render(<UsageTab auth={auth} />);
    expect(await screen.findByText("按模型积分构成")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "按模型" }));
    expect(await screen.findByRole("columnheader", { name: "模型" })).toBeInTheDocument();
    expect(screen.getByText("glm-5.2")).toBeInTheDocument();
    expect(screen.getByText("gpt-5.5")).toBeInTheDocument();
    expect(screen.queryByText("按模型积分构成")).not.toBeInTheDocument();
  });
});

describe("UsageTab 会话标题与口径说明", () => {
  test("listSessions 返回标题时默认隐藏 12 位 session_id，展开技术明细后展示", async () => {
    mockedListSessions.mockResolvedValue([
      { id: "uuid-chat-1", title: "写周报" } as SessionMeta,
    ]);
    render(<UsageTab auth={auth} />);
    expect(await screen.findByText("写周报")).toBeInTheDocument();
    expect(screen.queryByText("uuid-chat-1")).toBeNull();
    fireEvent.click(screen.getByTestId("usage-tech-details-toggle"));
    expect(screen.getByText("uuid-chat-1")).toBeInTheDocument();
  });

  test("默认全局查询与展示，不渲染项目范围选择器或项目口径提示（OCV5-1001）", async () => {
    render(<UsageTab auth={auth} onOpenProjectSettings={vi.fn()} />);
    expect(await screen.findByText("用量统计")).toBeInTheDocument();
    expect(mockedGetUsage).toHaveBeenCalledWith(auth, { sessionsLimit: 20 });
    expect(mockedGetReport).toHaveBeenCalledWith(auth, "7d");
    expect(screen.queryByRole("combobox", { name: /项目范围/ })).toBeNull();
    expect(screen.queryByText(/按会话当时所属项目统计/)).not.toBeInTheDocument();
    expect(screen.queryByText(/当前聊天项目还没绑定任务看板/)).not.toBeInTheDocument();
  });
});

describe("UsageTab 空态", () => {
  test("窗口内全 0:所有可见图都走文字空态,不挂 canvas 画假坐标轴", async () => {
    const zero = makeReport("7d");
    zero.summary = {
      requests: "0",
      input_tokens: "0",
      output_tokens: "0",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      credits: "0",
    };
    zero.trend = zero.trend.map((p) => ({ ...p, requests: "0", credits: "0" }));
    zero.models = [];
    mockedGetReport.mockResolvedValue(zero);
    render(<UsageTab auth={auth} />);
    expect(await screen.findByText("累计请求")).toBeInTheDocument();
    expect(screen.getAllByText("该时段暂无积分消耗数据。").length).toBeGreaterThan(0);
    expect(screen.getAllByText("该时段暂无请求数据。").length).toBeGreaterThan(0);
    expect(screen.getAllByText("该时段暂无模型用量。").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("usage-tech-details-toggle"));
    expect(screen.getAllByText("该时段暂无用量数据。").length).toBeGreaterThan(0);
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
    expect(chartConstructed).not.toHaveBeenCalled();
  });
});

// 二期(t-628):会话明细是 offset 分页,翻页期间新会话插到前面会让下一页重发上一页末尾的行。
describe("appendSessionRows(会话明细翻页去重)", () => {
  test("同 session_id 的行只保留首次出现的那份,其余原样追加", () => {
    const a = chatRow({ session_id: "s-a", billed_credits: "1" });
    const b = chatRow({ session_id: "s-b", billed_credits: "2" });
    const bDup = chatRow({ session_id: "s-b", billed_credits: "999" });
    const c = chatRow({ session_id: "s-c", billed_credits: "3" });
    const merged = appendSessionRows([a, b], [bDup, c]);
    expect(merged.map((r) => r.session_id)).toEqual(["s-a", "s-b", "s-c"]);
    expect(merged[1].billed_credits).toBe("2");
  });

  test("同一页内部重复也只留一份;空输入返回空数组", () => {
    const a = chatRow({ session_id: "s-a" });
    expect(appendSessionRows([], [a, chatRow({ session_id: "s-a" })])).toHaveLength(1);
    expect(appendSessionRows([], [])).toEqual([]);
  });
});

describe("UsageTab 会话明细翻页", () => {
  test("下一页重发上一页末尾的会话时只渲染一行,offset 仍按服务端行数推进", async () => {
    const first = makeResponse([chatRow({ session_id: "uuid-chat-1" }), chatRow({ session_id: "uuid-chat-2" })]);
    first.sessions.has_more = true;
    // 第二页把 uuid-chat-2 又送了一遍(它在服务端被新会话顶后了一位)。
    const second = makeResponse([chatRow({ session_id: "uuid-chat-2" }), chatRow({ session_id: "uuid-chat-3" })]);
    second.sessions.offset = 2;
    mockedGetUsage.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    setDeveloperModeEnabled(true);
    render(<UsageTab auth={auth} />);
    expect(await screen.findByText("uuid-chat-2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByText("uuid-chat-3")).toBeInTheDocument();

    expect(screen.getAllByText("uuid-chat-2")).toHaveLength(1);
    expect(screen.getAllByText(/^uuid-chat-\d$/)).toHaveLength(3);
    expect(mockedGetUsage).toHaveBeenLastCalledWith(
      auth,
      expect.objectContaining({ sessionsOffset: 2 }),
    );
    // has_more=false → 「加载更多」收起
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
  });
});

describe("UsageTab 真按日明细视图与交互可达性", () => {
  test("按日查看按钮补齐 focus-visible 环与触屏最小高度，点击后优先展示真实自然日聚合与标注清晰的会话分组", async () => {
    const reportWithSeries = {
      ...makeReport("7d"),
      series: [
        { bucket: "2026-07-04", requests: "11", credits: "210" },
        { bucket: "2026-07-05", requests: "31", credits: "678" },
      ],
    } as UsageReport;
    mockedGetReport.mockResolvedValue(reportWithSeries);
    render(<UsageTab auth={auth} />);

    const dailyBtn = await screen.findByRole("button", { name: "按日查看 →" });
    expect(dailyBtn).toHaveClass("focus-visible:ring-2", "[@media(hover:none)]:min-h-11");
    fireEvent.click(dailyBtn);

    const summary = await screen.findByTestId("usage-daily-summary");
    expect(within(summary).getByText(/每日用量汇总/)).toBeInTheDocument();
    expect(within(summary).getByTestId("daily-bucket-2026-07-05")).toHaveTextContent("-678");
    expect(within(summary).getByTestId("daily-bucket-2026-07-05")).toHaveTextContent("31 次请求");
    expect(within(summary).getByTestId("daily-bucket-2026-07-04")).toHaveTextContent("-210");

    const sessionsBlock = screen.getByTestId("usage-daily-sessions");
    expect(within(sessionsBlock).getByText("按会话查看（最近活跃日）")).toBeInTheDocument();
    expect(within(sessionsBlock).getByText("已加载 1 条会话")).toBeInTheDocument();
  });
});
