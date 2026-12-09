import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as qrModule from "../../lib/qr";
import {
  HupijiaoPaymentEntry,
  formatPaymentCountdown,
  paymentClientKind,
  paymentRecoveryUrl,
  remainingPaymentMs,
} from "./HupijiaoPaymentEntry";

const friction = vi.hoisted(() => ({
  reportClientFrictionOnce: vi.fn(() => "eid"),
  reportClientFriction: vi.fn(() => "eid"),
  resetClientFrictionOnceForTests: vi.fn(),
}));
vi.mock("../../lib/clientFriction", () => friction);

function setNavigator({
  userAgent,
  mobile,
  platform = "Linux x86_64",
  maxTouchPoints = 0,
}: {
  userAgent: string;
  mobile?: boolean;
  platform?: string;
  maxTouchPoints?: number;
}) {
  Object.defineProperties(window.navigator, {
    userAgent: { configurable: true, value: userAgent },
    userAgentData: { configurable: true, value: mobile == null ? undefined : { mobile } },
    platform: { configurable: true, value: platform },
    maxTouchPoints: { configurable: true, value: maxTouchPoints },
  });
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  friction.reportClientFrictionOnce.mockClear();
  setNavigator({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" });
  vi.unstubAllGlobals();
});

describe("paymentClientKind", () => {
  test("微信判断优先于 userAgentData.mobile", () => {
    expect(
      paymentClientKind({
        userAgent: "Mozilla/5.0 (iPhone) MicroMessenger/8.0.60",
        userAgentData: { mobile: true },
        platform: "iPhone",
        maxTouchPoints: 5,
      }),
    ).toBe("wechat");
  });

  test("优先使用 mobile hint，并兼容伪装成 Macintosh 的 iPadOS", () => {
    expect(
      paymentClientKind({
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0",
        userAgentData: { mobile: true },
        platform: "Linux x86_64",
        maxTouchPoints: 0,
      }),
    ).toBe("mobile");
    expect(
      paymentClientKind({
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ).toBe("mobile");
  });
});

describe("HupijiaoPaymentEntry 当前微信支付能力", () => {
  const mobileUrl = "https://pay.xunhupay.com/wechat/order-1";
  const pendingPayment = { orderNo: "order-1", label: "订阅专业版" };
  const futureExpiry = "2099-01-01T00:00:00.000Z";

  test("桌面只挂载二维码，不暴露手机链接", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="https://pay.test/qr.png"
        mobileUrl={mobileUrl}
        pendingPayment={pendingPayment}
        amountCents="3800"
        expiresAt={futureExpiry}
      />,
    );

    expect(screen.getByRole("img", { name: "微信支付二维码" })).toHaveAttribute(
      "src",
      "https://pay.test/qr.png",
    );
    expect(screen.queryByTestId("mobile-payment-link")).not.toBeInTheDocument();
    expect(screen.getByTestId("payment-order-amount")).toHaveTextContent("¥38.00");
    expect(screen.getByTestId("payment-countdown")).toHaveTextContent("过期后请重新下单");
    expect(friction.reportClientFrictionOnce).toHaveBeenCalledTimes(1);
    expect(friction.reportClientFrictionOnce).toHaveBeenCalledWith(
      "payment:qr_shown:order-1",
      {
        surface: "payment",
        stage: "qr_shown",
        code: "QR_SHOWN",
        outcome: "succeeded",
        sessionId: "order-1",
      },
      undefined,
    );
  });

  test("普通手机只挂载安全的手机支付链接，不请求二维码", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (Linux; Android 16) Chrome/140.0 Mobile" });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="https://pay.test/qr.png"
        mobileUrl={mobileUrl}
        pendingPayment={pendingPayment}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByTestId("mobile-payment-link")).toHaveAttribute("href", mobileUrl);
    expect(screen.getByTestId("mobile-payment-link")).toHaveTextContent("前往微信支付");
    fireEvent.click(screen.getByTestId("mobile-payment-link"));
    expect(JSON.parse(sessionStorage.getItem("openclaude_pending_order") ?? "null")).toEqual({
      order_no: "order-1",
      label: "订阅专业版",
    });
  });

  test("微信 WebView 渲染复制链接按钮并写入恢复 URL", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setNavigator({ userAgent: "Mozilla/5.0 (iPhone) Mobile MicroMessenger/8.0.60", mobile: true });
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="https://pay.test/qr.png"
        mobileUrl={mobileUrl}
        pendingPayment={pendingPayment}
        amountCents="3800"
        expiresAt={futureExpiry}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.queryByTestId("mobile-payment-link")).not.toBeInTheDocument();
    expect(screen.getByTestId("wechat-payment-browser-hint")).toHaveTextContent("系统浏览器");
    expect(screen.getByTestId("wechat-copy-payment-link")).toHaveTextContent("复制链接");
    expect(screen.getByText("在系统浏览器打开后自动恢复本次订单")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("wechat-copy-payment-link"));
    expect(writeText).toHaveBeenCalledWith(paymentRecoveryUrl("order-1"));
    expect(JSON.parse(sessionStorage.getItem("openclaude_pending_order") ?? "null")).toEqual({
      order_no: "order-1",
      label: "订阅专业版",
    });
    expect(friction.reportClientFrictionOnce).not.toHaveBeenCalled();
  });

  test("倒计时到 0 后按钮变为重新下单", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" });
    const onReorder = vi.fn();
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="https://pay.test/qr.png"
        mobileUrl={mobileUrl}
        pendingPayment={pendingPayment}
        amountCents="3800"
        expiresAt={new Date(Date.now() - 1000).toISOString()}
        onReorder={onReorder}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByTestId("payment-countdown")).toHaveTextContent("订单已过期，请重新下单");
    fireEvent.click(screen.getByRole("button", { name: "重新下单" }));
    expect(onReorder).toHaveBeenCalledOnce();
  });

  test("桌面二维码加载失败 → 提示 + 「重新获取二维码」调用 onReorder（审计 SET-31）", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" });
    const onReorder = vi.fn();
    const { rerender } = render(
      <HupijiaoPaymentEntry
        qrcodeUrl="https://pay.test/qr.png"
        mobileUrl={mobileUrl}
        pendingPayment={pendingPayment}
        amountCents="3800"
        expiresAt={futureExpiry}
        onReorder={onReorder}
      />,
    );
    fireEvent.error(screen.getByRole("img", { name: "微信支付二维码" }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByTestId("payment-qr-failed")).toHaveTextContent("二维码加载失败");
    // 金额与倒计时仍在，用户知道订单还有效
    expect(screen.getByTestId("payment-order-amount")).toHaveTextContent("¥38.00");
    fireEvent.click(screen.getByTestId("payment-qr-retry"));
    expect(onReorder).toHaveBeenCalledOnce();
    // 重新下单拿到新二维码 URL → 失败态复位，重新挂图
    rerender(
      <HupijiaoPaymentEntry
        qrcodeUrl="https://pay.test/qr-2.png"
        mobileUrl={mobileUrl}
        pendingPayment={{ ...pendingPayment, orderNo: "order-2" }}
        amountCents="3800"
        expiresAt={futureExpiry}
        onReorder={onReorder}
      />,
    );
    expect(screen.getByRole("img", { name: "微信支付二维码" })).toHaveAttribute(
      "src",
      "https://pay.test/qr-2.png",
    );
  });

  test("微信过期后复制按钮变为重新下单", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (iPhone) Mobile MicroMessenger/8.0.60", mobile: true });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="https://pay.test/qr.png"
        mobileUrl={mobileUrl}
        pendingPayment={pendingPayment}
        expiresAt={new Date(0).toISOString()}
        onReorder={() => {}}
      />,
    );
    expect(screen.queryByTestId("wechat-copy-payment-link")).not.toBeInTheDocument();
    expect(screen.getByTestId("payment-reorder")).toHaveTextContent("重新下单");
  });

  test.each([
    ["非 http(s) 协议", "javascript:alert(1)", "https://pay.test/qr.png"],
    ["明文 http 虎皮椒链接", "http://pay.xunhupay.com/wechat/order-1", "https://pay.test/qr.png"],
    ["明文 http 微信链接", "http://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb", "https://pay.test/qr.png"],
    ["含凭据的虎皮椒链接", "https://u:p@pay.xunhupay.com/wechat/order-1", "https://pay.test/qr.png"],
    ["含凭据的微信链接", "https://u:p@wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb", "https://pay.test/qr.png"],
    ["伪造后缀域名", "https://evil-tenpay.com/wechat/order-1", "https://pay.test/qr.png"],
    ["非允许域名", "https://pay.example.com/wechat/order-1", "https://pay.test/qr.png"],
    ["缺少链接且无有效二维码", null, ""],
  ])("普通手机遇到%s时明确提示不可用，不回退截图", (_label, unsafeUrl, qrUrl) => {
    setNavigator({ userAgent: "Mozilla/5.0 (iPhone) Mobile Safari/604.1", mobile: true });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl={qrUrl}
        mobileUrl={unsafeUrl}
        pendingPayment={pendingPayment}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.queryByTestId("mobile-payment-link")).not.toBeInTheDocument();
    expect(screen.getByTestId("mobile-payment-unavailable")).toHaveTextContent("电脑或另一台设备");
  });

  test("桌面端将 weixin:// 协议链接编码为 data:image 二维码而非直接透传给 img", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="weixin://wxpay/bizpayurl?pr=v3native123"
        mobileUrl={null}
        pendingPayment={pendingPayment}
        amountCents="3800"
        expiresAt={futureExpiry}
      />,
    );

    const img = screen.getByRole("img", { name: "微信支付二维码" });
    const src = img.getAttribute("src") ?? "";
    expect(src.startsWith("data:image/")).toBe(true);
    expect(src).not.toContain("weixin://");
    expect(friction.reportClientFrictionOnce).toHaveBeenCalledTimes(1);
  });

  test("桌面端直接透传 data:image/ 预生成二维码", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" });
    const dataImg = "data:image/png;base64,iVBORw0KGgo=";
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl={dataImg}
        mobileUrl={null}
        pendingPayment={pendingPayment}
      />,
    );

    expect(screen.getByRole("img", { name: "微信支付二维码" })).toHaveAttribute("src", dataImg);
  });

  test("weixin:// 二维码编码异常时降级错误态，不把 weixin:// 塞给 img", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" });
    const spy = vi.spyOn(qrModule, "qrDataUrl").mockImplementationOnce(() => {
      throw new Error("encode failed");
    });
    const onReorder = vi.fn();
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="weixin://wxpay/bizpayurl?pr=broken"
        mobileUrl={null}
        pendingPayment={pendingPayment}
        onReorder={onReorder}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByTestId("payment-qr-failed")).toHaveTextContent("二维码加载失败");
    fireEvent.click(screen.getByTestId("payment-qr-retry"));
    expect(onReorder).toHaveBeenCalledOnce();
    spy.mockRestore();
  });

  test("普通手机遇到 mobileUrl=null 但有 weixin:// 二维码时展示二维码与截屏扫码提示", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (iPhone) Mobile Safari/604.1", mobile: true });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="weixin://wxpay/bizpayurl?pr=mobilev3"
        mobileUrl={null}
        pendingPayment={pendingPayment}
        amountCents="3800"
        expiresAt={futureExpiry}
      />,
    );

    const img = screen.getByRole("img", { name: "微信支付二维码" });
    expect((img.getAttribute("src") ?? "").startsWith("data:image/")).toBe(true);
    expect(screen.queryByTestId("mobile-payment-unavailable")).not.toBeInTheDocument();
    expect(screen.getByTestId("mobile-qr-hint")).toHaveTextContent(
      "截屏保存后打开微信扫一扫支付，或使用另一台设备扫码",
    );
  });

  test("普通手机遇到合法微信 H5 链接时保持跳转按钮行为", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (Linux; Android 16) Chrome/140.0 Mobile" });
    const wxH5 = "https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb?prepay_id=wx123";
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="weixin://wxpay/bizpayurl?pr=h5order"
        mobileUrl={wxH5}
        pendingPayment={pendingPayment}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByTestId("mobile-payment-link")).toHaveAttribute("href", wxH5);
  });

  test("微信 WebView 遇到 mobileUrl=null 且有 weixin:// 二维码时展示二维码与长按识别提示", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (iPhone) Mobile MicroMessenger/8.0.60", mobile: true });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="weixin://wxpay/bizpayurl?pr=wechatwebview"
        mobileUrl={null}
        pendingPayment={pendingPayment}
        amountCents="3800"
        expiresAt={futureExpiry}
      />,
    );

    const img = screen.getByRole("img", { name: "微信支付二维码" });
    expect((img.getAttribute("src") ?? "").startsWith("data:image/")).toBe(true);
    expect(screen.queryByTestId("wechat-payment-browser-hint")).not.toBeInTheDocument();
    expect(screen.queryByTestId("wechat-copy-payment-link")).not.toBeInTheDocument();
    expect(screen.getByTestId("wechat-qr-hint")).toHaveTextContent("长按二维码识别或截屏扫码支付");
  });

  test("微信 WebView 在 mobileUrl=null 且已过期时展示重新下单按钮", () => {
    setNavigator({ userAgent: "Mozilla/5.0 (iPhone) Mobile MicroMessenger/8.0.60", mobile: true });
    render(
      <HupijiaoPaymentEntry
        qrcodeUrl="weixin://wxpay/bizpayurl?pr=expired"
        mobileUrl={null}
        pendingPayment={pendingPayment}
        expiresAt={new Date(0).toISOString()}
        onReorder={() => {}}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByTestId("payment-reorder")).toHaveTextContent("重新下单");
  });
});

describe("payment recovery helpers", () => {
  test("recovery URL 含 order_no", () => {
    expect(paymentRecoveryUrl("abc-1", "https://app.example/chat?x=1")).toBe(
      "https://app.example/chat?x=1&order_no=abc-1",
    );
  });

  test("countdown 格式与剩余毫秒", () => {
    expect(formatPaymentCountdown(90_000)).toBe("1:30");
    expect(formatPaymentCountdown(0)).toBe("0:00");
    expect(remainingPaymentMs(new Date(0).toISOString(), Date.now())).toBe(0);
  });
});
