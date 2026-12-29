import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession } from "../../lib/types";
import { OrgPayQr } from "./OrgPayQr";

const apiMocks = vi.hoisted(() => ({
  getOrder: vi.fn(),
}));

vi.mock("../../lib/api", () => ({
  api: apiMocks,
}));

const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  Object.defineProperties(window.navigator, {
    userAgent: { configurable: true, value: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" },
    userAgentData: { configurable: true, value: undefined },
  });
});

test("组织支付在手机只展示手机支付跳转，不加载二维码", () => {
  apiMocks.getOrder.mockImplementation(() => new Promise(() => {}));
  Object.defineProperties(window.navigator, {
    userAgent: {
      configurable: true,
      value: "Mozilla/5.0 (Linux; Android 16) Chrome/140.0 Mobile",
    },
    userAgentData: { configurable: true, value: { mobile: true } },
  });

  render(
    <OrgPayQr
      auth={auth}
      order={{
        orderNo: "org-order-1",
        qr: "https://pay.test/qr.png",
        mobileUrl: "https://pay.xunhupay.com/wechat/org-order-1",
      }}
      amountCents="3800"
      note="企业订阅"
      onPaid={() => {}}
    />,
  );

  expect(screen.getByTestId("mobile-payment-link")).toHaveAttribute(
    "href",
    "https://pay.xunhupay.com/wechat/org-order-1",
  );
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /org-order-1/ })).toBeInTheDocument();
});

test("透传 expiresAt 倒计时与 onReorder，失效后支持手动核对与重新下单", async () => {
  apiMocks.getOrder
    .mockResolvedValueOnce({ status: "expired" })
    .mockResolvedValueOnce({ status: "paid" });
  const onPaid = vi.fn();
  const onReorder = vi.fn();

  render(
    <OrgPayQr
      auth={auth}
      order={{
        orderNo: "org-order-exp",
        qr: "https://pay.test/qr.png",
        mobileUrl: null,
      }}
      amountCents="9900"
      note="企业订阅"
      expiresAt={new Date(Date.now() + 10 * 60 * 1000).toISOString()}
      onPaid={onPaid}
      onReorder={onReorder}
    />,
  );

  expect(screen.getByTestId("payment-countdown")).toHaveTextContent("剩余有效时间");
  const manualCheck = await screen.findByTestId("org-pay-qr-manual-check");
  expect(screen.getByTestId("org-pay-qr-reorder")).toBeInTheDocument();

  fireEvent.click(screen.getByTestId("org-pay-qr-reorder"));
  expect(onReorder).toHaveBeenCalledTimes(1);

  fireEvent.click(manualCheck);
  await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
});
