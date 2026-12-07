import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../../components/ui";
import type {
  GovernanceOverviewResponse,
  PendingGovernanceApproval,
} from "../../../lib/api/governanceApi";
import { ApiError } from "../../../lib/api/http";
import GovernancePage from "./index";

const getGovernanceOverview = vi.fn();
const setGovernanceMode = vi.fn();
const unlockGovernanceBreaker = vi.fn();
const autoAuditGovernanceBreaker = vi.fn();
const decideGovernanceApproval = vi.fn();
const autoAuditGovernanceApproval = vi.fn();
const resumeGovernanceApproval = vi.fn();

vi.mock("../../../lib/api/governanceApi", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/api/governanceApi")>(
    "../../../lib/api/governanceApi",
  );
  return {
    ...actual,
    getGovernanceOverview: (...args: unknown[]) => getGovernanceOverview(...args),
    setGovernanceMode: (...args: unknown[]) => setGovernanceMode(...args),
    unlockGovernanceBreaker: (...args: unknown[]) => unlockGovernanceBreaker(...args),
    autoAuditGovernanceBreaker: (...args: unknown[]) => autoAuditGovernanceBreaker(...args),
    decideGovernanceApproval: (...args: unknown[]) => decideGovernanceApproval(...args),
    autoAuditGovernanceApproval: (...args: unknown[]) => autoAuditGovernanceApproval(...args),
    resumeGovernanceApproval: (...args: unknown[]) => resumeGovernanceApproval(...args),
  };
});

function makeApproval(
  over: Partial<PendingGovernanceApproval> = {},
): PendingGovernanceApproval {
  return {
    id: "gov-blast-001",
    kind: "blast_voucher",
    status: "pending",
    code: "BILLING_CORE_LOCKED",
    scope: "billing_noncore",
    branch: "feat/selfhost-fix",
    sha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    trainId: "train-20261127-01",
    ticketId: "OCV5-914",
    version: 1,
    sha256: "e3b0c44298fc1c149afbf4c8996fb924",
    title: "放行计费辅助适配层改动",
    plainSummary: "本次仅调整日志与超时兜底，不改动扣费公式与账本余额写入逻辑。",
    approveEffect: "签发 4 小时一次性凭证并自动续跑当前发版列车",
    rejectEffect: "终止本次发版并退回工程师整改",
    files: ["packages/commercial/src/billing/proxyBilling.ts"],
    totalChangedFiles: 1,
    safetyLights: [
      {
        key: "commercialIsolation",
        label: "商业版隔离",
        level: "green",
        detail: "仅限个人自托管分支，未触碰商业生产分支",
      },
      {
        key: "billingFormulaSafety",
        label: "计费公式安全",
        level: "yellow",
        detail: "命中计费目录辅助文件，需人工复核确认无扣费变更",
      },
      {
        key: "dataIntegrity",
        label: "数据安全",
        level: "green",
        detail: "无破坏性 DDL 或删表操作",
      },
      {
        key: "rollbackSafety",
        label: "可回滚保障",
        level: "unknown",
        detail: "暂未采集到历史回滚基准数据",
      },
    ],
    stewardVerdict: {
      present: true,
      verdict: "approve",
      authorFamily: "Anthropic Claude",
      stewardFamily: "OpenAI GPT",
      stewardModel: "gpt-5.4",
      hmacVerified: true,
      summary: "跨家族审计确认未改动任何计费公式或 SQL 写路径。",
    },
    createdAt: "2026-11-27T01:00:00Z",
    expiresAt: "2026-11-28T01:00:00Z",
    ...over,
  };
}

