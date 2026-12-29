import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type {
  AuthSession,
  OrgInvoiceProfile,
  OrgInvoiceRequest,
  OrgLedgerRow,
  OrgOrder,
  OrgSummary,
} from "../../lib/types";

vi.mock("../../lib/api", () => ({
  api: {
    getOrgInvoiceProfile: vi.fn(),
    putOrgInvoiceProfile: vi.fn(),
    listOrgOrders: vi.fn(),
    listOrgInvoices: vi.fn(),
    createOrgInvoice: vi.fn(),
    listOrgLedger: vi.fn(),
  },
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

import { api } from "../../lib/api";
import { InvoicesTab } from "./InvoicesTab";

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

const sampleOrg: OrgSummary = {
  id: "o1",
  name: "启序科技",
  status: "active",
  role: "owner",
  billing_enabled: true,
  member_count: 5,
  max_members: 20,
  credits: "120000",
};

const sampleProfile: OrgInvoiceProfile = {
  org_id: "o1",
  title: "江西启序智能科技有限公司",
  tax_id: "91360000000000000X",
  address: "江西省南昌市",
  email: "finance@corp.cn",
  updated_by: "u1",
  updated_at: "2026-07-01T08:00:00.000Z",
};

const sampleOrders: OrgOrder[] = [
  {
    order_no: "ORD-20260701-001",
    status: "paid",
    amount_cents: "10000",
    credits: "100000",
    created_at: "2026-07-01T08:00:00.000Z",
    paid_at: "2026-07-01T08:05:00.000Z",
  },
  {
    order_no: "ORD-20260702-002",
    status: "pending",
    amount_cents: "5000",
    credits: "50000",
    created_at: "2026-07-02T08:00:00.000Z",
    paid_at: null,
  },
];

const sampleInvoices: OrgInvoiceRequest[] = [
  {
    id: "inv1",
    org_id: "o1",
    order_ids: ["ORD-20260701-001"],
    amount_cents: "10000",
    profile_snapshot: { title: "江西启序智能科技有限公司" },
    status: "issued",
    requested_by: "u1",
    admin_note: "电子普票已发送至邮箱",
    processed_by: "admin1",
    processed_at: "2026-07-03T08:00:00.000Z",
    created_at: "2026-07-02T09:00:00.000Z",
  },
];

const sampleLedger: OrgLedgerRow[] = [
  {
    id: "l1",
    delta: "100000",
    balance_after: "120000",
    reason: "topup",
    memo: "企业微信充值",
    created_at: "2026-07-01T08:05:00.000Z",
  },
  {
    id: "l2",
    delta: "-2500",
    balance_after: "117500",
    reason: "chat",
    memo: "成员对话消耗",
    created_at: "2026-07-02T10:00:00.000Z",
  },
];

describe("InvoicesTab（账单、充值订单、积分流水与发票工作区）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getOrgInvoiceProfile).mockResolvedValue(sampleProfile);
    vi.mocked(api.listOrgOrders).mockResolvedValue(sampleOrders);
    vi.mocked(api.listOrgInvoices).mockResolvedValue(sampleInvoices);
    vi.mocked(api.listOrgLedger).mockResolvedValue(sampleLedger);
  });
  afterEach(cleanup);

  test("财务管理者可执行顶层充值/套餐/加席联动、勾选订单合并开票、切换订单与流水收支筛选", async () => {
    const onOpenTopup = vi.fn();
    const onSubscribe = vi.fn();
    const onAddSeats = vi.fn();
    vi.mocked(api.createOrgInvoice).mockResolvedValue(sampleInvoices[0]);

    render(
      <InvoicesTab
        auth={auth}
        canManageBilling
        org={sampleOrg}
        onOpenTopup={onOpenTopup}
        onSubscribe={onSubscribe}
        onAddSeats={onAddSeats}
      />,
    );

    expect(await screen.findByText("120,000")).toBeInTheDocument();

    // 快捷按钮联动
    fireEvent.click(screen.getByRole("button", { name: "组织充值" }));
    fireEvent.click(screen.getByRole("button", { name: "订阅企业套餐" }));
    fireEvent.click(screen.getByRole("button", { name: "扩容席位" }));
    expect(onOpenTopup).toHaveBeenCalledTimes(1);
    expect(onSubscribe).toHaveBeenCalledTimes(1);
    expect(onAddSeats).toHaveBeenCalledTimes(1);

    // 勾选已支付订单并申请开票
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "申请开票" }));
    await waitFor(() =>
      expect(api.createOrgInvoice).toHaveBeenCalledWith(auth, ["ORD-20260701-001"]),
    );

    // 切至充值订单视图并按状态过滤
    fireEvent.click(screen.getByRole("radio", { name: "充值订单" }));
    expect(screen.getByText("ORD-20260701-001")).toBeInTheDocument();
    expect(screen.getByText("ORD-20260702-002")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "已支付" }));
    expect(screen.getByText("ORD-20260701-001")).toBeInTheDocument();
    expect(screen.queryByText("ORD-20260702-002")).not.toBeInTheDocument();

    // 切至积分流水视图并按收入/支出筛选
    fireEvent.click(screen.getByRole("radio", { name: "积分流水" }));
    expect(screen.getByText("+100,000")).toBeInTheDocument();
    expect(screen.getByText("-2,500")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "收入 (+)" }));
    expect(screen.getByText("+100,000")).toBeInTheDocument();
    expect(screen.queryByText("-2,500")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "支出 (-)" }));
    expect(screen.getByText("-2,500")).toBeInTheDocument();
    expect(screen.queryByText("+100,000")).not.toBeInTheDocument();
  });

  test("非财务管理者仅展示只读开票记录并隐藏写操作", async () => {
    render(<InvoicesTab auth={auth} canManageBilling={false} org={sampleOrg} />);
    expect(
      await screen.findByText(/仅组织拥有者或财务委派人可管理发票抬头与申请开票/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存抬头" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "申请开票" })).not.toBeInTheDocument();
    expect(screen.getByText(/电子普票已发送至邮箱/)).toBeInTheDocument();
  });

  test("未填发票抬头时禁用申请开票并展示去填写抬头引导，订单主标题展示业务用途且未知状态中文兜底", async () => {
    vi.mocked(api.getOrgInvoiceProfile).mockResolvedValue(null);
    vi.mocked(api.listOrgInvoices).mockResolvedValue([
      { ...sampleInvoices[0], status: "reviewing" as OrgInvoiceRequest["status"] },
    ]);

    render(<InvoicesTab auth={auth} canManageBilling org={sampleOrg} />);
    expect(await screen.findByText("组织钱包充值")).toBeInTheDocument();
    expect(screen.getByText("处理中")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "申请开票" })).toBeDisabled();
    expect(screen.getByTestId("invoice-goto-profile-btn")).toBeInTheDocument();
  });
});
