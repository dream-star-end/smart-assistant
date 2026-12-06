import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../../lib/authSession";
import type { AuthSession, MarketplaceAiReview, MarketplacePending } from "../../../lib/types";
import { expectAriaControlsResolvable } from "../../../test/ariaControls";
import { ToastProvider, TooltipProvider } from "../../../components/ui";

const adminMarketplacePending = vi.fn();
const adminMarketplaceAiReviews = vi.fn();
const adminMarketplaceReview = vi.fn();
const adminMarketplaceReviewBatch = vi.fn();
const adminMarketplaceRevoke = vi.fn();
const searchMarketplace = vi.fn();

vi.mock("../../../lib/api", () => ({
  api: {
    adminMarketplacePending: (...a: unknown[]) => adminMarketplacePending(...a),
    adminMarketplaceAiReviews: (...a: unknown[]) => adminMarketplaceAiReviews(...a),
    adminMarketplaceReview: (...a: unknown[]) => adminMarketplaceReview(...a),
    adminMarketplaceReviewBatch: (...a: unknown[]) => adminMarketplaceReviewBatch(...a),
    adminMarketplaceRevoke: (...a: unknown[]) => adminMarketplaceRevoke(...a),
    searchMarketplace: (...a: unknown[]) => searchMarketplace(...a),
  },
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

vi.mock("../../../components/Markdown", () => ({
  Markdown: ({ children }: { children: string }) => <div data-testid="md">{children}</div>,
}));

import { ReviewPanel } from "./ReviewPanel";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

function renderPanel(node: ReactNode) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  );
}

function pending(over: Partial<MarketplacePending> = {}): MarketplacePending {
  return {
    versionId: "1",
    slug: "my-skill",
    kind: "skill",
    version: "1.0.0",
    name: "示例技能",
    description: "一个技能",
    tags: [],
    rawArtifact: "# SKILL",
    artifactHash: "fixture-artifact-hash",
    submittedBy: "10",
    ownerUserId: "10",
    createdAt: new Date().toISOString(),
    riskFlags: [],
    aiNote: null,
    ...over,
  };
}

function aiReview(over: Partial<MarketplaceAiReview> = {}): MarketplaceAiReview {
  return {
    versionId: "9",
    slug: "auto-skill",
    kind: "skill",
    version: "1.0.0",
    name: "自动通过技能",
    status: "approved",
    aiNote: "内容合规,自动通过",
    reviewedAt: new Date().toISOString(),
    ...over,
  };
}

test("主从工作台:左侧队列点击切换右侧审阅详情，展示 AI 意见与人向元数据", async () => {
  adminMarketplacePending.mockResolvedValue([
    pending({
      versionId: "1",
      name: "示例技能",
      category: "office-docs",
      useCases: ["把周报要点整理成 PPT"],
      outcomeExamples: ["给一段要点 → 得到成稿 PPT"],
      humanMd: "这是给人看的详细介绍",
      aiNote: "AI 判为通过,但存在风险信号(read_creds),转人工复核",
    }),
    pending({
      versionId: "2",
      name: "第二项技能",
      description: "第二项说明",
      aiNote: null,
    }),
  ]);
  adminMarketplaceAiReviews.mockResolvedValue([]);
  searchMarketplace.mockResolvedValue({ results: [] });

  renderPanel(<ReviewPanel auth={auth} />);
  const detail = await screen.findByLabelText("审阅 示例技能");
  expect(within(detail).getByText(/AI 意见（供参考）/)).toBeInTheDocument();
  expect(within(detail).getByText(/read_creds/)).toBeInTheDocument();
  expect(within(detail).getByText("办公文档")).toBeInTheDocument();
  expect(within(detail).getByText("把周报要点整理成 PPT")).toBeInTheDocument();
  expect(within(detail).getByText("给一段要点 → 得到成稿 PPT")).toBeInTheDocument();
  expect(within(detail).getByText("这是给人看的详细介绍")).toBeInTheDocument();

  // 切换到第二项（无 aiNote）
  fireEvent.click(screen.getByRole("button", { name: /第二项技能/ }));
  const detail2 = await screen.findByLabelText("审阅 第二项技能");
  expect(within(detail2).getByText("第二项说明")).toBeInTheDocument();
  expect(within(detail2).queryByText(/AI 意见（供参考）/)).not.toBeInTheDocument();
});

test("筛选与搜索:支持按类型、AI 结论和关键词过滤待审队列", async () => {
  adminMarketplacePending.mockResolvedValue([
    pending({
      versionId: "1",
      kind: "skill",
      name: "干净技能",
      category: "office-docs",
      useCases: ["整理周报文档"],
    }),
    pending({
      versionId: "2",
      kind: "agent",
      name: "需核查智能体",
      aiNote: "存在提示词注入风险，转人工复核",
      category: "coding-dev",
      useCases: ["代码审查"],
    }),
  ]);
  adminMarketplaceAiReviews.mockResolvedValue([]);
  searchMarketplace.mockResolvedValue({ results: [] });

  renderPanel(<ReviewPanel auth={auth} />);
  const queue = await screen.findByLabelText("待审队列");
  expect(within(queue).getByText("干净技能")).toBeInTheDocument();
  expect(within(queue).getByText("需核查智能体")).toBeInTheDocument();

  // 按类型筛专家
  fireEvent.click(screen.getByRole("radio", { name: "专家" }));
  expect(within(queue).queryByText("干净技能")).not.toBeInTheDocument();
  expect(within(queue).getByText("需核查智能体")).toBeInTheDocument();

  // 切回全部 + 按 AI 结论筛「AI 建议通过」
  fireEvent.click(screen.getByRole("radio", { name: "全部" }));
  fireEvent.click(screen.getByRole("radio", { name: "AI 建议通过" }));
  expect(within(queue).getByText("干净技能")).toBeInTheDocument();
  expect(within(queue).queryByText("需核查智能体")).not.toBeInTheDocument();

  // 关键词无匹配时给出重置筛选空态
  fireEvent.change(screen.getByRole("searchbox", { name: /搜索待审/ }), {
    target: { value: "不存在的条目" },
  });
  expect(await screen.findByText("没有符合筛选条件的待审投稿")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
  expect(await screen.findByLabelText("待审队列")).toHaveTextContent("干净技能");
});

test("插件功能验收与 SecurityDecision 强不变量:未验收不可批准,验收后带 expectedSpecHash 与 functionalVerified 提交", async () => {
  adminMarketplacePending.mockResolvedValue([
    pending({
      versionId: "p-1",
      kind: "connector",
      name: "某 API 插件",
      artifactHash: "sha256-plugin-spec",
      manifest: {
        proposedSecurityDecision: {
          audience: { apiOrigins: ["https://api.example.com:443"] },
          actions: { list: { effect: "read" } },
        },
      },
    }),
  ]);
  adminMarketplaceAiReviews.mockResolvedValue([]);
  adminMarketplaceReview.mockResolvedValue({ ok: true });
  searchMarketplace.mockResolvedValue({ results: [] });

  renderPanel(<ReviewPanel auth={auth} />);
  await screen.findByLabelText("审阅 某 API 插件");

  // 未验收前不给「通过并上架」，给「去完成功能验收」一键切到「安全与验收」页签
  expect(screen.queryByRole("button", { name: /通过并上架/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /去完成功能验收/ }));

  const verify = await screen.findByRole("checkbox", { name: /真实功能验收/ });
  expect(verify).toHaveAttribute("data-ui", "checkbox");
  expect(verify.closest("label")).toHaveClass("[@media(hover:none)]:min-h-11");
  fireEvent.click(verify);

  const approveBtn = screen.getByRole("button", { name: /通过并上架/ });
  fireEvent.click(approveBtn);

  await waitFor(() =>
    expect(adminMarketplaceReview).toHaveBeenCalledWith(
      auth,
      "p-1",
      "approve",
      undefined,
      {
        securityDecision: {
          audience: { apiOrigins: ["https://api.example.com:443"] },
          actions: { list: { effect: "read" } },
        },
        expectedSpecHash: "sha256-plugin-spec",
        functionalVerified: true,
      },
    ),
  );
});

test("队列批量操作 + K-27 Checkbox 原语:含插件时禁止批量批准,全选支持 indeterminate", async () => {
  adminMarketplacePending.mockResolvedValue([
    pending({ versionId: "1", name: "技能甲" }),
    pending({
      versionId: "2",
      kind: "connector",
      name: "某 API 插件",
      manifest: { proposedSecurityDecision: {} },
    }),
  ]);
  adminMarketplaceAiReviews.mockResolvedValue([]);
  searchMarketplace.mockResolvedValue({ results: [] });

  renderPanel(<ReviewPanel auth={auth} />);
  const all = (await screen.findByRole("checkbox", { name: "全选" })) as HTMLInputElement;
  const rowA = screen.getByRole("checkbox", { name: "选择 技能甲" });
  const rowB = screen.getByRole("checkbox", { name: "选择 某 API 插件" });

  for (const box of [all, rowA, rowB]) {
    expect(box).toHaveAttribute("data-ui", "checkbox");
    expect(box.className).not.toContain("accent-accent");
    expect(box.closest("label")).toHaveClass("[@media(hover:none)]:min-h-11");
  }

  // 勾一条 → indeterminate
  fireEvent.click(rowA);
  expect(all).toBePartiallyChecked();
  expect(all.indeterminate).toBe(true);
  expect(screen.getByRole("button", { name: /批量批准/ })).toBeEnabled();

  // 再勾插件 → 全选，但批量批准被禁用且有明文警告
  fireEvent.click(rowB);
  expect(all).toBeChecked();
  expect(all.indeterminate).toBe(false);
  expect(screen.getByRole("button", { name: /批量批准/ })).toBeDisabled();
  expect(screen.getByText(/插件需逐个核对安全决策并确认功能验收，不能批量批准/)).toBeInTheDocument();
});

test("改进版退回弹窗:快捷原因一键填充、实时预览「发布者将看到这条说明」、空白不可提交", async () => {
  adminMarketplacePending.mockResolvedValue([pending()]);
  adminMarketplaceAiReviews.mockResolvedValue([]);
  searchMarketplace.mockResolvedValue({ results: [] });
  adminMarketplaceReview.mockResolvedValue({ ok: true });

  renderPanel(<ReviewPanel auth={auth} />);
  await screen.findByLabelText("审阅 示例技能");
  fireEvent.click(screen.getByRole("button", { name: /退回修改/ }));

  const dialog = await screen.findByRole("dialog", { name: "退回修改" });
  const input = within(dialog).getByRole("textbox", { name: "拒绝原因" });
  expect(input).toHaveAttribute("aria-required", "true");
  expect(input).toHaveAccessibleDescription("原因会展示给发布者，请写明需要修正什么。");

  const confirm = within(dialog).getByRole("button", { name: "确认退回" });
  expect(confirm).toBeDisabled();

  // 点快捷原因填充并更新发布者预览
  fireEvent.click(within(dialog).getByRole("button", { name: "存在敏感或安全风险" }));
  expect(confirm).toBeEnabled();
  expect(within(dialog).getByText("发布者将看到这条说明")).toBeInTheDocument();

  // 手动修改为自定义原因并提交
  fireEvent.change(input, { target: { value: "  正文包含内网地址  " } });
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(adminMarketplaceReview).toHaveBeenCalledWith(auth, "1", "reject", "正文包含内网地址"),
  );
});

test("紧急下架改为独立 Modal 弹窗:不再常驻页顶,打开后支持目录提示与二次确认", async () => {
  adminMarketplacePending.mockResolvedValue([]);
  adminMarketplaceAiReviews.mockResolvedValue([]);
  searchMarketplace.mockResolvedValue({ results: [] });
  adminMarketplaceRevoke.mockResolvedValue({ ok: true, affectedInstalls: 3 });

  renderPanel(<ReviewPanel auth={auth} />);
  expect(await screen.findByText("暂无待审版本")).toBeInTheDocument();
  // 默认不渲染下架输入框（不常驻霸占页顶）
  expect(screen.queryByLabelText("要下架的条目 slug")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /下架已上架条目/ }));
  const dialog = await screen.findByRole("dialog");
  const slugInput = within(dialog).getByLabelText("要下架的条目 slug");
  expect(slugInput).toHaveAttribute("placeholder", "要下架的条目 slug，如 ppt-master");

  fireEvent.change(slugInput, { target: { value: "ppt-master" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "确认执行下架" }));

  // 二次确认弹窗
  const confirmBtn = await screen.findByRole("button", { name: "确认下架" });
  fireEvent.click(confirmBtn);
  await waitFor(() =>
    expect(adminMarketplaceRevoke).toHaveBeenCalledWith(auth, "ppt-master", undefined),
  );
  expect(await screen.findByText("已下架，影响 3 个已安装用户。")).toBeInTheDocument();
});

