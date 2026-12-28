import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import type {
  AuthSession,
  SkillDraftDetail,
  SkillEvalCase,
  SkillEvalGenJob,
  SkillTrainRun,
} from "../../lib/types";
import { SkillEvalSection, SkillTrainSection } from "./SkillOptPanel";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const DIFF_RUN: SkillTrainRun = {
  runId: "r1",
  skillName: "coding-suite",
  status: "diff_ready",
  phase: "diff_ready",
  proposalCount: 1,
  toolCalls: 5,
  error: null,
  summary: "已恢复暂存草稿",
  startedAt: 1000,
  finishedAt: null,
  evalRunId: null,
};

const DRAFT_SUMMARY = {
  name: "coding-suite",
  op: "update" as const,
  baseVersion: "1",
  rationale: "改进理由",
  authoredBy: "ai" as const,
  updatedAt: "t",
};

const DRAFT_DETAIL: SkillDraftDetail = {
  draft: {
    meta: { name: "coding-suite", description: "d" },
    body: "新版正文",
    rawContent: "raw",
    record: {
      name: "coding-suite",
      op: "update",
      baseVersion: "1",
      rationale: "改进理由",
      authoredBy: "ai",
      updatedAt: "t",
      runId: "r1",
      createdAt: "t",
    },
  },
  current: { body: "旧版正文", description: "d" },
};

