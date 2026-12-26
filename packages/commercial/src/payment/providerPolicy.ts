import type { PaymentProvider } from "./gateway.js";

// Channel metadata only. Order status, expected provider, receipt evidence
// and environment gates are independently verified by the transaction owner.
type ChannelPolicy = Readonly<{
  mock: boolean;
  wechatReceipt: boolean;
  expiredOrderCompensation: boolean;
  manualSiteRefund: boolean;
}>;

const channels: ReadonlyMap<unknown, ChannelPolicy> = new Map(Object.entries({
  wechat_v3: Object.freeze({
    mock: false, wechatReceipt: true, expiredOrderCompensation: true, manualSiteRefund: false,
  }),
  hupijiao: Object.freeze({
    mock: false, wechatReceipt: false, expiredOrderCompensation: false, manualSiteRefund: true,
  }),
  dev_mock: Object.freeze({
    mock: true, wechatReceipt: false, expiredOrderCompensation: false, manualSiteRefund: false,
  }),
} satisfies Record<PaymentProvider | "dev_mock", ChannelPolicy>));

/** Unrecognized wire values must not acquire mock or manual privileges. */
export function paymentChannelPolicy(provider: unknown): ChannelPolicy | undefined {
  return channels.get(provider);
}
