import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ApplicationAiReviewCard,
  PayoutAiReviewCard,
  RefundVerifyCard,
  partitionAlertEvidence,
} from "../../../admin/pages/sitePay";
import {
  type CreatorPayoutRequestDto,
  type PublicCheckoutDto,
  type SitePayApplicationDto,
  type SitePayOverviewResponse,
  type SitePayRefundDto,
  computeCreditTransferPreview,
  computeWithdrawalPreview,
  parseYuanInputToCents,
} from "../../../lib/sitePayApi";
import type { SiteItem } from "../../../lib/sitesApi";
import type { AuthSession } from "../../../lib/types";
import { ToastProvider } from "../../ui";
import { SitePayCheckoutPage, safeHttpsAbsoluteUrl } from "../SitePayCheckoutPage";
import { SitePayTab } from "../SitePayTab";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-site-pay-test",
    epoch: 1,
  }),
  getAccessGeneration: () => 1,
  subscribeAccessGeneration: () => () => {},
  beginIdentity: () => 1,
  commitToken: () => true,
  expire: () => true,
};

const BASE_SITE: SiteItem = {
  id: "site-pay-1",
  slug: "resume-studio",
  url: "https://resume-studio.congjianai.com",
  customDomain: null,
  customDomainStatus: "none",
  customDomainTxtName: null,
  customDomainTxtValue: null,
  originSessionId: "sess-1",
  hasServerApi: true,
  title: "极简简历工坊",
  visibility: "public",
  spaMode: true,
  fileCount: 6,
  sizeBytes: 24000,
  contentSha256: "a".repeat(64),
  edgeRevision: 5,
  accessRole: "owner",
  ownerDisplayName: "Creator",
  ownerEmail: "creator@example.com",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
  lastPublishedAt: "2026-12-08T00:00:00.000Z",
};