test("详情区完整展示等待天数、元数据缺失、evals/自报增益明文说明与附属文件触控热区", async () => {
  const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
  adminMarketplacePending.mockResolvedValue([
    pending({
      versionId: "1",
      name: "带评测技能",
      createdAt: threeDaysAgo,
      category: null,
      useCases: undefined,
      rawBundle: { "evals/evals.json": '{"version":1,"cases":[]}' },
      benchmark: { withPassRate: 0.4, withoutPassRate: 0.5, cases: 3 },
    }),
  ]);
  adminMarketplaceAiReviews.mockResolvedValue([]);
  searchMarketplace.mockResolvedValue({ results: [] });

  renderPanel(<ReviewPanel auth={auth} />);
  const detail = await screen.findByLabelText("审阅 带评测技能");

  expect(within(detail).getByText("等待 3 天")).toBeInTheDocument();
  expect(within(detail).getByText("人向元数据缺失")).toBeInTheDocument();
  expect(
    within(detail).getByText("附带 evals/ 评测用例（发布者提供，未复跑验证）"),
  ).toBeInTheDocument();
  expect(
    within(detail).getByText("自报实测 50%→40%（3 用例）：增益≤0 或通过率<50%。发布者提供·未经平台验证"),
  ).toBeInTheDocument();

  // 切到「能力内容」页签检查附属文件 summary 44px 触控靶
  fireEvent.click(within(detail).getByRole("tab", { name: "能力内容" }));
  expect(within(detail).getByText(/附属文件：evals\/evals\.json/).closest("summary")).toHaveClass(
    "[@media(hover:none)]:min-h-11",
  );
  expectAriaControlsResolvable();
});

