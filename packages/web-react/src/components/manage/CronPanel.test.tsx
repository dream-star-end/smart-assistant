import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ProjectScopeProvider } from "../../hooks/useProjectScope";
import { ApiError, api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, CronJob } from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import { CronPanel } from "./CronPanel";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

/** TimeAgo / Tooltip 需要 Provider 祖先;Toast 是本面板写成功的唯一回执,必须真挂。 */
function mountPanel() {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <CronPanel auth={auth} />
      </TooltipProvider>
    </ToastProvider>,
  );
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 冲干净整条 promise 链（对账里 async 包装的 await 有多个微任务跳）后再断言。 */
async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const ACTIVE: CronJob = {
  id: "j1",
  label: "每日早报",
  prompt: "汇总昨天进展",
  schedule: "0 8 * * *",
  deliver: "webchat",
  enabled: true,
  nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
  lastRunAt: new Date(Date.now() - 3_600_000).toISOString(),
};
const DONE: CronJob = {
  id: "j2",
  label: "提醒我开会",
  prompt: "提醒我开会",
  schedule: "30 9 26 7 *",
  oneshot: true,
  enabled: false,
  lastRunAt: new Date(Date.now() - 7_200_000).toISOString(),
};
const PAUSED: CronJob = {
  id: "j3",
  label: "周报",
  prompt: "汇总本周",
  schedule: "0 10 * * 1",
  enabled: false,
};

describe("CronPanel 写路径:乐观更新 + 局部替换 + Toast(不再整表塌回加载态)", () => {
  test("启停期间列表不塌回骨架,开关立即落态,成功后有 Toast 回执", async () => {
    const list = vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE]);
    const pending = deferred<{ ok: boolean }>();
    const update = vi.spyOn(api, "updateCron").mockReturnValue(pending.promise);
    mountPanel();

    expect(await screen.findByText("每日早报")).toBeInTheDocument();
    expect(screen.getByText("启用中")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "启用「每日早报」" }));

    // 乐观:请求还没回来,状态已经变;且整张列表仍在(没有骨架、没有行消失)。
    expect(await screen.findByText("已停用")).toBeInTheDocument();
    expect(screen.getByText("每日早报")).toBeInTheDocument();
    expect(screen.queryByText("加载中…")).not.toBeInTheDocument();
    expect(update).toHaveBeenCalledWith(auth, "j1", { enabled: false });

    pending.resolve({ ok: true });
    // 写成功的回执 = Toast(留在原地的写操作),而不是"什么都没发生"。
    expect(await screen.findByText("已停用「每日早报」")).toBeInTheDocument();
    // 后台对账重拉一次,用于回填后端算的 nextRunAt —— 但全程不进 loading 分支。
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("加载中…")).not.toBeInTheDocument();
  });

  test("启停失败:乐观值回滚 + 错误走 Toast(不再挂在几屏之外的顶部横幅)", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE]);
    vi.spyOn(api, "updateCron").mockRejectedValue(
      new ApiError({ status: 500, message: "boom（追踪号 req-x）", requestId: "req-x" }),
    );
    mountPanel();

    fireEvent.click(await screen.findByRole("switch", { name: "启用「每日早报」" }));

    // 追踪号不进正文,收进「复制追踪号」按钮(UI-0 Toast,UI-SPEC §1.1 C6)。
    const alert = (await screen.findByText("操作失败")).closest("[role=alert]") as HTMLElement;
    expect(alert).not.toHaveTextContent("req-x");
    expect(within(alert).getByRole("button", { name: "复制追踪号" })).toHaveAttribute("title", "追踪号 req-x");
    expect(screen.queryByText(/boom/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("启用中")).toBeInTheDocument());
  });
});

