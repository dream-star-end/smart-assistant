import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import {
  creditedDelta,
  estimateTopupCredits,
  OrgTopupDialog,
  yuanToCents,
} from "./OrgTopupDialog";

const apiMocks = vi.hoisted(() => ({
  orgTopup: vi.fn(),
  getOrgBalance: vi.fn(),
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
  Object.defineProperties(window.navigator, {
    userAgent: { configurable: true, value: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" },
    userAgentData: { configurable: true, value: undefined },
  });
});

describe("yuanToCents（元 → 分，纯字符串/BigInt，禁浮点）", () => {
  test("整数元换算", () => {
    expect(yuanToCents("100")).toBe("10000");
    expect(yuanToCents("1")).toBe("100");
    expect(yuanToCents("5000")).toBe("500000");
  });

  test("两位小数换算精确", () => {
    expect(yuanToCents("123.45")).toBe("12345");
    expect(yuanToCents("0.01")).toBe("1");
    expect(yuanToCents("99.9")).toBe("9990"); // 一位小数补零
  });

  test("首尾空白容忍", () => {
    expect(yuanToCents("  88  ")).toBe("8800");
  });

  test("超大金额不丢精度（越过 2^53）", () => {
    expect(yuanToCents("90071992547409.92")).toBe("9007199254740992");
  });

  test("非法 / 非正 → null", () => {
    expect(yuanToCents("")).toBeNull();
    expect(yuanToCents("0")).toBeNull();
    expect(yuanToCents("0.00")).toBeNull();
    expect(yuanToCents("-5")).toBeNull();
    expect(yuanToCents("1.234")).toBeNull();
    expect(yuanToCents("abc")).toBeNull();
    expect(yuanToCents("1,000")).toBeNull();
    expect(yuanToCents("1e3")).toBeNull();
  });
});

describe("estimateTopupCredits & creditedDelta（大数字符串换算与差值）", () => {
  test("estimateTopupCredits 按 1 分 = 1 积分换算", () => {
    expect(estimateTopupCredits("50000")).toBe("50000");
    expect(estimateTopupCredits("0")).toBeNull();
    expect(estimateTopupCredits("abc")).toBeNull();
  });

  test("creditedDelta 正常增长返回差值，未增长或非法返回 null", () => {
    expect(creditedDelta("1500", "1000")).toBe("500");
    expect(creditedDelta("9007199254740993", "1")).toBe("9007199254740992");
    expect(creditedDelta("1000", "1000")).toBeNull();
    expect(creditedDelta("900", "1000")).toBeNull();
    expect(creditedDelta("abc", "1000")).toBeNull();
  });
});

test("填额段按平台标准比例展示预计到账积分与单价，移除本页暂不预估措辞", () => {
  render(
    <OrgTopupDialog
      open
      auth={createMemoryAuthSession(() => {}, "t")}
      baselineCredits="1000"
      onClose={() => {}}
      onPaid={() => {}}
    />,
  );
  const note = screen.getByTestId("org-topup-rate-note");
  expect(note).toHaveTextContent("¥1 = 100 积分");
  expect(note).not.toHaveTextContent("暂不预估");

  fireEvent.click(screen.getByRole("button", { name: "¥500" }));
  expect(screen.getByTestId("org-topup-estimate")).toHaveTextContent("50,000 积分");
});

test("优先以 api.getOrder 判定到账（即使并发消费导致余额低于基线也不误判）", async () => {
  apiMocks.orgTopup.mockResolvedValue({
    orderNo: "org-topup-2",
    qr: "https://pay.test/qr.png",
    mobileUrl: null,
  });
  apiMocks.getOrgBalance.mockResolvedValue("800");
  apiMocks.getOrder.mockResolvedValue({
    orderNo: "org-topup-2",
    status: "paid",
    amountCents: "50000",
    credits: "50000",
    expiresAt: "2099-01-01T00:00:00Z",
    paidAt: "2026-07-01T00:00:00Z",
    createdAt: "2026-07-01T00:00:00Z",
    provider: "wechat",
  });
  const onPaid = vi.fn();
  render(
    <OrgTopupDialog
      open
      auth={createMemoryAuthSession(() => {}, "t")}
      baselineCredits="1000"
      onClose={() => {}}
      onPaid={onPaid}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "¥500" }));
  fireEvent.click(screen.getByRole("button", { name: "发起充值" }));
  expect(await screen.findByText("已到账 ¥500.00")).toBeInTheDocument();
  expect(screen.getByTestId("org-topup-credited")).toHaveTextContent("入账 50,000 积分");
  expect(apiMocks.getOrder).toHaveBeenCalledWith(expect.anything(), "org-topup-2");
  expect(onPaid).toHaveBeenCalledTimes(1);
});