describe("SkillTrainSection 训练 run 重入", () => {
  test("挂载时从列表找回 diff_ready run → 恢复提示条与草稿入口", async () => {
    vi.spyOn(api, "listSkillTrainRuns").mockResolvedValue([DIFF_RUN]);
    vi.spyOn(api, "getSkillTrainRun").mockResolvedValue(DIFF_RUN);
    vi.spyOn(api, "listSkillDrafts").mockResolvedValue([DRAFT_SUMMARY]);
    vi.spyOn(api, "getSkillDraft").mockResolvedValue(DRAFT_DETAIL);

    render(<SkillTrainSection auth={auth} skillName="coding-suite" rates={null} />);

    // 恢复提示条出现。
    expect(await screen.findByText(/发现一个未处理的训练草稿/)).toBeInTheDocument();
    // diff 入口恢复：草稿视图的合并按钮可见。
    expect(await screen.findByText(/合并到技能库/)).toBeInTheDocument();
    expect(screen.getByText("草稿：coding-suite")).toBeInTheDocument();
  });

  test("放弃训练草稿:服务端失败时 run 原样留着并报错,不再吞错清本地后下次又被找回", async () => {
    vi.spyOn(api, "listSkillTrainRuns").mockResolvedValue([DIFF_RUN]);
    vi.spyOn(api, "getSkillTrainRun").mockResolvedValue(DIFF_RUN);
    vi.spyOn(api, "listSkillDrafts").mockResolvedValue([DRAFT_SUMMARY]);
    vi.spyOn(api, "getSkillDraft").mockResolvedValue(DRAFT_DETAIL);
    const discard = vi
      .spyOn(api, "discardSkillTrainRun")
      .mockRejectedValueOnce(new ApiError({ status: 500, message: "训练服务暂不可用", requestId: "r1" }))
      .mockResolvedValueOnce({ ok: true });

    render(<SkillTrainSection auth={auth} skillName="coding-suite" rates={null} />);
    await screen.findByText("草稿：coding-suite");

    // 触发按钮与确认框的确认键同名「放弃」:确认键只在弹层里找。
    const confirmDiscard = async () => {
      fireEvent.click(screen.getByRole("button", { name: "放弃" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "放弃" }));
    };

    await confirmDiscard();
    // 失败:报在原地,草稿视图仍在。
    expect(await screen.findByText(/训练服务暂不可用/)).toBeInTheDocument();
    expect(screen.getByText("草稿：coding-suite")).toBeInTheDocument();
    expect(discard).toHaveBeenCalledTimes(1);

    // 再试成功:run 卸载,草稿视图消失。
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await confirmDiscard();
    await waitFor(() => expect(screen.queryByText("草稿：coding-suite")).not.toBeInTheDocument());
    expect(discard).toHaveBeenCalledTimes(2);
  });

  test("合并成功(已扣积分):给出留在原地的成功说明,并通知外层失效正文缓存", async () => {
    vi.spyOn(api, "listSkillTrainRuns").mockResolvedValue([DIFF_RUN]);
    vi.spyOn(api, "getSkillTrainRun").mockResolvedValue(DIFF_RUN);
    vi.spyOn(api, "listSkillDrafts").mockResolvedValue([DRAFT_SUMMARY]);
    vi.spyOn(api, "getSkillDraft").mockResolvedValue(DRAFT_DETAIL);
    const merge = vi
      .spyOn(api, "mergeSkillTrainRun")
      .mockResolvedValue({ ok: true, results: [{ name: "coding-suite", ok: true }] });
    const onSkillChanged = vi.fn();

    render(
      <SkillTrainSection
        auth={auth}
        skillName="coding-suite"
        rates={null}
        onSkillChanged={onSkillChanged}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: /合并到技能库/ }));
    fireEvent.click(await screen.findByRole("button", { name: "合并" }));

    await waitFor(() => expect(merge).toHaveBeenCalledWith(auth, "r1"));
    // 合并后整块 run UI 卸载 —— 成功反馈必须落在「卸载后仍然存在」的地方。
    expect(await screen.findByText(/已合并到技能库，可在「正文」页签查看新版本/)).toBeInTheDocument();
    expect(onSkillChanged).toHaveBeenCalledTimes(1);
  });

  test("多份草稿:可逐份切换审阅,合并确认框列出全部将写入项并标注未查看", async () => {
    vi.spyOn(api, "listSkillTrainRuns").mockResolvedValue([DIFF_RUN]);
    vi.spyOn(api, "getSkillTrainRun").mockResolvedValue(DIFF_RUN);
    vi.spyOn(api, "listSkillDrafts").mockResolvedValue([
      DRAFT_SUMMARY,
      { ...DRAFT_SUMMARY, name: "second-skill", op: "create" },
    ]);
    const getDraft = vi.spyOn(api, "getSkillDraft").mockImplementation(
      async (_a, _r, name) =>
        ({
          ...DRAFT_DETAIL,
          draft: { ...DRAFT_DETAIL.draft, record: { ...DRAFT_DETAIL.draft.record, name } },
        }) as SkillDraftDetail,
    );
    vi.spyOn(api, "mergeSkillTrainRun").mockResolvedValue({ ok: true, results: [] });

    render(<SkillTrainSection auth={auth} skillName="coding-suite" rates={null} />);

    // 只看过第 1 份 → 合并确认框必须点破「另外 1 份你还没看过」。
    fireEvent.click(await screen.findByRole("button", { name: /合并到技能库/ }));
    expect(await screen.findByText("其中 1 项你还没查看。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    // 切到第 2 份草稿 → 拉详情并标记已查看。
    fireEvent.click(await screen.findByRole("tab", { name: /second-skill/ }));
    await waitFor(() => expect(getDraft).toHaveBeenCalledWith(auth, "r1", "second-skill"));
    fireEvent.click(await screen.findByRole("button", { name: /合并到技能库/ }));
    await waitFor(() =>
      expect(screen.queryByText(/你还没查看。$/)).not.toBeInTheDocument(),
    );
  });

  test("无可恢复 run 时保持现状（不显示恢复提示）", async () => {
    vi.spyOn(api, "listSkillTrainRuns").mockResolvedValue([]);
    const getRun = vi.spyOn(api, "getSkillTrainRun").mockResolvedValue(DIFF_RUN);

    render(<SkillTrainSection auth={auth} skillName="coding-suite" rates={null} />);

    // 初始说明文案在，训练按钮在。
    expect(await screen.findByText(/训练优化/)).toBeInTheDocument();
    await waitFor(() => expect(api.listSkillTrainRuns).toHaveBeenCalled());
    expect(screen.queryByText(/发现一个未处理的训练草稿/)).not.toBeInTheDocument();
    // 未选中 run → 不应触发单 run 轮询。
    expect(getRun).not.toHaveBeenCalled();
  });
});