describe("CronPanel 状态与信息层次", () => {
  test("三态可辨:启用中 / 已停用 / 已完成,且列表不再甩裸 cron", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE, DONE, PAUSED]);
    mountPanel();

    expect(await screen.findByText("每日早报")).toBeInTheDocument();
    expect(screen.getByText("启用中")).toBeInTheDocument();
    // 中文排程可读,cron 原串收进 Tooltip(未悬停时不在文档里)。
    expect(screen.getByText("每天 08:00")).toBeInTheDocument();
    expect(screen.queryByText("0 8 * * *")).not.toBeInTheDocument();

    // 停用/已完成默认收进折叠分组;展开后两者语义分得开。
    fireEvent.click(screen.getByRole("button", { name: /已停用 \/ 已完成 · 2/ }));
    expect(await screen.findByText("已完成")).toBeInTheDocument();
    expect(screen.getByText("已停用")).toBeInTheDocument();
    // 已完成的一次性任务不给"把开关拨回去"这种假出口,给「再跑一次」。
    expect(screen.getByRole("button", { name: "再跑一次" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "启用「提醒我开会」" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用「周报」" })).toBeInTheDocument();
  });

  test("删除确认带后果说明,成功后行局部消失并给 Toast", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE]);
    const del = vi.spyOn(api, "deleteCron").mockResolvedValue({ ok: true });
    mountPanel();

    // 行上不再有垃圾桶:删除在编辑表单底部(点行展开)。
    fireEvent.click(await screen.findByRole("button", { name: "编辑「每日早报」" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除任务" }));
    expect(await screen.findByText("删除定时任务「每日早报」？")).toBeInTheDocument();
    expect(screen.getByText("删除后该任务不再执行，且无法恢复。")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith(auth, "j1"));
    expect(await screen.findByText("已删除「每日早报」")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("每日早报")).not.toBeInTheDocument());
  });
});

describe("CronPanel 空态与表单", () => {
  test("空态给可点 CTA 与预设 chips,点 chip 直接预填表单", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    mountPanel();

    expect(await screen.findByText("还没有定时任务")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "每天 9:00 日报" }));

    expect(await screen.findByDisplayValue("每日早报")).toBeInTheDocument();
    expect(screen.getByDisplayValue("汇总我昨天的进展与今天要做的事，简明推送给我。")).toBeInTheDocument();
    // 预览是"将创建：<每天 09:00> · 重复执行",结果值单独成槽(升到 text-fg)。
    expect(screen.getByText("每天 09:00")).toBeInTheDocument();
  });

  test("表单控件走 Input/Select/Textarea 原语:字号锁 text-base md:text-sm(防 iOS 聚焦缩放)", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    mountPanel();

    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));
    const title = await screen.findByPlaceholderText("周报提醒");
    expect(title.className).toContain("text-base");
    expect(title.className).toContain("md:text-sm");
    const prompt = screen.getByPlaceholderText(/到点要专家做什么/);
    expect(prompt.className).toContain("text-base");
    // 裸 <select> 已被自定义 Select 原语取代,同样继承该字号。
    const selectTriggers = document.querySelectorAll("[data-oc-select-trigger]");
    expect(selectTriggers.length).toBeGreaterThan(0);
    for (const el of selectTriggers) {
      expect(el.className).toContain("text-base");
    }
  });

  test("创建失败:错误内联渲染在发起它的表单里,不再飞到面板顶部", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    vi.spyOn(api, "createCron").mockRejectedValue(
      new ApiError({ status: 500, message: "nope（追踪号 req-y）", requestId: "req-y" }),
    );
    const { container } = mountPanel();

    fireEvent.click(await screen.findByRole("button", { name: "每天 9:00 日报" }));
    fireEvent.click(await screen.findByRole("button", { name: "创建任务" }));

    const msg = await screen.findByText("创建失败（追踪号 req-y）");
    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    expect(form?.contains(msg)).toBe(true);
    expect(within(msg.closest("[role=alert]") as HTMLElement).getByRole("button", { name: "关闭提示" })).toBeInTheDocument();
  });

  test("创建成功:表单收起 + Toast 回执,列表不塌回加载态", async () => {
    const list = vi.spyOn(api, "listCron").mockResolvedValue([]);
    const create = vi
      .spyOn(api, "createCron")
      .mockResolvedValue({ ok: true, job: { ...ACTIVE, id: "new1", label: "每日早报" } });
    mountPanel();

    fireEvent.click(await screen.findByRole("button", { name: "每天 9:00 日报" }));
    fireEvent.click(await screen.findByRole("button", { name: "创建任务" }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0][1]).toMatchObject({ schedule: "0 9 * * *", oneshot: false });
    expect(await screen.findByText("已创建定时任务")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "创建任务" })).not.toBeInTheDocument();
    expect(screen.queryByText("加载中…")).not.toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });
});

/**
 * 后台对账是**整表覆盖**，而它在飞的时候界面还能继续变。没有顺序栅栏时，一张过期快照
 * 既能复活已删任务，也能把更早的状态盖回更新的乐观值上。
 */