test("订单过期后展示手动核对、重新下单与可复制订单号", async () => {
  apiMocks.orgTopup
    .mockResolvedValueOnce({
      orderNo: "org-topup-exp",
      qr: "https://pay.test/qr1.png",
      mobileUrl: null,
    })
    .mockResolvedValueOnce({
      orderNo: "org-topup-new",
      qr: "https://pay.test/qr2.png",
      mobileUrl: null,
    });
  apiMocks.getOrgBalance.mockResolvedValue("1000");
  apiMocks.getOrder
    .mockResolvedValueOnce({ status: "expired" })
    .mockResolvedValueOnce({ status: "pending" });

  render(
    <OrgTopupDialog
      open
      auth={createMemoryAuthSession(() => {}, "t")}
      baselineCredits="1000"
      onClose={() => {}}
      onPaid={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "¥100" }));
  fireEvent.click(screen.getByRole("button", { name: "发起充值" }));

  expect(await screen.findByTestId("org-topup-manual-check")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /org-topup-exp/ })).toBeInTheDocument();

  fireEvent.click(screen.getByTestId("org-topup-reorder"));
  await waitFor(() => expect(apiMocks.orgTopup).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole("button", { name: /org-topup-new/ })).toBeInTheDocument();
});

test("≥ ¥1,000 大额充值触发二次确认，取消不下单、确认后下单", async () => {
  apiMocks.orgTopup.mockResolvedValue({
    orderNo: "org-topup-big",
    qr: "https://pay.test/qr.png",
    mobileUrl: null,
  });
  apiMocks.getOrgBalance.mockResolvedValue("1000");
  apiMocks.getOrder.mockResolvedValue({ status: "pending" });

  render(
    <OrgTopupDialog
      open
      auth={createMemoryAuthSession(() => {}, "t")}
      baselineCredits="1000"
      onClose={() => {}}
      onPaid={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "¥1000" }));
  fireEvent.click(screen.getByRole("button", { name: "发起充值" }));

  expect(await screen.findByText("确认发起大额组织充值？")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "返回核对" }));
  expect(apiMocks.orgTopup).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "发起充值" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认并下单" }));
  await waitFor(() => expect(apiMocks.orgTopup).toHaveBeenCalledWith(expect.anything(), "100000"));
});

test("组织充值下单后把 mobileUrl 透传到手机支付入口", async () => {
  Object.defineProperties(window.navigator, {
    userAgent: { configurable: true, value: "Mozilla/5.0 (iPhone) Mobile Safari/604.1" },
    userAgentData: { configurable: true, value: { mobile: true } },
  });
  apiMocks.orgTopup.mockResolvedValue({
    orderNo: "org-topup-1",
    qr: "https://pay.test/qr.png",
    mobileUrl: "https://pay.xunhupay.com/wechat/org-topup-1",
  });
  apiMocks.getOrgBalance.mockResolvedValue("1000");
  apiMocks.getOrder.mockResolvedValue({ status: "pending" });

  render(
    <OrgTopupDialog
      open
      auth={createMemoryAuthSession(() => {}, "t")}
      baselineCredits="1000"
      onClose={() => {}}
      onPaid={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "¥100" }));
  fireEvent.click(screen.getByRole("button", { name: "发起充值" }));

  expect(await screen.findByTestId("mobile-payment-link")).toHaveAttribute(
    "href",
    "https://pay.xunhupay.com/wechat/org-topup-1",
  );
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
});
