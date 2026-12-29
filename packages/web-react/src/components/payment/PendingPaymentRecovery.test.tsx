import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import {
  PendingPaymentRecovery,
  RECOVERY_POLL_TIMEOUT_MS,
} from "./PendingPaymentRecovery";

const apiMocks = vi.hoisted(() => ({ getOrder: vi.fn() }));

vi.mock("../../lib/api", () => ({ api: apiMocks }));

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  sessionStorage.clear();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
});

test("手机支付返回后立即查单、清理 pending 并刷新余额", async () => {
  sessionStorage.setItem(
    "openclaude_pending_order",
    JSON.stringify({ order_no: "order-1", label: "订阅专业版" }),
  );
  apiMocks.getOrder.mockResolvedValue({ status: "paid" });
  const onPaid = vi.fn();
  const billingPaid = vi.fn();
  window.addEventListener("openclaude:billing-paid", billingPaid);

  render(
    <PendingPaymentRecovery
      auth={createMemoryAuthSession(() => {}, "t")}
      onPaid={onPaid}
    />,
  );

  expect(screen.getByTestId("payment-recovery-pending")).toHaveTextContent("正在确认订阅专业版结果");
  expect(await screen.findByTestId("payment-recovery-paid")).toHaveTextContent("订阅专业版成功");
  await waitFor(() => expect(onPaid).toHaveBeenCalledOnce());
  expect(apiMocks.getOrder).toHaveBeenCalledWith(expect.anything(), "order-1");
  expect(billingPaid).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem("openclaude_pending_order")).toBeNull();

  window.removeEventListener("openclaude:billing-paid", billingPaid);
});

test("恢复 URL 含 order_no 时写入 pending 并继续轮询", async () => {
  window.history.pushState({}, "", "/chat?order_no=order-url-1");
  apiMocks.getOrder.mockResolvedValue({ status: "pending" });

  render(
    <PendingPaymentRecovery
      auth={createMemoryAuthSession(() => {}, "t")}
      onPaid={() => {}}
    />,
  );

  expect(screen.getByTestId("payment-recovery-pending")).toHaveTextContent("正在确认微信支付结果");
  await waitFor(() => expect(apiMocks.getOrder).toHaveBeenCalledWith(expect.anything(), "order-url-1"));
  expect(JSON.parse(sessionStorage.getItem("openclaude_pending_order") ?? "null")).toMatchObject({
    order_no: "order-url-1",
  });
});

test("旧前端遗留的最小订单结构也能恢复，pending 状态不被提前清掉", async () => {
  sessionStorage.setItem(
    "openclaude_pending_order",
    JSON.stringify({ order_no: "legacy-order-1", expires_at: "2099-01-01T00:00:00.000Z" }),
  );
  apiMocks.getOrder.mockResolvedValue({ status: "pending" });

  render(
    <PendingPaymentRecovery
      auth={createMemoryAuthSession(() => {}, "t")}
      onPaid={() => {}}
    />,
  );

  expect(screen.getByTestId("payment-recovery-pending")).toHaveTextContent("正在确认微信支付结果");
  await waitFor(() => expect(apiMocks.getOrder).toHaveBeenCalledOnce());
  expect(sessionStorage.getItem("openclaude_pending_order")).not.toBeNull();
});

test("轮询超过超时上限后停止自动轮询，切换为安抚+手动刷新态并保留订单号", async () => {
  vi.useFakeTimers();
  sessionStorage.setItem(
    "openclaude_pending_order",
    JSON.stringify({ order_no: "order-timeout-1", label: "组织充值" }),
  );
  apiMocks.getOrder.mockResolvedValue({ status: "pending" });
  const onPaid = vi.fn();

  render(
    <PendingPaymentRecovery
      auth={createMemoryAuthSession(() => {}, "t")}
      onPaid={onPaid}
    />,
  );

  await act(async () => {
    await vi.advanceTimersByTimeAsync(RECOVERY_POLL_TIMEOUT_MS + 3000);
  });

  expect(screen.getByTestId("payment-recovery-timeout")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /order-timeout-1/ })).toBeInTheDocument();
  const callsAfterTimeout = apiMocks.getOrder.mock.calls.length;

  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(apiMocks.getOrder).toHaveBeenCalledTimes(callsAfterTimeout);

  apiMocks.getOrder.mockResolvedValueOnce({ status: "paid" });
  await act(async () => {
    fireEvent.click(screen.getByTestId("payment-recovery-refresh"));
  });
  expect(screen.getByTestId("payment-recovery-paid")).toHaveTextContent("组织充值成功");
  expect(onPaid).toHaveBeenCalledTimes(1);
});

test("点击「暂不等待」保留可复制订单号与重新核对入口，不再静默丢单号", async () => {
  sessionStorage.setItem(
    "openclaude_pending_order",
    JSON.stringify({ order_no: "order-keep-1", label: "组织充值" }),
  );
  apiMocks.getOrder.mockResolvedValue({ status: "pending" });

  render(
    <PendingPaymentRecovery
      auth={createMemoryAuthSession(() => {}, "t")}
      onPaid={() => {}}
    />,
  );

  await waitFor(() => expect(apiMocks.getOrder).toHaveBeenCalled());
  fireEvent.click(screen.getByTestId("payment-recovery-dismiss"));

  const dismissed = screen.getByTestId("payment-recovery-dismissed");
  expect(dismissed).toHaveTextContent("已暂停核对组织充值");
  expect(screen.getByRole("button", { name: /order-keep-1/ })).toBeInTheDocument();
  expect(screen.getByTestId("payment-recovery-recheck")).toBeInTheDocument();

  fireEvent.click(screen.getByTestId("payment-recovery-close"));
  expect(screen.queryByTestId("payment-recovery-dismissed")).not.toBeInTheDocument();
});