describe("CronPanel 后台对账的顺序栅栏", () => {
  test("启停后删除：迟到的旧对账快照不得把已删任务写回列表", async () => {
    const stale = deferred<CronJob[]>();
    let calls = 0;
    const list = vi.spyOn(api, "listCron").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return [ACTIVE];
      // 第 2 次 = 启停成功后发出的对账，慢；它拍到的还是「删除之前」的表。
      if (calls === 2) return stale.promise;
      return [];
    });
    vi.spyOn(api, "updateCron").mockResolvedValue({ ok: true });
    const del = vi.spyOn(api, "deleteCron").mockResolvedValue({ ok: true });
    mountPanel();

    // ① 启停成功 → 发出慢速对账
    fireEvent.click(await screen.findByRole("switch", { name: "启用「每日早报」" }));
    expect(await screen.findByText("已停用「每日早报」")).toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));

    // ② 用户随即删除该任务，行正确移除
    fireEvent.click(screen.getByRole("button", { name: "编辑「每日早报」" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除任务" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith(auth, "j1"));
    await waitFor(() => expect(screen.queryByText("每日早报")).not.toBeInTheDocument());

    // ③ 旧对账这才返回：栅栏必须整体丢弃它，任务不得复活
    stale.resolve([ACTIVE]);
    await flush();
    expect(screen.queryByText("每日早报")).not.toBeInTheDocument();
    expect(screen.getByText("还没有定时任务")).toBeInTheDocument();
  });

  test("两次启停的对账响应乱序：先发的旧快照不得盖掉较新的结果", async () => {
    const firstReconcile = deferred<CronJob[]>();
    const secondReconcile = deferred<CronJob[]>();
    let calls = 0;
    const list = vi.spyOn(api, "listCron").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return [ACTIVE];
      if (calls === 2) return firstReconcile.promise;
      if (calls === 3) return secondReconcile.promise;
      return [ACTIVE];
    });
    vi.spyOn(api, "updateCron").mockResolvedValue({ ok: true });
    mountPanel();

    fireEvent.click(await screen.findByRole("switch", { name: "启用「每日早报」" }));
    expect(await screen.findByText("已停用「每日早报」")).toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole("switch", { name: "启用「每日早报」" }));
    expect(await screen.findByText("已启用「每日早报」")).toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));

    // 较新的那次对账先落地：这是当前真值
    secondReconcile.resolve([{ ...ACTIVE, enabled: true }]);
    await flush();
    expect(screen.getByText("启用中")).toBeInTheDocument();

    // 较早发出的对账后到（乱序）：必须被丢弃，不能把状态倒回「已停用」
    firstReconcile.resolve([{ ...ACTIVE, enabled: false }]);
    await flush();
    expect(screen.getByText("启用中")).toBeInTheDocument();
    expect(screen.queryByText("已停用")).not.toBeInTheDocument();
  });
});

/**
 * 「会话组」（未绑定看板的聊天项目）作用域下没有可查的任务表。改造前 cronBlocked 只用来跳过
 * 请求，主体区照常落进「还没有定时任务 / 创建第一个」—— 把用户的任务表渲染成"不存在"（P1）。
 */
