import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as qrModule from "../../lib/qr";
import type { PublicCheckoutDto } from "../../lib/sitePayApi";
import { ToastProvider } from "../ui";
import { SitePayCheckoutPage, safeProviderH5Url } from "./SitePayCheckoutPage";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SitePayCheckoutPage weixin:// 二维码渲染", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("checkout.qrcodeUrl 为 weixin:// 时自动生成二维码图片并保留辅助复制链接", async () => {
    const checkout: PublicCheckoutDto = {
      orderNo: "SP-20261209-WX1",
      slug: "resume-studio",
      siteTitle: "极简简历工坊",
      title: "高清 PDF 导出包",
      amountCents: "4990",
      status: "pending",
      provider: "wechat_v3",
      qrcodeUrl: "weixin://wxpay/bizpayurl?pr=sitepay12345",
      h5Url: null,
      returnUrl: "https://resume-studio.congjianai.com/thanks",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      paidAt: null,
      devMockAvailable: false,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ checkout })),
    );

    render(
      <ToastProvider>
        <SitePayCheckoutPage orderNo="SP-20261209-WX1" />
      </ToastProvider>,
    );

    const img = await screen.findByRole("img", { name: "微信支付二维码" });
    const src = img.getAttribute("src") ?? "";
    expect(src.startsWith("data:image/")).toBe(true);
    expect(src).not.toContain("weixin://");
    // 保留辅助链接复制区域
    expect(screen.getByText("weixin://wxpay/bizpayurl?pr=sitepay12345")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /复制/ })).toBeInTheDocument();
  });

  test("weixin:// 编码失败时降级告警并保留链接复制，不输出裂图", async () => {
    vi.spyOn(qrModule, "qrDataUrl").mockImplementationOnce(() => {
      throw new Error("qr boom");
    });
    const checkout: PublicCheckoutDto = {
      orderNo: "SP-20261209-WX2",
      slug: "resume-studio",
      siteTitle: "极简简历工坊",
      title: "高清 PDF 导出包",
      amountCents: "4990",
      status: "pending",
      provider: "wechat_v3",
      qrcodeUrl: "weixin://wxpay/bizpayurl?pr=broken",
      h5Url: null,
      returnUrl: null,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      paidAt: null,
      devMockAvailable: false,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ checkout })),
    );

    render(
      <ToastProvider>
        <SitePayCheckoutPage orderNo="SP-20261209-WX2" />
      </ToastProvider>,
    );

    expect(await screen.findByText(/二维码加载失败/)).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "微信支付二维码" })).not.toBeInTheDocument();
    expect(screen.getByText("weixin://wxpay/bizpayurl?pr=broken")).toBeInTheDocument();
  });
});