const SAMPLE_OVERVIEW: SitePayOverviewResponse = {
  config: {
    siteId: "site-pay-1",
    slug: "resume-studio",
    ownerUserId: 42,
    paymentStatus: "approved",
    settlementFrozen: false,
    frozenReason: null,
    singleLimitCents: "20000",
    dailyLimitCents: "200000",
    approvedApplicationId: "app-1",
    approvedContentSha256: "a".repeat(64),
    approvedServerApiSha256: "b".repeat(64),
    approvedPurpose: "在线简历 PDF 导出工具",
    approvedAt: "2026-12-02T00:00:00.000Z",
    lastPatrolAt: "2026-12-09T00:00:00.000Z",
    lastPatrolStatus: "green",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  },
  latestApplication: null,
  account: {
    userId: 42,
    frozenCents: "9900",
    availableCents: "35000",
    withdrawingCents: "0",
    riskFrozenCents: "0",
    withdrawnCents: "15000",
    transferredToCreditsCents: "5000",
    lastVerifiedPayeeName: "张三",
    lastVerifiedPayeeAccount: "wx_zhangsan",
  },
  recentOrders: [
    {
      id: "101",
      orderNo: "SP-20261209-101",
      siteId: "site-pay-1",
      slug: "resume-studio",
      ownerUserId: 42,
      buyerSub: "clv_buyer_99",
      sku: "pdf-export",
      title: "高清 PDF 导出包",
      amountCents: "4990",
      provider: "wechat_v3",
      providerOrder: "wx_101",
      qrcodeUrl: null,
      h5Url: null,
      returnUrl: "https://resume-studio.congjianai.com/thanks",
      status: "paid",
      earningStatus: "frozen",
      paidAt: "2026-12-09T10:00:00.000Z",
      matureAt: "2026-12-12T10:00:00.000Z",
      maturedAt: null,
      refundedAt: null,
      expiresAt: "2026-12-09T10:30:00.000Z",
      createdAt: "2026-12-09T09:59:00.000Z",
      updatedAt: "2026-12-09T10:00:00.000Z",
    },
  ],
  recentPayouts: [],
  openAlerts: [],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("sitePayApi 整数分 BigInt 精度计算", () => {
  test("25% 全包提现手续费按整数分精确四舍五入且 fee + net === gross", () => {
    expect(parseYuanInputToCents("100")).toBe(10000n);
    expect(parseYuanInputToCents("123.45")).toBe(12345n);
    expect(parseYuanInputToCents("123.456")).toBeNull();
    expect(parseYuanInputToCents("-10")).toBeNull();

    const p100 = computeWithdrawalPreview(10000n);
    expect(p100.feeBps).toBe(2500);
    expect(p100.feeCents).toBe(2500n);
    expect(p100.netCents).toBe(7500n);
    expect(p100.feeCents + p100.netCents).toBe(10000n);

    // 边界舍入：100.02 元 -> (10002 * 25 + 50) / 100 = 2501 分
    const pEdge = computeWithdrawalPreview(10002n);
    expect(pEdge.feeCents).toBe(2501n);
    expect(pEdge.netCents).toBe(7501n);
    expect(pEdge.feeCents + pEdge.netCents).toBe(10002n);

    // 0% 单向转算力：1 分 = 1 积分
    const t = computeCreditTransferPreview(12345n);
    expect(t.feeCents).toBe(0n);
    expect(t.creditsAdded).toBe(12345n);
  });
});

describe("SitePayTab 站点「支付与收益」工作台", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  const ZERO_ACCOUNT = {
    userId: 42,
    frozenCents: "0",
    availableCents: "0",
    withdrawingCents: "0",
    riskFrozenCents: "0",
    withdrawnCents: "0",
    transferredToCreditsCents: "0",
    lastVerifiedPayeeName: null,
    lastVerifiedPayeeAccount: null,
  };

  const UNOPENED_OVERVIEW: SitePayOverviewResponse = {
    config: {
      ...SAMPLE_OVERVIEW.config,
      paymentStatus: "none",
      approvedApplicationId: null,
      approvedAt: null,
    },
    latestApplication: null,
    account: ZERO_ACCOUNT,
    recentOrders: [],
    recentPayouts: [],
    openAlerts: [],
  };

  const SAMPLE_PAYOUT_ALIPAY: CreatorPayoutRequestDto = {
    id: "pay-prev-1",
    requestNo: "PO-20261201-001",
    userId: 42,
    grossCents: "15000",
    feeBps: 2500,
    feeCents: "3750",
    netCents: "11250",
    payeeType: "alipay",
    payeeName: "张三",
    payeeAccount: "zhangsan@example.com",
    payeeBankName: null,
    payeeNameChanged: false,
    creatorNote: null,
    status: "settled",
    aiModel: "antigravity-gemini-4-hydrogen",
    aiRiskLevel: "green",
    aiRecommendation: "approve",
    aiSummary: "正常",
    aiFindings: [],
    aiSnapshot: {},
    aiReviewedAt: "2026-12-01T12:00:00.000Z",
    adminUserId: 7,
    adminDecision: "approved",
    adminNote: null,
    payoutReference: "ALI-20261201-888",
    decidedAt: "2026-12-01T12:30:00.000Z",
    settledAt: "2026-12-01T12:30:00.000Z",
    createdAt: "2026-12-01T11:00:00.000Z",
    updatedAt: "2026-12-01T12:30:00.000Z",
  };

  beforeEach(() => {
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/resume-studio/pay" && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          ...SAMPLE_OVERVIEW,
          recentPayouts: [SAMPLE_PAYOUT_ALIPAY],
        });
      }
      if (url === "/api/sites/resume-studio/pay/apply" && init?.method === "POST") {
        return jsonResponse({
          application: {
            id: "app-new-1",
            siteId: "site-pay-1",
            slug: "resume-studio",
            ownerUserId: 42,
            triggerKind: "initial",
            businessSummary: "为「极简简历工坊」提供在线数字服务收款",
            pricingDesc: "按网站页面展示价格收取",
            refundPolicy: "交付异常或重复扣款 7 天内全额原路退款",
            contactInfo: "Creator · creator@example.com",
            contentSha256: "a".repeat(64),
            serverApiSha256: "b".repeat(64),
            edgeRevision: 5,
            status: "pending_admin",
            aiModel: null,
            aiRiskLevel: null,
            aiRecommendation: null,
            aiSummary: null,
            aiFindings: [],
            aiSuggestedSingleLimitCents: null,
            aiSuggestedDailyLimitCents: null,
            aiReviewedAt: null,
            adminUserId: null,
            adminDecision: null,
            adminNote: null,
            decidedAt: null,
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        });
      }
      if (url === "/api/creator/earnings/transfer-credits" && init?.method === "POST") {
        return jsonResponse({
          transferId: "tr-1",
          amountCents: "12345",
          creditsAdded: "12345",
          walletBalanceAfter: "17345",
          account: {
            ...SAMPLE_OVERVIEW.account,
            availableCents: "22655",
            transferredToCreditsCents: "17345",
          },
        });
      }
      if (url === "/api/creator/earnings/withdraw" && init?.method === "POST") {
        return jsonResponse({
          payout: {
            id: "pay-req-1",
            requestNo: "PO-20261209-001",
            userId: 42,
            grossCents: "20000",
            feeBps: 2500,
            feeCents: "5000",
            netCents: "15000",
            payeeType: "alipay",
            payeeName: "李四",
            payeeAccount: "wx_zhangsan",
            payeeBankName: null,
            payeeNameChanged: true,
            creatorNote: null,
            status: "pending_admin",
            aiModel: "antigravity-gemini-4-hydrogen",
            aiRiskLevel: "yellow",
            aiRecommendation: "review",
            aiSummary: "收款实名变更需人工复核。",
            aiFindings: [],
            aiSnapshot: {},
            aiReviewedAt: "2026-12-09T12:00:00.000Z",
            adminUserId: null,
            adminDecision: null,
            adminNote: null,
            payoutReference: null,
            decidedAt: null,
            settledAt: null,
            createdAt: "2026-12-09T12:00:00.000Z",
            updatedAt: "2026-12-09T12:00:00.000Z",
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  test("未开通且零余额时仅渲染极简引导卡，无空表格与底层术语，且支持 1 键自动带入开通申请", async () => {
    const applyFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/resume-studio/pay") {
        return jsonResponse(UNOPENED_OVERVIEW);
      }
      if (url === "/api/sites/resume-studio/pay/apply" && init?.method === "POST") {
        return jsonResponse({
          application: {
            id: "app-1",
            siteId: "site-pay-1",
            slug: "resume-studio",
            ownerUserId: 42,
            triggerKind: "initial",
            businessSummary: "为「极简简历工坊」提供在线数字服务收款",
            pricingDesc: "按网站页面展示价格收取",
            refundPolicy: "交付异常或重复扣款 7 天内全额原路退款",
            contactInfo: "Creator · creator@example.com",
            contentSha256: "a".repeat(64),
            serverApiSha256: "b".repeat(64),
            edgeRevision: 5,
            status: "pending_admin",
            aiModel: null,
            aiRiskLevel: null,
            aiRecommendation: null,
            aiSummary: null,
            aiFindings: [],
            aiSuggestedSingleLimitCents: null,
            aiSuggestedDailyLimitCents: null,
            aiReviewedAt: null,
            adminUserId: null,
            adminDecision: null,
            adminNote: null,
            decidedAt: null,
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    vi.stubGlobal("fetch", applyFetch);

    render(
      <ToastProvider>
        <SitePayTab auth={AUTH} site={BASE_SITE} />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("site-pay-tab")).toBeInTheDocument();
    expect(screen.getByTestId("site-pay-status-badge")).toHaveTextContent("未开通");
    expect(screen.getByText("微信扫码收款")).toBeInTheDocument();
    expect(screen.getByText("0% 转积分或满 ¥100 提现")).toBeInTheDocument();
    expect(screen.getByText("AI 一键完成对接")).toBeInTheDocument();

    // 不渲染空 ¥0.00 仪表盘和空表格
    expect(screen.queryByTestId("site-pay-open-transfer-btn")).not.toBeInTheDocument();
    expect(screen.queryByTestId("site-pay-open-withdraw-btn")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    // 严禁暴露底层术语
    const bodyText = document.body.textContent ?? "";
    expect(bodyText).not.toMatch(/ctx\.pay|Gemini 4 Hydrogen|算力套餐桶|T\+3|原价直付|代码指纹|幂等键|SKU|Native/);

    // 1 键打开开通弹窗并直接提交，无需手填任何字段
    fireEvent.click(screen.getByTestId("site-pay-apply-trigger"));
    const applyDialog = await screen.findByRole("dialog");
    expect(within(applyDialog).getByText("极简简历工坊")).toBeInTheDocument();
    expect(within(applyDialog).getByText("Creator · creator@example.com")).toBeInTheDocument();
    expect(within(applyDialog).queryByLabelText("联系方式")).not.toBeInTheDocument();

    fireEvent.click(within(applyDialog).getByTestId("site-pay-apply-submit"));
    await waitFor(() => {
      const applyCall = applyFetch.mock.calls.find(
        (c) => c[0] === "/api/sites/resume-studio/pay/apply",
      );
      expect(applyCall).toBeDefined();
      const body = JSON.parse(String((applyCall![1] as RequestInit).body)) as Record<string, string>;
      expect(body.businessSummary).toContain("极简简历工坊");
      expect(body.contactInfo).toBe("Creator · creator@example.com");
      expect(body.refundPolicy).toContain("7 天内全额原路退款");
      expect(body.pricingDesc).toBeTruthy();
    });
  });

  test("已开通态展示简洁余额卡、让 AI 接入收款、0% 转积分、25% 提现试算、沿用上次收款方式与条件开户行", async () => {
    const onAskAgent = vi.fn();
    render(
      <ToastProvider>
        <SitePayTab
          auth={AUTH}
          site={BASE_SITE}
          baseDomain="congjianai.com"
          onAskAgent={onAskAgent}
        />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("site-pay-tab")).toBeInTheDocument();
    expect(screen.getByTestId("site-pay-status-badge")).toHaveTextContent("已开通");
    expect(screen.getByText("¥350.00")).toBeInTheDocument();
    expect(screen.getByText("¥99.00")).toBeInTheDocument();

    // 合并订单状态列，且不展示 SKU 与底层术语
    expect(screen.getByText("已支付 · 待结算")).toBeInTheDocument();
    expect(screen.queryByText(/SKU/i)).not.toBeInTheDocument();
    const pageText = document.body.textContent ?? "";
    expect(pageText).not.toMatch(/ctx\.pay|Gemini 4 Hydrogen|算力套餐桶|T\+3|原价直付|代码指纹|AI 绿灯/);

    // 触发「让 AI 接入收款」
    fireEvent.click(screen.getByTestId("site-pay-ask-agent-btn"));
    expect(onAskAgent).toHaveBeenCalledTimes(1);
    const agentPrompt = onAskAgent.mock.calls[0]?.[0] as string;
    expect(agentPrompt).toContain("极简简历工坊");
    expect(agentPrompt).not.toContain("ctx.pay");

    // 切换到「提现记录」Tab，验证只展示用户关心的状态，不露 AI 红黄绿灯
    fireEvent.click(screen.getByRole("tab", { name: /提现记录/ }));
    expect(screen.getByText("已到账")).toBeInTheDocument();
    expect(screen.getByText(/ALI-20261201-888/)).toBeInTheDocument();
    expect(screen.queryByText(/AI 绿灯|AI 体检/)).not.toBeInTheDocument();

    // 1) 0% 手续费转为积分预览与稳定 idempotencyKey 提交（#13）
    fireEvent.click(screen.getByTestId("site-pay-open-transfer-btn"));
    const transferDialog = await screen.findByRole("dialog");
    expect(within(transferDialog).getByText(/转入后不支持退回现金/)).toBeInTheDocument();
    const transferInput = within(transferDialog).getByLabelText("转入金额");
    expect(transferInput).toHaveValue("350");
    fireEvent.change(transferInput, { target: { value: "123.45" } });
    expect(within(transferDialog).getByTestId("site-pay-transfer-credits")).toHaveTextContent(
      "+12,345 积分",
    );
    fireEvent.click(within(transferDialog).getByTestId("site-pay-transfer-submit"));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) => c[0] === "/api/creator/earnings/transfer-credits",
      );
      expect(call).toBeDefined();
      const init = call![1] as RequestInit;
      const headers = init.headers as Record<string, string>;
      const parsedBody = JSON.parse(String(init.body)) as {
        amountCents: string;
        idempotencyKey: string;
      };
      expect(parsedBody.amountCents).toBe("12345");
      expect(parsedBody.idempotencyKey).toBeTruthy();
      expect(headers["Idempotency-Key"]).toBe(parsedBody.idempotencyKey);
    });

    // 2) 25% 综合手续费提现精确试算、自动记住上次收款方式(alipay)、银行卡条件开户行与实名变更提示
    fireEvent.click(screen.getByTestId("site-pay-open-withdraw-btn"));
    const withdrawDialog = await screen.findByRole("dialog");
    const withdrawInput = within(withdrawDialog).getByLabelText("提现金额");
    expect(withdrawInput).toHaveValue("350");
    fireEvent.change(withdrawInput, { target: { value: "200" } });
    expect(within(withdrawDialog).getByTestId("withdraw-gross-value")).toHaveTextContent("¥200.00");
    expect(within(withdrawDialog).getByTestId("withdraw-fee-value")).toHaveTextContent("−¥50.00");
    expect(within(withdrawDialog).getByTestId("withdraw-net-value")).toHaveTextContent("¥150.00");

    // 默认沿用上次收款方式 alipay，且非银行卡时不渲染开户行输入框
    const payeeTypeSelect = within(withdrawDialog).getByRole("combobox", { name: "收款方式" });
    expect(payeeTypeSelect).toHaveTextContent("支付宝");
    expect(within(withdrawDialog).queryByLabelText(/^开户行/)).not.toBeInTheDocument();

    // 切换到个人银行卡 -> 条件渲染开户行输入框；切回支付宝 -> 隐藏开户行
    fireEvent.click(payeeTypeSelect);
    fireEvent.click(await screen.findByRole("option", { name: "个人银行卡" }));
    expect(within(withdrawDialog).getByLabelText(/^开户行/)).toBeInTheDocument();
    fireEvent.click(payeeTypeSelect);
    fireEvent.click(await screen.findByRole("option", { name: "支付宝" }));
    expect(within(withdrawDialog).queryByLabelText(/^开户行/)).not.toBeInTheDocument();

    // 修改收款人姓名触发友好提示（不含「标黄」术语）并自动展开补充说明
    const payeeNameInput = within(withdrawDialog).getByPlaceholderText("与实名认证一致");
    fireEvent.change(payeeNameInput, { target: { value: "李四" } });
    expect(
      within(withdrawDialog).getByText(/收款人姓名与上次（张三）不一致/),
    ).toBeInTheDocument();
    expect(within(withdrawDialog).queryByText(/标黄/)).not.toBeInTheDocument();
    expect(within(withdrawDialog).getByLabelText("补充说明（选填）")).toBeInTheDocument();

    fireEvent.click(within(withdrawDialog).getByTestId("site-pay-withdraw-submit"));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/creator/earnings/withdraw",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            grossCents: "20000",
            payeeType: "alipay",
            payeeName: "李四",
            payeeAccount: "wx_zhangsan",
            payeeBankName: null,
            creatorNote: null,
          }),
        }),
      );
    });
  });

  test("协作者进入支付与收益 Tab 时展示只读提示并禁用转出操作", async () => {
    render(
      <ToastProvider>
        <SitePayTab auth={AUTH} site={{ ...BASE_SITE, accessRole: "editor" }} />
      </ToastProvider>,
    );

    expect(await screen.findByText(/当前为协作者视图，仅可只读查看/)).toBeInTheDocument();
    expect(screen.getByTestId("site-pay-open-transfer-btn")).toBeDisabled();
    expect(screen.getByTestId("site-pay-open-withdraw-btn")).toBeDisabled();
  });

  test("转积分网络失败后经 sessionStorage 持久化待确认记录，刷新重挂自动复用原 idempotencyKey 防双转（#13）", async () => {
    let transferCalls = 0;
    const seenKeys: string[] = [];
    const flakyFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/resume-studio/pay") {
        return jsonResponse(SAMPLE_OVERVIEW);
      }
      if (url === "/api/creator/earnings/transfer-credits" && init?.method === "POST") {
        transferCalls += 1;
        const body = JSON.parse(String(init.body)) as { idempotencyKey: string };
        seenKeys.push(body.idempotencyKey);
        if (transferCalls === 1) {
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse({
          transferId: "tr-replay-1",
          amountCents: "5000",
          creditsAdded: "5000",
          walletBalanceAfter: "10000",
          account: SAMPLE_OVERVIEW.account,
          idempotentReplay: true,
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    vi.stubGlobal("fetch", flakyFetch);

    // 第 1 次挂载：提交转账但遭遇网络断连（未收到服务端响应）
    const firstRender = render(
      <ToastProvider>
        <SitePayTab auth={AUTH} site={BASE_SITE} />
      </ToastProvider>,
    );
    expect(await screen.findByTestId("site-pay-tab")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("site-pay-open-transfer-btn"));
    const dlg1 = await screen.findByRole("dialog");
    fireEvent.change(within(dlg1).getByLabelText("转入金额"), { target: { value: "50" } });
    fireEvent.click(within(dlg1).getByTestId("site-pay-transfer-submit"));
    await waitFor(() => expect(transferCalls).toBe(1));
    expect(sessionStorage.getItem("oc_site_pay_transfer_intent:resume-studio")).toBeTruthy();

    // 模拟整页刷新（卸载后重新挂载）
    firstRender.unmount();

    render(
      <ToastProvider>
        <SitePayTab auth={AUTH} site={BASE_SITE} />
      </ToastProvider>,
    );
    expect(await screen.findByTestId("site-pay-open-transfer-btn")).toHaveTextContent(
      "继续确认转入",
    );
    fireEvent.click(screen.getByTestId("site-pay-open-transfer-btn"));
    const dlg2 = await screen.findByRole("dialog");
    expect(within(dlg2).getByTestId("site-pay-pending-transfer-banner")).toBeInTheDocument();
    expect(
      within(dlg2).getByText(/上次转入尚未收到确认结果，点击继续核对即可，不会重复扣款/),
    ).toBeInTheDocument();
    fireEvent.click(within(dlg2).getByTestId("site-pay-transfer-submit"));

    await waitFor(() => expect(transferCalls).toBe(2));
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(sessionStorage.getItem("oc_site_pay_transfer_intent:resume-studio")).toBeNull();
  });
});

describe("SitePayCheckoutPage 公开访客收银台", () => {
  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  test("免登录渲染订单信息、支持本地开发模拟支付并在支付后展示回跳按钮", async () => {
    let paid = false;
    const baseCheckout: PublicCheckoutDto = {
      orderNo: "SP-20261209-MOCK1",
      slug: "resume-studio",
      siteTitle: "极简简历工坊",
      title: "高清 PDF 导出包",
      amountCents: "4990",
      status: "pending",
      provider: "dev_mock",
      qrcodeUrl: null,
      h5Url: null,
      returnUrl: "https://resume-studio.congjianai.com/thanks",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      paidAt: null,
      devMockAvailable: true,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/site-pay/checkout/SP-20261209-MOCK1" && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          checkout: paid
            ? { ...baseCheckout, status: "paid", paidAt: new Date().toISOString() }
            : baseCheckout,
        });
      }
      if (url === "/api/site-pay/checkout/SP-20261209-MOCK1/mock-pay" && init?.method === "POST") {
        paid = true;
        return jsonResponse({ order: { orderNo: baseCheckout.orderNo, status: "paid" } });
      }
      return jsonResponse({ error: "not_found" }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ToastProvider>
        <SitePayCheckoutPage orderNo="SP-20261209-MOCK1" />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("checkout-site-title")).toHaveTextContent("极简简历工坊");
    expect(screen.getByTestId("checkout-product-title")).toHaveTextContent("高清 PDF 导出包");
    expect(screen.getByTestId("checkout-amount")).toHaveTextContent("¥49.90");
    expect(screen.getByTestId("checkout-status-badge")).toHaveTextContent("待支付");

    // 验证公开接口未携带 Authorization 头
    const firstCallInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(firstCallInit?.headers).toBeUndefined();

    // 点击本地模拟支付成功按钮
    fireEvent.click(screen.getByTestId("site-pay-mock-btn"));
    expect(await screen.findByTestId("checkout-paid-state")).toBeInTheDocument();
    expect(screen.getByTestId("checkout-return-link")).toHaveAttribute(
      "href",
      "https://resume-studio.congjianai.com/thanks",
    );
  });

  test("识别 refund_pending 为「退款处理中」而非「已原路退回」，并严格校验 https 规范化 returnUrl（#01 / #19）", async () => {
    expect(safeHttpsAbsoluteUrl("https://resume-studio.congjianai.com/thanks?a=1")).toBe(
      "https://resume-studio.congjianai.com/thanks?a=1",
    );
    expect(safeHttpsAbsoluteUrl("/thanks")).toBeNull();
    expect(safeHttpsAbsoluteUrl("//evil.example/thanks")).toBeNull();
    expect(safeHttpsAbsoluteUrl("http://resume-studio.congjianai.com/thanks")).toBeNull();
    expect(safeHttpsAbsoluteUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsAbsoluteUrl("https://user:pass@resume-studio.congjianai.com/")).toBeNull();

    const pendingRefundCheckout: PublicCheckoutDto = {
      orderNo: "SP-20261209-RF1",
      slug: "resume-studio",
      siteTitle: "极简简历工坊",
      title: "高清 PDF 导出包",
      amountCents: "4990",
      status: "refund_pending",
      provider: "hupijiao",
      qrcodeUrl: null,
      h5Url: null,
      returnUrl: "http://insecure.example/thanks",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      paidAt: new Date().toISOString(),
      devMockAvailable: false,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ checkout: pendingRefundCheckout })),
    );

    render(
      <ToastProvider>
        <SitePayCheckoutPage orderNo="SP-20261209-RF1" />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("checkout-refund-pending-state")).toBeInTheDocument();
    expect(screen.getByTestId("checkout-status-badge")).toHaveTextContent("退款处理中");
    expect(screen.queryByText("已原路退回")).not.toBeInTheDocument();
    // 非 https returnUrl 必须被拒绝，不渲染返回链接
    expect(screen.queryByRole("link", { name: /返回原站点/ })).not.toBeInTheDocument();
  });
});