test("AI 审批记录折叠区:默认不拉取且无悬空 aria-controls,展开后展示记录", async () => {
  adminMarketplacePending.mockResolvedValue([]);
  searchMarketplace.mockResolvedValue({ results: [] });
  adminMarketplaceAiReviews.mockResolvedValue([
    aiReview({ slug: "ok-skill", name: "通过技能", status: "approved", aiNote: "合规" }),
    aiReview({
      versionId: "10",
      slug: "bad-skill",
      name: "被拒技能",
      status: "rejected",
      aiNote: "垃圾内容",
    }),
  ]);

  renderPanel(<ReviewPanel auth={auth} />);
  const toggle = await screen.findByRole("button", { name: /AI 审批记录/ });
  expect(toggle).toHaveClass("[@media(hover:none)]:min-h-11");
  expect(toggle).not.toHaveAttribute("aria-controls");
  expect(adminMarketplaceAiReviews).not.toHaveBeenCalled();
  expectAriaControlsResolvable();

  fireEvent.click(toggle);
  await waitFor(() => expect(adminMarketplaceAiReviews).toHaveBeenCalled());
  expect(toggle).toHaveAttribute("aria-controls", "ai-review-log");
  expect(await screen.findByText("通过技能")).toBeInTheDocument();
  expect(screen.getByText("被拒技能")).toBeInTheDocument();
  expect(screen.getByText("已批准")).toBeInTheDocument();
  expect(screen.getByText("已拒绝")).toBeInTheDocument();
  expectAriaControlsResolvable();
});
