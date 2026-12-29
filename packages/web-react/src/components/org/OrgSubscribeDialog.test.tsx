import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { OrgSubscriptionInfo } from "../../lib/types";
import { OrgSubscribeDialog } from "./OrgSubscribeDialog";

const apiMocks = vi.hoisted(() => ({
  subscribeOrg: vi.fn(),
  addOrgSeats: vi.fn(),
  getOrder: vi.fn(),
}));

vi.mock("../../lib/api", () => ({ api: apiMocks }));
vi.mock("../../lib/clientFriction", () => ({
  reportClientFrictionOnce: vi.fn(() => "eid"),
  reportClientFriction: vi.fn(() => "eid"),
  resetClientFrictionOnceForTests: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const auth = createMemoryAuthSession(() => {}, "tok");

const subInfo: OrgSubscriptionInfo = {
  subscription: {
    planCode: "team",
    planName: "团队版",
    status: "active",
    seats: 5,
    periodStart: "2026-09-01T00:00:00.000Z",
    periodEnd: "2026-10-01T00:00:00.000Z",
    periodCredits: "1000000",
  },
  plans: [
    {
      code: "team",
      name: "团队版",
      seatPriceCents: "9900",
      perSeatCredits: "1000000",
      minSeats: 2,
      periodDays: 30,
    },
    {
      code: "biz",
      name: "企业版",
      seatPriceCents: "19900",
      perSeatCredits: "3000000",
      minSeats: 5,
      periodDays: 30,
    },
  ],
};

describe("OrgSubscribeDialog · 套餐卡语义、二次确认与加席护栏", () => {
  test("套餐单选卡具 radiogroup/radio 语义，「当前」徽章走 text-accent-fg", () => {
    render(
      <OrgSubscribeDialog
        open
        auth={auth}
        mode="subscribe"
        subInfo={subInfo}
        onClose={() => {}}
        onPaid={() => {}}
      />,
    );
    expect(screen.getByRole("radiogroup", { name: "选择企业套餐" })).toBeInTheDocument();
    const teamCard = screen.getByRole("radio", { name: /团队版/ });
    const bizCard = screen.getByRole("radio", { name: /企业版/ });
    expect(teamCard).toHaveAttribute("aria-checked", "true");
    expect(teamCard).toHaveTextContent("当前");
    expect(bizCard).toHaveAttribute("aria-checked", "false");
    expect(bizCard).not.toHaveTextContent("当前");
    const badge = screen.getByText("当前");
    expect(badge).toHaveClass("bg-accent", "text-accent-fg");
    expect(badge).not.toHaveClass("text-white");
  });

  test("续费/换档提交前弹出二次确认，且目标席位低于当前活跃成员数时拦截下单", async () => {
    apiMocks.subscribeOrg.mockResolvedValue({
      orderNo: "sub-order-1",
      qr: "https://pay.test/qr.png",
      mobileUrl: null,
    });
    apiMocks.getOrder.mockResolvedValue({ status: "pending" });

    render(
      <OrgSubscribeDialog
        open
        auth={auth}
        mode="subscribe"
        subInfo={subInfo}
        activeMemberCount={4}
        onClose={() => {}}
        onPaid={() => {}}
      />,
    );

    // 尝试将席位降到 3（低于 4 位活跃成员）
    const seatInput = screen.getByRole("spinbutton", { name: "席位数" });
    fireEvent.change(seatInput, { target: { value: "3" } });
    expect(screen.getByTestId("org-seats-below-members-warning")).toHaveTextContent("4 位活跃成员");
    expect(screen.getByRole("button", { name: "去支付" })).toBeDisabled();

    // 调整回 5 席并点去支付 -> 弹出二次确认
    fireEvent.change(seatInput, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "去支付" }));
    expect(await screen.findByText("确认续费企业套餐？")).toBeInTheDocument();
    expect(apiMocks.subscribeOrg).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认并去支付" }));
    await waitFor(() =>
      expect(apiMocks.subscribeOrg).toHaveBeenCalledWith(auth, { planCode: "team", seats: 5 }),
    );
  });

  test("加席模式展示周期到期日与剩余天数，剩余不足 7 天时醒目预警", () => {
    const soonEnd = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    render(
      <OrgSubscribeDialog
        open
        auth={auth}
        mode="seats"
        subInfo={{
          ...subInfo,
          subscription: { ...subInfo.subscription!, periodEnd: soonEnd },
        }}
        onClose={() => {}}
        onPaid={() => {}}
      />,
    );

    expect(screen.getByTestId("org-seats-cycle-summary")).toHaveTextContent("当前计费周期到期日");
    expect(screen.getByTestId("org-seats-short-period-warning")).toHaveTextContent(
      "加席不延长当前计费周期，请确认后再下单",
    );
  });

  test("无订阅时在加席模式提供一键切换到订阅套餐按钮", () => {
    render(
      <OrgSubscribeDialog
        open
        auth={auth}
        mode="seats"
        subInfo={{ subscription: null, plans: subInfo.plans }}
        onClose={() => {}}
        onPaid={() => {}}
      />,
    );

    const switchBtn = screen.getByTestId("org-seats-switch-to-subscribe");
    fireEvent.click(switchBtn);
    expect(screen.getByRole("radiogroup", { name: "选择企业套餐" })).toBeInTheDocument();
  });
});