describe("Admin AI 白话双关口检视卡", () => {
  afterEach(() => {
    cleanup();
  });

  test("入口关 ApplicationAiReviewCard 展示风险红黄绿灯、AI 白话结论、代码指纹与建议限额", () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const app: SitePayApplicationDto = {
      id: "app-uuid-1234",
      siteId: "site-pay-1",
      slug: "resume-studio",
      ownerUserId: 42,
      triggerKind: "initial",
      businessSummary: "在线简历优化与导出 PDF 服务",
      pricingDesc: "单次 ¥9.90 / 月卡 ¥29.00",
      refundPolicy: "交付失败 7 天内全额退款",
      contactInfo: "张三 13800001111",
      contentSha256: "abcdef1234567890abcdef",
      serverApiSha256: "fedcba0987654321fedcba",
      edgeRevision: 5,
      status: "pending_admin",
      aiModel: "antigravity-gemini-4-hydrogen",
      aiRiskLevel: "yellow",
      aiRecommendation: "review",
      aiSummary: "站点为标准数字简历工具，未见实物售卖，但退款细则建议补充客服响应时效。",
      aiFindings: ["无实物邮寄特征", "建议核对退款响应时间承诺"],
      aiSuggestedSingleLimitCents: "15000",
      aiSuggestedDailyLimitCents: "150000",
      aiReviewedAt: "2026-12-09T11:00:00.000Z",
      adminUserId: null,
      adminDecision: null,
      adminNote: null,
      decidedAt: null,
      createdAt: "2026-12-09T10:55:00.000Z",
      updatedAt: "2026-12-09T11:00:00.000Z",
    };

    render(
      <ApplicationAiReviewCard
        application={app}
        onApprove={onApprove}
        onReject={onReject}
      />,
    );

    expect(screen.getByTestId("admin-app-ai-card")).toBeInTheDocument();
    expect(screen.getByTestId("admin-app-risk-badge")).toHaveTextContent("黄灯 · 需重点复核");
    expect(screen.getByText(/站点为标准数字简历工具/)).toBeInTheDocument();
    expect(screen.getByText("无实物邮寄特征")).toBeInTheDocument();
    expect(screen.getByText(/单笔 ¥150.00 \/ 单日 ¥1,500.00/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /批准并设置限额/ }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /驳回申请/ }));
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  test("入口关 ai_reviewing 态严禁直接批准或驳回（#03）", () => {
    const app: SitePayApplicationDto = {
      id: "app-uuid-reviewing",
      siteId: "site-pay-1",
      slug: "resume-studio",
      ownerUserId: 42,
      triggerKind: "initial",
      businessSummary: "在线简历工具",
      pricingDesc: "单次 ¥9.90",
      refundPolicy: "7 天退款",
      contactInfo: "张三 13800001111",
      contentSha256: "abcdef1234567890abcdef",
      serverApiSha256: "fedcba0987654321fedcba",
      edgeRevision: 5,
      reviewVersion: 2,
      status: "ai_reviewing",
      aiModel: "antigravity-gemini-4-hydrogen",
      aiRiskLevel: null,
      aiRecommendation: null,
      aiSummary: null,
      aiFindings: [],
      aiSuggestedSingleLimitCents: null,
      aiSuggestedDailyLimitCents: null,
      aiReviewedAt: null,
      adminUserId: null,
      adminDecision: null,
      adminNote: null,
      decidedAt: null,
      createdAt: "2026-12-09T10:55:00.000Z",
      updatedAt: "2026-12-09T10:55:00.000Z",
    };

    render(
      <ApplicationAiReviewCard
        application={app}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getByTestId("admin-app-ai-pending-notice")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /批准并设置限额/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /驳回申请/ })).not.toBeInTheDocument();
  });

  test("出口关 PayoutAiReviewCard 两步打款：待认领仅显「认领打款」，本人认领 paying 后方可录入唯一流水号（#04）", () => {
    const onClaim = vi.fn();
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const onFreeze = vi.fn();
    const basePayout: CreatorPayoutRequestDto = {
      id: "payout-uuid-99",
      requestNo: "PO-20261209-099",
      userId: 42,
      grossCents: "20000",
      feeBps: 2500,
      feeCents: "5000",
      netCents: "15000",
      payeeType: "alipay",
      payeeName: "李四",
      payeeAccount: "lisi@example.com",
      payeeBankName: null,
      payeeNameChanged: true,
      creatorNote: "更换家庭成员收款账号",
      reviewVersion: 1,
      status: "pending_admin",
      aiModel: "antigravity-gemini-4-hydrogen",
      aiRiskLevel: "yellow",
      aiRecommendation: "review",
      aiSummary:
        "近 30 天共 18 位独立买家正常成交，无退款与争议。但本次提现收款实名由历史姓名变更为李四，建议核验本人身份后再打款。",
      aiFindings: ["买家分散度健康", "收款人实名姓名较历史记录变更"],
      aiSnapshot: {
        uniqueBuyers30d: 18,
        refundCount30d: 0,
      },
      aiReviewedAt: "2026-12-09T12:10:00.000Z",
      adminUserId: null,
      adminDecision: null,
      adminNote: null,
      payoutReference: null,
      decidedAt: null,
      settledAt: null,
      createdAt: "2026-12-09T12:05:00.000Z",
      updatedAt: "2026-12-09T12:10:00.000Z",
    };

    // Step 1: pending_admin -> 仅展示认领打款按钮，不暴露直接确认打款按钮
    const { rerender } = render(
      <PayoutAiReviewCard
        payout={basePayout}
        currentAdminId={7}
        onClaim={onClaim}
        onApprove={onApprove}
        onReject={onReject}
        onFreeze={onFreeze}
      />,
    );

    expect(screen.getByTestId("admin-payout-ai-card")).toBeInTheDocument();
    expect(screen.getByTestId("admin-payout-name-changed-alert")).toHaveTextContent("收款实名突变预警");
    expect(screen.getByTestId("admin-payout-reconcile")).toHaveTextContent("¥200.00");
    expect(screen.getByTestId("admin-payout-reconcile")).toHaveTextContent("全包手续费（25%）");
    expect(screen.getByTestId("admin-payout-reconcile")).toHaveTextContent("−¥50.00");
    expect(screen.getByTestId("admin-payout-reconcile")).toHaveTextContent("¥150.00");
    expect(screen.getByTestId("admin-payout-rec-badge")).toHaveTextContent("建议复核");
    expect(screen.getByText(/近 30 天独立买家/)).toBeInTheDocument();
    expect(screen.queryByTestId("admin-payout-confirm-btn")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("admin-payout-claim-btn"));
    expect(onClaim).toHaveBeenCalledTimes(1);

    // Step 2: paying 且由本人（#7）认领 -> 允许录入唯一流水号并确认打款
    const claimedPayout: CreatorPayoutRequestDto = {
      ...basePayout,
      status: "paying",
      claimedByAdminId: 7,
      claimedAt: new Date().toISOString(),
      claimExpiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      payoutIdempotencyKey: "idem-pay-7",
    };
    rerender(
      <PayoutAiReviewCard
        payout={claimedPayout}
        currentAdminId={7}
        onClaim={onClaim}
        onApprove={onApprove}
        onReject={onReject}
        onFreeze={onFreeze}
      />,
    );

    expect(screen.getByTestId("admin-payout-claim-banner")).toHaveTextContent("排他认领打款");
    fireEvent.click(screen.getByTestId("admin-payout-confirm-btn"));
    expect(onApprove).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /一般驳回/ }));
    expect(onReject).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /风控冻结并熔断站点/ }));
    expect(onFreeze).toHaveBeenCalledTimes(1);

    // 他人认领未过期（#8 看着 #7 认领的单）-> 禁止并发确认打款
    rerender(
      <PayoutAiReviewCard
        payout={claimedPayout}
        currentAdminId={8}
        onClaim={onClaim}
        onApprove={onApprove}
        onReject={onReject}
        onFreeze={onFreeze}
      />,
    );
    expect(screen.getByTestId("admin-payout-claim-banner")).toHaveTextContent("禁止重复线下打款");
    expect(screen.queryByTestId("admin-payout-confirm-btn")).not.toBeInTheDocument();

    // 认领超时或进入 reconciling 态 -> 严禁直接重认领或直接驳回，仅开放对账结案与核实未出款解锁（#04）
    const onReconcilePaid = vi.fn();
    const onReconcileReopen = vi.fn();
    const stalePayout: CreatorPayoutRequestDto = {
      ...claimedPayout,
      status: "reconciling",
      claimExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    };
    rerender(
      <PayoutAiReviewCard
        payout={stalePayout}
        currentAdminId={8}
        onClaim={onClaim}
        onApprove={onApprove}
        onReject={onReject}
        onFreeze={onFreeze}
        onReconcileConfirmPaid={onReconcilePaid}
        onReconcileUnpaidReopen={onReconcileReopen}
      />,
    );
    expect(screen.getByTestId("admin-payout-reconcile-banner")).toHaveTextContent("认领已超时");
    expect(screen.queryByTestId("admin-payout-claim-btn")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /一般驳回/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("admin-payout-reconcile-paid-btn"));
    expect(onReconcilePaid).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("admin-payout-reconcile-reopen-btn"));
    expect(onReconcileReopen).toHaveBeenCalledTimes(1);
  });

  test("退款凭证核验卡 RefundVerifyCard 仅对 hupijiao 展示常规人工按钮，自动渠道禁止常规人工释放（#01）", () => {
    const onConfirm = vi.fn();
    const onMarkFailed = vi.fn();
    const hupijiaoRefund: SitePayRefundDto = {
      id: "rf-1",
      refundNo: "RF-20261209-001",
      orderNo: "SP-20261209-101",
      siteId: "site-pay-1",
      ownerUserId: 42,
      provider: "hupijiao",
      amountCents: "4990",
      sourceBucket: "frozen",
      status: "refund_pending",
      dispatchState: "dispatched",
      providerRefundId: null,
      manualReceiptNo: null,
      reason: "买家误购申请全额退款",
      requestedBy: 42,
      confirmedBy: null,
      failureReason: null,
      createdAt: "2026-12-09T13:00:00.000Z",
      completedAt: null,
      updatedAt: "2026-12-09T13:00:00.000Z",
    };

    const { rerender } = render(
      <RefundVerifyCard
        refund={hupijiaoRefund}
        onConfirm={onConfirm}
        onMarkFailed={onMarkFailed}
      />,
    );

    expect(screen.getByTestId("admin-refund-card")).toBeInTheDocument();
    expect(screen.getByTestId("admin-refund-status-badge")).toHaveTextContent("退款处理中");
    fireEvent.click(screen.getByTestId("admin-refund-confirm-btn"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /标记退款失败/ }));
    expect(onMarkFailed).toHaveBeenCalledTimes(1);

    // 自动渠道（wechat_v3）禁止展示常规人工确认/失败按钮
    rerender(
      <RefundVerifyCard
        refund={{ ...hupijiaoRefund, provider: "wechat_v3", dispatchState: "unsent" }}
        onConfirm={onConfirm}
        onMarkFailed={onMarkFailed}
      />,
    );
    expect(screen.getByTestId("admin-refund-auto-provider-notice")).toHaveTextContent("自动渠道");
    expect(screen.queryByTestId("admin-refund-confirm-btn")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /标记退款失败/ })).not.toBeInTheDocument();
  });

  test("巡检告警证据 partitionAlertEvidence 将核心指标白话化并折叠 64 位哈希指纹", () => {
    const longHash = "28b64b3df44fca75c995a3f85ce0469f5d00e792c7bb396764afcc1fb91234567";
    const parsed = partitionAlertEvidence({
      aiRiskLevel: "yellow",
      serverApiChanged: true,
      contentChanged: true,
      scriptSha256: longHash,
      contentSha256: longHash,
      previousServerApiSha256: longHash,
      hasSubstantiveEvidence: false,
      findings: [{ severity: "warn", title: "接口有调整", detail: "建议人工核对一眼" }],
      metrics30d: {
        paidOrderCount: 12,
        paidGrossCents: "36800",
        uniqueBuyerCount: 9,
        refundOrderCount: 1,
      },
    });

    expect(parsed.summaryItems.map((x) => `${x.label}:${x.value}`)).toEqual(
      expect.arrayContaining([
        "风险参考:中风险（建议关注）",
        "服务端接口变更:是",
        "页面内容变更:是",
        "近 30 天订单:12 笔",
        "近 30 天成交:¥368.00",
        "近 30 天买家:9 人",
        "近 30 天退款:1 笔",
      ]),
    );
    // 64 位原始哈希不得出现在默认摘要里，必须缩短后归入可折叠技术细节
    expect(parsed.summaryItems.some((x) => x.value.includes(longHash))).toBe(false);
    expect(parsed.findings).toEqual([{ title: "接口有调整", detail: "建议人工核对一眼" }]);
    const scriptTech = parsed.technicalItems.find((x) => x.key === "scriptSha256");
    expect(scriptTech?.label).toBe("当前脚本指纹");
    expect(scriptTech?.value).toBe("28b64b3df44fca…");
  });
});