function makeOverview(
  over: Partial<GovernanceOverviewResponse> = {},
): GovernanceOverviewResponse {
  return {
    enabled: true,
    mode: {
      mode: "autonomous",
      effectiveMode: "autonomous",
      corrupt: false,
      autoMergeFrozen: false,
      reason: "默认全自动运行",
      updatedAt: "2026-11-27T00:30:00Z",
      updatedBy: "admin:uid3",
    },
    breaker: {
      tripped: false,
      cardLines: [],
      costTripped: false,
      recentRollbacks: 0,
    },
    pendingApprovals: [makeApproval()],
    recentDecisions: [
      makeApproval({
        id: "gov-prev-001",
        status: "approved",
        title: "历史放行记录",
        decision: {
          action: "approve",
          decidedBy: "admin:uid3",
          decidedAt: "2026-11-26T18:00:00Z",
          issuedArtifactId: "voucher-prev-99",
          resumeStatus: "not_started_busy",
        },
      }),
    ],
    cockpit: {
      available: true,
      generatedAt: "2026-11-27T01:20:00Z",
      overallLight: "unknown",
      gauges: [
        {
          id: "delivery",
          title: "交付稳定性",
          light: "green",
          summary: "近 7 天发版成功率保持在安全区间",
          metrics: [
            { label: "7 天回滚", value: "0 次" },
            { label: "成功率", value: "100%" },
          ],
        },
        {
          id: "telemetry",
          title: "远端指标采集",
          light: "unknown",
          summary: "本周尚未采集到完整样本",
          metrics: [{ label: "样本数", value: "N/A" }],
        },
      ],
    },
    auditTrail: [
      {
        ts: "2026-11-27T01:10:00Z",
        action: "check_blast_radius",
        label: "爆破半径安全拦截",
        actor: "deploy-train",
        outcome: "blocked",
        detail: "拦截 1 个计费目录文件，已生成审批单 gov-blast-001",
      },
    ],
    ...over,
  };
}