describe("CronPanel 未绑定聊天项目作用域", () => {
  const CHAT = { id: "chat_unbound_01", name: "momo 号日常", boardProjectId: null };

  function mountScoped(token: string) {
    // ProjectScopeProvider 自己拉工作项目列表（原生 fetch，不经 api 代理）。
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    // 作用域走 URL 深链：Provider 在 useState 初始化时同步读 ?project=，首次渲染就是该作用域；
    // localStorage 里的 token 要等一个 effect 才生效，首帧会以「全部项目」多发一次 listCron。
    window.history.replaceState({}, "", `/?project=${encodeURIComponent(token)}`);
    return render(
      <ToastProvider>
        <TooltipProvider>
          <ProjectScopeProvider auth={auth} chatProjects={[CHAT]} userId="u1">
            <CronPanel auth={auth} />
          </ProjectScopeProvider>
        </TooltipProvider>
      </ToastProvider>,
    );
  }

  test("不再渲染假空态：给出「没有绑定工作项目」的解释与切作用域出口，且不发 listCron", async () => {
    const list = vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE]);
    mountScoped(CHAT.id);

    expect(await screen.findByText("这个会话组没有绑定工作项目")).toBeInTheDocument();
    expect(screen.queryByText("还没有定时任务")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "创建第一个定时任务" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /新建/ })).not.toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();

    // 出口：切回「全部项目」后才真正拉表并显示任务。
    fireEvent.click(screen.getByRole("button", { name: "查看全部项目的定时任务" }));
    expect(await screen.findByText("每日早报")).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe("CronPanel 行内信息可达性", () => {
  test("排程只显示中文、不甩裸 cron；下次执行的精确时刻直接可见；心跳任务有标识", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([{ ...ACTIVE, heartbeat: true }]);
    mountPanel();

    // 排程只显示中文;裸 cron 是实现细节,不上行面,行内也不再有可聚焦的提示触发器(整行已是按钮,不能嵌套可聚焦元素)。
    expect(await screen.findByText("每天 08:00")).toBeInTheDocument();
    expect(screen.queryByText("0 8 * * *")).not.toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    // 精确时刻从 title 升为可见文本：MM-DD HH:mm。
    expect(screen.getByText(/（\d{2}-\d{2} \d{2}:\d{2}）/)).toBeInTheDocument();
    expect(screen.getByText("心跳探针")).toBeInTheDocument();
  });

  test("「某时一次」的日期时间控件带 min，过去的时刻在选择器里就被禁掉", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));
    // 切到「某时一次」：自定义 Select 触发器打开后点选选项。
    const modeSelect = document.querySelector("[data-oc-select-trigger]") as HTMLButtonElement;
    fireEvent.click(modeSelect);
    fireEvent.click(screen.getByRole("option", { name: "某时一次" }));
    const input = await screen.findByLabelText("日期时间");
    expect(input).toHaveAttribute("type", "datetime-local");
    expect(input.getAttribute("min")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  });
});

describe("CronPanel 送达通道由后端下发", () => {
  test("挂载时拉 /api/cron/channels,不可用通道不展示", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    vi.spyOn(api, "listCronChannels").mockResolvedValue([
      { value: "webchat", available: true },
      { value: "local", available: true },
      { value: "telegram", available: false },
    ]);
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));
    const deliverSelect = await screen.findByLabelText("送达方式");
    await waitFor(() => {
      if (deliverSelect.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(deliverSelect);
      }
      const values = [...document.querySelectorAll('[role="option"]')].map((o) =>
        o.getAttribute("data-value"),
      );
      expect(values).toContain("webchat");
      expect(values).toContain("local");
      expect(values).not.toContain("telegram");
    });
    expect(screen.queryByRole("option", { name: "Telegram" })).not.toBeInTheDocument();
  });

  test("拉取失败只回退网页对话 / 仅记录,不把没有绑定入口的 Telegram 写死摆出来(SET-05)", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    vi.spyOn(api, "listCronChannels").mockRejectedValue(new Error("offline"));
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));
    fireEvent.click(await screen.findByLabelText("送达方式"));
    expect(await screen.findByRole("option", { name: "网页对话" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "仅记录" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Telegram" })).not.toBeInTheDocument();
  });

  test("后端明确下发 telegram 可用时才可选,hint 不再引导去已移除的偏好页开关", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    vi.spyOn(api, "listCronChannels").mockResolvedValue([
      { value: "webchat", available: true },
      { value: "telegram", available: true },
    ]);
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));
    const deliverSelect = await screen.findByLabelText("送达方式");
    await waitFor(() => {
      if (deliverSelect.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(deliverSelect);
      }
      expect(screen.getByRole("option", { name: "Telegram" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("option", { name: "Telegram" }));
    expect(await screen.findByText("结果推送到 Telegram。")).toBeInTheDocument();
    expect(screen.queryByText(/设置 → 偏好|Telegram 通知/)).not.toBeInTheDocument();
  });

  test("存量 deliver=telegram 的任务仍按中文标签回显,编辑时保留原值", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([{ ...ACTIVE, deliver: "telegram" }]);
    vi.spyOn(api, "listCronChannels").mockResolvedValue([
      { value: "webchat", available: true },
      { value: "local", available: true },
    ]);
    mountPanel();
    expect(await screen.findByText("Telegram")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: `编辑「${ACTIVE.label}」` }));
    const deliverSelect = await screen.findByLabelText("送达方式");
    expect(deliverSelect).toHaveAttribute("data-value", "telegram");
    expect(deliverSelect).toHaveTextContent("Telegram");
  });

  test("deliverLabel 对未知值原样回显", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([{ ...ACTIVE, deliver: "discord" }]);
    vi.spyOn(api, "listCronChannels").mockResolvedValue([
      { value: "webchat", available: true },
      { value: "local", available: true },
    ]);
    mountPanel();
    expect(await screen.findByText("discord")).toBeInTheDocument();
  });
});