// ── AI 生成评测用例(SkillEvalSection) ───────────────────────────────────────

/** getSkillEvals 响应桩(带精确类型,保证 version:1 字面量校验)。 */
function evalsResp(cases: SkillEvalCase[]): Awaited<ReturnType<typeof api.getSkillEvals>> {
  return {
    writable: true,
    evals: cases.length ? { version: 1, cases } : null,
    lastRun: null,
  };
}

describe("SkillEvalSection AI 生成用例", () => {
  test("空用例态:主按钮 → 确认 → 轮询 done → 草稿灌入编辑器(dirty)+ 提示条", async () => {
    vi.spyOn(api, "getSkillEvals").mockResolvedValue(evalsResp([]));
    const gen = vi.spyOn(api, "generateSkillEvals").mockResolvedValue({ ok: true, runId: "g1" });
    vi.spyOn(api, "getSkillEvalGen").mockResolvedValue({
      status: "done",
      cases: [{ id: "gen-1", prompt: "把中文摘要翻译成英文", assertions: ["输出为英文"] }],
    } satisfies SkillEvalGenJob);

    render(<SkillEvalSection auth={auth} skillName="academic-translate" rates={null} />);

    // 空态显眼主按钮存在,点击弹成本确认,确认后调 POST。
    fireEvent.click(await screen.findByRole("button", { name: /AI 生成用例/ }));
    fireEvent.click(await screen.findByRole("button", { name: /接受消耗/ }));
    await waitFor(() => expect(gen).toHaveBeenCalledWith(auth, "academic-translate"));

    // 草稿灌进现有编辑器 → prompt 出现在文本域;提示条出现;保存用例可用(dirty)。
    expect(await screen.findByDisplayValue("把中文摘要翻译成英文")).toBeInTheDocument();
    expect(screen.getByText("AI 草稿已生成，请审阅修改后保存")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /保存用例/ })).toBeEnabled();
  });

  test("空用例态只有两个出口(AI 生成 / 手动添加),不挂灰掉的「保存用例」「运行评测」(OCV5-362)", async () => {
    vi.spyOn(api, "getSkillEvals").mockResolvedValue(evalsResp([]));
    render(<SkillEvalSection auth={auth} skillName="academic-translate" rates={null} />);
    expect(await screen.findByRole("button", { name: /AI 生成用例/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /运行评测/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /保存用例/ })).not.toBeInTheDocument();
    // 手动添加 → 出现一条空用例,用例工具条(含保存 / 运行)随之出现。
    fireEvent.click(screen.getByRole("button", { name: /手动添加/ }));
    expect(await screen.findByRole("button", { name: /保存用例/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /运行评测/ })).toBeInTheDocument();
    expect(screen.getByLabelText("用例 1 的 ID")).toHaveValue("case-1");
  });

  test("已有用例态:次级「补充生成」→ 追加到现有用例;不显示空态主按钮", async () => {
    vi.spyOn(api, "getSkillEvals").mockResolvedValue(
      evalsResp([{ id: "case-1", prompt: "已有任务", assertions: ["断言"] }]),
    );
    const gen = vi.spyOn(api, "generateSkillEvals").mockResolvedValue({ ok: true, runId: "g2" });
    vi.spyOn(api, "getSkillEvalGen").mockResolvedValue({
      status: "done",
      cases: [{ id: "gen-1", prompt: "补充任务", assertions: ["新断言"] }],
    } satisfies SkillEvalGenJob);

    render(<SkillEvalSection auth={auth} skillName="s" rates={null} />);

    // 有用例态:出现「补充生成」次级按钮,且没有空态主按钮(精确名不命中)。
    fireEvent.click(await screen.findByRole("button", { name: /补充生成/ }));
    expect(screen.queryByRole("button", { name: "AI 生成用例" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /接受消耗/ }));
    await waitFor(() => expect(gen).toHaveBeenCalled());

    // 追加:原有 + 新草稿都在编辑器里。
    expect(await screen.findByDisplayValue("补充任务")).toBeInTheDocument();
    expect(screen.getByDisplayValue("已有任务")).toBeInTheDocument();
    expect(screen.getByText("AI 草稿已生成，请审阅修改后保存")).toBeInTheDocument();
  });

  test.each([
    ["模型输出不是合法 JSON", "AI 生成用例失败：模型输出不是合法 JSON"],
    ["生成异常：ECONNRESET /srv/worker", "AI 生成用例失败"],
    ["upstream crashed", "AI 生成用例失败"],
  ])("生成失败:保留操作名，仅附上可展示的原因 %s", async (note, expected) => {
    vi.spyOn(api, "getSkillEvals").mockResolvedValue(evalsResp([]));
    vi.spyOn(api, "generateSkillEvals").mockResolvedValue({ ok: true, runId: "g3" });
    vi.spyOn(api, "getSkillEvalGen").mockResolvedValue({
      status: "failed",
      note,
    } satisfies SkillEvalGenJob);

    render(<SkillEvalSection auth={auth} skillName="s" rates={null} />);
    fireEvent.click(await screen.findByRole("button", { name: /AI 生成用例/ }));
    fireEvent.click(await screen.findByRole("button", { name: /接受消耗/ }));

    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/ECONNRESET|srv\/worker|upstream crashed/);
  });

  test("POST 409 → 友好中文提示(有任务在进行中)", async () => {
    vi.spyOn(api, "getSkillEvals").mockResolvedValue(evalsResp([]));
    vi.spyOn(api, "generateSkillEvals").mockRejectedValue(
      new ApiError({ status: 409, message: "conflict" }),
    );

    render(<SkillEvalSection auth={auth} skillName="s" rates={null} />);
    fireEvent.click(await screen.findByRole("button", { name: /AI 生成用例/ }));
    fireEvent.click(await screen.findByRole("button", { name: /接受消耗/ }));

    expect(
      await screen.findByText("该技能有评测或生成任务在进行中，请稍后再试"),
    ).toBeInTheDocument();
  });

  test("每日自动回归(持续扣费)保存失败 → 开关回滚,不停在「显示开着、实际没开」", async () => {
    vi.spyOn(api, "getSkillEvals").mockResolvedValue(
      evalsResp([{ id: "case-1", prompt: "t", assertions: ["a"] }]),
    );
    const put = vi.spyOn(api, "putSkillEvals").mockRejectedValue(new Error("boom"));

    render(<SkillEvalSection auth={auth} skillName="s" rates={null} />);

    const sw = await screen.findByRole("switch");
    expect(sw).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sw);
    fireEvent.click(await screen.findByRole("button", { name: /开启并接受每日消耗/ }));

    await waitFor(() => expect(put).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false"),
    );
  });

  test("生成中:禁用「运行评测」与「补充生成」,显示进度", async () => {
    vi.spyOn(api, "getSkillEvals").mockResolvedValue(
      evalsResp([{ id: "case-1", prompt: "t", assertions: ["a"] }]),
    );
    vi.spyOn(api, "generateSkillEvals").mockResolvedValue({ ok: true, runId: "g4" });
    // 一直 running → generating 持续为真。
    vi.spyOn(api, "getSkillEvalGen").mockResolvedValue({ status: "running" } satisfies SkillEvalGenJob);

    render(<SkillEvalSection auth={auth} skillName="s" rates={null} />);
    fireEvent.click(await screen.findByRole("button", { name: /补充生成/ }));
    fireEvent.click(await screen.findByRole("button", { name: /接受消耗/ }));

    expect(await screen.findByText(/AI 正在起草评测用例/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /运行评测/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /补充生成/ })).toBeDisabled();
  });
});