function renderPage() {
  return render(
    <TooltipProvider>
      <GovernancePage />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("GovernancePage", () => {
  test("renders disabled notice gracefully on 404 or 403", async () => {
    getGovernanceOverview.mockRejectedValueOnce(
      new ApiError({
        status: 404,
        code: "SELFHOST_GOVERNANCE_DISABLED",
        message: "disabled",
      }),
    );

    renderPage();

    expect(
      await screen.findByText("自治治理控制面仅在个人版自托管实例启用"),
    ).toBeInTheDocument();
  });

  test("renders unknown gray lights, honest audit heading, recommendation summary, and expandable technical details", async () => {
    getGovernanceOverview.mockResolvedValueOnce(makeOverview());

    renderPage();

    expect(await screen.findByText("运行健康 · 近 7 天回滚 0 次")).toBeInTheDocument();
    expect(screen.getByText("放行计费辅助适配层改动")).toBeInTheDocument();
    expect(screen.getByText("宿主记录的近期治理操作流水")).toBeInTheDocument();
    expect(screen.queryByText(/不可篡改/)).not.toBeInTheDocument();
    // Policy copy communicates strict auto-audit & commercial hard-lock clearly
    expect(
      screen.getAllByText(/不转人工兜底队列/).length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/商业分支物理硬锁永久禁止/).length).toBeGreaterThanOrEqual(2);
    // Card safety light uses compact "待核验", cockpit gauge uses "未采集 / 待核验"
    expect(screen.getByText("待核验")).toBeInTheDocument();
    expect(screen.getAllByText("未采集 / 待核验").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("建议批准")).toBeInTheDocument();
    expect(screen.getByText("跨家族审计确认未改动任何计费公式或 SQL 写路径。")).toBeInTheDocument();

    // Technical details (files & steward model metadata) are collapsed by default.
    expect(screen.queryByText("packages/commercial/src/billing/proxyBilling.ts")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /查看技术详情/ }));
    expect(screen.getByText("packages/commercial/src/billing/proxyBilling.ts")).toBeInTheDocument();
    expect(screen.getByText(/OpenAI GPT（gpt-5\.4） · 复核通过 · 签章有效/)).toBeInTheDocument();
  });

  test("shows red alert and clears active autonomous highlight when mode config is corrupt/unknown", async () => {
    getGovernanceOverview.mockResolvedValueOnce(
      makeOverview({
        mode: {
          mode: "autonomous",
          effectiveMode: "unknown",
          corrupt: true,
          autoMergeFrozen: true,
          reason: "mode.json 校验失败",
          updatedAt: "2026-11-27T00:30:00Z",
          updatedBy: "system",
        },
      }),
    );

    renderPage();

    expect(await screen.findByText(/物理总闸配置文件缺失或已损坏/)).toBeInTheDocument();
    expect(screen.queryByText("当前生效")).not.toBeInTheDocument();
  });

  test("switches governance mode via inline confirmation without terminal", async () => {
    const initial = makeOverview();
    const updatedMode = {
      mode: "debt_first" as const,
      effectiveMode: "debt_first" as const,
      corrupt: false,
      autoMergeFrozen: true,
      reason: "先清理历史技术债",
      updatedAt: "2026-11-27T01:30:00Z",
      updatedBy: "admin:uid3",
    };
    getGovernanceOverview
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(makeOverview({ mode: updatedMode }));
    setGovernanceMode.mockResolvedValueOnce({ ok: true, mode: updatedMode });

    renderPage();
    await screen.findByText("全自动自治");

    fireEvent.click(screen.getByRole("button", { name: /仅修债暂停新功能/ }));
    fireEvent.change(screen.getByLabelText("切换总闸原因"), {
      target: { value: "先清理历史技术债" },
    });
    fireEvent.click(screen.getByRole("button", { name: "确认切换" }));

    await waitFor(() => {
      expect(setGovernanceMode).toHaveBeenCalledWith(expect.anything(), {
        mode: "debt_first",
        reason: "先清理历史技术债",
      });
    });
    expect(await screen.findByText("自动合入已冻结")).toBeInTheDocument();
  });

  test("requires >=8 char unlock reason and blocks switching to autonomous while breaker is tripped", async () => {
    const tripped = makeOverview({
      mode: {
        mode: "debt_first",
        effectiveMode: "debt_first",
        corrupt: false,
        autoMergeFrozen: true,
        reason: "熔断自动降级",
        updatedAt: "2026-11-27T01:15:00Z",
        updatedBy: "governor",
      },
      breaker: {
        tripped: true,
        reason: "连续两次健康探针失败",
        train: "train-20261127-99",
        triggeredAt: "2026-11-27T01:15:00Z",
        cardLines: ["1. 发版后 /healthz 超时 30s", "2. 系统已自动回滚至稳定版本"],
        costTripped: false,
        recentRollbacks: 2,
      },
    });
    const unlocked = makeOverview({
      breaker: { tripped: false, cardLines: [], costTripped: false, recentRollbacks: 2 },
    });
    getGovernanceOverview.mockResolvedValueOnce(tripped).mockResolvedValueOnce(unlocked);
    unlockGovernanceBreaker.mockResolvedValueOnce({ ok: true, breaker: unlocked.breaker });

    renderPage();
    expect(await screen.findByText("发版熔断器已触发")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /全自动自治/ })).toBeDisabled();

    // Empty or short (<8 chars) reason keeps unlock disabled.
    const unlockBtn = screen.getByRole("button", { name: /确认根因并一键解锁/ });
    expect(unlockBtn).toBeDisabled();
    fireEvent.change(screen.getByLabelText("熔断解锁原因"), { target: { value: "已修好" } });
    expect(unlockBtn).toBeDisabled();
    expect(unlockGovernanceBreaker).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("熔断解锁原因"), {
      target: { value: "已定位连接池配置并验证恢复" },
    });
    expect(unlockBtn).not.toBeDisabled();
    fireEvent.click(unlockBtn);

    await waitFor(() => {
      expect(unlockGovernanceBreaker).toHaveBeenCalledWith(expect.anything(), {
        reason: "已定位连接池配置并验证恢复",
      });
    });
    expect(await screen.findByText("运行健康 · 近 7 天回滚 2 次")).toBeInTheDocument();
  });

  test("approves pending item with optimistic lock fields and supports safe retry resume on busy train", async () => {
    const busyApproved = makeApproval({
      status: "approved",
      version: 2,
      decision: {
        action: "approve",
        decidedBy: "admin:uid3",
        decidedAt: "2026-11-27T01:35:00Z",
        note: "核对无误，放行",
        issuedArtifactId: "voucher-20261127-abc",
        resumeStatus: "not_started_busy",
      },
    });
    const resumedApproved = makeApproval({
      ...busyApproved,
      decision: {
        ...busyApproved.decision!,
        resumeStatus: "started",
        resumeUnit: "oc-v5-resume-abc",
      },
    });
    getGovernanceOverview
      .mockResolvedValueOnce(makeOverview())
      .mockResolvedValueOnce(makeOverview({ pendingApprovals: [], recentDecisions: [busyApproved] }))
      .mockResolvedValueOnce(makeOverview({ pendingApprovals: [], recentDecisions: [resumedApproved] }));
    decideGovernanceApproval.mockResolvedValueOnce({ ok: true, approval: busyApproved });
    resumeGovernanceApproval.mockResolvedValueOnce({ ok: true, approval: resumedApproved });

    renderPage();
    await screen.findByText("放行计费辅助适配层改动");

    fireEvent.change(screen.getByLabelText("审批备注"), { target: { value: "核对无误，放行" } });
    fireEvent.click(screen.getByRole("button", { name: "批准并自动继续" }));

    await waitFor(() => {
      expect(decideGovernanceApproval).toHaveBeenCalledWith(expect.anything(), "gov-blast-001", {
        decision: "approve",
        note: "核对无误，放行",
        autoResumeTrain: true,
        expectedVersion: 1,
        expectedSha256: "e3b0c44298fc1c149afbf4c8996fb924",
      });
    });

    expect(
      await screen.findByText("当前无阻塞审批单：个人版拦截已交由独立审计 Agent 全自动裁决，不会堆积到人工队列"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /近期已裁决记录/ }));
    expect(screen.getByText(/当前有其他更新进行中，稍后可重试自动发版/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试自动发版" }));
    await waitFor(() => {
      expect(resumeGovernanceApproval).toHaveBeenCalledWith(expect.anything(), "gov-blast-001");
    });
    expect(await screen.findByText("已由你批准生效，正在自动续跑发版")).toBeInTheDocument();
  });

  test("renders head_moved and reconcile_required statuses truthfully without resume button", async () => {
    getGovernanceOverview.mockResolvedValueOnce(
      makeOverview({
        pendingApprovals: [],
        recentDecisions: [
          makeApproval({
            id: "gov-head-001",
            status: "approved",
            title: "主分支前进单",
            decision: {
              action: "approve",
              decidedBy: "admin:uid3",
              decidedAt: "2026-11-27T01:10:00Z",
              issuedArtifactId: "voucher-head-1",
              resumeStatus: "head_moved",
            },
          }),
          makeApproval({
            id: "gov-rec-001",
            status: "reconcile_required",
            title: "需核对异常单",
            lastError: "状态写入中断",
            decision: {
              action: "approve",
              decidedBy: "admin:uid3",
              decidedAt: "2026-11-27T01:12:00Z",
              issuedArtifactId: "voucher-rec-1",
            },
          }),
        ],
      }),
    );

    renderPage();
    await screen.findByText("当前无阻塞审批单：个人版拦截已交由独立审计 Agent 全自动裁决，不会堆积到人工队列");

    // Recent decisions expand by default when pendingApprovals is empty.
    expect(screen.getByText(/代码已有更新，本次未自动发版/)).toBeInTheDocument();
    expect(screen.getByText("需核对状态，请勿重复提交")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /重试自动发版/ })).not.toBeInTheDocument();
  });

  test("aborts in-flight overview fetch on unmount", () => {
    let capturedSignal: AbortSignal | undefined;
    getGovernanceOverview.mockImplementationOnce((_auth: unknown, signal?: AbortSignal) => {
      capturedSignal = signal;
      return new Promise(() => {
        // Keep pending to verify unmount abort.
      });
    });

    const { unmount } = renderPage();
    expect(capturedSignal?.aborted).toBe(false);
    unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });

  test("shows uninitialized warning badge without frozen label and breaker readError alert instead of healthy green", async () => {
    getGovernanceOverview.mockResolvedValueOnce(
      makeOverview({
        mode: {
          mode: "autonomous",
          effectiveMode: "autonomous",
          uninitialized: true,
          autoMergeFrozen: false,
          reason: "模式文件尚未初始化（列车当前默认按全自动放行，建议显式保存运行模式）",
          updatedAt: "2026-11-27T00:30:00Z",
          updatedBy: "system",
        },
        breaker: {
          tripped: false,
          cardLines: [],
          costTripped: false,
          recentRollbacks: 0,
          readError: true,
          readErrorMessage: "breaker.json JSON 解析失败",
        },
      }),
    );

    renderPage();

    expect(await screen.findByText("尚未初始化（默认按全自动放行）")).toBeInTheDocument();
    expect(screen.queryByText("自动合入已冻结")).not.toBeInTheDocument();
    expect(screen.getByText("熔断状态文件读取异常，无法确认健康")).toBeInTheDocument();
    expect(screen.getByText("breaker.json JSON 解析失败")).toBeInTheDocument();
    expect(screen.queryByText(/运行健康/)).not.toBeInTheDocument();
  });

  test("disables retry on starting/running, shows failed reason with retry, and displays expired auto-reissue hint", async () => {
    const failedApproval = makeApproval({
      id: "gov-failed-001",
      status: "approved",
      title: "续跑失败记录",
      decision: {
        action: "approve",
        decidedBy: "admin:uid3",
        decidedAt: "2026-11-27T01:20:00Z",
        issuedArtifactId: "voucher-fail-1",
        resumeStatus: "failed",
        resumeDetail: "systemd unit exited with status 1",
      },
    });
    const retriedApproval = makeApproval({
      ...failedApproval,
      decision: {
        ...failedApproval.decision!,
        resumeStatus: "running",
        resumeUnit: "oc-v5-retry-1",
      },
    });

    getGovernanceOverview
      .mockResolvedValueOnce(
        makeOverview({
          pendingApprovals: [],
          recentDecisions: [
            makeApproval({
              id: "gov-starting-001",
              status: "approved",
              title: "正在拉起发版单",
              decision: {
                action: "approve",
                decidedBy: "admin:uid3",
                decidedAt: "2026-11-27T01:25:00Z",
                issuedArtifactId: "voucher-start-1",
                resumeStatus: "starting",
              },
            }),
            failedApproval,
            makeApproval({
              id: "gov-expired-001",
              status: "expired",
              title: "已过期审批单",
            }),
          ],
        }),
      )
      .mockResolvedValueOnce(makeOverview({ pendingApprovals: [], recentDecisions: [retriedApproval] }));
    resumeGovernanceApproval.mockResolvedValueOnce({ ok: true, approval: retriedApproval });

    renderPage();
    await screen.findByText("当前无阻塞审批单：个人版拦截已交由独立审计 Agent 全自动裁决，不会堆积到人工队列");

    // Recent decisions expand by default when pendingApprovals is empty.
    expect(screen.getByText("已由你批准生效，正在自动续跑发版")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /正在自动发版/ })).toBeDisabled();
    expect(
      screen.getByText("审批已生效，但自动发版未能完成，请点击下方按钮重试；排查详情见「查看技术详情」。"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/systemd unit exited with status 1/)).not.toBeInTheDocument();
    expect(
      screen.getByText("该审批单已过期，下次需要确认时将自动生成新的审批卡。"),
    ).toBeInTheDocument();

    const detailButtons = screen.getAllByRole("button", { name: /查看技术详情/ });
    fireEvent.click(detailButtons[1]!);
    expect(screen.getByText(/systemd unit exited with status 1/)).toBeInTheDocument();

    const retryBtn = screen.getByRole("button", { name: "重试自动发版" });
    expect(retryBtn).not.toBeDisabled();
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(resumeGovernanceApproval).toHaveBeenCalledWith(expect.anything(), "gov-failed-001");
    });
  });

  test("renders agent_auto_strict policy badges and expands agent approved/rejected/error cards by default when pending is empty", async () => {
    getGovernanceOverview.mockResolvedValueOnce(
      makeOverview({
        approvalPolicy: {
          mode: "agent_auto_strict",
          strictFailClosed: true,
          commercialBranchHardLock: true,
          auditModel: "gpt-6.2-astra",
        },
        pendingApprovals: [],
        recentDecisions: [
          makeApproval({
            id: "gov-agent-ok-001",
            status: "approved",
            title: "自动放行日志适配改动",
            decision: {
              action: "approve",
              decidedBy: "agent-auditor:gpt-6.2-astra",
              decidedByKind: "agent_auditor",
              decidedAt: "2026-11-27T02:00:00Z",
              issuedArtifactId: "voucher-agent-001",
              resumeStatus: "started",
              agentAudit: {
                verdict: "approve",
                model: "gpt-6.2-astra",
                summary: "仅调整日志格式与超时重试，不涉及计费公式",
                reason: "核验 diff 仅影响错误处理路径",
                riskLevel: "low",
                checkedAt: "2026-11-27T02:00:00Z",
                durationMs: 1840,
              },
            },
          }),
          makeApproval({
            id: "gov-agent-rej-002",
            status: "rejected",
            title: "拦截危险账本迁移脚本",
            decision: {
              action: "reject",
              decidedBy: "agent-auditor:gpt-6.2-astra",
              decidedByKind: "agent_auditor",
              decidedAt: "2026-11-27T02:05:00Z",
              agentAudit: {
                verdict: "reject",
                model: "gpt-6.2-astra",
                summary: "检测到破坏性 DDL 字段删除，已自动驳回",
                reason: "migrations/009.sql 包含 DROP COLUMN balance_cents",
                riskLevel: "high",
                checkedAt: "2026-11-27T02:05:00Z",
                durationMs: 2150,
              },
            },
          }),
          makeApproval({
            id: "gov-agent-err-003",
            status: "rejected",
            title: "审计超时自动拦截单",
            decision: {
              action: "reject",
              decidedBy: "agent-auditor:gpt-6.2-astra",
              decidedByKind: "agent_auditor",
              decidedAt: "2026-11-27T02:10:00Z",
              agentAudit: {
                verdict: "error",
                model: "gpt-6.2-astra",
                summary: "审计进程超时未返回有效 JSON",
                error: "codex exec timeout after 120s",
                checkedAt: "2026-11-27T02:10:00Z",
                durationMs: 120000,
              },
            },
          }),
        ],
      }),
    );

    renderPage();

    const policyBar = await screen.findByTestId("governance-approval-policy-bar");
    expect(policyBar).toHaveTextContent("独立审计模型：gpt-6.2-astra");
    expect(policyBar).toHaveTextContent("严格 fail-closed 拦截");
    expect(policyBar).toHaveTextContent("商业分支硬锁");

    // Recent decisions are expanded by default when pendingApprovals is empty.
    expect(screen.getByText("已由独立审计 Agent 自动批准生效，正在自动续跑发版")).toBeInTheDocument();
    expect(screen.getByText("已由独立审计 Agent 自动驳回，线上版本保持不变")).toBeInTheDocument();
    expect(screen.getByText("独立审计 Agent 调用异常，已按 fail-closed 自动拦截")).toBeInTheDocument();

    // Must never misattribute Agent decisions to human admin.
    expect(screen.queryByText(/已由你批准/)).not.toBeInTheDocument();
    expect(screen.queryByText(/已由你驳回/)).not.toBeInTheDocument();

    // Model badge, plain summaries, reason and error details are visible.
    expect(screen.getAllByText("gpt-6.2-astra").length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText("仅调整日志格式与超时重试，不涉及计费公式")).toBeInTheDocument();
    expect(screen.getByText(/核验 diff 仅影响错误处理路径/)).toBeInTheDocument();
    expect(screen.getByText("检测到破坏性 DDL 字段删除，已自动驳回")).toBeInTheDocument();
    expect(screen.getByText(/migrations\/009\.sql 包含 DROP COLUMN balance_cents/)).toBeInTheDocument();
    expect(screen.getByText("审计进程超时未返回有效 JSON")).toBeInTheDocument();
    expect(screen.getByText(/codex exec timeout after 120s/)).toBeInTheDocument();

    // Technical details drawer also renders agentAudit duration & model metadata.
    const detailButtons = screen.getAllByRole("button", { name: /查看技术详情/ });
    fireEvent.click(detailButtons[0]!);
    expect(screen.getByText(/耗时 1840 ms/)).toBeInTheDocument();
  });

  test("triggers autoAuditGovernanceBreaker when clicking agent breaker unlock button", async () => {
    const tripped = makeOverview({
      breaker: {
        tripped: true,
        reason: "健康探针超时触发熔断",
        train: "train-20261127-88",
        triggeredAt: "2026-11-27T01:15:00Z",
        cardLines: ["1. /healthz 连续两次超时", "2. 已自动回滚到上一稳定版本"],
        costTripped: false,
        recentRollbacks: 1,
      },
    });
    const unlockedBreaker = {
      tripped: false,
      cardLines: [],
      costTripped: false,
      recentRollbacks: 1,
    };
    const breakerApproval = makeApproval({
      id: "gov-breaker-001",
      kind: "breaker_unlock",
      status: "approved",
      title: "熔断自动审计解锁",
      decision: {
        action: "approve",
        decidedBy: "agent-auditor:gpt-6.2-astra",
        decidedByKind: "agent_auditor",
        decidedAt: "2026-11-27T02:20:00Z",
        agentAudit: {
          verdict: "approve",
          model: "gpt-6.2-astra",
          summary: "根因已修复且健康检查恢复正常，允许自动解锁熔断",
          checkedAt: "2026-11-27T02:20:00Z",
        },
      },
    });

    getGovernanceOverview
      .mockResolvedValueOnce(tripped)
      .mockResolvedValueOnce(makeOverview({ breaker: unlockedBreaker, pendingApprovals: [], recentDecisions: [breakerApproval] }));
    autoAuditGovernanceBreaker.mockResolvedValueOnce({
      ok: true,
      breaker: unlockedBreaker,
      approval: breakerApproval,
    });

    renderPage();
    expect(await screen.findByText("发版熔断器已触发")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /交给独立 Agent 审计解锁/ }));

    await waitFor(() => {
      expect(autoAuditGovernanceBreaker).toHaveBeenCalledWith(expect.anything(), {});
    });
    expect(await screen.findByText("运行健康 · 近 7 天回滚 1 次")).toBeInTheDocument();
    const notice = screen.getByTestId("breaker-auto-audit-notice");
    expect(notice).toHaveTextContent("独立审计 Agent 已核验通过并自动解锁熔断");
    expect(notice).toHaveTextContent("gpt-6.2-astra");
    expect(notice).toHaveTextContent("根因已修复且健康检查恢复正常，允许自动解锁熔断");
  });

  test("triggers autoAuditGovernanceApproval from pending card and migrates result into recent decisions", async () => {
    const auditedApproval = makeApproval({
      status: "approved",
      version: 2,
      decision: {
        action: "approve",
        decidedBy: "agent-auditor:gpt-6.2-astra",
        decidedByKind: "agent_auditor",
        decidedAt: "2026-11-27T02:30:00Z",
        issuedArtifactId: "voucher-auto-777",
        resumeStatus: "started",
        agentAudit: {
          verdict: "approve",
          model: "gpt-6.2-astra",
          summary: "独立审计确认未改扣费公式，自动放行并续跑发版",
          reason: "diff 仅包含重试超时日志",
          riskLevel: "low",
          checkedAt: "2026-11-27T02:30:00Z",
          durationMs: 920,
        },
      },
    });

    getGovernanceOverview
      .mockResolvedValueOnce(makeOverview())
      .mockResolvedValueOnce(makeOverview({ pendingApprovals: [], recentDecisions: [auditedApproval] }));
    autoAuditGovernanceApproval.mockResolvedValueOnce({ ok: true, approval: auditedApproval });

    renderPage();
    await screen.findByText("放行计费辅助适配层改动");

    fireEvent.click(screen.getByRole("button", { name: /交给独立 Agent 自动审计/ }));

    await waitFor(() => {
      expect(autoAuditGovernanceApproval).toHaveBeenCalledWith(expect.anything(), "gov-blast-001", {
        autoResumeTrain: true,
        expectedVersion: 1,
        expectedSha256: "e3b0c44298fc1c149afbf4c8996fb924",
      });
    });

    expect(
      await screen.findByText("当前无阻塞审批单：个人版拦截已交由独立审计 Agent 全自动裁决，不会堆积到人工队列"),
    ).toBeInTheDocument();
    // Auto-audit automatically reveals the migrated decision in recent decisions.
    expect(await screen.findByText("已由独立审计 Agent 自动批准生效，正在自动续跑发版")).toBeInTheDocument();
    expect(screen.getByText("独立审计确认未改扣费公式，自动放行并续跑发版")).toBeInTheDocument();
    expect(screen.queryByText(/已由你批准/)).not.toBeInTheDocument();
  });
});