describe("CronPanel 行(OCV5-360:整行一个点按目标,开关是唯一行内控件)", () => {
  test("行上没有铅笔 / 垃圾桶;点行展开编辑表单,再点收起", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE]);
    mountPanel();
    const row = await screen.findByRole("button", { name: "编辑「每日早报」" });
    expect(screen.queryByRole("button", { name: "删除「每日早报」" })).not.toBeInTheDocument();
    expect(row).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(row);
    expect(await screen.findByRole("button", { name: "保存修改" })).toBeInTheDocument();
    expect(row).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(row);
    await waitFor(() => expect(screen.queryByRole("button", { name: "保存修改" })).not.toBeInTheDocument());
  });

  test("开关在行按钮之外(点开关只启停,不展开表单)", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE]);
    const update = vi.spyOn(api, "updateCron").mockResolvedValue({ ok: true });
    mountPanel();
    const sw = await screen.findByRole("switch", { name: "启用「每日早报」" });
    const row = screen.getByRole("button", { name: "编辑「每日早报」" });
    expect(row.contains(sw)).toBe(false);
    fireEvent.click(sw);
    await waitFor(() => expect(update).toHaveBeenCalledWith(auth, "j1", { enabled: false }));
    expect(screen.queryByRole("button", { name: "保存修改" })).not.toBeInTheDocument();
  });

  test("状态 = 圆点 + 文字(不是徽章);指令两行截断;已过点只给圆点着色", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([
      { ...ACTIVE, nextRunAt: new Date(Date.now() - 6 * 3_600_000).toISOString() },
    ]);
    mountPanel();
    const status = await screen.findByText("启用中");
    expect(status).toHaveAttribute("data-cron-status");
    // 圆点颜色走状态别名(UI-0 StatusPill):启用中 = done 色调。
    expect(status.querySelector(".bg-status-done")).not.toBeNull();
    const desc = screen.getByText("汇总昨天进展");
    expect(desc).toHaveClass("line-clamp-2");
    expect(desc).not.toHaveClass("block");
    const overdue = document.querySelector("[data-cron-overdue]") as HTMLElement;
    expect(overdue).toHaveTextContent(/已过点 · 原定/);
    expect(overdue).not.toHaveClass("text-warning");
    expect(overdue.querySelector(".bg-status-attention")).not.toBeNull();
  });

  test("编辑表单底部可删除;新建表单没有删除入口", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE]);
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "新建" }));
    await screen.findByRole("button", { name: "创建任务" });
    expect(screen.queryByRole("button", { name: "删除任务" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "编辑「每日早报」" }));
    const del = await screen.findByRole("button", { name: "删除任务" });
    expect(del.closest("[data-cron-form-actions]")).not.toBeNull();
  });

  test("表单移动端:排程控件两列网格不溢出,操作条窄屏吸底", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));
    await screen.findByRole("button", { name: "创建任务" });
    const grid = document.querySelector("[data-cron-schedule-fields]") as HTMLElement;
    expect(grid).toHaveClass("grid", "grid-cols-2", "sm:flex");
    const bar = document.querySelector("[data-cron-form-actions]") as HTMLElement;
    expect(bar).toHaveClass("max-md:sticky", "max-md:bottom-0");
  });

  test("支持立即试跑并自动展开执行历史记录，点击记录按钮懒加载历史列表", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE]);
    const now = Date.now();
    const runNow = vi.spyOn(api, "runCronNow").mockResolvedValue({
      ok: true,
      run: {
        id: "manual-cp-1",
        jobId: "j1",
        trigger: "manual",
        status: "succeeded",
        startedAt: now - 800,
        finishedAt: now,
        durationMs: 800,
        summary: "今日早报已生成并推送",
        error: null,
        delivered: true,
      },
    });
    const listRuns = vi.spyOn(api, "listCronRuns").mockResolvedValue([
      {
        id: "sched-cp-1",
        jobId: "j1",
        trigger: "scheduled",
        status: "failed",
        startedAt: now - 5000,
        finishedAt: now - 4500,
        durationMs: 500,
        summary: null,
        error: "积分余额不足，执行中止",
      },
    ]);
    mountPanel();

    fireEvent.click(await screen.findByRole("button", { name: "立即试跑「每日早报」" }));
    await waitFor(() => expect(runNow).toHaveBeenCalledWith(auth, "j1"));
    expect(await screen.findByText("试跑「每日早报」完成")).toBeInTheDocument();
    const panel = await screen.findByTestId("cron-history-panel-j1");
    expect(within(panel).getByText("今日早报已生成并推送")).toBeInTheDocument();
    expect(within(panel).getByText(/800ms/)).toBeInTheDocument();

    // 刷新执行记录拉取后端完整列表
    fireEvent.click(within(panel).getByRole("button", { name: "刷新执行记录" }));
    await waitFor(() => expect(listRuns).toHaveBeenCalledWith(auth, "j1"));
    expect(await within(panel).findByText("积分余额不足，执行中止")).toBeInTheDocument();
  });

  test("P1-9: 新增工作日/每月/每 N 小时友好周期，高级 Cron 默认折叠，非上海时区展示本地时间换算预览", async () => {
    const origDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      const real = new origDateTimeFormat(locales, options);
      if (!options?.timeZone) {
        return {
          ...real,
          resolvedOptions: () => ({ ...real.resolvedOptions(), timeZone: "UTC" }),
          formatToParts: real.formatToParts.bind(real),
          format: real.format.bind(real),
        } as unknown as Intl.DateTimeFormat;
      }
      return real;
    } as unknown as typeof Intl.DateTimeFormat);

    vi.spyOn(api, "listCron").mockResolvedValue([]);
    const createCron = vi.spyOn(api, "createCron").mockResolvedValue({ ok: true, job: ACTIVE });
    mountPanel();

    fireEvent.click(await screen.findByRole("button", { name: "创建第一个定时任务" }));

    // 高级执行选项（执行方式/指定模型/思考深度/项目归属/自定义 Cron 表达式）统一折叠，默认关闭
    const advDetails = (await screen.findByTestId("cron-advanced-details")) as HTMLDetailsElement;
    expect(advDetails.open).toBe(false);
    expect(within(advDetails).getByText("高级执行选项 ▾")).toBeInTheDocument();
    expect(within(advDetails).getByTestId("cron-execution-fields")).toBeInTheDocument();
    expect(within(advDetails).getByTestId("cron-project-mode-select")).toBeInTheDocument();
    expect(within(advDetails).getByTestId("cron-advanced-input")).toBeInTheDocument();

    // 非 Asia/Shanghai 时区（UTC）下，默认 09:00 北京时间并排展示「约合你本地时间 01:00」
    const localPreview = await screen.findByTestId("cron-local-time-preview");
    expect(localPreview).toHaveTextContent("约合你本地时间 01:00");

    // 切到「工作日（周一至周五）」
    const modeSelect = document.querySelector("[data-oc-select-trigger]") as HTMLButtonElement;
    fireEvent.click(modeSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="weekdays"]')!);
    expect(await screen.findByText("每周一至五 09:00")).toBeInTheDocument();

    // 切到「每月」并选 15 号
    fireEvent.click(modeSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="monthly"]')!);
    const monthdaySelect = await screen.findByTestId("cron-monthday-select");
    fireEvent.click(monthdaySelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="15"]')!);
    expect(await screen.findByText("每月15日 09:00")).toBeInTheDocument();

    // 切到「每 N 小时」并填每 4 小时第 15 分，创建任务
    fireEvent.click(modeSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="hourly"]')!);
    fireEvent.change(await screen.findByTestId("cron-every-hours-input"), { target: { value: "4" } });
    fireEvent.change(screen.getByTestId("cron-hourly-minute-input"), { target: { value: "15" } });
    expect(await screen.findByText("每 4 小时的第 15 分")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/到点要专家做什么/), {
      target: { value: "每 4 小时检查一次服务健康状态" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建任务" }));
    await waitFor(() =>
      expect(createCron).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({ schedule: "15 */4 * * *", oneshot: false }),
      ),
    );
  });
});