// ── 训练启动:差评真实使用记录提示条(SkillTrainSection) ─────────────────────

describe("SkillTrainSection 差评引用提示条", () => {
  const QUEUED_RUN: SkillTrainRun = {
    runId: "r1",
    skillName: "coding-suite",
    status: "queued",
    phase: "queued",
    proposalCount: 0,
    toolCalls: 0,
    error: null,
    summary: null,
    startedAt: 1000,
    finishedAt: null,
    evalRunId: null,
  };

  /** 渲染 → 点「训练优化」→ 过成本确认,进入训练启动。 */
  async function launchTraining() {
    render(<SkillTrainSection auth={auth} skillName="coding-suite" rates={null} />);
    fireEvent.click(await screen.findByRole("button", { name: /训练优化/ }));
    fireEvent.click(await screen.findByRole("button", { name: /接受消耗/ }));
  }

  test("启动响应 feedbackRefs>0 → 渲染差评引用提示条(含条数)", async () => {
    vi.spyOn(api, "listSkillTrainRuns").mockResolvedValue([]);
    vi.spyOn(api, "getSkillTrainRun").mockResolvedValue(QUEUED_RUN);
    const start = vi
      .spyOn(api, "startSkillTrain")
      .mockResolvedValue({ ok: true, runId: "r1", feedbackRefs: 3 });

    await launchTraining();

    await waitFor(() => expect(start).toHaveBeenCalledWith(auth, "coding-suite", { autoEval: true }));
    expect(
      await screen.findByText(/已找到 3 条你差评过的真实使用记录/),
    ).toBeInTheDocument();
  });

  test("启动响应不含 feedbackRefs(旧后端) → 不渲染提示条(容错)", async () => {
    vi.spyOn(api, "listSkillTrainRuns").mockResolvedValue([]);
    vi.spyOn(api, "getSkillTrainRun").mockResolvedValue(QUEUED_RUN);
    vi.spyOn(api, "startSkillTrain").mockResolvedValue({ ok: true, runId: "r1" });

    await launchTraining();

    // 训练已启动(进入 run 面板,出现阶段标签),但差评提示条不存在。
    expect(await screen.findByText(/排队中/)).toBeInTheDocument();
    expect(screen.queryByText(/差评过的真实使用记录/)).not.toBeInTheDocument();
  });

  test("启动响应 feedbackRefs=0 → 不渲染提示条", async () => {
    vi.spyOn(api, "listSkillTrainRuns").mockResolvedValue([]);
    vi.spyOn(api, "getSkillTrainRun").mockResolvedValue(QUEUED_RUN);
    vi.spyOn(api, "startSkillTrain").mockResolvedValue({ ok: true, runId: "r1", feedbackRefs: 0 });

    await launchTraining();

    expect(await screen.findByText(/排队中/)).toBeInTheDocument();
    expect(screen.queryByText(/差评过的真实使用记录/)).not.toBeInTheDocument();
  });
});

describe("SkillEvalSection 只读技能无用例空态引导 Fork（P1-9）", () => {
  test("cases 为空且 !writable 时展示明确说明与直达 Fork 按钮", async () => {
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({
      writable: false,
      evals: null,
      lastRun: null,
    });
    const onFork = vi.fn();

    render(<SkillEvalSection auth={auth} skillName="community-skill" rates={null} onFork={onFork} />);

    expect(
      await screen.findByText("该社区技能未附带评测用例，可复制为自建技能后创建评测。"),
    ).toBeInTheDocument();
    const forkBtn = screen.getByTestId("eval-empty-fork-btn");
    expect(forkBtn).toHaveTextContent("复制为自建技能");
    fireEvent.click(forkBtn);
    expect(onFork).toHaveBeenCalledTimes(1);
  });
});