describe("SitePayCheckoutPage H5 支付域名白名单与凭据拦截", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeCheckout(overrides: Partial<PublicCheckoutDto> = {}): PublicCheckoutDto {
    return {
      orderNo: "SP-20261209-H5",
      slug: "resume-studio",
      siteTitle: "极简简历工坊",
      title: "高清 PDF 导出包",
      amountCents: "4990",
      status: "pending",
      provider: "wechat_v3",
      qrcodeUrl: null,
      h5Url: null,
      returnUrl: "https://resume-studio.congjianai.com/thanks",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      paidAt: null,
      devMockAvailable: false,
      ...overrides,
    };
  }

  test("safeProviderH5Url 按渠道执行严格 HTTPS 域名白名单与凭据拒绝", () => {
    expect(
      safeProviderH5Url(
        "https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb?prepay_id=wx1",
        "wechat_v3",
      ),
    ).toBe("https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb?prepay_id=wx1");
    expect(safeProviderH5Url("https://tenpay.com/pay", "wechat_v3")).toBe(
      "https://tenpay.com/pay",
    );
    expect(safeProviderH5Url("https://pay.weixin.qq.com./mweb", "wechat_v3")).toBe(
      "https://pay.weixin.qq.com./mweb",
    );
    // wechat_v3 不放行虎皮椒域名
    expect(safeProviderH5Url("https://pay.xunhupay.com/order/1", "wechat_v3")).toBeNull();
    expect(safeProviderH5Url("https://api.dpweixin.com/order/1", "wechat_v3")).toBeNull();

    // hupijiao 放行虎皮椒与微信 HTTPS 域名
    expect(safeProviderH5Url("https://pay.xunhupay.com/order/1", "hupijiao")).toBe(
      "https://pay.xunhupay.com/order/1",
    );
    expect(safeProviderH5Url("https://api.dpweixin.com/order/1", "hupijiao")).toBe(
      "https://api.dpweixin.com/order/1",
    );
    expect(safeProviderH5Url("https://wx.tenpay.com/pay", "hupijiao")).toBe(
      "https://wx.tenpay.com/pay",
    );
    expect(safeProviderH5Url("https://weixin.qq.com/pay", "hupijiao")).toBe(
      "https://weixin.qq.com/pay",
    );

    // 未知/其他 provider 一律拒绝
    expect(safeProviderH5Url("https://wx.tenpay.com/pay", "dev_mock")).toBeNull();
    expect(safeProviderH5Url("https://wx.tenpay.com/pay", "unknown")).toBeNull();
    expect(safeProviderH5Url("https://wx.tenpay.com/pay", "__proto__")).toBeNull();
    expect(safeProviderH5Url("https://wx.tenpay.com/pay", "constructor")).toBeNull();
    expect(safeProviderH5Url("https://wx.tenpay.com/pay", null)).toBeNull();

    // 拒绝外部域、伪造后缀、明文 HTTP、非 HTTPS 协议及带凭据 URL
    expect(safeProviderH5Url("https://evil.example.com/pay", "wechat_v3")).toBeNull();
    expect(safeProviderH5Url("https://evil-tenpay.com/pay", "wechat_v3")).toBeNull();
    expect(safeProviderH5Url("https://evil-xunhupay.com/pay", "hupijiao")).toBeNull();
    expect(safeProviderH5Url("http://wx.tenpay.com/pay", "wechat_v3")).toBeNull();
    expect(safeProviderH5Url("http://pay.xunhupay.com/pay", "hupijiao")).toBeNull();
    expect(safeProviderH5Url("javascript:alert(1)", "wechat_v3")).toBeNull();
    expect(safeProviderH5Url("data:text/html,<h1>x</h1>", "hupijiao")).toBeNull();
    expect(safeProviderH5Url("https://user:pass@wx.tenpay.com/pay", "wechat_v3")).toBeNull();
    expect(safeProviderH5Url("https://user:pass@pay.xunhupay.com/pay", "hupijiao")).toBeNull();
    expect(safeProviderH5Url("https://user@wx.tenpay.com/pay", "wechat_v3")).toBeNull();
  });

  test.each([
    [
      "wechat_v3 合法微信 HTTPS H5 链接",
      "wechat_v3" as const,
      "https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb?prepay_id=wx999",
    ],
    [
      "hupijiao 合法虎皮椒 HTTPS H5 链接",
      "hupijiao" as const,
      "https://pay.xunhupay.com/wechat/order-999",
    ],
  ])("%s 正常渲染前往微信支付按钮", async (_label, provider, h5Url) => {
    const checkout = makeCheckout({ provider, h5Url });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ checkout })),
    );

    render(
      <ToastProvider>
        <SitePayCheckoutPage orderNo={checkout.orderNo} />
      </ToastProvider>,
    );

    const link = await screen.findByTestId("checkout-h5-link");
    expect(link).toHaveAttribute("href", h5Url);
    expect(link).toHaveTextContent("前往微信支付");
  });

  test.each([
    ["任意外部 HTTPS 域", "wechat_v3" as const, "https://evil.example.com/pay"],
    ["相似后缀伪造域", "wechat_v3" as const, "https://evil-tenpay.com/pay"],
    ["跨通道虎皮椒域用于 wechat_v3", "wechat_v3" as const, "https://pay.xunhupay.com/pay"],
    ["微信明文 http://", "wechat_v3" as const, "http://wx.tenpay.com/pay"],
    ["虎皮椒明文 http://", "hupijiao" as const, "http://pay.xunhupay.com/pay"],
    ["含 user:pass@ 凭据 URL（wechat_v3）", "wechat_v3" as const, "https://user:pass@wx.tenpay.com/pay"],
    ["含 user:pass@ 凭据 URL（hupijiao）", "hupijiao" as const, "https://user:pass@pay.xunhupay.com/pay"],
    ["dev_mock 通道忽略 h5Url", "dev_mock" as const, "https://wx.tenpay.com/pay"],
  ])("拦截%s，不渲染支付跳转按钮", async (_label, provider, unsafeH5Url) => {
    const checkout = makeCheckout({ provider, h5Url: unsafeH5Url });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ checkout })),
    );

    render(
      <ToastProvider>
        <SitePayCheckoutPage orderNo={checkout.orderNo} />
      </ToastProvider>,
    );

    await screen.findByTestId("checkout-product-title");
    expect(screen.queryByTestId("checkout-h5-link")).not.toBeInTheDocument();
  });

  test("P1-21: 轮询满 5 分钟后显式切换为「同步超时」态并提供「手动刷新结果」按钮重启查询", async () => {
    vi.useFakeTimers();
    const checkout = makeCheckout({
      qrcodeUrl: "weixin://wxpay/bizpayurl?pr=timeout-test",
    });
    const fetchMock = vi.fn(async () => jsonResponse({ checkout }));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ToastProvider>
        <SitePayCheckoutPage orderNo={checkout.orderNo} />
      </ToastProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("请完成支付，每 3 秒自动同步结果…")).toBeInTheDocument();

    // 推进 5 分钟触发超时停止轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 3_000);
    });

    const timeoutAlert = screen.getByTestId("checkout-poll-timeout");
    expect(timeoutAlert).toHaveTextContent("同步超时");
    expect(screen.queryByText("请完成支付，每 3 秒自动同步结果…")).not.toBeInTheDocument();

    const callsBeforeRefresh = fetchMock.mock.calls.length;
    // 点击「手动刷新结果」立即查单并恢复自动同步状态
    const refreshBtn = timeoutAlert.querySelector("button")!;
    fireEvent.click(refreshBtn);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBeforeRefresh);
    expect(screen.queryByTestId("checkout-poll-timeout")).not.toBeInTheDocument();
    expect(screen.getByText("请完成支付，每 3 秒自动同步结果…")).toBeInTheDocument();

    vi.useRealTimers();
  });
});
